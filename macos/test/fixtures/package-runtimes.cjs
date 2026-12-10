const { app } = require('electron');
const { spawn, execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { mkdir } = require('node:fs/promises');
const { homedir } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const verifyCopilotVault = require('./copilot-guest-vault.cjs');

module.exports = async function verifyPackageRuntimes({ archive, directory, version, verifyVault }) {
  const { requireGuestIsolation } = await import(pathToFileURL(path.join(__dirname, '../scripts/guest-isolation.mjs')));
  await requireGuestIsolation();
  const load = createRequire(path.join(archive, 'package.json'));
  const profile = path.join(path.dirname(directory), 'profile');
  assert.equal(process.env.COPILOT_TEST_USER_DATA, profile);
  await mkdir(profile, { mode: 0o700 });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setAppPath(archive);
  app.on('session-created', (session) => {
    session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_details, callback) => callback({ cancel: true }));
  });
  await app.whenReady();
  await mkdir(directory, { recursive: true });

  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/^(?:COPILOT_|GITHUB_|GH_|CODEX_|OPENAI_|AZURE_OPENAI_|OTEL_)/i.test(key)) delete env[key];
  Object.assign(env, {
    HOME: directory,
    CFFIXED_USER_HOME: directory,
    GH_CONFIG_DIR: path.join(directory, 'gh-unused'),
    XDG_CONFIG_HOME: directory,
    XDG_CACHE_HOME: directory,
    XDG_STATE_HOME: directory,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '',
    http_proxy: 'http://127.0.0.1:1',
    https_proxy: 'http://127.0.0.1:1',
    all_proxy: 'http://127.0.0.1:1',
    no_proxy: '',
  });

  const { CopilotClient } = load('@microsoft/copilot-sdk');
  const { copilotRuntimeConnection } = load('./dist-electron/shared/electron/backend/copilot/runtime.js');
  const copilot = new CopilotClient({
    runtime: copilotRuntimeConnection({
      baseDirectory: path.join(directory, 'copilot'),
      workingDirectory: directory,
      env,
    }),
    mode: 'empty',
    github: { useLoggedInUser: false },
    observability: { logLevel: 'none' },
  });
  let timer, copilotProcess;
  try {
    await Promise.race([
      (async () => {
        await copilot.start();
        copilotProcess = copilot.cliProcess;
        assert.equal(copilotProcess?.spawnfile, path.join(archive + '.unpacked',
          'node_modules/@microsoft/copilot-sdk-darwin-arm64/prebuilds/darwin-arm64/copilot-runtime'));
        assert.equal((await copilot.ping('packaged-runtime')).message, 'pong: packaged-runtime');
        assert.equal((await copilot.rpc.sessions.getRemoteControlStatus()).status.state, 'off');
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Packaged Copilot handshake timed out')), 20000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    assert.equal((await copilot.stop()).length, 0);
  }
  assert.ok(copilotProcess.exitCode !== null || copilotProcess.signalCode !== null);
  console.log('PASS: final ASAR Copilot SDK spawned and stopped its unpacked runtime without account access');

  const { CodexUsageRuntime, codexUsageExecutable } = load('./dist-electron/shared/electron/backend/chat/codexUsage.js');
  const codexExecutable = path.join(archive + '.unpacked',
    'node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex');
  assert.equal(codexUsageExecutable(), codexExecutable);
  const sandbox = [
    '(version 1)(allow default)(deny network*)',
    `(deny file-read* (subpath ${JSON.stringify(path.join(homedir(), 'Library/Keychains'))}))`,
    '(deny mach-lookup (global-name "com.apple.securityd"))',
  ].join('');
  assert.equal(execFileSync('/usr/bin/sandbox-exec', ['-p', sandbox, codexExecutable, '--version'], {
    cwd: directory,
    env,
    encoding: 'utf8',
    timeout: 10000,
  }).trim(), 'codex-cli 0.175.0');
  let codexProcess;
  const launch = (binary, args, options) => {
    assert.equal(binary, codexExecutable);
    const isolatedArgs = args.map((value) => value === 'cli_auth_credentials_store="keyring"'
      ? 'cli_auth_credentials_store="file"' : value);
    codexProcess = spawn('/usr/bin/sandbox-exec', ['-p', sandbox, binary, ...isolatedArgs], {
      ...options, env: { ...options.env, ...env },
    });
    return codexProcess;
  };
  const runtime = new CodexUsageRuntime(path.join(directory, 'codex'), launch, version);
  try {
    assert.equal(await runtime.account(), null);
  } finally {
    await runtime.stop();
  }
  assert.ok(codexProcess && (codexProcess.exitCode !== null || codexProcess.signalCode !== null));
  console.log('PASS: final ASAR Codex 0.175.0 started and stopped with an empty isolated file credential store');
  const { verifyCodexRenewal } = await import(pathToFileURL(path.join(__dirname, '../scripts/codex-renewal-fixture.mjs')));
  await verifyCodexRenewal({ Runtime: CodexUsageRuntime, spawn, root: path.join(directory, 'renewal') });
  if (verifyVault) await verifyCopilotVault({ load, executable: copilotProcess.spawnfile, directory, env });
};
