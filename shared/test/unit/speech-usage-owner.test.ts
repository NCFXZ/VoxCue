import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type { SpeechEvent } from '../../electron/contracts/speech';
import { SpeechMeasurements } from '../../electron/backend/speech/measurements';

// Exercise the actual main-process assembly callback without starting Electron,
// opening windows or making a credential request.
const source = ts.createSourceFile('main.ts', readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
let handler: ts.ArrowFunction | undefined;
function visit(node: ts.Node) {
  if (ts.isNewExpression(node) && node.expression.getText(source) === 'SpeechHost') {
    const callback = node.arguments?.[2];
    if (callback && ts.isArrowFunction(callback)) handler = callback;
  }
  ts.forEachChild(node, visit);
}
visit(source);
const usage = (session = 'owner-session'): SpeechEvent => ({ type: 'usage', usage: {
  session, provider: 'aliyun', region: 'singapore', id: 'synthetic-request', audioMs: 200.125,
} });
const transcript: SpeechEvent = { type: 'segment', segment: {
  id: 'synthetic-transcript', source: 'system', text: '合成问题', final: true, startMs: 0, endMs: 200,
} };
function fixture() {
  if (!handler) throw Error('SpeechHost main event handler not found');
  const profile = { owner: 'synthetic-owner', speechUsageSession: 'owner-session',
    speechUsage: { add: vi.fn(async (..._args: unknown[]) => {}) } };
  const sendDesktop = vi.fn(), contextEvent = vi.fn();
  const code = ts.transpileModule(`
    let activeProfile = initial, owner = initial.owner, leavingAccount = false, erasingAccount = false;
    const expectedOwner = () => owner;
    const interviewWindow = { isDestroyed: () => false, webContents: { id: 'interview' } };
    const mainWindow = { isDestroyed: () => false, webContents: { id: 'main' } };
    const speechSessions = { target: 'interview', blocksInput: () => false, inputState: undefined };
    const telemetry = undefined, interviewContext = { event: contextEvent };
    const questionSource = () => 'system';
    return { event: ${handler.getText(source)},
      replace: value => { activeProfile = value; },
      setOwner: value => { owner = value; },
      leave: () => { leavingAccount = true; }, erase: () => { erasingAccount = true; } };
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const port = new Function('initial', 'sendDesktop', 'contextEvent', 'speechMeasurements', code)(profile, sendDesktop, contextEvent, new SpeechMeasurements()) as {
    event(event: SpeechEvent): void;
    replace(next: typeof profile | undefined): void;
    setOwner(value: string): void;
    leave(): void;
    erase(): void;
  };
  return { profile, port, sendDesktop, contextEvent };
}

it('records the matching profile session with its provider and region without publishing usage to renderer', async () => {
  const f = fixture();
  f.port.event(usage());
  expect(f.profile.speechUsage.add).toHaveBeenCalledExactlyOnceWith('aliyun', 'singapore', 'synthetic-request', 200.125);
  expect(f.sendDesktop).not.toHaveBeenCalled();
  expect(f.contextEvent).not.toHaveBeenCalled();
  f.port.event(transcript);
  expect(f.contextEvent).toHaveBeenCalledExactlyOnceWith(transcript, 'system');
  expect(f.sendDesktop).toHaveBeenCalledExactlyOnceWith({ id: 'interview' }, 'speech:event', transcript);
});

it.each(['old-session', 'owner-changed', 'leaving', 'erasing', 'no-profile'] as const)(
  'ignores usage after %s and cannot route it into renderer or an unrelated owner', async reason => {
    const f = fixture();
    if (reason === 'owner-changed') f.port.setOwner('another-owner');
    if (reason === 'leaving') f.port.leave();
    if (reason === 'erasing') f.port.erase();
    if (reason === 'no-profile') f.port.replace(undefined);
    f.port.event(usage(reason === 'old-session' ? 'retired-session' : 'owner-session'));
    expect(f.profile.speechUsage.add).not.toHaveBeenCalled();
    expect(f.sendDesktop).not.toHaveBeenCalled();
    expect(f.contextEvent).not.toHaveBeenCalled();
  },
);

it('cannot assign a late old-profile report to a replacement profile, including a reopened profile of the same owner', () => {
  const f = fixture();
  const next = { owner: f.profile.owner, speechUsageSession: 'new-session',
    speechUsage: { add: vi.fn(async (..._args: unknown[]) => {}) } };
  f.port.replace(next);
  f.port.event(usage());
  expect(f.profile.speechUsage.add).not.toHaveBeenCalled();
  expect(next.speechUsage.add).not.toHaveBeenCalled();
  f.port.event(usage('new-session'));
  expect(next.speechUsage.add).toHaveBeenCalledExactlyOnceWith('aliyun', 'singapore', 'synthetic-request', 200.125);
  expect(f.sendDesktop).not.toHaveBeenCalled();
});

it('does not let an asynchronous ledger failure interrupt normal transcript delivery', async () => {
  const f = fixture();
  f.profile.speechUsage.add.mockRejectedValueOnce(Error('synthetic disk failure'));
  expect(() => f.port.event(usage())).not.toThrow();
  await Promise.resolve();
  f.port.event(transcript);
  expect(f.contextEvent).toHaveBeenCalledExactlyOnceWith(transcript, 'system');
  expect(f.sendDesktop).toHaveBeenCalledExactlyOnceWith({ id: 'interview' }, 'speech:event', transcript);
});
