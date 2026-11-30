// Run against an explicitly supplied VoxCue-server checkout (published v2 or adapted v3).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import workspace from '../../scripts/workspace.mjs';

const reference = process.env.VOXCUE_TEST_SERVER_ROOT;
if (!reference || !path.isAbsolute(reference))
  throw Error('Set VOXCUE_TEST_SERVER_ROOT to a local server checkout');
const { adminFixture } = await import(
  pathToFileURL(path.join(reference, 'test/admin-fixture.ts')).href
);
const require = createRequire(path.join(workspace.platformRoot, 'package.json'));
const { Telemetry } = require('./dist-electron/shared/electron/backend/telemetry/service.js');
const { CloudAccountClient } = require('./dist-electron/shared/electron/backend/cloud/client.js');
const root = await mkdtemp(path.join(os.tmpdir(), 'voxcue-telemetry-v3-'));
const v2Only = process.argv.includes('--v2-only');
let fixture, service;
try {
  fixture = await adminFixture('owner', { startAt: Date.now() });
  const f = fixture;
  assert.equal(new URL(f.origin).hostname, '127.0.0.1');
  const password = 'synthetic fixture login 3719!';
  f.store.run('UPDATE users SET password_hash=?', await f.auth.passwords.hash(password));
  let secrets = null,
    proofs = null;
  const client = new CloudAccountClient({
    origin: f.origin,
    deviceLabel: 'test',
    vault: {
      read: async () => secrets,
      write: async (v) => {
        secrets = v;
      },
      clear: async () => {
        secrets = null;
      },
    },
  });
  const result = await client.call({
    action: 'login',
    email: f.store.userById(f.first).email,
    password,
  });
  assert.equal(result.ok, true);
  const batches = new Map();
  const detailBatches = [];
  const observed = new Set();
  const capabilities = new Map();
  const disk = async () => JSON.parse(await readFile(path.join(root, 'telemetry-usage-v3.json'), 'utf8'));
  service = new Telemetry({
    root,
    enabled: true,
    platform: workspace.platformName === 'macos' ? 'macos' : 'windows',
    version: require('./package.json').version,
    origin: f.origin,
    now: () => f.now(),
    proofVault: {
      read: async () => proofs,
      write: async (v) => {
        proofs = structuredClone(v);
      },
    },
    identityProvider: (install, user, signal) => client.telemetryIdentity(install, user, signal),
    fetcher: async (url, init) => {
      const endpoint = new URL(url);
      assert.equal(endpoint.origin, f.origin);
      assert.match(endpoint.pathname, /^\/v[23]\/telemetry\/(capabilities|events)$/);
      const response = await fetch(url, init);
      if (endpoint.pathname.endsWith('/capabilities')) capabilities.set(endpoint.pathname, response.status);
      if (init.method === 'POST') {
        const request = JSON.parse(init.body);
        if (request.schemaVersion === 3) detailBatches.push(init.body);
        assert.equal(new Headers(init.headers).has('authorization'), false);
        const receipt = await response.clone().json();
        assert.equal(response.status, 200, JSON.stringify(receipt));
        assert.deepEqual(receipt.rejected, []);
        assert.equal(receipt.schemaVersion, request.schemaVersion);
        assert.deepEqual(receipt.acceptedIds.sort(), request.events.map((e) => e.id).sort());
        for (const event of request.events) {
          observed.add(request.schemaVersion + '/' + event.accountMode);
          assert.ok(['local', 'account'].includes(event.accountMode));
          assert.equal(Object.hasOwn(event, 'identityProof'), event.accountMode === 'account');
          assert.equal(event.schemaVersion, request.schemaVersion);
        }
        const prior = batches.get(request.schemaVersion);
        if (prior) {
          assert.equal(prior.health.counterId, request.health.counterId);
          prior.events.push(...request.events);
        } else batches.set(request.schemaVersion, request);
      }
      return response;
    },
  });
  const recordAnswer = () => {
    const answer = service.answer('chat', { modelId: 'auto' });
    answer.dispatched('copilot');
    answer.copilotCall('synthetic-retry-1', { model: 'gpt-5.4', effort: 'high' }, undefined, true);
    answer.copilotCall('synthetic-retry-2', { model: 'unknown', effort: 'unknown' },
      { inputTokens: 9, outputTokens: 1, totalTokens: 10 });
    answer.finish('success');
  };
  service.setIdentity({ accountMode: 'account', userId: f.first });
  recordAnswer();
  service.activity('history_view');
  service.recordDetail({ type: 'update_operation', action: 'check', outcome: 'success' });
  service.recordDetail({
    type: 'update_delivery',
    stage: 'check',
    result: 'available',
    source: 'network',
    targetVersion: '1.5.1',
  });
  service.setIdentity({ accountMode: 'local' });
  recordAnswer();
  service.activity('knowledge_view');
  service.recordDetail({ type: 'update_operation', action: 'check', outcome: 'success' });
  service.recordDetail({
    type: 'update_delivery',
    stage: 'check',
    result: 'up_to_date',
    source: 'network',
  });
  await service.settle();
  const pending = (await disk()).events.map(e => e.id).sort();
  assert.ok(pending.length > 0);
  await service.flush();
  await service.settle();
  assert.equal(capabilities.get('/v2/telemetry/capabilities'), 200);
  const v3Status = capabilities.get('/v3/telemetry/capabilities');
  if (v2Only) assert.ok([401, 404, 405, 501].includes(v3Status), String(v3Status));
  else assert.equal(v3Status, 200);
  assert.deepEqual([...batches.keys()].sort(), v2Only ? [2] : [2, 3]);
  assert.deepEqual([...observed].sort(), v2Only
    ? ['2/account', '2/local'] : ['2/account', '2/local', '3/account', '3/local']);
  const saved = await disk();
  assert.deepEqual(saved.events.map(e => e.id).sort(), v2Only ? pending : []);
  if (v2Only) {
    assert.ok(saved.nextAttemptAt >= f.now() + 86_400_000);
    assert.ok(batches.get(2).events.every(event => !pending.includes(event.id)));
    console.log('Published v2 server accepted v2 events; all v3 event IDs remain queued.');
  } else {
    assert.equal(new Set([...batches.values()].map(b => b.health.counterId)).size, 2);
    const events = batches.get(3).events;
    assert.deepEqual(events.map(e => e.id).sort(), pending);
    const requests = events.filter(e => e.data.type === 'ai_service_usage');
    const usage = events.filter(e => e.data.type === 'copilot_call_usage');
    assert.equal(requests.length, 2);
    assert.equal(usage.length, 2);
    for (const request of requests) {
      const matches = usage.filter(e => e.accountMode === request.accountMode &&
        e.data.requestId === request.data.requestId);
      assert.equal(matches.length, 1);
      assert.equal(matches[0].data.calls.reduce((n, call) => n + call.failedCount, 0), 1);
    }
    const report = await f.call('/admin/api/usage/details?days=1');
    assert.equal(report.status, 200);
    assert.equal(report.data.coverage.v3PairedInstallations, 1);
    const calls = report.data.copilotCalls;
    assert.equal(calls.reduce((n, row) => n + row.calls, 0), 4);
    assert.equal(calls.reduce((n, row) => n + row.failedCalls, 0), 2);
    assert.equal(calls.reduce((n, row) => n + row.inputTokens, 0), 18);
    assert.equal(calls.reduce((n, row) => n + row.outputTokens, 0), 2);
    assert.ok(report.data.updates.some(row =>
      row.targetVersion === '1.5.1' && row.result === 'available' && row.events === 1));
    // Replay the exact Windows/macOS wire batches as after a lost HTTP receipt.
    for (const body of detailBatches) {
      const response = await fetch(new URL('/v3/telemetry/events', f.origin), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      });
      assert.equal(response.status, 200);
      const receipt = await response.json();
      assert.deepEqual(receipt.rejected, []);
      assert.deepEqual(receipt.acceptedIds.sort(), JSON.parse(body).events.map(event => event.id).sort());
    }
    const replay = await f.call('/admin/api/usage/details?days=1');
    assert.equal(replay.status, 200);
    for (const key of ['coverage', 'copilotCalls', 'updates', 'offerFunnel'])
      assert.deepEqual(replay.data[key], report.data[key], key + ' changed after replay');
    console.log('Verified v2 and unified v3 receipts, account attribution, and deduplicated reports.');
  }
} finally {
  await service?.close();
  await fixture?.close();
  await rm(root, { recursive: true, force: true });
}
