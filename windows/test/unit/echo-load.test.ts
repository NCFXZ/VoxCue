import { expect, it, vi } from 'vitest';
import { createAudioPreprocessor } from '../../electron/speech/echoCancellation';

const load = vi.hoisted(() => vi.fn());
vi.mock('@ennuicastr/webrtcaec3.js', () => ({ default: load }));

it('retries a failed WASM load once for concurrent recognizers', async () => {
  const wasm = await vi.importActual<typeof import('@ennuicastr/webrtcaec3.js')>('@ennuicastr/webrtcaec3.js');
  load.mockRejectedValueOnce(Error('temporary failure')).mockImplementation(wasm.default);
  const open = () => createAudioPreprocessor(vi.fn(), vi.fn());
  await expect(open()).rejects.toThrow('temporary failure');
  const processors = await Promise.all([open(), open()]);
  expect(load).toHaveBeenCalledTimes(2);
  for (const processor of processors) processor.close();
});
