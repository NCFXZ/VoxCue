const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const https = require('node:https');
const { X509Certificate } = require('node:crypto');
const path = require('node:path');
const { app, net, session } = require('electron');
const { accountFetch } = require('./windows/electron/accountNetwork.js');
const { WebSocketServer } = require('ws');
const speech = file => require('./shared/electron/backend/speech/' + file + '.js');

const profile = path.join(__dirname, 'profile');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');

// Create a new in-memory IP certificate. No Windows certificate store is opened.
function selfSignedPfx() {
  const command = `
    $ErrorActionPreference = 'Stop'
    $rsaKey = [Security.Cryptography.RSA]::Create(2048)
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
      'CN=127.0.0.1', $rsaKey, [Security.Cryptography.HashAlgorithmName]::SHA256,
      [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $names = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $names.AddIpAddress([Net.IPAddress]::Loopback)
    $names.AddDnsName('secure-network.invalid')
    $request.CertificateExtensions.Add($names.Build())
    $now = [DateTimeOffset]::UtcNow
    $certificate = $request.CreateSelfSigned($now.AddHours(-1), $now.AddHours(1))
    [Convert]::ToBase64String($certificate.RawData)
    [Convert]::ToBase64String($certificate.Export('Pfx', 'synthetic'))
    $certificate.Dispose()
    $rsaKey.Dispose()
  `;
  const powershell = path.join(
    process.env.SystemRoot,
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  );
  const [pin, pfx] = execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    }).trim().split(/\s+/);
  return { pin, pfx: Buffer.from(pfx, 'base64') };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function checkWorkerSpeech(access) {
  const events = [];
  const host = new (speech('host').SpeechHost)(__dirname, path.join(__dirname, 'synthetic-only'),
    event => events.push(event), path.join(__dirname, 'network-speech-utility.cjs'), undefined, undefined,
    { fetch: accountFetch, connect: speech('socket').desktopSpeechSocket(net.WebSocket) });
  try {
    const started = await host.call({ op: 'start', server: access,
      options: { sources: ['system'], speechModel: 'server', speechServer: 'fixture' } }, AbortSignal.timeout(10000));
    assert.equal(started.state, 'running');
    const stopped = await host.call({ op: 'stop' });
    assert.equal(stopped.state, 'idle');
    const finals = events.filter(event => event.segment?.final);
    assert.ok(finals.length && finals.every(e => e.segment.text === 'synthetic-transcript'));
    assert.ok(!events.some(event => event.type === 'gap' || event.status?.state === 'error'));
  } finally { await host.close(); }
}

async function checkSpeech(origin, server, disconnect) {
  const { speechNetworkHost } = speech('networkHost');
  const { desktopSpeechSocket } = speech('socket');
  const network = speechNetworkHost({ fetch: accountFetch, connect: desktopSpeechSocket(net.WebSocket) });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, 'Bearer synthetic');
    sockets.handleUpgrade(req, socket, head, peer => {
      assert.equal(peer.protocol, 'binary');
      let recognizing = false, audio = 0;
      peer.on('message', (frame, binary) => {
        if (binary && !recognizing) return peer.send(frame, { binary });
        if (binary) { audio += frame.length; return; }
        recognizing = JSON.parse(frame.toString()).is_speaking;
        if (!recognizing) {
          assert.ok(audio > 0);
          peer.send(JSON.stringify({ mode: 'offline', text: 'synthetic-transcript', is_final: true }));
        }
      });
    });
  });
  const access = { protocol: 'funasr', url: origin.replace(/^http/, 'ws'), token: 'synthetic' };
  const sentence = { ...access, protocol: 'sentence', url: origin };
  const select = async (server, op, cancelled = false) => {
    let key;
    await network.call({ op, server }, async call => {
      assert.equal(call.server.token, '');
      assert.equal(call.server.url, '');
      key = call.server.networkId;
      return { state: 'running', switchCancelled: cancelled };
    });
    return key;
  };
  const port = network.port;
  port.start();
  const request = async message => {
    const reply = once(port, 'message');
    port.postMessage(message);
    return (await reply)[0].data;
  };
  try {
    const key = await select(access, 'start');
    const retired = await select(sentence, 'switch-recognizer', true);
    assert.equal((await request({ id: 1, key: retired, wav: new ArrayBuffer(44) })).failed, true);
    assert.equal((await request({ id: 2, key })).opened, true);
    const bytes = Buffer.from([1, 0, 255, 7]);
    const result = await request({ id: 2, frame: bytes });
    assert.equal(result.binary, true);
    assert.deepEqual(Buffer.from(result.frame), bytes);
    port.postMessage({ id: 2, cancel: true });
    const selected = await select(sentence, 'switch-recognizer');
    assert.equal((await request({ id: 3, key })).failed, true);
    const wav = require('./shared/electron/backend/selfHosted/transcription.js').wav16k(new Float32Array(8000));
    const reply = await request({ id: 4, key: selected, wav: wav.buffer });
    assert.equal(reply.text, 'synthetic-transcript');
    await checkWorkerSpeech(access);
    await checkWorkerSpeech(sentence);
    if (disconnect) {
      const live = await select(access, 'start');
      assert.equal((await request({ id: 5, key: live })).opened, true);
      const reader = (await accountFetch(origin + '/responses')).body.getReader();
      assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: first\n\n');
      const closed = once(port, 'message', { signal: AbortSignal.timeout(3000) });
      const interrupted = assert.rejects(reader.read());
      disconnect();
      const [message] = await closed;
      assert.equal(message.data.id, 5);
      assert.ok(message.data.failed || message.data.code === 1006);
      await interrupted;
      reader.releaseLock();
    }
  } finally {
    network.close();
    port.close();
    sockets.close();
  }
}

async function run() {
  assert.equal(app.getPath('sessionData'), profile);
  const browser = session.defaultSession;
  const origin = 'http://account-network.invalid';
  const secureOrigin = 'https://account-network.invalid';
  const secure = 'https://secure-network.invalid';
  const received = [];
  let finishStream;
  let pendingRequest;
  const pending = new Promise((resolve) => {
    pendingRequest = resolve;
  });
  const server = http.createServer(async (req, res) => {
    if (req.url === '/proxy.pac') {
      res.writeHead(200, { 'Content-Type': 'application/x-ns-proxy-autoconfig' });
      return res.end(`function FindProxyForURL(url, host) {
        return host === "account-network.invalid" ? "PROXY 127.0.0.1:${proxyPort}" : "DIRECT";
      }`);
    }
    const body = [];
    for await (const part of req) body.push(part);
    received.push({ path: req.url, headers: req.headers, body: Buffer.concat(body).toString() });
    if (req.url === '/audio/transcriptions') return res.end('{"text":"synthetic-transcript"}');
    if (req.url === '/wait') return pendingRequest();
    if (req.url === '/responses') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n');
      finishStream = () => res.end('data: last\n\n');
      return;
    }
    if (req.url === '/redirect') res.writeHead(302, { location: origin + '/redirect-target' });
    else
      res.writeHead(200, {
        'cache-control': 'public, max-age=3600',
        'set-cookie': 'fromResponse=synthetic; Path=/',
      });
    res.end(String(received.length));
  });
  const destination = await listen(server);
  const routed = [];
  const proxy = http.createServer((req, res) => {
    const url = new URL(req.url);
    if (url.origin !== origin) {
      res.writeHead(403).end();
      return;
    }
    routed.push(url.pathname);
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: destination,
        method: req.method,
        path: url.pathname,
        headers: req.headers,
      },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  const tunnels = [];
  const connections = new Set();
  proxy.on('connect', (request, socket, head) => {
    tunnels.push(request.url);
    if (request.url === 'account-network.invalid:80' || request.url === 'secure-network.invalid:443') {
      const port = request.url.endsWith(':443') ? tlsServer.address().port : destination;
      connections.add(socket);
      socket.once('close', () => { connections.delete(socket); upstream.destroy(); });
      const upstream = require('node:net').connect(port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      return;
    }
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  const proxyPort = await listen(proxy);
  let tlsRequests = 0;
  const { pin, pfx } = selfSignedPfx();
  const tlsServer = https.createServer(
    { pfx, passphrase: 'synthetic' },
    (req, res) => {
      tlsRequests++;
      server.emit('request', req, res);
    },
  );
  const tlsOrigin = 'https://127.0.0.1:' + (await listen(tlsServer));
  const local = 'http://127.0.0.1:' + destination;
  try {
    browser.webRequest.onBeforeRequest((details, done) =>
      done({ cancel: ![origin, secureOrigin, tlsOrigin, secure, local, 'ws://account-network.invalid', 'wss://secure-network.invalid'].includes(new URL(details.url).origin) }),
    );
    await browser.setProxy({
      mode: 'fixed_servers',
      proxyRules: '127.0.0.1:' + proxyPort,
      proxyBypassRules: '127.0.0.1',
    });
    assert.equal(await browser.resolveProxy(origin), 'PROXY 127.0.0.1:' + proxyPort);
    assert.equal(await browser.resolveProxy(tlsOrigin), 'DIRECT');
    await browser.cookies.set({ url: origin, name: 'browserOnly', value: 'synthetic' });
    const response = await accountFetch(new URL('/identity', origin), {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic' },
      body: 'synthetic-body',
      credentials: 'include',
      cache: 'force-cache',
      referrer: origin + '/private',
      referrerPolicy: 'unsafe-url',
    });
    assert.equal(await response.text(), '1');
    assert.equal(received[0].headers.authorization, 'Bearer synthetic');
    assert.equal(received[0].body, 'synthetic-body');
    assert.equal(received[0].headers.cookie, undefined);
    assert.equal(received[0].headers.referer, undefined);
    assert.deepEqual(
      (await browser.cookies.get({ url: origin })).map((item) => item.name),
      ['browserOnly'],
    );
    for (const value of ['2', '3'])
      assert.equal(await (await accountFetch(origin + '/cache')).text(), value);
    await assert.rejects(
      accountFetch(origin + '/redirect', {
        redirect: 'follow',
        headers: { authorization: 'Bearer synthetic' },
      }),
    );
    const abort = new AbortController();
    const cancelled = accountFetch(origin + '/wait', { signal: abort.signal });
    await pending;
    abort.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    // ChatGPT attachment requests use a JSON Blob. The first event must arrive before EOF.
    const stream = await accountFetch(origin + '/responses', {
      method: 'POST',
      headers: { 'ChatGPT-Account-Id': 'synthetic', accept: 'text/event-stream' },
      body: new Blob(['{"stream":true}'], { type: 'application/json' }),
    });
    assert.equal(received.at(-1).headers['chatgpt-account-id'], 'synthetic');
    assert.equal(received.at(-1).body, '{"stream":true}');
    let events = '';
    for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
      events += chunk;
      if (events === 'data: first\n\n') finishStream();
    }
    assert.equal(events, 'data: first\n\ndata: last\n\n');
    assert.deepEqual(routed, ['/identity', '/cache', '/cache', '/redirect', '/wait', '/responses']);
    assert.deepEqual(
      received.map((item) => item.path),
      routed,
    );
    await assert.rejects(accountFetch(secureOrigin + '/models'), /ERR_TUNNEL_CONNECTION_FAILED/);
    assert.ok(tunnels.includes('account-network.invalid:443'));
    await assert.rejects(accountFetch(tlsOrigin), /ERR_CERT_AUTHORITY_INVALID/);
    assert.equal(tlsRequests, 0);
    await checkSpeech(origin, server);
    assert.ok(tunnels.includes('account-network.invalid:80'));
    assert.equal(routed.at(-1), '/audio/transcriptions');
    const upload = received.at(-1);
    assert.match(upload.headers['content-type'], /multipart\/form-data; boundary=/);
    assert.match(upload.body, /speech\.wav[\s\S]*RIFF/);
    assert.equal(upload.headers.authorization, 'Bearer synthetic');
    assert.equal(upload.headers.cookie, undefined);
    // Trust exactly this run's in-memory certificate on the synthetic host.
    browser.setCertificateVerifyProc(({ hostname, certificate }, done) => {
      done(hostname === 'secure-network.invalid' &&
        new X509Certificate(certificate.data).raw.toString('base64') === pin ? 0 : -3);
    });
    assert.equal((await accountFetch(secure + '/models')).status, 200);
    assert.equal(tlsRequests, 1);
    const previousStreams = received.filter(item => item.path === '/responses').length;
    await checkSpeech(secure, tlsServer, () => {
      // CONNECT upgrades escape HTTP closeAllConnections. Drop the actual live tunnels.
      assert.ok(connections.size >= 2);
      for (const socket of connections) socket.destroy();
    });
    assert.equal(received.filter(item => item.path === '/responses').length, previousStreams + 1);
    assert.ok(tunnels.filter(host => host === 'secure-network.invalid:443').length >= 2);
    browser.setCertificateVerifyProc(null);
    await browser.setProxy({ mode: 'pac_script', pacScript: local + '/proxy.pac' });
    assert.equal(await browser.resolveProxy(origin), 'PROXY 127.0.0.1:' + proxyPort);
    assert.equal(await browser.resolveProxy('https://bypass.invalid'), 'DIRECT');
    assert.equal((await accountFetch(origin + '/pac')).status, 200);
    assert.equal(routed.at(-1), '/pac');
    // A reachable destination must not be retried directly when the selected proxy fails.
    await browser.setProxy({ mode: 'fixed_servers', proxyRules: '127.0.0.1:' + proxyPort, proxyBypassRules: '<-loopback>' });
    assert.equal((await accountFetch(local + '/blocked')).status, 403);
    assert.ok(!received.some(item => item.path === '/blocked'));
    await browser.closeAllConnections();
    proxy.close();
    proxy.closeAllConnections();
    await assert.rejects(accountFetch(local + '/proxy-down'), /ERR_PROXY_CONNECTION_FAILED/);
    assert.ok(!received.some(item => item.path === '/proxy-down'));
    await browser.setProxy({ mode: 'direct' });
    assert.equal((await accountFetch(local + '/direct')).status, 200);
    assert.equal(received.at(-1).path, '/direct');
    console.log(
      'Windows system transport passed: proxy changes and loss, direct, HTTP(S), SSE, WS(S), recognition workers, isolation and cancellation.',
    );
  } finally {
    for (const owned of [server, proxy, tlsServer]) {
      owned.closeAllConnections();
      if (owned.listening) owned.close();
    }
  }
}

app
  .whenReady()
  .then(run)
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
