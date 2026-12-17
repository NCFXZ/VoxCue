// Runs in both the main process and the speech recognizer thread: keep it free of
// Electron and chat dependencies.
import { boundedText } from '../boundedJson';
import type { RemoteSpeechFailure } from '../../contracts/speech';

export function speechTransportError(message: string, kind: RemoteSpeechFailure) {
  return Object.assign(Error(message), { speechFailure: kind });
}
export const speechHttpFailure = (status?: number): RemoteSpeechFailure =>
  status === 401 || status === 403 ? 'auth' : status === 429 ? 'rate_limit' : status ? 'provider' : 'network';

export interface TranscriptionServer {
  url: string;
  /** Empty when the server needs no token. */
  token: string;
  model?: string;
}

export function serverFailureMessage(status?: number) {
  return status === 401 || status === 403
    ? '自建服务器未接受访问令牌，请检查令牌。'
    : status === 404
      ? '自建服务器上找不到该接口或模型，请检查服务地址和模型名称。'
      : status === 429
        ? '自建服务器繁忙，请稍后重试。'
        : status === 400 || status === 422
          ? '自建服务器未接受请求，请检查模型和输入。'
          : '自建服务器暂时不可用，请检查服务是否运行。';
}

/** 16 kHz mono PCM16 WAV from normalized float samples. */
export function wav16k(samples: Float32Array) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) =>
    [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) =>
    view.setInt16(44 + index * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true));
  return bytes;
}

/** OpenAI-compatible `POST /audio/transcriptions` for one finished sentence. */
export async function transcribeSentence(
  server: TranscriptionServer,
  samples: Float32Array,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
) {
  return transcribeWav(server, wav16k(samples), signal, fetcher);
}

export async function transcribeWav(
  server: TranscriptionServer, wav: Uint8Array<ArrayBuffer>, signal: AbortSignal, fetcher: typeof fetch,
) {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', server.model ?? 'whisper-1');
  form.append('response_format', 'json');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  let response: Response;
  try {
    response = await fetcher(server.url + '/audio/transcriptions', {
      method: 'POST',
      body: form,
      cache: 'no-store',
      redirect: 'error',
      headers: server.token ? { authorization: 'Bearer ' + server.token } : {},
      signal: deadline,
    });
  } catch {
    signal.throwIfAborted();
    throw speechTransportError('无法连接到自建语音服务器，请检查服务是否运行。', deadline.aborted ? 'timeout' : 'network');
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw speechTransportError(serverFailureMessage(response.status), speechHttpFailure(response.status));
  }
  let text: string;
  try {
    text = await boundedText(response, 64 * 1024, deadline);
  } catch (error) {
    signal.throwIfAborted();
    throw speechTransportError(error instanceof Error && error.message === 'Oversized response'
      ? '自建语音服务器返回的数据过大。'
      : '无法读取自建语音服务器的响应，请稍后重试。', deadline.aborted ? 'timeout' : 'response');
  }
  try {
    const value = JSON.parse(text);
    if (typeof value?.text === 'string') return value.text.trim();
  } catch {
    // Some servers answer with plain text despite the requested JSON format.
    if (!text.trimStart().startsWith('{')) return text.trim();
  }
  throw speechTransportError('自建语音服务器返回的数据格式无效。', 'response');
}
