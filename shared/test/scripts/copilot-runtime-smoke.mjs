import { testRoot, trackTestProcess } from './test-workspace.mjs';
import workspace from '../../scripts/workspace.mjs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';

const { CopilotClient } = workspace.platformRequire('@microsoft/copilot-sdk');
const { copilotNetwork, copilotRuntimeConnection } = workspace.platformRequire(
  path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/copilot/runtime.js'),
);
const directory = path.join(testRoot, 'copilot');
await mkdir(directory, { recursive: true });
const env = { ...process.env };
for (const key of Object.keys(env))
  if (/^(?:COPILOT_|GITHUB_|GH_|OTEL_)/i.test(key)) delete env[key];
Object.assign(env, {
  GH_CONFIG_DIR: path.join(directory, 'gh-unused'),
  CFFIXED_USER_HOME: directory,
  XDG_CONFIG_HOME: directory,
  XDG_CACHE_HOME: directory,
  XDG_STATE_HOME: directory,
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1',
  ALL_PROXY: 'http://127.0.0.1:1',
  NO_PROXY: '',
});
// Empty mode disables the OS vault, ambient login and telemetry.
// No session, account query, OAuth flow, model query or inference is created.
const client = new CopilotClient({
  runtime: copilotRuntimeConnection({ baseDirectory: directory, workingDirectory: directory, env }),
  mode: 'empty',
  github: { useLoggedInUser: false },
  network: copilotNetwork(async url => {
    const host = new URL(url).hostname;
    if (host === 'direct.test') return 'DIRECT';
    if (host === 'unsupported.test') return 'SOCKS5 127.0.0.1:1';
    return 'PROXY 127.0.0.1:9876';
  }),
  observability: { logLevel: 'none' },
});
let timer;
try {
  await Promise.race([
    (async () => {
      await client.start();
      if (client.cliProcess) trackTestProcess(client.cliProcess);
      const reply = await client.ping('voxcue-isolated-runtime');
      assert.equal(reply.message, 'pong: voxcue-isolated-runtime');
      // Resolution only, never contact the targets. The environment points at a different proxy.
      const route = host => client.rpc.fetch.resolveProxy({ url: 'https://' + host + '/models' });
      const proxied = await route('proxied.test');
      assert.equal(proxied.source, 'client');
      assert.equal(new URL(proxied.routes[0].proxyUrl).host, '127.0.0.1:9876');
      const direct = await route('direct.test');
      assert.equal(direct.source, 'client');
      assert.equal(direct.routes[0].proxyUrl, undefined);
      await assert.rejects(route('unsupported.test'));
      assert.equal((await client.rpc.sessions.getRemoteControlStatus()).status.state, 'off');
    })(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Copilot runtime handshake timed out')), 20000);
    }),
  ]);
  console.log(
    'PASS: official Copilot runtime handshake, proxy, direct and unsupported routes without login or credential access.',
  );
} finally {
  clearTimeout(timer);
  const errors = await client.stop();
  assert.equal(errors.length, 0, 'The owned Copilot subprocess must stop cleanly');
}
