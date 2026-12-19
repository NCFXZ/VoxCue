import { expect, it } from 'vitest';
import { runDmgTool } from '../../scripts/dmg-tools.mjs';

it('rejects interrupted tools even when they already printed output and have no exit code', () => {
  const run = (source: string) => runDmgTool(process.execPath, ['-e', source]);
  expect(run("process.stdout.write('complete')")).toBe('complete');
  expect(() => run("process.stdout.write('partial'); process.kill(process.pid, 'SIGTERM')")).toThrow('SIGTERM');
  expect(() => run('process.exit(2)')).toThrow();
});
