const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { X509Certificate } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { connect } = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocketServer } = require('ws');

const helper = path.join(__dirname, 'synthetic-only');
const wave = path.join(__dirname, 'speech.wav');
const profile = path.join(__dirname, 'profile');
const speech = name => require('./shared/electron/backend/speech/' + name + '.js');

// This entry is copied into an owned run. Only replace the device boundary in the utility.
function runUtility() {
  const capture = require('./macos/electron/speech/capture.js');
  capture.devices = async () => [{ source: 'system', id: 'fixture' }];
  capture.CoreAudioCapture = class {
    constructor(file, source, device, feed) {
      assert.equal(file, helper);
      assert.equal(source, 'system');
      this.feed = feed;
    }
    async start() {
      const { samples, sampleRate } = require('sherpa-onnx-node').readWave(wave, false);
      const start = require('./VoxCue.AudioClock.node')();
      for (let i = 0; i < samples.length; i += 3200) {
        this.feed({ samples: samples.slice(i, i + 3200), rate: sampleRate, flags: 0,
          timestamp: start + i * 1000 / sampleRate });
        await delay(50);
      }
    }
    async stop() {}
  };
  process.parentPort.on('message', ({ data, ports }) => {
    if (data.init) assert.equal(ports.length, 1);
    if (data.call?.server) {
      const { token, url, networkId } = data.call.server;
      assert.ok(!token && !url && networkId);
    }
  });
  require('./macos/electron/speech/process.js');
}

async function recognize(protocol, url, network) {
  const events = [];
  const host = new (speech('host').SpeechHost)(__dirname, helper, event => events.push(event),
    __filename, undefined, undefined, network);
  try {
    const status = await host.call({
      op: 'start', server: { protocol, url, token: 'synthetic' },
      options: { sources: ['system'], speechModel: 'server', speechServer: 'fixture' },
    }, AbortSignal.timeout(10000));
    assert.equal(status.state, 'running');
    assert.equal((await host.call({ op: 'stop' })).state, 'idle');
    assert.ok(!events.some(e => e.type === 'gap' || e.status?.state === 'error'));
    const finals = events.filter(e => e.segment?.final);
    assert.ok(finals.length && finals.every(e => e.segment.text === 'synthetic transcript'));
  } finally {
    await host.close();
  }
}

async function checkSwitch(network) {
  const relay = speech('networkHost').speechNetworkHost(network);
  const { port } = relay;
  const select = async (op, protocol, url, switchCancelled = false) => {
    let key;
    await relay.call({ op, server: { protocol, url, token: 'synthetic' } }, async ({ server }) => {
      assert.ok(!server.url && !server.token && server.networkId);
      key = server.networkId;
      return { state: 'running', switchCancelled };
    });
    return key;
  };
  const send = async data => {
    const reply = once(port, 'message', { signal: AbortSignal.timeout(3000) });
    port.postMessage(data);
    return (await reply)[0].data;
  };
  port.start();
  try {
    const active = await select('start', 'funasr', 'ws://account.invalid');
    const aborted = await select('switch-recognizer', 'sentence', 'http://account.invalid', true);
    assert.ok((await send({ id: 1, key: aborted, wav: new ArrayBuffer(44) })).failed);
    assert.ok((await send({ id: 2, key: active })).opened);
    assert.ok((await send({ id: 2, cancel: true, sequence: 0 })).cancelled);
    await select('switch-recognizer', 'sentence', 'http://account.invalid');
    assert.ok((await send({ id: 3, key: active })).failed);
  } finally {
    port.close();
    relay.close();
  }
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function checkTransport({ session, net }) {
  const { accountFetch } = require('./macos/electron/accountNetwork.js');
  const network = { fetch: accountFetch, connect: speech('socket').desktopSpeechSocket(net.WebSocket) };
  const browser = session.defaultSession;
  const origin = 'http://account.invalid';
  const secure = 'https://secure.invalid';
  const routed = [], received = [], tunnels = [];
  const sockets = new Set();
  const waiting = Promise.withResolvers();
  let finish;
  const handle = async (request, response) => {
    const { url, headers } = request;
    if (url === '/proxy.pac') {
      response.setHeader('content-type', 'application/x-ns-proxy-autoconfig');
      return response.end('function FindProxyForURL(url, host) { return host === "account.invalid" ? "' +
        route + '" : "DIRECT"; }');
    }
    assert.ok(!headers.cookie && !headers.referer);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    received.push(url);
    if (url === '/identity') {
      assert.ok(headers.authorization === 'Bearer synthetic');
      assert.equal(body.toString(), 'synthetic body');
    }
    if (url === '/audio/transcriptions') {
      assert.ok(headers.authorization === 'Bearer synthetic');
      assert.match(headers['content-type'], /^multipart\/form-data; boundary=/);
      assert.ok(body.includes('speech.wav') && body.includes('RIFF'));
      return response.end('{"text":"synthetic transcript"}');
    }
    if (url === '/redirect') return response.writeHead(302, { location: origin + '/unexpected' }).end();
    if (url === '/wait') return waiting.resolve();
    if (url === '/stream') {
      assert.equal(headers['chatgpt-account-id'], 'synthetic');
      assert.equal(body.toString(), '{"stream":true}');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: first\n\n');
      finish = () => response.end('data: last\n\n');
      return;
    }
    response.writeHead(200, {
      'cache-control': 'public, max-age=3600', 'set-cookie': 'responseOnly=synthetic; Path=/',
    }).end(String(received.length));
  };
  const server = http.createServer(handle);
  const local = 'http://127.0.0.1:' + await listen(server);
  // This one-day certificate is scoped to this run. Never change system trust.
  writeFileSync(path.join(__dirname, 'test.cnf'), [
    '[req]', 'distinguished_name=dn', '[dn]', '[server]', 'extendedKeyUsage=serverAuth',
    'subjectAltName=IP:127.0.0.1,DNS:secure.invalid',
  ].join('\n'));
  const cert = execFileSync('/usr/bin/openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'test.key',
    '-subj', '/CN=secure.invalid', '-days', '1', '-config', 'test.cnf', '-extensions', 'server',
  ], { cwd: __dirname, stdio: 'pipe' });
  const pin = new X509Certificate(cert).fingerprint256;
  const tls = https.createServer({ cert, key: readFileSync(path.join(__dirname, 'test.key')) }, handle);
  const localTls = 'https://127.0.0.1:' + await listen(tls);
  const peers = new WebSocketServer({ noServer: true });
  for (const endpoint of [server, tls]) {
    endpoint.on('upgrade', (request, socket, head) => {
      assert.ok(!request.headers.cookie && request.headers.authorization === 'Bearer synthetic');
      peers.handleUpgrade(request, socket, head, peer => {
        assert.equal(peer.protocol, 'binary');
        let bytes = 0;
        peer.on('message', (frame, binary) => {
          if (binary) { bytes += frame.length; return; }
          if (JSON.parse(frame.toString()).is_speaking !== false) return;
          assert.ok(bytes > 0);
          peer.send(JSON.stringify({ mode: 'offline', text: 'synthetic transcript', is_final: true }));
        });
      });
    });
  }
  const proxy = http.createServer((req, res) => {
    const url = new URL(req.url);
    if (url.origin !== origin) return res.writeHead(403).end();
    routed.push(url.pathname);
    const upstream = http.request(local + url.pathname, { method: req.method, headers: req.headers }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  proxy.on('connect', (req, socket, head) => {
    tunnels.push(req.url);
    const target = req.url === 'secure.invalid:443' ? tls : req.url === 'account.invalid:80' ? server : null;
    if (!target) return socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    sockets.add(socket);
    const upstream = connect(target.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    socket.once('close', () => { sockets.delete(socket); upstream.destroy(); });
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  const proxyRules = '127.0.0.1:' + await listen(proxy);
  const route = 'PROXY ' + proxyRules;
  const allowed = new Set([local, localTls, origin, secure, 'https://account.invalid',
    'ws://account.invalid', 'wss://secure.invalid']);
  browser.webRequest.onBeforeRequest((details, done) => done({ cancel: !allowed.has(new URL(details.url).origin) }));
  try {
    await browser.setProxy({ mode: 'fixed_servers', proxyRules, proxyBypassRules: '127.0.0.1' });
    assert.equal(await browser.resolveProxy(origin), route);
    assert.equal(await browser.resolveProxy(localTls), 'DIRECT');
    await browser.cookies.set({ url: origin, name: 'browserOnly', value: 'synthetic' });
    const identity = await accountFetch(new URL('/identity', origin), {
      method: 'POST', headers: { authorization: 'Bearer synthetic' }, body: 'synthetic body',
      credentials: 'include', cache: 'force-cache', referrer: origin + '/private', referrerPolicy: 'unsafe-url',
    });
    assert.equal(await identity.text(), '1');
    for (const count of ['2', '3']) assert.equal(await (await accountFetch(origin + '/cache')).text(), count);
    assert.deepEqual((await browser.cookies.get({ url: origin })).map(c => c.name), ['browserOnly']);
    await assert.rejects(accountFetch(origin + '/redirect', {
      redirect: 'follow', headers: { authorization: 'Bearer synthetic' },
    }));
    const abort = new AbortController();
    const cancelled = accountFetch(origin + '/wait', { signal: abort.signal });
    await waiting.promise;
    abort.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    const stream = async url => {
      const response = await accountFetch(url + '/stream', {
        method: 'POST', headers: { 'ChatGPT-Account-Id': 'synthetic', accept: 'text/event-stream' },
        body: new Blob(['{"stream":true}'], { type: 'application/json' }),
      });
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let first = '';
      while (!first.includes('\n\n')) {
        const chunk = await reader.read();
        assert.ok(!chunk.done);
        first += chunk.value;
      }
      assert.equal(first, 'data: first\n\n');
      return reader;
    };
    const reader = await stream(origin);
    finish();
    let last = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) last += chunk.value;
    assert.equal(last, 'data: last\n\n');
    assert.deepEqual(routed, ['/identity', '/cache', '/cache', '/redirect', '/wait', '/stream']);
    assert.deepEqual(received, routed);
    await assert.rejects(accountFetch('https://account.invalid/models'), /ERR_TUNNEL_CONNECTION_FAILED/);
    assert.ok(tunnels.includes('account.invalid:443'));
    await assert.rejects(accountFetch(localTls + '/invalid'), /ERR_CERT_AUTHORITY_INVALID/);
    assert.ok(!received.includes('/invalid'));
    await recognize('sentence', origin, network);
    assert.equal(routed.at(-1), '/audio/transcriptions');
    await recognize('funasr', 'ws://account.invalid', network);
    assert.ok(tunnels.includes('account.invalid:80'));
    await checkSwitch(network);
    browser.setCertificateVerifyProc(({ hostname, certificate }, done) =>
      done(hostname === 'secure.invalid' && new X509Certificate(certificate.data).fingerprint256 === pin ? 0 : -3));
    await recognize('funasr', 'wss://secure.invalid', network);
    const interrupted = await stream(secure);
    const failed = assert.rejects(interrupted.read());
    for (const socket of sockets) socket.destroy();
    await failed;
    assert.ok(tunnels.filter(host => host === 'secure.invalid:443').length >= 2);
    assert.equal(received.filter(p => p === '/stream').length, 2);
    await browser.setProxy({ mode: 'pac_script', pacScript: local + '/proxy.pac' });
    assert.equal(await browser.resolveProxy(origin), route);
    assert.equal(await browser.resolveProxy('https://bypass.invalid'), 'DIRECT');
    assert.ok((await accountFetch(origin + '/pac')).ok);
    assert.equal(routed.at(-1), '/pac');
    await browser.setProxy({ mode: 'fixed_servers', proxyRules, proxyBypassRules: '<-loopback>' });
    assert.equal((await accountFetch(local + '/blocked')).status, 403);
    await browser.closeAllConnections();
    proxy.close();
    proxy.closeAllConnections();
    await assert.rejects(accountFetch(local + '/proxy-down'), /ERR_PROXY_CONNECTION_FAILED/);
    assert.ok(!received.some(p => p === '/blocked' || p === '/proxy-down'));
    await browser.setProxy({ mode: 'direct' });
    assert.ok((await accountFetch(local + '/direct')).ok);
    assert.equal(received.at(-1), '/direct');
  } finally {
    browser.setCertificateVerifyProc(null);
    for (const socket of sockets) socket.destroy();
    for (const peer of peers.clients) peer.terminate();
    peers.close();
    for (const owned of [server, tls, proxy]) {
      owned.closeAllConnections();
      if (owned.listening) owned.close();
    }
  }
}

assert.equal(process.platform, 'darwin');
assert.equal(require('./.voxcue-test-owner.json').kind, 'voxcue-test-run-');
if (process.parentPort) runUtility();
else {
  const electron = require('electron');
  const { app } = electron;
  assert.ok(!app.isPackaged);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.whenReady().then(() => checkTransport(electron)).then(() => {
    console.log('PASS: Mac HTTP(S), SSE, PAC, proxy loss, isolated credentials and WS(S)/sentence workers.');
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}
