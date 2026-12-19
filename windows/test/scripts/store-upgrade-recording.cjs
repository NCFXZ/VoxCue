// WinPS 5 truncates the installed Store recording path at MAX_PATH.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [marker, mode] = process.argv.slice(2);
assert.equal(os.userInfo().username.toLowerCase(), 'wdagutilityaccount');
assert.equal(os.homedir().toLowerCase(), 'c:\\users\\wdagutilityaccount');
assert.ok(['seed', 'verify'].includes(mode));
assert.equal(__dirname.toLowerCase(), 'c:\\voxcuestoreinput');
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
assert.ok(['1.5.2', '1.5.3', '1.5.5', '1.5.6', '1.5.7'].includes(config.previous.version));
assert.match(config.nonce, /^[a-f0-9-]{36}$/);
assert.match(config.recording.name, /^\d{13}-[a-f0-9-]{36}\.wav$/);
assert.match(config.recording.sha256, /^[a-f0-9]{64}$/);
assert.ok([
  path.join(os.homedir(), 'AppData/Roaming/VoxCue/local-mode.json'),
  path.join(os.homedir(), 'AppData/Local/Packages/NCFX.VoxCue_1syhqk59eh0f0/LocalCache/Roaming/VoxCue/local-mode.json'),
].includes(path.resolve(marker)));

const owner = createHash('sha256').update('local').digest('hex');
const directory = path.join(path.dirname(marker), 'interview-recordings-v1', owner, config.nonce);
const file = path.join(directory, config.recording.name);
for (let entry = file; entry !== os.homedir(); entry = path.dirname(entry)) {
  const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (stat) assert.ok(!stat.isSymbolicLink() && (entry === file ? stat.isFile() : stat.isDirectory()));
}
if (mode === 'seed') {
  assert.ok(!fs.existsSync(directory), 'Expected an empty guest recording directory');
  fs.mkdirSync(directory, { recursive: true });
  fs.copyFileSync(path.join(__dirname, config.recording.name), file, fs.constants.COPYFILE_EXCL);
}
assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'), config.recording.sha256);
