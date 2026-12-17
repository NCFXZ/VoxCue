import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile, link, unlink, rename, access } from 'node:fs/promises';
import path from 'node:path';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { prepareInstallerCache } from '../../scripts/build-installer-ui.mjs';
import { probe } from './window-probe.mjs';

// Never execute the production binary. Compile the same code with a memory-only
// registry and a disposable local-app-data root. DPAPI sees only synthetic proofs.
const options = { windowsHide: true, timeout: 10000, encoding: 'utf8' };
const output = path.join(testRoot, 'owner.exe');
const harness = path.join(testRoot, 'Owner.cs');
const isolated = path.join(testRoot, 'Isolated.cs');
const history = path.join(testRoot, 'history.txt');
const source = path.join(testRoot, 'setup.exe');
const file = path.join(testRoot, 'voxcue-updater/installer.exe');
const bytes = Buffer.from('synthetic installer');
await prepareInstallerCache(testRoot);
await mkdir(path.dirname(file));
await writeFile(source, bytes);
await writeFile(file, bytes);
const digest = createHash('sha256').update(bytes).digest('hex');
await writeFile(history, '1.3.3 ' + digest + '\n1.3.5 ' + digest);
const code = await readFile(new URL('../../native/InstallerCache.cs', import.meta.url), 'utf8');
assert.doesNotMatch(code, /global::|System\.Environment|Microsoft\.Win32\.Registry/);
await writeFile(isolated, 'using Registry = MemoryRegistry; using RegistryKey = MemoryRegistry; using Environment = TestPaths;\n'
  + code.replace('static int Main(', 'internal static int Main('));
await writeFile(harness, `static class TestPaths {
  internal enum SpecialFolder { LocalApplicationData }
  internal static string Root;
  internal static string GetFolderPath(SpecialFolder folder) { return Root; }
}
sealed class MemoryRegistry : System.IDisposable {
  internal static bool Installed;
  internal static byte[] Receipt;
  internal static readonly MemoryRegistry CurrentUser = new MemoryRegistry();
  internal static MemoryRegistry OpenBaseKey(Microsoft.Win32.RegistryHive hive, Microsoft.Win32.RegistryView view) { return CurrentUser; }
  internal MemoryRegistry OpenSubKey(string key) { return Installed ? this : null; }
  internal MemoryRegistry OpenSubKey(string key, bool writable) { return this; }
  internal MemoryRegistry CreateSubKey(string key) { return this; }
  internal object GetValue(string name) { return Receipt; }
  internal void SetValue(string name, byte[] data) { Receipt = data; }
  internal void DeleteValue(string name) { Receipt = null; }
  public void Dispose() {}
}
class Owner {
  static void Main(string[] args) {
    TestPaths.Root = args[0];
    if (args[1] == "isolated") {
      var file = System.IO.Path.Combine(args[0], "voxcue-updater", "installer.exe");
      MemoryRegistry.Installed = true;
      if (InstallerCache.Main(new[] { "record", args[2] }) != 0 || MemoryRegistry.Receipt == null) return;
      var good = MemoryRegistry.Receipt;
      if (InstallerCache.Main(new[] { "store", "1.5.5" }) != 0 || !System.IO.File.Exists(file)) return;
      MemoryRegistry.Installed = false;
      MemoryRegistry.Receipt = new byte[] { 1, 2, 3 };
      if (InstallerCache.Main(new[] { "remove" }) == 0 || !System.IO.File.Exists(file)) return;
      MemoryRegistry.Receipt = good;
      var command = args[3] == "-" ? new[] { "remove" } : new[] { "store", args[3] };
      if (args[4] == "busy-pending") {
        var pending = System.IO.Path.Combine(args[0], "voxcue-updater", "pending");
        var first = System.IO.Path.Combine(pending, "VoxCue-Setup-1.3.3-x64.exe");
        var second = System.IO.Path.Combine(pending, "VoxCue-Setup-1.3.5-x64.exe");
        using (var locked = System.IO.File.OpenRead(first)) {
          if (InstallerCache.Main(command) == 0 || !System.IO.File.Exists(first)) return;
          if (System.IO.File.Exists(second) || System.IO.File.Exists(file) || MemoryRegistry.Receipt != null) {
            System.Console.Write("blocked");
            return;
          }
        }
        if (InstallerCache.Main(command) != 0 || System.IO.File.Exists(first)) return;
        System.Console.Write("retried");
        return;
      }
      if (InstallerCache.Main(command) != 0 ||
          System.IO.File.Exists(file) || MemoryRegistry.Receipt != null) return;
      System.Console.Write("verified");
      return;
    }
    int calls = 0;
    if (args[4] == "busy") {
      using (var locked = System.IO.File.OpenRead(System.IO.Path.Combine(args[0], "voxcue-updater", "installer.exe"))) {
        try { InstallerCache.Check(args[0], null, null, null, () => true); }
        catch (System.IO.IOException) { System.Console.Write("retry"); }
      }
      return;
    }
    try { System.Console.Write(InstallerCache.Check(args[0], args[1] == "-" ? null : args[1],
      args[2] == "-" ? null : args[2], args[3] == "-" ? null : new System.Version(args[3]),
      () => ++calls <= int.Parse(args[4]))); } catch (System.IO.IOException) {}
  }
}`);
execFileSync(path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), [
  '/nologo', '/main:Owner', '/target:exe', '/r:System.Security.dll', '/out:' + output,
  '/resource:' + history + ',installer-history.txt', harness, isolated,
], options);
function check(original = '-', receipt = '-', version = '-', attempts = '2') {
  assert.equal(probe('desktop').interactive, true, 'The unlocked owner console is required');
  return execFileSync(output, [testRoot, original, receipt, version, attempts], options);
}
const proof = check(source);
assert.ok(proof.endsWith(createHash('sha256').update(bytes).digest('hex')));
assert.equal(check('-', proof, '-', '0'), '');
assert.equal(check('-', proof, '-', '1'), '');
await link(file, file + '.other');
assert.equal(check('-', proof), '');
await unlink(file + '.other');
await rename(file, file + '.original');
await writeFile(file, bytes);
assert.equal(check('-', proof), '');
assert.equal(check('-', '-', '1.3.3'), '');
assert.equal(check('-', '-', '1.5.5', '0'), '');
assert.equal(check('-', '-', '1.5.5', '1'), '');
assert.deepEqual(await readFile(file), bytes);
assert.ok(check('-', '-', '1.5.5'));
await assert.rejects(access(file), { code: 'ENOENT' });
await rename(file + '.original', file);
await writeFile(file, 'unrecognized data');
assert.equal(check('-', proof), '');
assert.equal(check('-', '-', '1.5.5'), '');
await writeFile(file, bytes);
assert.equal(check('-', proof), proof);
await assert.rejects(access(file), { code: 'ENOENT' });
await writeFile(file, bytes);
assert.equal(check('-', '-', '-', 'busy'), 'retry');
assert.equal(check('-', '-', '-', '1'), '');
assert.ok(check(), 'after uninstall a pinned historical baseline may predate the receipt');
await assert.rejects(access(file), { code: 'ENOENT' });
const pending = path.join(path.dirname(file), 'pending');
await mkdir(pending);
const legacy = path.join(pending, 'VoxCue-Setup-1.3.3-x64.exe');
await writeFile(legacy, bytes);
await writeFile(legacy + '.backup', bytes);
check('-', '-', '1.3.3');
check('-', '-', '1.5.5', '0');
assert.deepEqual(await readFile(legacy), bytes);
await link(legacy, legacy + '.other');
check('-', '-', '1.5.5');
await unlink(legacy + '.other');
assert.deepEqual(await readFile(legacy), bytes);
await writeFile(legacy, 'other data');
check('-', '-', '1.5.5');
assert.equal(await readFile(legacy, 'utf8'), 'other data');
await writeFile(legacy, bytes);
check('-', '-', '1.5.5');
await assert.rejects(access(legacy), { code: 'ENOENT' });
assert.deepEqual(await readFile(legacy + '.backup'), bytes);
for (const version of ['-', '1.5.5']) {
  await writeFile(file, bytes);
  assert.equal(check('isolated', source, version), 'verified');
  await writeFile(file, bytes);
  await writeFile(legacy, bytes);
  await writeFile(path.join(pending, 'VoxCue-Setup-1.3.5-x64.exe'), bytes);
  assert.equal(check('isolated', source, version, 'busy-pending'), 'retried');
}
await writeFile(file, bytes);
await writeFile(legacy, bytes);
await link(legacy, legacy + '.other');
check('-', '-', '1.5.5');
await assert.rejects(access(file), { code: 'ENOENT' });
assert.deepEqual(await readFile(legacy), bytes);
console.log('Verified synthetic NSIS ownership, protected active and unknown files, and Store migration.');
