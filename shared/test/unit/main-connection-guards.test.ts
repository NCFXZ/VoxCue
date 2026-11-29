import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { ProfileSpeechApiKeys } from '../../electron/application/speechApiKeys';
import { speechApiProviderIds } from '../../electron/contracts/speechApi';

// Execute the real main-process guards without starting Electron or opening its vault.
const source = ts.createSourceFile('main.ts', readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
function guard(name: string, environment: Record<string, unknown>) {
  let method: ts.MethodDeclaration | undefined;
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'registerApiConnectionIpc') {
      const ports = node.arguments[0];
      if (ts.isObjectLiteralExpression(ports)) method = ports.properties.find((property): property is ts.MethodDeclaration =>
        ts.isMethodDeclaration(property) && property.name.getText(source) === name);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!method) throw Error('Main connection guard not found: ' + name);
  const code = ts.transpileModule(`return ({${method.getText(source)}}).${name};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(environment), code)(...Object.values(environment));
}

it.each(speechApiProviderIds)('saves a verified %s key through the real main guard while retaining mutual exclusion', async provider => {
  const pending = Promise.withResolvers<void>();
  const save = vi.fn(async () => {});
  const keys = new ProfileSpeechApiKeys({
    list: async () => [], read: async () => null, save,
    remove: vi.fn(async () => {}), dispose: async () => {},
  }, { verify: () => pending.promise });
  let interview = false;
  const check = guard('checkSpeechKeyChange', {
    credentialEncryption: undefined, currentProfile: () => ({ speechKeys: keys }),
    signingIn: false, disconnecting: false, preparingProfile: false, entryBusy: false,
    interviewActive: () => interview,
  });
  const configuring = keys.configure(provider, async () => 'synthetic-key', () => check(provider, false), new AbortController().signal);
  await expect(keys.remove(provider)).rejects.toThrow('操作正在进行');
  pending.resolve();
  await expect(configuring).resolves.toBe(true);
  expect(save).toHaveBeenCalledWith(provider, { key: 'synthetic-key' }, expect.any(AbortSignal));
  interview = true;
  expect(() => check(provider, true)).toThrow('面试结束');
  await keys.dispose();
});

it('rejects a speech server deletion during an interview independently of the LLM provider', () => {
  let interview = true;
  const check = guard('checkServerChange', {
    credentialEncryption: undefined,
    currentProfile: () => ({ selection: { connected: true, service: 'chatgpt' }, servers: { selectedId: null } }),
    signingIn: false, disconnecting: false, preparingProfile: false, entryBusy: false,
    interviewActive: () => interview, chatIpc: undefined,
  });
  expect(() => check({ kind: 'speech', id: 'saved-server' }, true)).toThrow('面试结束');
  interview = false;
  expect(() => check({ kind: 'speech', id: 'saved-server' }, true)).not.toThrow();
});

it.each(['answer', 'interview'] as const)('protects the active model server and every selection switch during %s, while allowing unrelated edits and removals', busy => {
  const check = guard('checkServerChange', {
    credentialEncryption: undefined,
    currentProfile: () => ({ selection: { connected: true, service: 'self-hosted' }, servers: { selectedId: 'active' } }),
    signingIn: false, disconnecting: false, preparingProfile: false, entryBusy: false,
    interviewActive: () => busy === 'interview', chatIpc: { isBusy: () => busy === 'answer' },
  });
  expect(() => check({ kind: 'model', id: 'active' }, false)).toThrow('当前回答或面试结束');
  expect(() => check({ kind: 'model', id: 'active' }, true)).toThrow('先禁用');
  expect(() => check({ kind: 'model', id: 'other' }, false)).not.toThrow();
  expect(() => check({ kind: 'model', id: 'other' }, true)).not.toThrow();
  expect(() => check({ kind: 'model' }, false)).not.toThrow();
  expect(() => check('other', false)).toThrow('当前回答或面试结束');
  expect(() => check('active', false)).toThrow('当前回答或面试结束');
});
