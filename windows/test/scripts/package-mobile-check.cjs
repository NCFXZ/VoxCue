const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const http = require('node:http');
const { createRequire } = require('node:module');
const net = require('node:net');
const { networkInterfaces } = require('node:os');
const path = require('node:path');

async function checkMobileAssets(load, archive) {
  const { createMobileAssets } = load('./dist-electron/shared/electron/backend/remoteConnection/assets.js');
  const directory = path.join(archive, 'dist');
  const assets = createMobileAssets(directory);
  const entry = await assets.read('/');
  assert.ok(entry?.body.length);
  const references = [...entry.body.toString('utf8').matchAll(/(?:src|href)="([^"]+)"/g)]
    .map(match => match[1].replace(/^\.\//, ''));
  assert.ok(references.length >= 2);
  const manifest = JSON.parse(await readFile(path.join(directory, '.vite/manifest.json'), 'utf8'));
  const chunks = new Set(['mobile.html']);
  const files = new Set();
  for (const key of chunks) {
    const chunk = manifest[key];
    for (const file of [chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? [])]) files.add(file);
    for (const dependency of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) chunks.add(dependency);
  }
  for (const reference of references) assert.ok(files.has(reference), 'Unlisted mobile reference');
  for (const file of files) {
    assert.match(file, /^assets\//);
    assert.ok((await assets.read('/' + file))?.body.length, 'Missing mobile dependency ' + file);
  }
  for (const file of ['/index.html', '/package.json', '/.vite/manifest.json', '/../resources/app.asar', '/assets/../index.html'])
    assert.equal(await assets.read(file), null);
  return { assets, entry, files };
}

module.exports = { checkMobileAssets };

// Apply the transport restriction before listen(), in this dedicated test process only.
// The packaged service still chooses its interface and validates the real peer and Origin.
async function startSelfOnly(service, host) {
  const value = host.split('.').reduce((total, byte) => total * 256 + Number(byte), 0);
  const address = number => [24, 16, 8, 0].map(shift => (number >>> shift) & 255).join('.');
  const blocked = new net.BlockList();
  blocked.addRange('0.0.0.0', address(value - 1));
  blocked.addRange(address(value + 1), '255.255.255.255');
  const listen = net.Server.prototype.listen;
  let guarded = false;
  net.Server.prototype.listen = function(port, hostname, ready) {
    assert.ok(this instanceof http.Server && !guarded && port === 0 && hostname === host);
    this.blockList = blocked;
    guarded = true;
    return listen.call(this, port, hostname, ready);
  };
  try {
    const state = await service.start();
    assert.ok(guarded && state.status === 'waiting', 'Failed to start the peer-restricted private listener');
    const origin = new URL(state.addresses[0]);
    assert.ok(origin.protocol === 'http:' && origin.hostname === host && Number(origin.port) > 0);
    return origin;
  } finally {
    net.Server.prototype.listen = listen;
  }
}

async function checkSelfLan(load, { assets, entry, files }) {
  const { RemoteConnectionService, selectPrivateIPv4 } = load('./dist-electron/shared/electron/backend/remoteConnection/service.js');
  const { REMOTE_PROTOCOL_VERSION } = load('./dist-electron/shared/electron/contracts/remoteConnection.js');
  const { WebSocket } = load('ws');
  const host = selectPrivateIPv4(networkInterfaces());
  assert.ok(host, 'A private IPv4 interface is required for --self-lan');
  const snapshot = {
    sessionId: 'synthetic-mobile', sessionEpoch: 1, revision: 1, status: 'running', inputMode: 'remote',
    transcripts: [], answers: [], pendingQuestion: '', pendingQuestionRevision: 0,
    inputDraft: { text: '', revision: 0, manual: false }, omitted: { transcripts: 0, answers: 0 },
    generating: false, aiEnabled: false, microphoneMuted: true, microphoneToggling: false,
    micRevision: 0, autoAnswer: false, autoAnswerRevision: 0,
    capabilities: { sendQuestion: false, setMicrophone: false, setAutoAnswer: false, stopAnswer: false },
  };
  const draft = {
    action: 'set-draft', requestId: 'synthetic-draft', sessionId: snapshot.sessionId,
    sessionEpoch: snapshot.sessionEpoch, expectedRevision: 0, text: 'Synthetic mobile draft',
  };
  const commands = [];
  const service = new RemoteConnectionService({
    mobileAssets: assets, onState() {},
    onCommand: async command => {
      commands.push(command);
      return { requestId: command.requestId, ok: true, inputDraftRevision: 1 };
    },
  });
  let socket;
  try {
    const origin = await startSelfOnly(service, host);
    const request = async (pathname, body) => {
      const options = { hostname: host, localAddress: host, port: origin.port, path: pathname,
        agent: false, method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000),
        headers: body ? { Origin: origin.origin, 'Content-Type': 'application/json' } : {} };
      const outgoing = http.request(options);
      const response = once(outgoing, 'response');
      outgoing.end(body && JSON.stringify(body));
      const [incoming] = await response;
      return { status: incoming.statusCode, body: Buffer.concat(await incoming.toArray()) };
    };
    const index = await request('/');
    assert.equal(index.status, 200);
    assert.ok(index.body.equals(entry.body));
    for (const file of files) {
      const resource = await request('/' + file);
      assert.equal(resource.status, 200);
      assert.ok(resource.body.equals((await assets.read('/' + file)).body));
    }
    assert.equal((await request('/index.html')).status, 404);
    const pairing = new URL(service.pairing().url);
    assert.equal(pairing.origin, origin.origin);
    const paired = await request('/pair', {
      token: new URLSearchParams(pairing.hash.slice(1)).get('pair'), name: 'Synthetic phone',
    });
    assert.equal(paired.status, 200);
    const pending = JSON.parse(paired.body);
    assert.equal(pending.protocolVersion, REMOTE_PROTOCOL_VERSION);
    assert.match(pending.code, /^\d{6}$/);
    socket = new WebSocket('ws://' + origin.host + '/connect', {
      origin: origin.origin, localAddress: host, agent: false, handshakeTimeout: 5000,
    });
    const message = async () => {
      const [bytes] = await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
      return JSON.parse(bytes);
    };
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    const waiting = message();
    socket.send(JSON.stringify({ type: 'authenticate', protocolVersion: REMOTE_PROTOCOL_VERSION, pendingId: pending.id }));
    const phone = await waiting;
    assert.equal(phone.type, 'pending');
    assert.equal(phone.code, pending.code);
    assert.ok(phone.id === pending.id);
    assert.equal(service.state().pending.code, pending.code);
    assert.equal(service.state().status, 'waiting');
    service.updateSnapshot(snapshot);
    const approval = message();
    assert.equal(service.approve(pending.id).status, 'connected');
    const granted = await approval;
    assert.equal(granted.type, 'paired');
    assert.deepEqual(granted.snapshot, snapshot);
    const receipt = message();
    socket.send(JSON.stringify({ type: 'command', command: draft }));
    assert.deepEqual(await receipt, { type: 'result', result: { requestId: draft.requestId, ok: true, inputDraftRevision: 1 } });
    assert.deepEqual(commands, [draft]);
  } finally {
    socket?.terminate();
    await service.disconnect();
  }
}

if (require.main === module) {
  (async () => {
    const archive = process.argv[2];
    assert.ok(process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1');
    assert.ok(archive && path.isAbsolute(archive) && path.basename(archive) === 'app.asar');
    assert.ok(require('original-fs').statSync(archive).isFile(), 'A packaged ASAR file is required');
    const load = createRequire(path.join(archive, 'package.json'));
    assert.ok(process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === '--self-lan'));
    const mobile = await checkMobileAssets(load, archive);
    console.log('PASS: ' + mobile.files.size + ' packaged mobile assets readable; desktop files excluded.');
    if (process.argv[3] === '--self-lan') {
      await checkSelfLan(load, mobile);
      console.log('PASS: packaged HTTP assets, matching approval codes and one acknowledged draft on the same private interface.');
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
