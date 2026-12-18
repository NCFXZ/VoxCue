import { describe, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CopilotAuthService,
  copilotAuthorizationUrl,
} from '../../../shared/electron/backend/copilot/auth';
import { CopilotChatService } from '../../../shared/electron/backend/copilot/service';
import { publicFailure } from '../../electron/backend/chat/errors';
import { CHAT_MODEL_CATALOG_TTL_MS } from '../../electron/contracts/chat';
import { useChatConnection } from '../../src/stores/chatConnection';
import { UsageLedger } from '../../electron/backend/chat/usage';
import { CopilotCallUsage } from '../../electron/backend/telemetry/copilotCalls';
import { isCopilotCallUsageDetail } from '../../electron/contracts/telemetryAi';
import { webPermission } from '../../electron/backend/copilot/webPermission';
import { SelectedChatService } from '../../../shared/electron/application/providers';
import type { AuthSession } from '../../../shared/electron/contracts/auth';
import type { ChatEvent, ChatRequest } from '../../../shared/electron/contracts/chat';
import { profileFields } from '../../../shared/electron/contracts/profile';
import {
  ProviderCredentialAccess,
  ProviderCredentialUnavailable,
} from '../../electron/backend/auth/providerCredentialAccess';

const authorize =
  'https://github.com/login/oauth/authorize?client_id=official-sdk&state=state&code_challenge=challenge&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A12345%2Fcallback';
const githubAccount = {
  kind: 'gitHub', accountId: 'private-id', host: 'https://github.com', login: 'Example', supportsInference: true,
};
function authentication(
  steps: any[] = [
    {
      kind: 'completed',
      account: githubAccount,
    },
  ],
  credentialAccess?: ProviderCredentialAccess,
  retire?: () => Promise<void>,
) {
  let saved: AuthSession | null = null;
  let prompt = false;
  const accounts = {
    list: vi.fn(async () => [githubAccount]),
    setActive: vi.fn(async (_id) => {}),
    getActive: vi.fn(async (): Promise<typeof githubAccount | null> => githubAccount),
    getStatus: vi.fn(async () => ({
      isAuthenticated: true, authType: 'user', host: 'https://github.com', login: 'Example',
    })),
    logout: vi.fn(async () => ({ ok: true })),
    login: {
      begin: vi.fn(async () => {
        prompt = true;
        return { flowId: 'private-flow' };
      }),
      advance: vi.fn(async () => {
        if (!prompt) return steps.shift();
        prompt = false;
        return { kind: 'open-url', url: authorize };
      }),
      cancel: vi.fn(async () => {}),
    },
  };
  const write = vi.fn(async (session) => {
    saved = session;
  });
  const openBrowser = vi.fn(async () => {});
  const read = vi.fn(async () => saved);
  const service = new CopilotAuthService({
    storage: { read, write },
    client: async () => ({ rpc: { account: { authenticate: accounts.login, list: accounts.list } } }) as any,
    control: async () => ({ rpc: { account: accounts, gitHubAuth: { getStatus: accounts.getStatus } } }) as any,
    openBrowser,
    credentialAccess,
    retire,
  });
  return { service, accounts, write, read, openBrowser };
}
describe('Copilot 浏览器授权边界', () => {
  it('恢复须匹配官方活动账户，空记录不启动 SDK，暂时失败不等于退出', async () => {
    const { service, accounts } = authentication();
    expect(await service.verifiedSession()).toBeNull();
    expect(accounts.getStatus).not.toHaveBeenCalled();
    const session = await service.signIn();
    expect(accounts.setActive).toHaveBeenCalledExactlyOnceWith({ accountId: 'private-id' });
    expect(accounts.getStatus).toHaveBeenCalledExactlyOnceWith();
    accounts.getStatus.mockClear();
    expect(await service.verifiedSession()).toEqual(session);
    expect(accounts.getStatus).toHaveBeenCalledExactlyOnceWith();
    accounts.getStatus.mockRejectedValueOnce(Error('offline'));
    await expect(service.verifiedSession()).rejects.toThrow('无法检查');
    accounts.getStatus.mockResolvedValueOnce({
      isAuthenticated: true, authType: 'user', host: 'https://github.com', login: 'Changed',
    });
    expect(await service.verifiedSession()).toBeNull();
  });
  it('重启后只恢复已保存的 GitHub 账号，拒绝同名歧义和运行时选错账号', async () => {
    const { service, accounts, write } = authentication();
    await service.signIn();
    accounts.getActive.mockResolvedValueOnce(null);
    await expect(service.access()).resolves.toMatchObject({ accountId: 'private-id' });
    expect(accounts.list).toHaveBeenCalledOnce();
    expect(accounts.setActive).toHaveBeenCalledTimes(2);
    accounts.getActive.mockResolvedValueOnce(null);
    accounts.list.mockResolvedValueOnce([githubAccount, { ...githubAccount, accountId: 'other' }]);
    await expect(service.access()).rejects.toThrow('已失效');
    expect(accounts.setActive).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledOnce();
    const mismatch = authentication();
    mismatch.accounts.getActive.mockResolvedValueOnce({ ...githubAccount, accountId: 'other' });
    await expect(mismatch.service.signIn()).rejects.toThrow('授权未完成');
    expect(mismatch.write).not.toHaveBeenCalled();
  });
  it('只打开 GitHub PKCE + 本机回调；只保存无凭据的身份元数据', async () => {
    for (const url of [
      authorize.replace('https://github.com', 'https://evil.test'),
      authorize.replace('S256', 'plain'),
      authorize.replace('127.0.0.1', 'evil.test'),
      authorize.replace('/login/oauth/authorize', '/login/device'),
    ])
      expect(() => copilotAuthorizationUrl(url)).toThrow();
    const { service, openBrowser, write, accounts } = authentication();
    expect(await service.session()).toBeNull();
    expect(await service.signIn()).toEqual({
      mode: 'copilot',
      user: { id: 'github.com:Example', name: 'Example', email: '' },
      expiresAt: null,
    });
    expect(openBrowser).toHaveBeenCalledWith(authorize);
    expect(JSON.stringify(write.mock.calls)).not.toMatch(/token|private-flow|challenge/);
    expect(await service.access()).toEqual({ account: 'copilot:github.com:Example', accountId: 'private-id' });
    accounts.getStatus.mockResolvedValueOnce({
      isAuthenticated: true, authType: 'gh-cli', host: 'https://github.com', login: 'Example',
    });
    await expect(service.access()).rejects.toThrow('已失效');
    accounts.getStatus.mockResolvedValueOnce({
      isAuthenticated: true, authType: 'user', host: 'https://github.com', login: 'Other',
    });
    await expect(service.access()).rejects.toThrow('已变更');
    const cliAccount = {
      isAuthenticated: true, authType: 'user', host: 'https://github.com', login: 'Example',
    };
    const previous = structuredClone(cliAccount);
    accounts.getStatus.mockResolvedValue(cliAccount);
    accounts.logout.mockImplementationOnce(async () => {
      cliAccount.login = '';
      return { ok: true };
    });
    expect(await service.signOut()).toEqual({ warning: null });
    expect(accounts.logout).not.toHaveBeenCalled();
    expect(cliAccount).toEqual(previous);
    expect(await service.session()).toBeNull();
    await expect(service.access()).rejects.toThrow('请重新登录');
  });
  it('退出后不接受迟到的运行时身份检查', async () => {
    const { service, accounts } = authentication();
    await service.signIn();
    accounts.getStatus.mockClear();
    let finish!: (value: any) => void;
    accounts.getStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = service.access();
    await vi.waitFor(() => expect(accounts.getStatus).toHaveBeenCalledOnce());
    await service.signOut();
    finish({
      isAuthenticated: true, authType: 'user', host: 'https://github.com', login: 'Example',
    });
    await expect(pending).rejects.toThrow('账户正在变更');
    expect(accounts.logout).not.toHaveBeenCalled();
    expect(await service.session()).toBeNull();
  });
  it('退出期间及退出后的迟到本地身份读取不恢复会话', async () => {
    const { service, accounts, read, write } = authentication();
    const previous = await service.signIn();
    let finishRead!: (value: AuthSession | null) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const pending = service.session();
    let finishLogout!: () => void;
    const persist = write.getMockImplementation()!;
    write.mockClear();
    write.mockImplementationOnce(async (session) => {
      await new Promise<void>((resolve) => {
        finishLogout = resolve;
      });
      await persist(session);
    });
    const logout = service.signOut();
    expect(write).toHaveBeenCalledExactlyOnceWith(null);
    expect(accounts.logout).not.toHaveBeenCalled();
    expect(await service.session()).toBeNull();
    await expect(service.access()).rejects.toThrow('账户正在变更');
    await expect(service.signIn()).rejects.toThrow('正在进行');
    await expect(service.signOut()).rejects.toThrow('请先取消');
    finishLogout();
    expect(await logout).toEqual({ warning: null });
    finishRead(previous);
    expect(await pending).toBeNull();
    expect(await service.session()).toBeNull();
    await expect(service.access()).rejects.toThrow('请重新登录');
    expect(accounts.logout).not.toHaveBeenCalled();
  });
  it('系统加密不可用时拒绝明文回退，不创建会话', async () => {
    const { service, write, accounts } = authentication([
      { kind: 'plaintext-consent-required' },
    ]);
    await expect(service.signIn()).rejects.toThrow('加密存储不可用');
    expect(write).not.toHaveBeenCalled();
    expect(accounts.login.cancel).toHaveBeenCalledWith({ flowId: 'private-flow' });
  });
  it('官方存储无法保存时停止本次启动的账号和模型读取，只保留本机断开', async () => {
    const stop = vi.fn();
    const gate = new ProviderCredentialAccess('copilot', stop);
    const { service, accounts, write, openBrowser } = authentication(
      [{ kind: 'plaintext-consent-required' }],
      gate,
    );
    await expect(service.signIn()).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
    await expect(service.access()).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
    await expect(service.signIn()).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
    expect(accounts.login.begin).toHaveBeenCalledTimes(1);
    expect(accounts.login.cancel).not.toHaveBeenCalled();
    expect(openBrowser).toHaveBeenCalledTimes(1);
    expect(accounts.getStatus).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    await service.signOut();
    expect(accounts.logout).not.toHaveBeenCalled();
    await expect(service.signIn()).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
  });
  it('并发账号核对收到钥匙串拒绝后不会发出第二个 RPC', async () => {
    const gate = new ProviderCredentialAccess('copilot');
    const { service, accounts } = authentication(undefined, gate);
    await service.signIn();
    accounts.getStatus.mockClear();
    accounts.getStatus.mockRejectedValueOnce(Error('Keychain: errSecAuthFailed (-25293)'));
    const attempts = await Promise.allSettled([service.access(), service.access()]);
    for (const result of attempts) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected')
        expect(result.reason).toBeInstanceOf(ProviderCredentialUnavailable);
    }
    expect(accounts.getStatus).toHaveBeenCalledTimes(1);
    await expect(service.session()).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
  });
  it('普通浏览器取消及 HTTP 权限错误允许再次主动连接', async () => {
    const gate = new ProviderCredentialAccess('copilot');
    const { service, accounts, openBrowser } = authentication(undefined, gate);
    openBrowser.mockRejectedValueOnce(Error('Browser login cancelled by user'));
    await expect(service.signIn()).rejects.toThrow('无法完成');
    expect(accounts.login.cancel).toHaveBeenCalledExactlyOnceWith({ flowId: 'private-flow' });
    accounts.login.begin.mockRejectedValueOnce(
      Object.assign(Error('Forbidden'), { statusCode: 403 }),
    );
    await expect(service.signIn()).rejects.toThrow('无法完成');
    await expect(service.signIn()).resolves.toMatchObject({ mode: 'copilot' });
    expect(gate.denied).toBe(false);
  });
  it('登录 RPC 的系统钥匙串错误步骤与普通 OAuth 拒绝分别处理', async () => {
    const gate = new ProviderCredentialAccess('copilot');
    const { service, write } = authentication(
      [
        { kind: 'failed', reason: 'cancelled', message: 'OAuth authorization declined by user' },
        { kind: 'failed', reason: 'other', message: 'Keychain: errSecUserCanceled (-128)' },
      ],
      gate,
    );
    await expect(service.signIn()).rejects.toThrow('授权未完成');
    expect(gate.denied).toBe(false);
    await expect(service.signIn()).rejects.toMatchObject({ reason: 'denied' });
    expect(gate.denied).toBe(true);
    expect(write).not.toHaveBeenCalled();
    const unavailable = authentication(
      [{ kind: 'plaintext-consent-required' }],
      new ProviderCredentialAccess('copilot'),
    );
    await expect(unavailable.service.signIn()).rejects.toMatchObject({ reason: 'unavailable' });
    const locked = authentication(
      [{ kind: 'failed', reason: 'other', message: 'Keychain: errSecInteractionNotAllowed (-25308)' }],
      new ProviderCredentialAccess('copilot'),
    );
    await expect(locked.service.signIn()).rejects.toMatchObject({ reason: 'unavailable' });
  });
  it('不把运行时原始错误或凭据带入公开错误', async () => {
    const fixture = authentication();
    fixture.accounts.login.begin.mockRejectedValueOnce(
      Error('远端错误 credential=synthetic-secret'),
    );
    await expect(fixture.service.signIn()).rejects.toThrow('无法完成 GitHub Copilot 登录');
    await fixture.service.signIn();
    fixture.accounts.getStatus.mockRejectedValueOnce(Error('远端错误 credential=synthetic-secret'));
    await expect(fixture.service.access()).rejects.toThrow('无法检查 GitHub Copilot 授权');
    const catalog = chat(() => {});
    catalog.session.rpc.model.list.mockRejectedValueOnce(
      Error('远端错误 credential=synthetic-secret'),
    );
    await expect(catalog.service.models()).rejects.toThrow('无法获取 GitHub Copilot 模型列表');
    const streaming = chat(() => {
      throw Error('远端错误 credential=synthetic-secret');
    });
    await expect(
      streaming.service.stream(request, () => {}, new AbortController().signal),
    ).rejects.toThrow('GitHub Copilot 请求失败');
  });
  it('取消时释放尚在创建的授权流程，迟到结果不能登录', async () => {
    const { service, accounts, write } = authentication();
    let finish!: (value: any) => void;
    accounts.login.begin.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const attempt = service.signIn();
    await vi.waitFor(() => expect(accounts.login.begin).toHaveBeenCalled());
    await expect(service.signIn()).rejects.toThrow('正在进行');
    await expect(service.signOut()).rejects.toThrow('请先取消');
    service.cancel();
    await expect(attempt).rejects.toThrow('取消');
    finish({ flowId: 'late-flow' });
    await vi.waitFor(() =>
      expect(accounts.login.cancel).toHaveBeenCalledWith({ flowId: 'late-flow' }),
    );
    expect(write).not.toHaveBeenCalled();
  });
  it.each(['acknowledged', 'unconfirmed'])(
    '取消不结算的 OAuth 轮询后仍能登录，旧流程的迟到拒绝不暂停新的登录：%s',
    async (cancel) => {
      const gate = new ProviderCredentialAccess('copilot');
      const retire = vi.fn(async () => {});
      const { service, accounts, write } = authentication(undefined, gate, retire);
      let settle!: (value: unknown) => void;
      accounts.login.advance.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
      if (cancel === 'unconfirmed')
        accounts.login.cancel.mockRejectedValueOnce(Error('old flow closed'));
      const first = service.signIn();
      await vi.waitFor(() => expect(accounts.login.advance).toHaveBeenCalledOnce());
      service.cancel();
      await expect(first).rejects.toThrow('取消');
      expect(accounts.login.cancel).toHaveBeenCalledExactlyOnceWith({ flowId: 'private-flow' });
      expect(retire).toHaveBeenCalledTimes(cancel === 'unconfirmed' ? 1 : 0);
      await expect(service.signIn()).resolves.toMatchObject({ mode: 'copilot' });
      settle({ kind: 'plaintext-consent-required' });
      await Promise.resolve();
      expect(gate.denied).toBe(false);
      expect(write).toHaveBeenCalledTimes(1);
    },
  );
});

const request: ChatRequest = {
  id: 'copilot-test',
  modelId: 'account-model',
  webSearch: false,
  instructions: '回答用户问题',
  turns: [{ role: 'user', content: '为什么' }],
};
function chat(
  run: (emit: (type: string, data: any) => void) => void | Promise<void>,
  idleTimeoutMs = 5000,
  credentialAccess?: ProviderCredentialAccess,
  retire?: () => Promise<void>,
) {
  let handler: (event: any) => void = () => {};
  let eventId = 0;
  const emit = (type: string, data: any) => handler({ type, data, id: `event-${++eventId}` });
  const session = {
    sessionId: 'owned-session',
    rpc: {
      quota: { refresh: vi.fn(async (): Promise<any> => ({})) },
      account: {
        setActive: vi.fn(async (_id) => {}),
        getActive: vi.fn(async () => githubAccount),
      },
      model: { list: vi.fn(async () => ({ list: [model] })) },
    },
    on: vi.fn((callback) => {
      handler = callback;
      return () => {
        handler = () => {};
      };
    }),
    send: vi.fn(async (_options) => {
      await run(emit);
      return 'user-message';
    }),
    abort: vi.fn(async () => {}),
  };
  const model = {
    id: 'account-model',
    name: 'Account Model',
    vendor: 'Published Vendor',
    capabilities: { supports: { reasoningEffort: true } },
    supportedReasoningEfforts: ['low', 'high', 'invalid', 'none'],
  };
  const client = {
    createSession: vi.fn(async (_options) => session),
    deleteSession: vi.fn(async () => {}),
    rpc: {
      tools: {
        list: vi.fn(async () => ({
          tools: [
            { name: 'web_search' },
            { name: 'web_fetch' },
            { name: 'powershell' },
            { name: 'view' },
          ],
        })),
      },
    },
  };
  const ledger = {
    get: vi.fn(async () => ({})),
    reset: vi.fn(async () => ({})),
    add: vi.fn(async (..._args: Parameters<UsageLedger['add']>) => {}),
  };
  const access = vi.fn(async () => ({ account: 'copilot:synthetic', accountId: githubAccount.accountId }));
  const service = new CopilotChatService({
    client: async () => client as any,
    control: async () => session as any,
    access,
    ledger: ledger as any,
    idleTimeoutMs,
    credentialAccess,
    retire,
  });
  return { service, client, session, ledger, emit, access };
}
function answer(emit: (type: string, data: any) => void, content = '合成回答') {
  emit('assistant.message_delta', { messageId: 'reply', deltaContent: content });
  emit('assistant.message', { messageId: 'reply', content });
  emit('session.idle', {});
}
describe('Copilot 服务适配与本机资料边界', () => {
  it('新会话选择的账号不匹配时禁止发送正文', async () => {
    const f = chat(() => {});
    f.session.rpc.account.getActive.mockResolvedValueOnce({ ...githubAccount, accountId: 'other' });
    await expect(f.service.stream(request, () => {}, new AbortController().signal)).rejects.toThrow('账户已变更');
    expect(f.session.rpc.account.setActive).toHaveBeenCalledWith({ accountId: 'private-id' });
    expect(f.session.send).not.toHaveBeenCalled();
  });
  it('counts failed retry attempts, merges provider IDs and preserves a previously recorded event in the local ledger', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'voxcue-copilot-ledger-'));
    const ledger = new UsageLedger(directory);
    const tokens = { inputTokens: 8, outputTokens: 2, totalTokens: 10 };
    const account = 'copilot:synthetic';
    try {
      // The previous client stored this SDK event ID because there was no apiCallId.
      await ledger.add(account, 'event-4', tokens);
      const f = chat(emit => {
        const first = { model: 'gpt-5.4', providerCallId: 'failed-0', reasoningEffort: 'high', retryAttempt: 0 };
        emit('model.call_failure', first);
        emit('model.call_failure', { ...first, apiCallId: 'first-completion' });
        emit('model.call_failure', { ...first, providerCallId: 'failed-1', retryAttempt: 1 });
        const used = { model: 'claude-sonnet-4.6', providerCallId: 'succeeded', reasoningEffort: 'low', ...tokens };
        emit('assistant.usage', used);
        emit('assistant.usage', { ...used, apiCallId: 'new-completion' });
        emit('assistant.usage', { ...used, providerCallId: undefined, apiCallId: 'new-completion' });
        answer(emit);
      });
      f.ledger.add.mockImplementation((...args) => ledger.add(...args));
      const calls = new CopilotCallUsage();
      const observer = { dispatched: vi.fn(), tokens: vi.fn(), copilotCall: calls.observe.bind(calls) };
      expect((await f.service.stream(request, () => {}, new AbortController().signal, observer)).usage).toEqual(tokens);
      expect(observer.tokens.mock.calls).toEqual([['succeeded', tokens]]);
      expect(f.ledger.add.mock.calls).toEqual([[account, 'succeeded', tokens, 'event-4']]);
      const detail = calls.detail(randomUUID());
      expect(detail.calls).toEqual([
        { model: 'gpt-5.4', effort: 'high', count: 2, failedCount: 2, tokenCount: 0 },
        { model: 'claude-sonnet-4.6', effort: 'low', count: 1, failedCount: 0, tokenCount: 1, ...tokens },
      ]);
      expect(isCopilotCallUsageDetail(detail)).toBe(true);
      const { failedCount, ...missingCount } = detail.calls[0];
      expect(isCopilotCallUsageDetail({ ...detail, calls: [missingCount] })).toBe(false);
      for (const bad of [{ failedCount: 3 }, { failedCount: -1 }, { failedCount: 0.5 }, { model: 'private' }, { providerCallId: 'private' }])
        expect(isCopilotCallUsageDetail({ ...detail, calls: [{ ...detail.calls[0], ...bad }] })).toBe(false);
      await ledger.dispose();
      const reopened = new UsageLedger(directory);
      try {
        await reopened.add(account, 'succeeded', tokens);
        expect(await reopened.get(account)).toMatchObject({ ...tokens, requests: 1 });
      } finally { await reopened.dispose(); }
    } finally { await ledger.dispose(); await rm(directory, { recursive: true, force: true }); }
  });
  it('observes actual calls in auto mode even with missing tokens and protects custom endpoints', async () => {
    const f = chat(emit => {
      emit('assistant.usage', { apiCallId:'first', model:'gpt-5.4', reasoningEffort:'high' });
      emit('assistant.usage', { apiCallId:'first', model:'gpt-5.4', reasoningEffort:'high', inputTokens:8, outputTokens:1 });
      emit('assistant.usage', { providerCallId:'next', model:'claude-sonnet-4.6', reasoningEffort:'medium' });
      emit('assistant.usage', { apiCallId:'own', model:'gpt-5.4', byokKind:'remote_user', reasoningEffort:'private-effort' });
      answer(emit);
    });
    const model = (await f.session.rpc.model.list()).list[0];
    f.session.rpc.model.list.mockResolvedValue({ list:[{ ...model, id:'auto' }] });
    const observer = { dispatched:vi.fn(), tokens:vi.fn(), copilotCall:vi.fn() };
    const result = await f.service.stream({ ...request, modelId:'auto' }, () => {}, new AbortController().signal, observer);
    expect(result.usage).toEqual({ inputTokens:8, outputTokens:1, totalTokens:9 });
    expect(observer.dispatched).toHaveBeenCalledExactlyOnceWith('copilot');
    expect(observer.copilotCall.mock.calls).toEqual([
      ['first',{ model:'gpt-5.4', effort:'high' },undefined],
      ['first',{ model:'gpt-5.4', effort:'high' },result.usage],
      ['next',{ model:'claude-sonnet-4.6', effort:'medium' },undefined],
      ['own',{ model:'other', effort:'unknown' },undefined],
    ]);
  });
  it.each([false, true])('classifies empty, truncated and filtered completions independently of token reporting (%s)', async tokens => {
    for (const [code, terminal] of [
      ['length', { finishReason:'length' }], ['content_filter', { contentFilterTriggered:true }], ['empty_response', {}],
    ] as const) {
      const f = chat(emit => {
        if (code !== 'empty_response') emit('assistant.message', { messageId:'m', content:'Partial.' });
        // The provider can enrich a previously received usage event with its terminal reason.
        if (tokens) emit('assistant.usage', { apiCallId:'same', model:'gpt-5.4', inputTokens:9, outputTokens:2 });
        emit('assistant.usage', { apiCallId:'same', model:'gpt-5.4', ...terminal });
        emit('session.idle', {});
      });
      await expect(f.service.stream(request, () => {}, new AbortController().signal)).rejects.toMatchObject({
        detail: { code, ...(code === 'content_filter' ? { discardPartial: true } : {}) },
      });
      expect(f.ledger.add).toHaveBeenCalledTimes(tokens ? 1 : 0);
    }
  });
  it('keeps the terminal Copilot filter when send fails after the usage event', async () => {
    const fixture = chat(emit => {
      emit('assistant.message_delta', { messageId: 'm', deltaContent: 'partial' });
      emit('assistant.usage', { apiCallId: 'c', model: 'gpt-5.4', finishReason: 'content_filter', inputTokens: 4, outputTokens: 3 });
      emit('assistant.message_delta', { messageId: 'm', deltaContent: 'late' });
      throw Error('connection reset');
    });
    const emit = vi.fn();
    await expect(fixture.service.stream(request, emit, new AbortController().signal)).rejects.toMatchObject({
      detail: { code: 'content_filter', discardPartial: true },
    });
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'delta', text: 'late' }));
    expect(fixture.ledger.add).toHaveBeenCalledOnce();
  });
  it('withdraws a filtered draft even when the user stops before send settles', async () => {
    const controller = new AbortController();
    const fixture = chat(emit => {
      emit('assistant.message_delta', { messageId: 'm', deltaContent: 'partial' });
      emit('assistant.usage', { apiCallId: 'c', model: 'gpt-5.4', finishReason: 'content_filter', inputTokens: 4, outputTokens: 3 });
      controller.abort();
    });
    const emit = vi.fn();
    await expect(fixture.service.stream(request, emit, controller.signal)).rejects.toMatchObject({
      detail: { code: 'content_filter', discardPartial: true },
    });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'delta', text: 'partial' }));
    expect(fixture.ledger.add).toHaveBeenCalledOnce();
  });
  it('withdraws a late filtered completion while already received usage is being saved', async () => {
    const fixture = chat(emit => {
      emit('assistant.usage', { apiCallId: 'c', model: 'gpt-5.4', inputTokens: 4, outputTokens: 3 });
      answer(emit);
    });
    fixture.ledger.add.mockImplementationOnce(async () => {
      await new Promise(resolve => setImmediate(resolve));
      fixture.emit('assistant.usage', { apiCallId: 'c', model: 'gpt-5.4', finishReason: 'content_filter' });
    });
    await expect(fixture.service.stream(request, vi.fn(), new AbortController().signal)).rejects
      .toMatchObject({ detail: { code: 'content_filter', discardPartial: true } });
    expect(fixture.ledger.add).toHaveBeenCalledOnce();
  });
  it('requires independent public resolution for proxied fake IP names only', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '198.18.0.5', family: 4 }]);
    const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
    const resolve = vi.fn(async () => ['8.8.8.8']);
    const permit = webPermission(true, new AbortController().signal, resolve);
    const check = (url: string) => permit({ kind: 'url', url, intention: 'fixture' }, { sessionId: 'fixture' });
    try {
      expect(await check('https://fixture.example')).toMatchObject({ kind: 'approve-once' });
      resolve.mockResolvedValueOnce(['10.0.0.1']);
      expect(await check('https://fixture.example')).toMatchObject({ kind: 'reject' });
      expect(await check('https://198.18.0.5')).toMatchObject({ kind: 'reject' });
      lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
      expect(await check('https://fixture.example')).toMatchObject({ kind: 'reject' });
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally { lookup.mockRestore(); interfaces.mockRestore(); }
  });
  it('rechecks mixed fake and public addresses and never discards private answers', async () => {
    const fake = { address: '198.19.0.7', family: 4 };
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([fake, { address: '8.8.8.8', family: 4 }]);
    const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
    const resolve = vi.fn(async () => ['8.8.8.8']);
    const permit = webPermission(true, new AbortController().signal, resolve);
    const check = () => permit({ kind: 'url', url: 'https://fixture.example', intention: 'fixture' }, { sessionId: 'fixture' });
    try {
      expect(await check()).toMatchObject({ kind: 'approve-once' });
      resolve.mockResolvedValueOnce([fake.address]);
      expect(await check()).toMatchObject({ kind: 'reject' });
      lookup.mockResolvedValue([fake, { address: '10.0.0.1', family: 4 }]);
      expect(await check()).toMatchObject({ kind: 'reject' });
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally { lookup.mockRestore(); interfaces.mockRestore(); }
  });
  it('checks both DNS results and literal addresses against current connected networks', async () => {
    const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
    const delayed = Promise.withResolvers<{ address: string; family: number }[]>();
    const lookup = vi.spyOn(dns, 'lookup').mockReturnValue(delayed.promise);
    const permit = webPermission(true, new AbortController().signal);
    const check = async (url: string, redirectedFrom?: string) => (await permit(
      { kind: 'url', url, intention: 'fixture', redirectedFrom }, { sessionId: 'fixture' },
    )).kind;
    function nic(address: string, cidr: string | null): os.NetworkInterfaceInfo {
      const info = { address, cidr, internal: false, mac: '', netmask: '' };
      return address.includes(':') ? { ...info, family: 'IPv6', scopeid: 0 } : { ...info, family: 'IPv4' };
    }
    try {
      const changing = check('https://[2606:4700:1::1]', 'https://origin.example');
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      interfaces.mockReturnValue({ fixture: [
        nic('2606:4700:1::9', '2606:4700:1::9/64'), nic('11.21.31.41', '11.21.31.41/24'),
        nic('12.21.31.41', '12.21.31.41/0'), nic('2606:4700:2::7', '2606:4700:2::7/1'),
        nic('13.21.31.41', null), nic('14.21.31.41', '14.21.31.41/99'),
      ] });
      delayed.resolve([{ address: '8.8.8.8', family: 4 }]);
      expect(await changing).toBe('reject');
      for (const host of ['11.21.31.41', '11.21.31.99', '12.21.31.41', '13.21.31.41', '14.21.31.41',
        '[2606:4700:1::9]', '[2606:4700:1::a]', '[2606:4700:2::7]'])
        expect(await check('https://' + host)).toBe('reject');
      for (const host of ['11.21.32.99', '12.21.31.42', '14.21.31.42', '[2606:4700:2::1]'])
        expect(await check('https://' + host)).toBe('approve-once');
      lookup.mockResolvedValue([{ address: '11.21.31.64', family: 4 }]);
      expect(await check('https://fixture.example')).toBe('reject');
      interfaces.mockImplementation(() => { throw Error('interfaces unavailable'); });
      expect(await check('https://8.8.8.8')).toBe('reject');
    } finally {
      delayed.resolve([]);
      lookup.mockRestore();
      interfaces.mockRestore();
    }
  });
  it('retains DNS capacity until the OS resolver finishes even when permission has timed out', async () => {
    const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
    const slow = Promise.withResolvers<{ address: string; family: number }[]>();
    const lookup = vi.spyOn(dns, 'lookup').mockReturnValue(slow.promise);
    const timeout = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal).mockReturnValueOnce(timeout.signal);
    const permit = webPermission(true, new AbortController().signal);
    const check = (host: string) => permit({ kind: 'url', url: 'https://' + host, intention: 'test' }, { sessionId: 'fixture' });
    try {
      const first = check('one.example'), second = check('two.example');
      expect(lookup).toHaveBeenCalledTimes(2);
      timeout.abort();
      await expect(Promise.all([first, second])).resolves.toEqual([{ kind: 'reject' }, { kind: 'reject' }]);
      lookup.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
      expect(await check('three.example')).toEqual({ kind: 'reject' });
      expect(lookup).toHaveBeenCalledTimes(2);
      slow.resolve([{ address: '8.8.8.8', family: 4 }]);
      await slow.promise;
      expect(await check('three.example')).toEqual({ kind: 'approve-once' });
      expect(lookup).toHaveBeenCalledTimes(3);
    } finally {
      slow.resolve([]);
      clock.mockRestore();
      lookup.mockRestore();
      interfaces.mockRestore();
    }
  });
  it('only approves active web tools for public destinations and rechecks both ends of redirects', async () => {
    const interfaces = vi.spyOn(os, 'networkInterfaces').mockReturnValue({});
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
    const controller = new AbortController();
    const fixture = chat(() => {});
    const pending = fixture.service.stream({ ...request, webSearch: true }, () => {}, controller.signal);
    try {
      await vi.waitFor(() => expect(fixture.session.send).toHaveBeenCalledOnce());
      const permit = fixture.client.createSession.mock.calls[0][0].permissions.onRequest;
      const check = async (url: string, extra = {}) => (await permit({ kind: 'url', url, ...extra })).kind;
      for (const url of ['https://127.0.0.1', 'http://[::1]', 'http://[::ffff:192.168.0.1]',
        'https://localhost.', 'https://printer.local', 'https://printer', 'https://user:pass@site.example',
        'https://[2001:db8::1]', 'http://0.0.0.0', 'file:///sample.txt'])
        expect(await check(url)).toBe('reject');
      expect(await check('https://site.example', { managedApprovalRequired: true })).toBe('reject');
      expect(await check('https://site.example', { requestSandboxBypass: true })).toBe('reject');
      expect(lookup).not.toHaveBeenCalled();
      expect(await check('https://site.example', { redirectedFrom: 'https://origin.example' })).toBe('approve-once');
      expect(await check('https://[2606:4700:4700::1111]')).toBe('approve-once');
      expect(await check('https://site.example', { redirectedFrom: 'http://localhost' })).toBe('reject');
      lookup.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: 'fd00::1', family: 6 }]);
      expect(await check('https://mixed.example', { redirectedFrom: 'https://origin.example' })).toBe('reject');
      lookup.mockRejectedValueOnce(Error('unavailable'));
      expect(await check('https://unknown.example')).toBe('reject');
      const late = Promise.withResolvers<{ address: string; family: number }[]>();
      lookup.mockReturnValueOnce(late.promise);
      const lateDecision = check('https://late.example');
      answer(fixture.emit);
      await pending;
      late.resolve([{ address: '8.8.8.8', family: 4 }]);
      expect(await lateDecision).toBe('reject');
      expect(await check('https://site.example')).toBe('reject');
    } finally {
      controller.abort();
      await pending.catch(() => {});
      lookup.mockRestore();
      interfaces.mockRestore();
    }
  });
  it('preserves binary attachment bytes and can cancel their encoding before SDK send', async () => {
    const bytes = new Uint8Array(2 * 1024 * 1024 + 4).fill(123).subarray(1);
    const input = { ...request, turns: [{ ...request.turns[0], files: [{ name: 'fixture.png', bytes }] }] };
    const first = chat(answer);
    await first.service.stream(input, () => {}, new AbortController().signal);
    expect(first.session.send.mock.calls[0][0].attachments[0].data === Buffer.from(bytes).toString('base64')).toBe(true);
    const next = chat(answer);
    const cancel = new AbortController();
    const subscribe = next.session.on.getMockImplementation()!;
    next.session.on.mockImplementationOnce(callback => {
      setImmediate(() => cancel.abort());
      return subscribe(callback);
    });
    await expect(next.service.stream(input, () => {}, cancel.signal)).rejects.toBeDefined();
    expect(next.session.send).not.toHaveBeenCalled();
  });
  it('does not delay a new answer behind a stalled quota refresh for the full RPC timeout', async () => {
    const fixture = chat(emit => answer(emit), 5000, new ProviderCredentialAccess('copilot'));
    const quota = Promise.withResolvers<object>();
    fixture.session.rpc.quota.refresh.mockReturnValueOnce(quota.promise);
    const reading = fixture.service.accountUsage().catch(() => {});
    await vi.waitFor(() => expect(fixture.session.rpc.quota.refresh).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    const stream = fixture.service.stream(request, () => {}, new AbortController().signal);
    try {
      await vi.advanceTimersByTimeAsync(2500);
      expect(fixture.session.send).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      quota.resolve({});
      await Promise.all([stream, reading]);
    }
  });
  it('rejects a catalog if the account ID changes during discovery under the same login', async () => {
    const fixture = chat(() => {});
    fixture.session.rpc.model.list.mockImplementationOnce(async () => {
      fixture.access.mockResolvedValue({ account: 'copilot:synthetic', accountId: 'other' });
      return { list: [] };
    });
    await expect(fixture.service.models()).rejects.toThrow('账户已变更');
  });
  it('does not reuse cached models across account IDs under the same login', async () => {
    const fixture = chat(() => {});
    await fixture.service.models();
    fixture.access.mockResolvedValue({ account: 'copilot:synthetic', accountId: 'other' });
    await fixture.service.models();
    expect(fixture.session.rpc.model.list).toHaveBeenCalledTimes(2);
  });
  it('does not start identity or model RPCs on an expired catalog during an answer', async () => {
    const fixture = chat(() => {});
    const stream = fixture.service.stream(request, () => {}, new AbortController().signal);
    await vi.waitFor(() => expect(fixture.session.send).toHaveBeenCalledOnce());
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600000);
    const catalog = fixture.service.models();
    await new Promise(resolve => setImmediate(resolve));
    const calls = fixture.session.rpc.model.list.mock.calls.length;
    now.mockRestore();
    answer(fixture.emit);
    await Promise.all([stream, catalog]);
    expect(calls).toBe(1);
  });
  it('keeps a background model refresh off the runtime used by a live answer', async () => {
    const retire = vi.fn(async () => {});
    const fixture = chat(() => {}, 5000, new ProviderCredentialAccess('copilot'), retire);
    const stream = fixture.service.stream(request, () => {}, new AbortController().signal);
    await vi.waitFor(() => expect(fixture.session.send).toHaveBeenCalledOnce());
    const catalog = fixture.service.models(true);
    await new Promise(resolve => setImmediate(resolve));
    const calls = fixture.session.rpc.model.list.mock.calls.length;
    answer(fixture.emit);
    await stream;
    await expect(catalog).resolves.toHaveLength(1);
    expect(calls).toBe(1);
    expect(retire).not.toHaveBeenCalled();
  });
  it('defers an expired background catalog during a long Copilot answer and retries on the next tick', async () => {
    const fixture = chat(() => {}, 900_000);
    const events = new EventTarget();
    const chatModels = vi.fn(async (force: boolean) => {
      try { return { ok: true, models: await fixture.service.models(force), destination: 'copilot' }; }
      catch (error) { return { ok: false, error: publicFailure(error) }; }
    });
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      desktop: { chatModels, chatAccountUsage: async () => ({ ok: true, usage: null }) },
      setInterval, addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    });
    const state = useChatConnection.getState;
    await state().load(true, false, 'copilot');
    const original = state().models;
    const stop = state().watchUsage();
    const stream = fixture.service.stream(request, () => {}, new AbortController().signal);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.session.send).toHaveBeenCalledOnce();
      const timeout = new AbortController();
      vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
      await vi.advanceTimersByTimeAsync(CHAT_MODEL_CATALOG_TTL_MS);
      expect(chatModels).toHaveBeenCalledTimes(2);
      timeout.abort(new DOMException('Timed out', 'TimeoutError'));
      await vi.advanceTimersByTimeAsync(0);
      expect(state()).toMatchObject({ models: original, catalogVerified: true, error: null });
      expect(fixture.session.rpc.model.list).toHaveBeenCalledOnce();
      answer(fixture.emit);
      await stream;
      fixture.session.rpc.model.list.mockRejectedValueOnce(Error('offline'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fixture.session.rpc.model.list).toHaveBeenCalledTimes(2);
      expect(state()).toMatchObject({ models: [], catalogVerified: false, error: expect.any(String) });
    } finally {
      answer(fixture.emit);
      await stream;
      stop();
      await state().load(false);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  it.each(['quota', 'catalog'])('bounds %s waiting while a stream remains active', async operation => {
    const fixture = chat(() => {});
    const stream = fixture.service.stream(request, () => {}, new AbortController().signal);
    await vi.waitFor(() => expect(fixture.session.send).toHaveBeenCalledOnce());
    const timeout = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    try {
      const pending = operation === 'quota' ? fixture.service.accountUsage() : fixture.service.models(true);
      const usage = pending.then(() => 'done', () => 'expired');
      timeout.abort();
      const result = await Promise.race([usage, new Promise(resolve => setImmediate(() => resolve('waiting')))]);
      expect(result).toBe('expired');
    } finally {
      spy.mockRestore();
      answer(fixture.emit);
      await stream;
    }
  });
  it('keeps background quota RPCs outside active streams and resumes after idle', async () => {
    const fixture = chat(() => {}, 5000, new ProviderCredentialAccess('copilot'));
    const stream = fixture.service.stream(request, () => {}, new AbortController().signal);
    await vi.waitFor(() => expect(fixture.session.send).toHaveBeenCalledOnce());
    const usage = fixture.service.accountUsage().catch(() => undefined);
    await new Promise(resolve => setImmediate(resolve));
    expect(fixture.session.rpc.quota.refresh).not.toHaveBeenCalled();
    answer(fixture.emit);
    await stream;
    await usage;
    expect(fixture.session.rpc.quota.refresh).toHaveBeenCalledOnce();
  });
  it('does not start a stream between quota RPCs and allows cancellation while waiting', async () => {
    const fixture = chat(emit => answer(emit));
    let finish!: () => void;
    fixture.session.rpc.quota.refresh.mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve({}); }),
    );
    const usage = fixture.service.accountUsage().catch(() => undefined);
    await vi.waitFor(() => expect(fixture.session.rpc.quota.refresh).toHaveBeenCalledOnce());
    const cancel = new AbortController();
    const first = fixture.service.stream(request, () => {}, cancel.signal);
    const second = fixture.service.stream(request, () => {}, new AbortController().signal);
    await new Promise(resolve => setImmediate(resolve));
    expect(fixture.client.createSession).not.toHaveBeenCalled();
    cancel.abort();
    await expect(first).rejects.toBeDefined();
    finish();
    await usage;
    await expect(second).resolves.toMatchObject({ answerText: '合成回答' });
    expect(fixture.session.send).toHaveBeenCalledOnce();
  });
  it('超时额度 RPC 退休后释放模型队列，迟到的旧运行时权限错误不暂停新请求', async () => {
    const timeout = new AbortController();
    const realTimeout = AbortSignal.timeout;
    const timeoutFactory = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((milliseconds) =>
        milliseconds === 15000 ? timeout.signal : realTimeout(milliseconds),
      );
    try {
      const gate = new ProviderCredentialAccess('copilot');
      let retired!: () => void, late!: (reason: Error) => void;
      const retire = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            retired = resolve;
          }),
      );
      const fixture = chat(() => {}, 5000, gate, retire);
      fixture.session.rpc.quota.refresh.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            late = reject;
          }),
      );
      const read = fixture.service.accountUsage().catch((error) => error);
      await vi.waitFor(() => expect(fixture.session.rpc.quota.refresh).toHaveBeenCalledOnce());
      const catalog = fixture.service.models();
      timeout.abort();
      await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce());
      expect(fixture.session.rpc.model.list).not.toHaveBeenCalled();
      retired();
      await expect(read).resolves.toBeInstanceOf(Error);
      await expect(catalog).resolves.toHaveLength(1);
      late(Error('Keychain: errSecUserCanceled'));
      await Promise.resolve();
      expect(gate.denied).toBe(false);
    } finally {
      timeoutFactory.mockRestore();
    }
  });
  it('模型 RPC 明确报告系统存储拒绝后，主动发送与后台额度查询共享暂停状态', async () => {
    const gate = new ProviderCredentialAccess('copilot');
    const fixture = chat(() => {}, 5000, gate);
    fixture.session.rpc.model.list.mockRejectedValueOnce(Error('OSStatus -25308'));
    await expect(fixture.service.models()).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
    await expect(fixture.service.accountUsage()).rejects.toBeInstanceOf(
      ProviderCredentialUnavailable,
    );
    await expect(
      fixture.service.stream(request, () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
    expect(fixture.session.rpc.model.list).toHaveBeenCalledTimes(1);
    expect(fixture.client.createSession).not.toHaveBeenCalled();
  });
  it('远端会话权限错误不被当作本地钥匙串拒绝', async () => {
    const gate = new ProviderCredentialAccess('copilot');
    const fixture = chat(
      (emit) =>
        emit('session.error', {
          errorType: 'authorization',
          statusCode: 403,
          message: 'Keychain: errSecAuthFailed',
        }),
      5000,
      gate,
    );
    await expect(
      fixture.service.stream(request, () => {}, new AbortController().signal),
    ).rejects.toMatchObject({ detail: { status: 403, code: 'copilot_authorization' } });
    expect(gate.denied).toBe(false);
    await expect(fixture.service.models()).resolves.toHaveLength(1);
  });
  it('发送时拒绝钥匙串后不再向被终止的运行时发送清理 RPC', async () => {
    const gate = new ProviderCredentialAccess('copilot');
    const fixture = chat(() => {}, 5000, gate);
    fixture.session.send.mockRejectedValueOnce(Error('Keychain: errSecUserCanceled'));
    await expect(
      fixture.service.stream(request, () => {}, new AbortController().signal),
    ).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
    expect(fixture.session.abort).not.toHaveBeenCalled();
    expect(fixture.client.deleteSession).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    '基于模型知识的技能无需搜索来源；工具能力缺失仍可回答：%s',
    async (toolsAvailable) => {
      const skills = [{ id: 'topic', title: 'Topic', content: 'Model knowledge', sources: [] }];
      const content = JSON.stringify({
        answer: 'Review this proposal.',
        changes: { skills },
        skillScope: 'topic',
      });
      const fixture = chat((emit) => answer(emit, content));
      if (!toolsAvailable) fixture.client.rpc.tools.list.mockResolvedValue({ tools: [] });
      const result = await fixture.service.stream(
        {
          ...request,
          webSearch: true,
          profile: { name: '', background: '', jobDescription: '' },
          turns: [
            { role: 'assistant', content: 'Add a Kafka skill?' },
            { role: 'user', content: 'yes' },
          ],
        },
        () => {},
        new AbortController().signal,
      );
      expect(result.profileChanges?.skills).toEqual(skills);
      expect(result.skillSourceIssues).toBeUndefined();
      const config = fixture.client.createSession.mock.calls[0][0];
      expect(config.systemMessage.content).toContain('根据任务判断是否需要使用');
      expect(config.systemMessage.content).not.toContain('否则不要新增或改写技能');
      expect(config.tools.availableTools).toEqual(toolsAvailable ? ['web_search', 'web_fetch'] : []);
      expect(config.permissions.onRequest({ kind: 'read', path: 'C:/private' })).toEqual({
        kind: 'reject',
      });
    },
  );
  it('使用账户真实目录及其供应商；无搜索时没有网页或本机工具，私有推理不出 IPC', async () => {
    const { service, client, ledger } = chat((emit) => {
      emit('assistant.reasoning_delta', {
        reasoningId: 'private',
        deltaContent: 'PRIVATE THINKING',
      });
      for (let i = 0; i < 2; i++)
        emit('assistant.usage', { apiCallId: 'same-call', inputTokens: 12, outputTokens: 8 });
      answer(emit);
    });
    const events: ChatEvent[] = [];
    expect((await service.models())[0]).toMatchObject({
      reasoningEfforts: ['low', 'high'],
      provider: { id: 'copilot', modelVendor: 'Published Vendor' },
    });
    const result = await service.stream(
      { ...request, effort: 'low' },
      (event) => events.push(event),
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      answerText: '合成回答',
      provider: { id: 'copilot', modelName: 'Account Model' },
      usage: { totalTokens: 20 },
    });
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
    expect(client.rpc.tools.list).not.toHaveBeenCalled();
    const config = client.createSession.mock.calls[0][0];
    expect(config).toMatchObject({
      tools: { availableTools: [] },
      skills: { enabled: false },
      git: { enableHostGitOperations: false },
    });
    expect(config).not.toHaveProperty('cloud');
    expect(config).not.toHaveProperty('reasoningSummary');
    expect(config.permissions.onRequest({ kind: 'read', path: 'C:/private' })).toEqual({
      kind: 'reject',
    });
    expect(ledger.add).toHaveBeenCalledTimes(1);
    expect(ledger.add).toHaveBeenCalledWith('copilot:synthetic', 'same-call', {
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    });
    expect(client.deleteSession).toHaveBeenCalledWith('owned-session');
  });
  it('Copilot 提案误把技能范围和来源清单写进 changes 时仍可保存，其他未知字段按名称报错', async () => {
    const profile = { name: '', background: '已确认简历', jobDescription: '已确认 JD' };
    const skills = [{ id: 'skill', title: '核心技能', content: '精简技能说明', sources: [] }];
    const nested = JSON.stringify({ answer: '请确认提案', changes: { skills, skillScope: 'all', sources: [] } });
    const accepted = await chat((emit) => answer(emit, nested)).service.stream(
      { ...request, profile }, () => {}, new AbortController().signal,
    );
    expect(accepted.profileChanges).toEqual({ skills });
    const unknown = JSON.stringify({ answer: '请确认提案', changes: { targetRole: '硬件工程师' }, skillScope: null });
    await expect(chat((emit) => answer(emit, unknown)).service.stream(
      { ...request, profile }, () => {}, new AbortController().signal,
    )).rejects.toThrow('资料更新包含未知字段：targetRole。');
    expect(profile.jobDescription).toBe('已确认 JD');
  });
  it('Copilot 技能缺少来源或 id 不规范时修正后可保存，正文问题按技能报错', async () => {
    const profile = { name: '', background: '已确认简历', jobDescription: '已确认 JD' };
    const skills = [
      { id: '机器人闭环控制', title: '机器人闭环控制与硬件集成', content: '岗位相关重点' },
      { id: 'embedded', title: '嵌入式运动控制', content: '岗位相关重点二', sources: null },
    ];
    const content = JSON.stringify({ answer: '请确认提案', changes: { skills }, skillScope: 'all' });
    const accepted = await chat((emit) => answer(emit, content)).service.stream(
      { ...request, profile }, () => {}, new AbortController().signal,
    );
    expect(accepted.profileChanges?.skills).toEqual([
      { id: 'skill-1', title: '机器人闭环控制与硬件集成', content: '岗位相关重点', sources: [] },
      { id: 'embedded', title: '嵌入式运动控制', content: '岗位相关重点二', sources: [] },
    ]);
    const empty = JSON.stringify({ answer: '请确认提案', changes: { skills: [{ ...skills[1], content: '' }] }, skillScope: 'all' });
    await expect(chat((emit) => answer(emit, empty)).service.stream(
      { ...request, profile }, () => {}, new AbortController().signal,
    )).rejects.toThrow('技能「嵌入式运动控制」的正文为空或超过 6000 个字符，未修改个人信息。');
  });
  it('结构化资料完整校验后才返回提案；只认实际搜索工具提供的来源', async () => {
    const profile = { name: '', background: '已确认简历', jobDescription: '已确认 JD', skills: [] };
    const changes = {
      ...Object.fromEntries(profileFields.map((key) => [key, null])),
      skills: [
        {
          id: 'skill',
          title: '核心技能',
          content: '精简技能说明',
          sources: [{ title: '模型标题', url: 'https://example.com/docs#section' }],
        },
      ],
    };
    const content = JSON.stringify({ answer: '请确认提案', changes });
    const { service, client } = chat((emit) => {
      emit('tool.execution_start', { toolCallId: 'search', toolName: 'web_search' });
      emit('tool.execution_complete', {
        toolCallId: 'search',
        success: true,
        result: {
          citableSources: [
            { url: 'https://example.com/docs?utm_source=search', title: '真实工具标题' },
          ],
        },
      });
      answer(emit, content);
    });
    const result = await service.stream(
      { ...request, profile, profileTask: 'skills', webSearch: true },
      () => {},
      new AbortController().signal,
    );
    expect(result.profileChanges?.skills?.[0].sources).toEqual([
      { url: 'https://example.com/docs?utm_source=search', title: '真实工具标题' },
    ]);
    expect(client.createSession.mock.calls[0][0].tools.availableTools).toEqual([
      'web_search',
      'web_fetch',
    ]);
    const noSearch = chat((emit) => answer(emit, content));
    const unverified = await noSearch.service.stream(
      { ...request, profile, webSearch: true },
      () => {},
      new AbortController().signal,
    );
    expect(unverified.skillSourceIssues).toMatchObject([
      { skillId: 'skill', reason: 'search_incomplete' },
    ]);
    expect(unverified.profileChanges?.skills?.[0].sources).toEqual([]);
    expect(unverified.warning).toBeUndefined();
  });
  it('取消后忽略迟到数据并释放会话，未收到终止事件的连接会超时', async () => {
    const fixture = chat(async () => {});
    const events: ChatEvent[] = [];
    const controller = new AbortController();
    const pending = fixture.service.stream(
      request,
      (event) => events.push(event),
      controller.signal,
    );
    await vi.waitFor(() => expect(fixture.session.send).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    const count = events.length;
    answer(fixture.emit, 'LATE');
    expect(events).toHaveLength(count);
    expect(fixture.client.deleteSession).toHaveBeenCalled();
    const timeout = chat(async () => {}, 10);
    await expect(
      timeout.service.stream(request, () => {}, new AbortController().signal),
    ).rejects.toThrow('长时间未返回数据');
  });
  it('一个会话在创建时被取消、另一个被模型拒绝，均不停止仍在回答的会话', async () => {
    const retire = vi.fn(async () => {});
    const live = chat(() => {}, 5000, new ProviderCredentialAccess('copilot'), retire);
    const cancelled = chat(() => {});
    const denied = chat(() => {});
    cancelled.session.sessionId = 'cancelled-session';
    denied.session.sessionId = 'denied-session';
    const creating = Promise.withResolvers<typeof cancelled.session>();
    live.client.createSession.mockResolvedValueOnce(live.session)
      .mockReturnValueOnce(creating.promise).mockResolvedValueOnce(denied.session);
    const received: ChatEvent[] = [];
    const controller = new AbortController();
    const active = live.service.stream(request, value => received.push(value), controller.signal);
    try {
      await vi.waitFor(() => expect(live.session.send).toHaveBeenCalledOnce());
      const stop = new AbortController();
      const second = live.service.stream({ ...request, id: 'cancel' }, () => {}, stop.signal);
      await vi.waitFor(() => expect(live.client.createSession).toHaveBeenCalledTimes(2));
      stop.abort();
      await expect(second).rejects.toBeDefined();
      expect(retire).not.toHaveBeenCalled();
      creating.resolve(cancelled.session);
      await vi.waitFor(() => expect(live.client.deleteSession).toHaveBeenCalledWith('cancelled-session'));
      expect(cancelled.session.send).not.toHaveBeenCalled();

      const third = live.service.stream({ ...request, id: 'denied' }, () => {}, controller.signal);
      await vi.waitFor(() => expect(denied.session.send).toHaveBeenCalledOnce());
      denied.emit('session.error', { errorType: 'authorization' });
      await expect(third).rejects.toMatchObject({ detail: { status: 403 } });
      expect(live.session.abort).not.toHaveBeenCalled();
      answer(live.emit, 'still active');
      await expect(active).resolves.toMatchObject({ answerText: 'still active' });
      expect(received.every(event => event.id === request.id)).toBe(true);
      expect(live.session.rpc.model.list).toHaveBeenCalledTimes(1);
      await live.service.models();
      expect(live.session.rpc.model.list).toHaveBeenCalledTimes(2);
      expect(retire).not.toHaveBeenCalled();
    } finally {
      creating.resolve(cancelled.session);
      controller.abort();
      await active.catch(() => {});
    }
  });
  it('模型/服务选择不能通过另一个模型 ID 串到 ChatGPT', async () => {
    const first = { ...chat(() => {}).service, models: vi.fn(async () => []) } as any;
    const second = { ...chat(() => {}).service, models: vi.fn(async () => []) } as any;
    let selected = first;
    const router = new SelectedChatService(() => selected);
    await router.models();
    selected = second;
    await router.models();
    expect(first.models).toHaveBeenCalledOnce();
    expect(second.models).toHaveBeenCalledOnce();
    const fixture = chat(() => {});
    await expect(
      fixture.service.stream(
        { ...request, modelId: 'other-service-model' },
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toThrow('当前不可用');
    expect(fixture.session.send).not.toHaveBeenCalled();
  });
});
