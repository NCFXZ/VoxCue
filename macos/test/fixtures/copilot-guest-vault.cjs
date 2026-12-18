const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdir, readdir, readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');

// Run only from the attested and unrouted package guest's runtime fixture.
module.exports = async function verifyCopilotVault({ load, executable, directory, env }) {
  const { CopilotClient, RuntimeConnection } = load('@microsoft/copilot-sdk');
  const { isolatedSession } = load('./dist-electron/shared/electron/backend/copilot/runtime.js');
  const { CopilotAuthService } = load('./dist-electron/shared/electron/backend/copilot/auth.js');
  const id = randomBytes(8).toString('hex');
  const login = 'VoxCueSynthetic' + id;
  const token = 'gho_' + randomBytes(18).toString('hex');
  const clients = new Set();
  const api = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    switch (new URL(request.url, 'http://127.0.0.1').pathname) {
      case '/user':
        return response.end(JSON.stringify({ login, id: 123456, type: 'User' }));
      case '/copilot_internal/user':
        return response.end(JSON.stringify({ login, copilot_plan: 'individual', chat_enabled: true }));
      case '/copilot_internal/v2/token':
        return response.end(JSON.stringify({
          token: 'synthetic-local-service-token',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_in: 3000,
          endpoints: { api: origin },
        }));
      default:
        response.statusCode = 404;
        response.end('{}');
    }
  });
  await new Promise((resolve, reject) => api.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + api.address().port;
  async function start(name) {
    const workingDirectory = path.join(directory, name);
    await mkdir(workingDirectory, { recursive: true });
    const client = new CopilotClient({
      runtime: RuntimeConnection.forSpawnedStdio({
        path: executable,
        workingDirectory,
        ...(name === 'app' ? { baseDirectory: workingDirectory } : {}),
        env: {
          ...env,
          COPILOT_DEBUG_GITHUB_API_URL: origin,
          COPILOT_API_URL: origin,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
        },
      }),
      mode: 'coding-agent',
      github: { useLoggedInUser: true },
      observability: { logLevel: 'none' },
    });
    clients.add(client);
    await client.start();
    return client;
  }
  async function stop(client) {
    assert.equal((await client.stop()).length, 0);
    clients.delete(client);
  }
  let stage = 'empty guest vault', cleanup = false;
  try {
    let cli = await start('cli');
    assert.equal((await cli.rpc.account.getCurrentAuth()).authInfo, undefined);
    stage = 'store synthetic account';
    cleanup = true;
    assert.equal((await cli.rpc.account.login({ host: 'https://github.com', login, token })).storedInVault, true);
    await stop(cli);

    stage = 'verify and clear the local VoxCue session';
    const app = await start('app');
    const control = await app.createSession({ ...isolatedSession });
    const identity = { id: 'github.com:' + login, name: login, email: '' };
    let session = { mode: 'copilot', user: identity, expiresAt: null };
    let reads = 0;
    const auth = new CopilotAuthService({
      storage: { read: async () => session, write: async (value) => { session = value; } },
      client: async () => app,
      control: async () => { reads++; return control; },
      openBrowser: async () => { throw Error('Guest vault uses only a synthetic local API'); },
    });
    const access = await auth.access();
    const active = await control.rpc.account.getActive();
    assert.ok(active?.accountId);
    assert.deepEqual(access, { account: 'copilot:' + identity.id, accountId: active.accountId });
    const verifiedReads = reads;
    assert.deepEqual(await auth.signOut(), { warning: null });
    assert.equal(await auth.session(), null);
    assert.equal(reads, verifiedReads);
    await app.deleteSession(control.sessionId);
    await stop(app);

    stage = 'read the preserved CLI account after cold start';
    cli = await start('cli');
    const { authInfo } = await cli.rpc.account.getCurrentAuth();
    assert.ok(authInfo?.type === 'user' && authInfo.login === login);
    await stop(cli);
    for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
      if (entry.isFile())
        assert.ok(!(await readFile(path.join(entry.parentPath, entry.name))).includes(token),
          'Synthetic account token must only be stored in the Keychain');
    }
  } catch {
    throw Error('Copilot guest vault verification failed during ' + stage);
  } finally {
    try {
      await Promise.allSettled([...clients].map(stop));
      if (cleanup) {
        const cli = await start('cli');
        const { authInfo } = await cli.rpc.account.getCurrentAuth();
        if (authInfo?.type === 'user' && authInfo.login === login) {
          const matching = (await cli.rpc.account.list()).filter((entry) =>
            entry.kind === 'gitHub' && entry.host === 'https://github.com' &&
            entry.login === login && entry.supportsInference,
          );
          assert.equal(matching.length, 1);
          const { accountId } = matching[0];
          assert.ok(accountId);
          const control = await cli.createSession({ ...isolatedSession });
          await control.rpc.account.setActive({ accountId });
          assert.equal((await control.rpc.account.getActive())?.accountId, accountId);
          await control.rpc.account.logout();
          assert.equal(await control.rpc.account.getActive(), null);
          assert.equal((await control.rpc.gitHubAuth.getStatus()).isAuthenticated, false);
        }
        await stop(cli);
      }
    } catch {
      throw Error('Could not clear the synthetic Copilot account from the disposable guest');
    } finally {
      await Promise.allSettled([...clients].map((client) => client.forceStop()));
      api.closeAllConnections();
      await new Promise((resolve) => api.close(resolve));
    }
  }
  console.log('PASS: guest Copilot Keychain survives local VoxCue logout and CLI restart');
};
