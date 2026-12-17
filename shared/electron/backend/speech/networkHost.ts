import { randomUUID } from 'node:crypto';
import { MessageChannelMain } from 'electron';
import type { SpeechServerAccess, SpeechServiceCall, SpeechStatus } from '../../contracts/speech';
import { transcribeWav } from '../selfHosted/transcription';
import { connectServer, type ConnectSpeech } from './socket';

export interface SpeechNetwork {
  fetch: typeof fetch;
  connect: ConnectSpeech;
}

/** One private channel per utility. Only the main process chooses a destination and supplies credentials. */
export function speechNetworkHost(network: SpeechNetwork) {
  const { port1, port2 } = new MessageChannelMain();
  const servers = new Map<string, SpeechServerAccess>();
  const pending = new Set<string>();
  let active: string | undefined;
  const requests = new Map<number, { close(): void; send?(data: string | Uint8Array): void }>();
  const close = (id: number) => {
    const request = requests.get(id);
    requests.delete(id);
    request?.close();
  };
  port1.on('message', ({ data: { id, key, wav, frame, sequence, cancel } }) => {
    if (cancel) {
      close(id);
      if (sequence !== undefined) port1.postMessage({ id, cancelled: true });
      return;
    }
    const reply = (data: object) => port1.postMessage({ id, ...data });
    const fail = () => {
      close(id);
      reply({ failed: true });
    };
    try {
      if (frame !== undefined) {
        const request = requests.get(id);
        if (!request?.send) return fail();
        request.send(frame);
        if (sequence !== undefined) reply({ accepted: sequence });
        return;
      }
      const server = servers.get(key);
      if (!server || requests.has(id)) return fail();
      if (server.protocol === 'sentence') {
        if (!(wav instanceof ArrayBuffer)) return fail();
        const abort = new AbortController();
        requests.set(id, { close: () => abort.abort() });
        void transcribeWav(server, new Uint8Array(wav), abort.signal, network.fetch).then(
          text => reply({ text }),
          error => {
            if (!abort.signal.aborted) reply({ failed: true, message: error.message, kind: error.speechFailure });
          },
        ).finally(() => requests.delete(id));
        return;
      }
      const socket = connectServer(server, network.connect);
      requests.set(id, {
        close: () => socket.close(),
        send(data) {
          if (socket.readyState !== 1) throw Error('Speech socket closed');
          socket.send(typeof data === 'string' ? data : Buffer.from(data));
        },
      });
      socket.on('open', () => reply({ opened: true }));
      socket.on('message', (data, binary) => reply({ frame: data, binary }));
      socket.on('unexpected-response', (_, response) => reply({ status: response.statusCode }));
      socket.on('error', fail);
      socket.on('close', code => {
        if (requests.delete(id)) reply({ code });
      });
    } catch { fail(); }
  });
  const dispose = () => {
    servers.clear();
    for (const id of requests.keys()) close(id);
  };
  port1.on('close', dispose);
  port1.start();
  return {
    port: port2,
    close() { dispose(); port1.close(); },
    async call(call: SpeechServiceCall, send: (value: SpeechServiceCall) => Promise<SpeechStatus>) {
      if (call.op !== 'start' && call.op !== 'switch-recognizer') return send(call);
      // A staged recognizer can overlap the old one. Retire the old key only on acknowledgement.
      let key: string | undefined;
      if (call.server) {
        const previous = active && servers.get(active);
        const { token, protocol, model, url } = call.server;
        key = previous && previous.token === token && previous.protocol === protocol &&
          previous.model === model && previous.url === url ? active! : randomUUID();
        servers.set(key, call.server);
        pending.add(key);
        const server = { ...call.server, url: '', token: '', networkId: key };
        call = { ...call, server };
      }
      try {
        const result = await send(call);
        if (result.state === 'running' && !result.switchCancelled) active = key;
        return result;
      } finally {
        if (key) pending.delete(key);
        for (const id of servers.keys()) if (id !== active && !pending.has(id)) servers.delete(id);
      }
    },
  };
}
