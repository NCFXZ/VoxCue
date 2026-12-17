import { abortable } from './cancellable';

// Chromium also reports interruptions after the response headers have arrived.
export function isFetchTransportError(error: unknown) {
  return error instanceof TypeError || (error instanceof Error &&
    (/^(?:net::ERR_|(?:socket|connection) (?:closed|reset)\b)/i.test(error.message) ||
      /^(?:ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET)$/.test((error as NodeJS.ErrnoException).code ?? '')));
}

/** Bound response allocation even when Content-Length is missing or dishonest. */
export async function boundedText(
  response: Response,
  maximum = 16384,
  signal?: AbortSignal,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw Error('Missing response');
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const read = reader.read();
      const part = await (signal ? abortable(read, signal) : read);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maximum) throw Error('Oversized response');
      parts.push(part.value);
    }
    return Buffer.concat(parts).toString('utf8');
  } finally {
    // A broken transport's cleanup must not hold a bounded response open.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function boundedJson(response: Response, maximum = 16384, signal?: AbortSignal): Promise<unknown> {
  return JSON.parse(await boundedText(response, maximum, signal)) as unknown;
}
