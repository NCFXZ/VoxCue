import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { SpeechCoordinator } from '../../electron/application/speech';
import { SpeechMeasurements } from '../../electron/backend/speech/measurements';
import type { SpeechOptions } from '../../electron/contracts/speech';
import { defaultSpeechApiModel } from '../../electron/contracts/speechApi';
const runtime = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork: runtime.fork } }));
import { SpeechHost } from '../../electron/backend/speech/host';

const source = ts.createSourceFile('main.ts', readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
let callMethod: ts.MethodDeclaration | undefined;
function visit(node: ts.Node) {
  if (ts.isNewExpression(node) && node.expression.getText(source) === 'SpeechCoordinator') {
    const ports = node.arguments?.[0];
    if (ports && ts.isObjectLiteralExpression(ports)) callMethod = ports.properties.find((property): property is ts.MethodDeclaration =>
      ts.isMethodDeclaration(property) && property.name.getText(source) === 'call');
  }
  ts.forEachChild(node, visit);
}
visit(source);
const hosts: SpeechHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  runtime.fork.mockReset();
});
const drain = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function fixture(kind: 'server' | 'api') {
  const reads: Array<ReturnType<typeof Promise.withResolvers<any>>> = [];
  const read = vi.fn(() => { const result = Promise.withResolvers<any>(); reads.push(result); return result.promise; });
  const profile = { owner: 'synthetic', speechUsageSession: 'synthetic-usage-session',
    servers: { speech: read }, speechKeys: { access: read } };
  const children: any[] = [];
  runtime.fork.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      postMessage: vi.fn((message: any) => queueMicrotask(() => child.emit('message', {
        id: message.id,
        value: { state: message.call?.op === 'start' ? 'running' : message.call?.op === 'pause' ? 'paused' : 'idle', model: 'Synthetic' },
      }))),
      kill: vi.fn(() => queueMicrotask(() => child.emit('exit'))),
    });
    children.push(child);
    return child;
  });
  const host = new SpeechHost('model', 'helper', () => {}, 'synthetic-process');
  hosts.push(host);
  if (!callMethod) throw Error('SpeechCoordinator main port not found');
  const code = ts.transpileModule(`
    let activeProfile = profile;
    const currentProfile = () => activeProfile;
    const expectedOwner = () => 'synthetic';
    const leavingAccount = false, erasingAccount = false;
    const demoSession = false, speechSessions = { target: 'interview' }, telemetry = undefined;
    return { call: ({${callMethod.getText(source)}}).call, replace: (next) => { activeProfile = next; } };
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const ports = new Function('profile', 'speechHost', 'speechMeasurements', code)(profile, host, new SpeechMeasurements());
  const coordinator = new SpeechCoordinator({ call: ports.call, stop: () => host.stop() });
  const options: SpeechOptions = { sources: ['system'], speechModel: kind, ...(kind === 'server'
    ? { speechServer: '11111111-1111-1111-1111-111111111111' }
    : { speechProvider: 'openai', speechApiModel: defaultSpeechApiModel('openai') }) };
  const confirm = () => coordinator.confirm({ mode: 'local', options, aiEnabled: false, autoAnswer: true, modelId: '' });
  const start = () => coordinator.interview({ op: 'start', options });
  const resolve = (index: number) => reads[index].resolve({ protocol: 'sentence', url: 'http://127.0.0.1:1', token: 'synthetic', name: 'Synthetic' });
  const starts = () => children.flatMap(child => child.postMessage.mock.calls.map(([message]: any[]) => message))
    .filter(message => message.call?.op === 'start');
  return { coordinator, confirm, start, reads, resolve, starts, children, ports, options };
}

it.each(['server', 'api'] as const)('closing an interview during %s credential access cannot fork an orphan capture', async kind => {
  const f = fixture(kind);
  await f.confirm();
  const starting = f.start();
  await drain();
  expect(f.reads).toHaveLength(1);
  f.coordinator.releaseInterview(true);
  await expect(starting).resolves.toMatchObject({ state: 'idle' });
  f.resolve(0);
  await drain();
  expect(runtime.fork).not.toHaveBeenCalled();
  expect(f.starts()).toEqual([]);
  expect(f.coordinator.configuration).toBeUndefined();
});

it.each(['pause', 'stop'] as const)('%s cancels credential access before a start can be dispatched', async action => {
  const f = fixture('server');
  await f.confirm();
  const starting = f.start();
  await drain();
  const stopping = f.coordinator.interview({ op: action });
  await expect(starting).resolves.toMatchObject({ state: 'idle' });
  await stopping;
  f.resolve(0);
  await drain();
  expect(f.starts()).toEqual([]);
});

it('a late old credential result cannot stop or replace a newly confirmed session', async () => {
  const f = fixture('api');
  await f.confirm();
  const old = f.start();
  await drain();
  f.coordinator.releaseInterview(true);
  await old;
  await f.confirm();
  const next = f.start();
  await drain();
  expect(f.reads).toHaveLength(2);
  f.resolve(1);
  await expect(next).resolves.toMatchObject({ state: 'running' });
  f.resolve(0);
  await drain();
  expect(runtime.fork).toHaveBeenCalledOnce();
  expect(f.starts()).toHaveLength(1);
  expect(f.children[0].kill).not.toHaveBeenCalled();
  expect(f.coordinator.configuration?.options).toEqual(f.options);
});

it('a reconnect supersedes pending remote credentials without dispatching the old selection', async () => {
  const f = fixture('server');
  await f.confirm();
  const old = f.start();
  await drain();
  const reconnecting = f.coordinator.reconnect({ sources: ['system'], speechModel: 'paraformer' });
  await old;
  await expect(reconnecting).resolves.toMatchObject({ state: 'running' });
  f.resolve(0);
  await drain();
  expect(f.starts()).toHaveLength(1);
  expect(f.starts()[0].call.options.speechModel).toBe('paraformer');
});

it('an account owner change during credential access fails before host dispatch', async () => {
  const f = fixture('server');
  await f.confirm();
  const starting = f.start();
  await drain();
  f.ports.replace({ owner: 'another-profile' });
  const rejected = expect(starting).rejects.toThrow('账号已变化');
  f.resolve(0);
  await rejected;
  expect(runtime.fork).not.toHaveBeenCalled();
});

it('tags resolved API access with the captured profile session and selected region before host dispatch', async () => {
  const f = fixture('api');
  Object.assign(f.options, { speechProvider: 'aliyun', speechApiModel: 'fun-asr-realtime', speechApiRegion: 'singapore' });
  await f.confirm();
  const starting = f.start();
  await drain();
  f.resolve(0);
  await expect(starting).resolves.toMatchObject({ state: 'running' });
  expect(f.starts()).toHaveLength(1);
  expect(f.starts()[0].call.server.usage).toEqual({
    session: 'synthetic-usage-session', provider: 'aliyun', region: 'singapore',
  });
});
