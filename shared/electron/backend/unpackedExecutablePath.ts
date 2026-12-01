import path from 'node:path';

// Subprocesses need the physical ASAR path. Win32 process creation also needs
// the extended-length form when that path (including its terminator) exceeds MAX_PATH.
export function unpackedExecutablePath(file: string) {
  const physical = file.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  return process.platform === 'win32' && physical.length >= 260
    ? path.toNamespacedPath(physical)
    : physical;
}
