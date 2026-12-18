import { parentPort } from 'node:worker_threads';
import { SpeechEngine } from './engine';
import { QwenEngine } from './qwen';
import { loadEndpointModel } from './models';
let engine: SpeechEngine | QwenEngine;
let messages = Promise.resolve();
parentPort!.on('message', (m) => {
  // A retired Qwen process may be stuck in an audio request. Closing its input
  // pipe interrupts that request without waiting behind it in the audio queue.
  // Pending sentence uploads must not hold the queue that delivers this close.
  if (m.op === 'close' && engine) {
    const release = engine.close();
    // Abort uploads immediately, but reply to any pending flush before the
    // parent terminates this worker. Qwen must still interrupt blocked input.
    const ready = engine instanceof SpeechEngine ? Promise.all([release, messages]) : release;
    void ready.then(
      () => parentPort!.postMessage({ id: m.id }),
      () => parentPort!.postMessage({ id: m.id, error: '语音识别器释放失败。' }),
    );
    return;
  }
  messages = messages.then(async () => {
    try {
      let value: unknown;
      if (m.op === 'bind-measurement') {
        if (engine instanceof SpeechEngine) engine.bindMeasurement(m.measurementId);
      } else if (m.op === 'init') {
        if (m.speechModel === 'qwen') {
          const loaded = await QwenEngine.load(
            m.directory,
            m.inferenceDevice,
            (event) => parentPort!.postMessage({ event }),
            m.runtimeFile,
            m.legacyModels,
          );
          engine = loaded.engine;
          value = { chunkMs: loaded.chunkMs, alignmentDevice: loaded.alignmentDevice };
        } else {
          const remote = m.speechModel === 'server' || m.speechModel === 'api';
          const vadModel = remote ? await loadEndpointModel(m.legacyModels) : undefined;
          engine = new SpeechEngine(m.directory, (event) => parentPort!.postMessage({ event }),
            remote ? m.server : undefined, vadModel);
          value = {};
        }
      } else if (m.op !== 'close') {
        if (m.op === 'audio') await engine.feed(m.source, m.samples, m.rate, m.timestamp);
        else if (m.op === 'gap') await engine.discontinuity(m.source);
        else if (m.op === 'discard') await engine.discard(m.source);
        else if (m.op === 'flush') await engine.flush(m.reason);
        else throw Error('Unknown recognizer operation');
        value = {
          audioMs: engine.audioMs,
          inferenceMs: engine.inferenceMs,
          progress: {
            system: engine.processedThrough('system'),
            microphone: engine.processedThrough('microphone'),
          },
          idle: { system: engine.canSwitch('system'), microphone: engine.canSwitch('microphone') },
        };
      }
      parentPort!.postMessage({ id: m.id, value });
    } catch (error) {
      parentPort!.postMessage({
        id: m.id,
        error: error instanceof Error ? error.message : '语音识别器失败。',
      });
    }
  });
});
parentPort!.on('close', () => {
  void engine?.close();
});
