const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

// Exercise the production process, controller and relay. Only the capture
// device is synthetic. The helper path cannot invoke an installed device.
const capture = require('./windows/electron/speech/capture.js');
capture.devices = async () => [{ source: 'system', id: 'fixture' }];
capture.WasapiCapture = class {
  constructor(helper, source, device, audio) {
    assert.equal(helper, path.join(__dirname, 'synthetic-only'));
    assert.equal(source, 'system');
    this.audio = audio;
  }
  async start() {
    const { sampleRate, samples } = require('sherpa-onnx-node').readWave(path.join(__dirname, 'speech.wav'), false);
    const start = Number(process.hrtime.bigint()) / 1e6;
    for (let offset = 0; offset < samples.length; offset += 3200) {
      this.audio({ timestamp: start + offset * 1000 / sampleRate,
        rate: sampleRate, samples: samples.slice(offset, offset + 3200), flags: 0 });
      await wait(40);
    }
  }
  async stop() {}
};
process.parentPort.on('message', ({ data }) => {
  if (data.call?.server) {
    assert.equal(data.call.server.token, '');
    assert.equal(data.call.server.url, '');
    assert.ok(data.call.server.networkId);
  }
});
require('./windows/electron/speech/process.js');
