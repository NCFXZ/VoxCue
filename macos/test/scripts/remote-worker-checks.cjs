const assert = require('node:assert/strict');
const { once } = require('node:events');
const { existsSync } = require('node:fs');
const http = require('node:http');
const { createRequire } = require('node:module');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// Exercise the installed recognizer, VAD and transports using verified public
// speech and an owned loopback peer. No ASR component or capture device is used.
async function checkRemoteWorkers(runtime, vad, wave, missingModels) {
  assert.ok(!existsSync(missingModels));
  const load = createRequire(path.join(runtime, 'package.json'));
  for (const name of ['sherpa-onnx-node', 'ws'])
    assert.ok(load.resolve(name).startsWith(path.join(runtime, 'node_modules') + path.sep));
  const { Recognizer } = load('./dist-electron/shared/electron/backend/speech/recognizer.js');
  const { samples, sampleRate } = load('sherpa-onnx-node').readWave(wave, false);
  assert.equal(sampleRate, 16000);
  const { WebSocketServer } = load('ws');
  let outcome, received;
  const sockets = new Set();
  const httpServer = http.createServer((request, response) => {
    assert.equal(request.url, '/audio/transcriptions');
    assert.equal(request.method, 'POST');
    const body = [];
    request.on('data', chunk => body.push(chunk));
    request.on('end', () => {
      assert.ok(Buffer.concat(body).includes(Buffer.from('WAVEfmt ')));
      received.resolve();
      if (outcome === 'cancel') return;
      response.writeHead(outcome === 'error' ? 403 : 200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ text: 'synthetic sentence' }));
    });
  });
  httpServer.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const ws = new WebSocketServer({ server: httpServer });
  ws.on('connection', socket => {
    assert.equal(socket.protocol, 'binary');
    let bytes = 0;
    socket.on('message', (data, binary) => {
      if (binary) { bytes += data.length; return; }
      if (JSON.parse(data.toString()).is_speaking !== false) return;
      assert.ok(bytes > 0);
      received.resolve();
      if (outcome === 'error') socket.close(1011);
      if (outcome === 'success')
        socket.send(JSON.stringify({ mode: '2pass-offline', is_final: true, text: 'synthetic sentence' }));
    });
  });
  const start = (server, speechModel, models, emit) => Recognizer.load({
    directory: missingModels, legacyModels: models, speechModel, server,
  }, emit, new AbortController().signal);
  try {
    httpServer.listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    for (const protocol of ['sentence', 'funasr']) {
      const server = { protocol, token: '', name: 'Synthetic service',
        url: (protocol === 'sentence' ? 'http' : 'ws') + '://127.0.0.1:' + httpServer.address().port };
      for (outcome of ['success', 'error', 'cancel']) {
        received = Promise.withResolvers();
        const events = [];
        const recognizer = await start(server, 'server', [vad], event => events.push(event));
        let flush;
        try {
          for (let i = 0; i < samples.length; i += 4096)
            await recognizer.feed('system', samples.subarray(i, i + 4096), sampleRate, i / 16);
          flush = recognizer.flush('stop');
          // Handle a premature Worker exit even while awaiting transport input.
          await Promise.race([received.promise, flush.then(() => {
            assert.ok(events.some(e => e.type === 'speech-start'), 'Expected speech in the public fixture');
            throw Error('Remote worker finished before the peer received audio');
          }), delay(10000, undefined, { ref: false }).then(() => { throw Error('No remote audio'); })]);
          if (outcome === 'cancel') await recognizer.close();
          await flush;
          const finals = events.filter(e => e.type === 'segment' && e.segment.final);
          assert.equal(events.some(e => e.type === 'gap'), outcome === 'error');
          if (outcome === 'success') {
            assert.ok(finals.length && finals.every(e => e.segment.text === 'synthetic sentence'));
          } else assert.equal(finals.length, 0);
        } finally {
          await recognizer.close();
          await flush?.catch(() => {});
        }
        assert.equal(recognizer.worker.threadId, -1);
        const deadline = Date.now() + 4000;
        while (sockets.size && Date.now() < deadline) await delay(20);
        assert.equal(sockets.size, 0, 'Closing the recognizer must release its HTTP/WS connections');
      }
    }
    const api = { protocol: 'openai', name: 'Synthetic API', token: '', model: 'gpt-live-transcribe' };
    const recognizer = await start(api, 'api', [vad], () => {});
    await recognizer.close();
    await assert.rejects(start(api, 'api', [], () => {}), /缺少语音断句模型/);
    await assert.rejects(start(api, 'api', [wave], () => {}), /语音断句模型校验失败/);
  } finally {
    for (const socket of sockets) socket.destroy();
    ws.close();
    await new Promise(resolve => httpServer.close(resolve));
  }
}

module.exports = checkRemoteWorkers;
if (require.main === module) checkRemoteWorkers(...process.argv.slice(2)).then(() => {
  console.log('PASS: remote recognizers transcribed public audio with only Silero, surfaced peer failures and closed their workers and loopback connections.');
}).catch(error => { console.error(error); process.exitCode = 1; });
