import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { SpeechServerAccess } from '../../contracts/speech';

export const maximumResponseBytes = 4 * 1024 * 1024;
// Bound each stage independently, including a stalled protocol handshake.
export const maximumQueuedBytes = 1024 * 1024;
export interface SpeechSocket extends EventEmitter {
  readonly readyState: number;
  send(data: Buffer | string): void;
  sendTracked?(data: Buffer | string, accepted: () => void): void;
  cancelPending?(): Promise<void> | undefined;
  close(): void;
  terminate(): void;
}
export type ConnectSpeech = (url: string, headers: Record<string, string>, protocol?: string) => SpeechSocket;

export const nodeSpeechSocket: ConnectSpeech = (url, headers, protocol) =>
  new WebSocket(url, protocol ? [protocol] : [], {
    headers, handshakeTimeout: 10000, followRedirects: false, maxPayload: maximumResponseBytes,
  });

export function connectServer(access: SpeechServerAccess, connect: ConnectSpeech) {
  const { url, token, protocol, model } = access;
  if (protocol === 'volcengine') {
    const id = randomUUID();
    return connect(url, {
      'X-Api-Key': token,
      'X-Api-Resource-Id': model ?? 'volc.seedasr.sauc.duration',
      'X-Api-Request-Id': id,
      'X-Api-Connect-Id': id,
    });
  }
  const scheme = protocol === 'dashscope' ? 'bearer ' : 'Bearer ';
  return connect(url, token ? { authorization: scheme + token } : {}, protocol === 'funasr' ? 'binary' : undefined);
}

/** Keep the protocol layer independent of Electron's EventTarget and handshake errors. */
export function desktopSpeechSocket(Socket: typeof Electron.WebSocket): ConnectSpeech {
  return (url, headers, protocol) => {
    const socket = new Socket(url, { headers, protocols: protocol ? [protocol] : [], useSessionCookies: false });
    const events = new class extends EventEmitter {
      get readyState() { return socket.readyState; }
      send(data: Buffer | string) {
        if (socket.bufferedAmount + Buffer.byteLength(data) > maximumQueuedBytes) throw Error('Speech socket stalled');
        socket.send(data);
      }
      close() { socket.close(); }
      terminate() { socket.close(); }
    }();
    let opened = false;
    const timer = setTimeout(() => socket.close(), 10000);
    socket.onopen = () => {
      clearTimeout(timer);
      opened = true;
      events.emit('open');
    };
    socket.onmessage = ({ data }: { data: string | Buffer }) => {
      if (Buffer.byteLength(data) > maximumResponseBytes) {
        socket.close();
        events.emit('error');
        return;
      }
      events.emit('message', typeof data === 'string' ? Buffer.from(data) : data, typeof data !== 'string');
    };
    // Chromium delivers the handshake status on close, after a generic error event.
    socket.onclose = ({ code, reason }: { code: number; reason: string }) => {
      clearTimeout(timer);
      if (!opened) {
        const statusCode = /HTTP Authentication failed/i.test(reason) ? 401
          : Number(/Unexpected response code: (\d{3})/i.exec(reason)?.[1]);
        if (statusCode) events.emit('unexpected-response', undefined, { statusCode });
        else events.emit('error');
      }
      events.emit('close', code);
    };
    return events;
  };
}
