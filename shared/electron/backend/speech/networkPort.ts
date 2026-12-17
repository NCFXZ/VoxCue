import { EventEmitter } from 'node:events';
import { MessageChannel, parentPort, type MessagePort } from 'node:worker_threads';
import { speechTransportError, wav16k } from '../selfHosted/transcription';
import { maximumQueuedBytes, type SpeechSocket } from './socket';

// Node worker ports cannot be transferred to Electron. Multiplex them only at the utility boundary.
export function speechRelay(control: Electron.MessagePortMain) {
  const ports = new Map<number, MessagePort>();
  let sequence = 0;
  control.on('message', ({ data }) => ports.get(data.id)?.postMessage(data));
  control.on('close', () => {
    for (const port of ports.values()) port.close();
  });
  control.start();
  return (port: MessagePort) => {
    const id = ++sequence;
    ports.set(id, port);
    port.on('message', message => control.postMessage({ ...message, id }));
    port.on('close', () => {
      ports.delete(id);
      control.postMessage({ id, cancel: true });
    });
  };
}

function channel() {
  const { port1, port2 } = new MessageChannel();
  parentPort!.postMessage({ speechPort: port2 }, [port2]);
  return port1;
}

/** Only wire frames cross this channel. Audio conversion, protocol state and usage stay in the recognizer. */
export function workerSpeechSocket(key: string): SpeechSocket {
  const port = channel();
  const pending = new Map<number, () => void>();
  let cancelled: (() => void) | undefined;
  let sequence = 0, queued = 0;
  const socket = new class extends EventEmitter {
    readyState = 0;
    send(frame: string | Buffer) { this.sendTracked(frame); }
    sendTracked(frame: string | Buffer, accepted?: () => void) {
      if (this.readyState !== 1) return;
      const size = Buffer.byteLength(frame);
      if (queued + size > maximumQueuedBytes || pending.size >= 512) {
        this.close();
        this.emit('error');
        return;
      }
      queued += size;
      pending.set(++sequence, () => { queued -= size; accepted?.(); });
      port.postMessage({ frame, sequence });
    }
    cancelPending() {
      if (!pending.size || this.readyState !== 1) return;
      this.readyState = 2;
      // A FIFO cancellation barrier keeps acknowledgements already sent by
      // the owner. A stalled or retired utility cannot hold shutdown open.
      return new Promise<void>(resolve => {
        const timer = setTimeout(() => this.close(), 500);
        cancelled = () => { clearTimeout(timer); resolve(); };
        port.postMessage({ cancel: true, sequence });
      });
    }
    close() { this.readyState = 3; pending.clear(); port.close(); cancelled?.(); }
    terminate() { this.close(); }
  }();
  port.on('message', data => {
    if (socket.readyState === 3) return;
    if (data.accepted !== undefined) {
      const accepted = pending.get(data.accepted);
      pending.delete(data.accepted);
      accepted?.();
    } else if (cancelled) {
      if (data.cancelled || data.failed || data.code !== undefined) socket.close();
    } else if (data.opened) {
      socket.readyState = 1;
      socket.emit('open');
    } else if (data.frame !== undefined) socket.emit('message', Buffer.from(data.frame), data.binary);
    else if (data.status) socket.emit('unexpected-response', undefined, { statusCode: data.status });
    else if (data.failed) socket.emit('error');
    else socket.emit('close', data.code);
  });
  port.on('close', () => {
    if (cancelled) socket.close();
    else if (socket.readyState !== 3) socket.emit('error');
  });
  port.postMessage({ key });
  return socket;
}

export function workerSentence(key: string, samples: Float32Array, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const port = channel();
    const abort = () => port.close();
    signal.addEventListener('abort', abort, { once: true });
    port.once('close', () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason ?? speechTransportError('无法连接到自建语音服务器，请检查服务是否运行。', 'network'));
    });
    port.once('message', data => {
      if (data.failed) reject(speechTransportError(data.message ?? '语音服务识别失败。', data.kind ?? 'network'));
      else resolve(data.text);
      port.close();
    });
    const wav = wav16k(samples);
    port.postMessage({ key, wav: wav.buffer }, [wav.buffer]);
  });
}
