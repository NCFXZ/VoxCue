import { registerKnowledgeIpc } from '../../../shared/electron/ipc/knowledge';
import { requireWindowFrame } from '../../../shared/electron/ipc/handle';
import { registerApiConnectionIpc } from '../../../shared/electron/ipc/apiConnections';
import { registerUpdateIpc } from '../../../shared/electron/ipc/updates';
import { registerAnnouncementIpc } from '../../../shared/electron/ipc/announcements';
import type { AnnouncementService } from '../../../shared/electron/backend/announcements';
import { registerComponentIpc } from '../../../shared/electron/ipc/components';
import type { ComponentService } from '../../../shared/electron/backend/components/service';
import { registerScreenCaptureIpc } from '../../../shared/electron/ipc/screenCapture';
import type { UpdateService } from '../../../shared/electron/backend/updates/service';
import type { KnowledgeCoordinator } from '../../../shared/electron/application/knowledge';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopAPI } from '../../../shared/electron/contracts/desktop';
import type { AIChatService, ChatCompletion } from '../../../shared/electron/backend/chat/ports';
import { emptyUsage } from '../../../shared/electron/contracts/chat';
import { defaultShortcuts } from '../../../shared/electron/contracts/shortcuts';
import { EventEmitter } from 'node:events';

it('accepts appearance reads from the allowed windows’ main frames only', () => {
  const window = () => ({ webContents: { mainFrame: {} } }) as Pick<Electron.BrowserWindow, 'webContents'>;
  const login = window(), main = window(), interview = window(), shortcuts = window();
  const allowed = [login, main, interview, shortcuts, null];
  const read = (win: ReturnType<typeof window>, frame: unknown) =>
    requireWindowFrame({ sender: win.webContents, senderFrame: frame } as Electron.IpcMainInvokeEvent, allowed);
  for (const win of [login, main, interview, shortcuts]) {
    expect(() => read(win, win.webContents.mainFrame)).not.toThrow();
    expect(() => read(win, {})).toThrow('Unauthorized frame');
    expect(() => read(win, null)).toThrow('Unauthorized frame');
  }
  const foreign = window();
  expect(() => read(foreign, foreign.webContents.mainFrame)).toThrow('Unauthorized window');
});

const bridge = vi.hoisted(() => ({
  api: undefined as DesktopAPI | undefined,
  invoke: vi.fn(async (..._args: unknown[]) => undefined),
  send: vi.fn(),
  listeners: new Map<string, (...args: any[]) => void>(),
  handlers: new Map<string, (...args: any[]) => any>(),
}));
vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, value: DesktopAPI) => {
      bridge.api = value;
    },
  },
  ipcRenderer: {
    invoke: bridge.invoke,
    send: bridge.send,
    on: (channel: string, listener: (...args: any[]) => void) =>
      bridge.listeners.set(channel, listener),
    removeListener: (channel: string, listener: (...args: any[]) => void) => {
      if (bridge.listeners.get(channel) === listener) bridge.listeners.delete(channel);
    },
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) =>
      bridge.handlers.set(channel, handler),
  },
}));
import '../../../shared/electron/preload';
import { registerHistoryIpc } from '../../../shared/electron/ipc/history';
import { registerChatIpc } from '../../../shared/electron/ipc/chat';
import { registerInterviewIpc } from '../../../shared/electron/ipc/interview';
import {
  registerInterviewShortcutsIpc,
  registerShortcutSettingsIpc,
} from '../../../shared/electron/ipc/interviewShortcuts';
import { registerInterviewImageIpc } from '../../../shared/electron/ipc/interviewImages';
import type { InterviewImageStore } from '../../../shared/electron/backend/interview/images';
import { ChatServiceError } from '../../../shared/electron/backend/chat/errors';
import { InterviewContext } from '../../../shared/electron/application/interviewContext';
import {
  validateInterviewConfiguration,
  validateInterviewModel,
} from '../../../shared/electron/application/speech';
import { defaultInterviewConfiguration } from '../../../shared/src/services/speech';
import { registerTelemetryIpc } from '../../../shared/electron/ipc/telemetry';
import type { Telemetry } from '../../../shared/electron/backend/telemetry/service';

describe('announcement IPC boundary', () => {
  it('only reads the fixed feed for the owned main frame and uses the trusted account state', async () => {
    const sender = { mainFrame: {} };
    let signedIn = false;
    const service = { read: vi.fn(async () => ({ ok: true, announcements: [] })) };
    registerAnnouncementIpc(service as unknown as AnnouncementService, event => {
      if (event.sender !== sender) throw Error('Unauthorized window');
    }, () => signedIn);
    const route = bridge.handlers.get('announcements:read')!;
    const event = { sender, senderFrame: sender.mainFrame };
    expect(() => route({ sender: {}, senderFrame: {} })).toThrow('Unauthorized window');
    expect(() => route({ sender, senderFrame: {} })).toThrow('Unauthorized frame');
    expect(() => route(event, { url: 'https://elsewhere.test/', signedIn: true })).toThrow();
    await route(event);
    expect(service.read).toHaveBeenLastCalledWith(false);
    signedIn = true;
    await route(event);
    expect(service.read).toHaveBeenLastCalledWith(true);
    await bridge.api!.announcements();
    expect(bridge.invoke).toHaveBeenLastCalledWith('announcements:read');
  });
});

describe('statistics IPC boundary', () => {
  it('accepts only fixed signals from the owning main frame and never accepts caller identity/content', () => {
    const login = { mainFrame: {} },
      main = { mainFrame: {} },
      interview = { mainFrame: {} };
    const telemetry = {
      usable: vi.fn(),
      recordDetail: vi.fn(),
      activity: vi.fn(),
      manualQuestion: vi.fn(),
      saved: vi.fn(),
    };
    registerTelemetryIpc({
      telemetry: telemetry as unknown as Telemetry,
      requireEntry(e) {
        if (![login, main].includes(e.sender as any)) throw Error('Entry only');
      },
      requireMain(e) {
        if (e.sender !== main) throw Error('Main only');
      },
      requireInterview(e) {
        if (e.sender !== interview) throw Error('Interview only');
      },
    });
    const route = bridge.handlers.get('telemetry:signal')!;
    const event = (sender: any) => ({ sender, senderFrame: sender.mainFrame });
    route(event(login), { type: 'ready' });
    route(event(main), { type: 'feature', feature: 'history_view' });
    route(event(interview), { type: 'manual_question' });
    route(event(interview), { type: 'interview_saved', saved: true });
    const selection = { type: 'speech_service_selection', target: 'speech_openai', action: 'enable' };
    route(event(main), selection);
    expect(telemetry.recordDetail).toHaveBeenCalledExactlyOnceWith({
      type: 'service_configuration', target: 'speech_openai', action: 'enable', outcome: 'success',
    });
    expect(() => route(event(interview), selection)).toThrow('Main only');
    expect(telemetry.usable).toHaveBeenCalledOnce();
    expect(telemetry.activity).toHaveBeenCalledWith('history_view');
    expect(telemetry.manualQuestion).toHaveBeenCalledOnce();
    expect(telemetry.saved).toHaveBeenCalledWith(true);
    expect(() => route({ sender: main, senderFrame: {} }, { type: 'ready' })).toThrow(
      'Unauthorized',
    );
    expect(() => route(event(login), { type: 'feature', feature: 'history_view' })).toThrow(
      'Main only',
    );
    expect(() => route(event(main), { type: 'interview_saved', saved: true })).toThrow(
      'Interview only',
    );
    for (const signal of [
      { ...selection, target: 'ai_server' }, { ...selection, action: 'validate' }, { ...selection, action: 'select' }, { ...selection, id: 'private' },
      { type: 'feature', feature: 'history_view', userId: 'spoofed' },
      { type: 'ready', text: 'private' },
      { type: 'feature', feature: 'private' },
    ])
      expect(() => route(event(main), signal)).toThrow('Invalid telemetry');
    expect(() => route(event(main), { type: 'ready' }, {})).toThrow('Invalid telemetry');
  });
});

describe('归档截图 IPC', () => {
  it('仅授权主frame可读取有界ID，只有主窗口可保存/删除；不泄露本地路径', async () => {
    const main = { mainFrame: {} },
      floating = { mainFrame: {} };
    const store = {
      read: vi.fn(async () => 'data:image/png;base64,eA=='),
      syncImage: vi.fn(async () => ({ hash: '1'.repeat(64) })),
      preview: vi.fn(async () => 'data:image/jpeg;base64,eA=='),
      original: vi.fn(async () => ({ bytes: Buffer.from('original'), extension: 'png' as const })),
      remove: vi.fn(async () => {}),
    };
    const saveFile = vi.fn(async () => true);
    registerInterviewImageIpc({
      store: store as unknown as InterviewImageStore,
      saveFile,
      requireReader(event) {
        if (![main, floating].includes(event.sender as any)) throw Error('Unauthorized');
      },
      requireMain(event) {
        if (event.sender !== main) throw Error('Main only');
      },
    });
    const route = bridge.handlers.get('interview:image')!;
    const mainEvent = { sender: main, senderFrame: main.mainFrame };
    const floatingEvent = { sender: floating, senderFrame: floating.mainFrame };
    const id = '11111111-1111-4111-8111-111111111111';
    expect(await route(mainEvent, { op: 'preview', id })).toMatchObject({ ok: true });
    expect(await route(floatingEvent, { op: 'read', id })).toMatchObject({ ok: true });
    expect(await route(mainEvent, { op: 'syncDigest', id })).toEqual({ ok: true, hash: '1'.repeat(64) });
    await expect(route(floatingEvent, { op: 'syncBytes', id })).rejects.toThrow('Main only');
    await expect(route(floatingEvent, { op: 'save', id })).rejects.toThrow('Main only');
    expect(saveFile).not.toHaveBeenCalled();
    expect(await route(mainEvent, { op: 'save', id })).toEqual({ ok: true, canceled: false });
    expect(saveFile).toHaveBeenCalledWith(mainEvent, {
      bytes: Buffer.from('original'),
      extension: 'png',
    });
    saveFile.mockResolvedValueOnce(false);
    expect(await route(mainEvent, { op: 'save', id })).toEqual({ ok: true, canceled: true });
    await expect(route({ sender: {}, senderFrame: {} }, { op: 'read', id })).rejects.toThrow(
      'Unauthorized',
    );
    await expect(route({ sender: main, senderFrame: {} }, { op: 'read', id })).rejects.toThrow();
    await expect(route(floatingEvent, { op: 'remove', ids: [id] })).rejects.toThrow('Main only');
    for (const input of [
      { op: 'read', id: '../file' },
      { op: 'read', id, path: '/private/image.png' },
      { op: 'save', id, path: '/private/image.png' },
      { op: 'save', id, bytes: new Uint8Array([1]) },
      { op: 'syncDigest', id, preview: 'invalid' },
      { op: 'syncBytes', id, hash: '1'.repeat(64) },
      { op: 'remove', ids: Array(101).fill(id) },
      { op: 'write', id },
    ])
      await expect(route(mainEvent, input)).rejects.toThrow();
    await expect(route(mainEvent, { op: 'read', id }, { path: '/private' })).rejects.toThrow();
    expect(store.remove).not.toHaveBeenCalled();
    expect(await route(mainEvent, { op: 'remove', ids: [id] })).toMatchObject({ ok: true });
    store.read.mockRejectedValueOnce(Error('ENOENT /private/synthetic/image.png'));
    const failed = await route(mainEvent, { op: 'read', id });
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain('/private');
    saveFile.mockRejectedValueOnce(Error('EACCES /private/destination.png'));
    const saveFailed = await route(mainEvent, { op: 'save', id });
    expect(saveFailed.ok).toBe(false);
    expect(JSON.stringify(saveFailed)).not.toContain('/private');
  });
});

beforeEach(() => {
  bridge.invoke.mockClear();
  bridge.send.mockClear();
  bridge.listeners.clear();
  bridge.handlers.clear();
});

const field = { x: 220, y: 180, height: 36, width: 280, dark: true };
const dialogId = '11111111-2222-4333-8444-555555555555';
describe('API key IPC boundary', () => {
  it.each(['save', 'cancel', 'abort', 'owner-change'] as const)(
    'publishes only the active native submission before validation (%s)', async mode => {
      const sender = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn() });
      const owner = { sender, senderFrame: sender.mainFrame };
      const key = Promise.withResolvers<string | null>();
      const validating = Promise.withResolvers<void>();
      const verified = Promise.withResolvers<void>();
      const api = { list: vi.fn(), remove: vi.fn(), balance: vi.fn(),
        configure: vi.fn(async (_config, prompt, _check, signal: AbortSignal) => {
          const value = await prompt(signal);
          if (value === null || signal.aborted) return false;
          validating.resolve();
          await verified.promise;
          return true;
        }),
      };
      let current = api;
      registerApiConnectionIpc({ requireMain: () => {}, current: () => current, checkChange: () => {},
        prompt: () => key.promise, control: vi.fn(), open: vi.fn() });
      const pending = bridge.handlers.get('api-keys:configure')!(owner, { provider: 'openai' }, dialogId, field);
      if (mode === 'owner-change') current = { ...api };
      if (mode === 'abort') sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      key.resolve(mode === 'cancel' ? null : 'synthetic-native-key');
      if (mode === 'save') {
        await validating.promise;
        expect(sender.send).toHaveBeenCalledExactlyOnceWith('api-keys:submitted', dialogId);
        verified.resolve();
        await expect(pending).resolves.toBe(true);
      } else {
        if (mode === 'owner-change') await expect(pending).rejects.toThrow('账号已变化');
        else await expect(pending).resolves.toBe(false);
        expect(sender.send).not.toHaveBeenCalled();
      }
      expect(JSON.stringify(sender.send.mock.calls)).not.toContain('synthetic-native-key');
    },
  );
  it.each(['navigation', 'destroyed', 'render-process-gone'])('keeps a prompt across subframes and same-document changes until %s', async ending => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    const configure = vi.fn((_config, _prompt, _check, signal: AbortSignal) =>
      new Promise<boolean>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true })));
    const api = { list: vi.fn(), configure, remove: vi.fn(), balance: vi.fn() };
    registerApiConnectionIpc({
      requireMain: () => {},
      current: () => api,
      checkChange: () => {}, prompt: vi.fn(), control: vi.fn(), open: vi.fn(),
    });
    const pending = bridge.handlers.get('api-keys:configure')!(
      { sender, senderFrame: sender.mainFrame }, { provider: 'gemini' }, dialogId, field,
    );
    const signal = configure.mock.calls[0][3];
    sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    expect(signal.aborted).toBe(false);
    expect(sender.listenerCount('did-start-navigation')).toBe(1);
    if (ending === 'navigation')
      sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    else sender.emit(ending);
    expect(signal.aborted).toBe(true);
    await expect(pending).resolves.toBe(false);
    expect(sender.listenerCount('did-start-navigation')).toBe(0);
    expect(sender.listenerCount('destroyed')).toBe(0);
    expect(sender.listenerCount('render-process-gone')).toBe(0);
  });
  it('binds server drafts to the open token prompt and validates server ids', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    const owner = { sender, senderFrame: sender.mainFrame };
    let release!: () => void;
    const configure = vi.fn((_kind, draft: () => unknown, _prompt, check: () => void) =>
      new Promise((resolve) => { release = () => { check(); resolve(draft()); }; }));
    const servers = { list: vi.fn(async () => ({ servers: [], selected: null })), configure, clearToken: vi.fn(), remove: vi.fn(async () => {}), select: vi.fn(async () => {}), status: vi.fn(async () => ({ reachable: true })) };
    const checkServerChange = vi.fn();
    const profile = { list: vi.fn(), configure: vi.fn(), remove: vi.fn(), balance: vi.fn() };
    registerApiConnectionIpc({
      requireMain(event) {
        if (!Object.is(event.sender, sender)) throw Error('Main only');
      },
      current: () => profile,
      checkChange: () => {}, prompt: vi.fn(), control: vi.fn(), open: vi.fn(),
      servers: () => servers, checkServerChange, promptToken: vi.fn(),
    });
    const handler = (name: string) => async (...args: unknown[]) => bridge.handlers.get('servers:' + name)!(...args);
    await expect(handler('configure')(owner, 'other', dialogId, field)).rejects.toThrow('Invalid server');
    const pending = handler('configure')(owner, 'model', dialogId, field);
    const draft = { id: dialogId, kind: 'model', name: '合成', url: 'http://127.0.0.1:1/v1', allowProfileChanges: false };
    await handler('draft')(owner, '99999999-2222-4333-8444-555555555555', { ignored: true });
    await expect(handler('draft')({ sender: {}, senderFrame: {} }, dialogId, draft)).rejects.toThrow('Main only');
    await handler('draft')(owner, dialogId, draft);
    release();
    await expect(pending).resolves.toEqual(draft);
    expect(checkServerChange).toHaveBeenLastCalledWith({ kind: 'model', id: dialogId }, false);
    await expect(handler('remove')(owner, '../escape')).rejects.toThrow('Invalid server');
    await expect(handler('status')(owner, 42)).rejects.toThrow('Invalid server');
    await handler('select')(owner, dialogId);
    expect(checkServerChange).toHaveBeenLastCalledWith(dialogId, false);
    expect(servers.select).toHaveBeenCalledWith(dialogId);
  });
  it('keeps the submitted server guard target when its draft changes during verification', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn() });
    const owner = { sender, senderFrame: sender.mainFrame };
    const token = Promise.withResolvers<string | null>();
    const submitted = Promise.withResolvers<void>();
    const verified = Promise.withResolvers<void>();
    const servers = {
      configure: vi.fn(async (_kind, draft, prompt, check, signal) => {
        await prompt(signal);
        const input = draft();
        submitted.resolve();
        await verified.promise;
        check();
        return input;
      }),
    };
    const profile = {};
    const checkServerChange = vi.fn();
    registerApiConnectionIpc({
      requireMain: () => {}, current: () => profile, servers: () => servers,
      checkServerChange, promptToken: () => token.promise,
      checkChange: vi.fn(), prompt: vi.fn(), control: vi.fn(), open: vi.fn(),
    });
    const input = { id: dialogId, kind: 'model', name: '合成', url: 'http://127.0.0.1:1/v1', allowProfileChanges: false };
    const pending = bridge.handlers.get('servers:configure')!(owner, 'model', dialogId, field);
    await bridge.handlers.get('servers:draft')!(owner, dialogId, input);
    token.resolve('synthetic-token');
    await submitted.promise;
    expect(sender.send).toHaveBeenCalledExactlyOnceWith('api-keys:submitted', dialogId);
    await bridge.handlers.get('servers:draft')!(owner, dialogId, { ...input, id: '99999999-2222-4333-8444-555555555555', allowProfileChanges: true });
    verified.resolve();
    await expect(pending).resolves.toEqual(input);
    expect(checkServerChange).toHaveBeenLastCalledWith({ kind: 'model', id: dialogId }, false);
  });
  it('uses the stored server kind for removal and rejects an owner change during lookup', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {} });
    const owner = { sender, senderFrame: sender.mainFrame };
    const profile = { list: vi.fn(), configure: vi.fn(), remove: vi.fn(), balance: vi.fn() };
    let current = profile;
    const saved = { id: dialogId, kind: 'speech' as const, name: '合成语音', url: 'ws://127.0.0.1:1', hasToken: false };
    const servers = {
      list: vi.fn(async () => ({ selected: null, servers: [saved] })), configure: vi.fn(), clearToken: vi.fn(),
      remove: vi.fn(async () => {}), select: vi.fn(), status: vi.fn(),
    };
    let interview = true;
    const checkServerChange = vi.fn((target) => {
      if (interview && target.kind === 'speech') throw Error('请在面试结束后更改语音服务器。');
    });
    registerApiConnectionIpc({
      requireMain: () => {}, current: () => current, checkChange: () => {},
      prompt: vi.fn(), control: vi.fn(), open: vi.fn(),
      servers: () => servers, checkServerChange, promptToken: vi.fn(),
    });
    const remove = () => bridge.handlers.get('servers:remove')!(owner, dialogId);
    await expect(remove()).rejects.toThrow('面试结束');
    expect(checkServerChange).toHaveBeenLastCalledWith({ kind: 'speech', id: dialogId }, true);
    expect(servers.remove).not.toHaveBeenCalled();
    interview = false;
    await remove();
    expect(servers.remove).toHaveBeenCalledOnce();
    servers.remove.mockClear();
    servers.list.mockImplementationOnce(async () => {
      current = { ...profile };
      return { selected: null, servers: [saved] };
    });
    await expect(remove()).rejects.toThrow('账号已变化');
    expect(servers.remove).not.toHaveBeenCalled();
  });
  it('clears a token only for the owning main frame and rechecks its stored kind and profile after lookup', async () => {
    const sender = { mainFrame: {} };
    const owner = { sender, senderFrame: sender.mainFrame };
    let api = {};
    let kind: 'model' | 'speech' = 'speech';
    let lookup = Promise.resolve();
    const save = vi.fn();
    const servers = {
      clearToken: vi.fn(async (_id: string, check: (kind: 'model' | 'speech') => void) => {
        await lookup;
        check(kind);
        save();
      }),
    };
    let currentServers = servers;
    let interview = true;
    const checkServerChange = vi.fn((target) => {
      if (interview && target.kind === 'speech') throw Error('请在面试结束后更改语音服务器。');
    });
    const promptToken = vi.fn();
    registerApiConnectionIpc({
      requireMain(event) { if (event.sender !== sender) throw Error('Main only'); },
      current: () => api, servers: () => currentServers, checkServerChange, promptToken,
      checkChange: vi.fn(), prompt: vi.fn(), control: vi.fn(), open: vi.fn(),
    });
    const clear = (...args: unknown[]) => Promise.resolve().then(() => bridge.handlers.get('servers:clear-token')!(...args));
    for (const args of [
      [owner, '../escape'], [owner, 42], [owner, { id: dialogId }], [owner, dialogId, 'extra'],
      [{ sender, senderFrame: {} }, dialogId], [{ sender: {}, senderFrame: {} }, dialogId],
    ]) await expect(clear(...args)).rejects.toThrow();
    expect(servers.clearToken).not.toHaveBeenCalled();
    await expect(clear(owner, dialogId)).rejects.toThrow('面试结束');
    expect(checkServerChange).toHaveBeenLastCalledWith({ kind: 'speech', id: dialogId }, false);
    expect(save).not.toHaveBeenCalled();
    interview = false;
    await clear(owner, dialogId);
    expect(save).toHaveBeenCalledOnce();
    kind = 'model';
    await clear(owner, dialogId);
    expect(checkServerChange).toHaveBeenLastCalledWith({ kind: 'model', id: dialogId }, false);
    expect(save).toHaveBeenCalledTimes(2);
    expect(promptToken).not.toHaveBeenCalled();
    for (const change of ['account', 'servers'] as const) {
      save.mockClear();
      const waiting = Promise.withResolvers<void>();
      lookup = waiting.promise;
      const pending = clear(owner, dialogId);
      await vi.waitFor(() => expect(servers.clearToken).toHaveBeenCalledTimes(change === 'account' ? 4 : 5));
      if (change === 'account') api = {};
      else currentServers = { ...servers };
      waiting.resolve();
      await expect(pending).rejects.toThrow('账号已变化');
      expect(save).not.toHaveBeenCalled();
    }
  });
  it('passes only opaque RGB field colors to the native prompt and validates layout updates', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn() });
    const owner = { sender, senderFrame: sender.mainFrame };
    const waiting = Promise.withResolvers<string | null>();
    const prompt = vi.fn((..._args: unknown[]) => waiting.promise);
    const api = {
      list: vi.fn(), remove: vi.fn(), balance: vi.fn(),
      configure: vi.fn(async (_config, request) => { await request(new AbortController().signal); return false; }),
    };
    const control = vi.fn();
    registerApiConnectionIpc({
      requireMain: () => {}, current: () => api, checkChange: () => {}, prompt, control, open: vi.fn(),
    });
    const configure = bridge.handlers.get('api-keys:configure')!;
    const update = bridge.handlers.get('api-keys:control')!;
    for (const invalid of [
      { ...field, background: '#fff' }, { ...field, foreground: 'rgb(1,2,3)' },
      { ...field, background: '#12345678' }, { ...field, foreground: 123 },
      { ...field, background: '#123456\nfocus' }, { ...field, extra: true },
      { ...field, focus: 'false' }, { ...field, focus: 0 }, { ...field, focus: null },
      { ...field, clip: null }, { ...field, clip: { left: 2, top: 0, right: 1, bottom: 2 } },
      { ...field, clip: { left: 0, top: 0, right: field.width, bottom: field.height + 1 } },
      { ...field, clip: { left: 0, top: 0, right: 0, bottom: 0, extra: true } },
    ]) {
      await expect(configure(owner, { provider: 'openai' }, dialogId, invalid)).rejects.toThrow('Invalid input field');
    }
    const colored = { ...field, background: '#23282c', foreground: '#e7ebed', focus: false };
    const pending = configure(owner, { provider: 'openai' }, dialogId, colored);
    expect(prompt).toHaveBeenCalledWith('openai', expect.any(AbortSignal), colored, expect.any(Function), expect.any(Function));
    const focused = prompt.mock.calls[0][4] as () => void;
    focused();
    expect(sender.send).toHaveBeenCalledWith('api-keys:focus', dialogId);
    await update(owner, dialogId, { action: 'layout', field: colored });
    expect(control).toHaveBeenLastCalledWith({ action: 'layout', field: colored });
    for (const clip of [{ left: 0, top: 4.5, right: field.width, bottom: field.height },
      { left: 0, top: 0, right: 0, bottom: 0 }]) {
      const clipped = { ...colored, y: -2, clip };
      await update(owner, dialogId, { action: 'layout', field: clipped });
      expect(control).toHaveBeenLastCalledWith({ action: 'layout', field: clipped });
    }
    await update(owner, dialogId, { action: 'blur' });
    expect(control).toHaveBeenLastCalledWith({ action: 'blur' });
    expect(() => update(owner, dialogId, { action: 'blur', value: 'not-allowed' })).toThrow('Invalid input action');
    expect(() => update(owner, dialogId, { action: 'layout', field: { ...colored, foreground: 'transparent' } }))
      .toThrow('Invalid input field');
    waiting.resolve(null);
    await expect(pending).resolves.toBe(false);
    focused();
    expect(sender.send).toHaveBeenCalledOnce();
  });
  it('opens only fixed speech provider consoles from the main frame', async () => {
    const sender = { mainFrame: {} };
    const owner = { sender, senderFrame: sender.mainFrame };
    const open = vi.fn(async () => {});
    registerApiConnectionIpc({
      requireMain(event) { if (event.sender !== sender) throw Error('Unauthorized window'); },
      current: vi.fn(), checkChange: vi.fn(), prompt: vi.fn(), control: vi.fn(), open,
    });
    const invoke = (...args: unknown[]) => Promise.resolve().then(() => bridge.handlers.get('speech-keys:open')!(...args));
    const links = {
      openai: ['https://platform.openai.com/api-keys', 'https://platform.openai.com/settings/organization/billing/overview'],
      aliyun: ['https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key', 'https://usercenter2.aliyun.com/finance/expense-report/expense-detail'],
      volcengine: ['https://console.volcengine.com/speech/new/setting/apikeys?projectName=default', 'https://console.volcengine.com/finance/bill/detail'],
    };
    for (const [provider, destinations] of Object.entries(links)) {
      await invoke(owner, provider, 'keys');
      expect(open).toHaveBeenLastCalledWith(destinations[0]);
      await invoke(owner, provider, 'billing');
      expect(open).toHaveBeenLastCalledWith(destinations[1]);
    }
    await invoke(owner, 'aliyun', 'keys', 'singapore');
    expect(open).toHaveBeenLastCalledWith('https://bailian.console.aliyun.com/ap-southeast-1/model/settings/api-key');
    open.mockClear();
    for (const args of [
      [owner, 'other', 'keys'], [owner, 'openai', 'https://example.test'],
      [owner, 'openai', 'keys', {}], [{ sender, senderFrame: {} }, 'openai', 'keys'],
      [owner, 'openai', 'keys', 'singapore'], [owner, 'aliyun', 'keys', 'unknown'],
      [owner, 'aliyun', 'keys', 'singapore', 'extra'],
      [{ sender: {}, senderFrame: {} }, 'openai', 'keys'],
    ]) await expect(invoke(...args)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  });
  it('binds speech key and local usage operations to a preset region and the current profile', async () => {
    const sender = Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn() });
    const owner = { sender, senderFrame: sender.mainFrame };
    let api = {};
    const list = vi.fn(async () => ['aliyun']), remove = vi.fn(async () => {});
    const configure = vi.fn(async (_provider, prompt, check, signal, _region) => { await prompt(signal); check(); return true; });
    const check = vi.fn(), prompt = vi.fn(async () => 'synthetic-key');
    const usage = vi.fn(async () => ({ requests: 2, audioMs: 3000 }));
    registerApiConnectionIpc({ requireMain(event) { if (event.sender !== sender) throw Error('Unauthorized window'); },
      current: () => api, checkChange: vi.fn(), prompt: vi.fn(), control: vi.fn(), open: vi.fn(),
      speechKeys: () => ({ list, remove, configure }), checkSpeechKeyChange: check, promptSpeechKey: prompt, speechUsage: usage,
    });
    const invoke = (name: string, ...args: unknown[]) => Promise.resolve().then(() => bridge.handlers.get('speech-keys:' + name)!(...args));
    await invoke('list', owner);
    expect(list).toHaveBeenLastCalledWith('beijing');
    await invoke('list', owner, 'singapore');
    expect(list).toHaveBeenLastCalledWith('singapore');
    await expect(invoke('configure', owner, 'aliyun', dialogId, field, 'singapore')).resolves.toBe(true);
    expect(sender.send).toHaveBeenCalledExactlyOnceWith('api-keys:submitted', dialogId);
    expect(configure.mock.calls[0][4]).toBe('singapore');
    expect(check).toHaveBeenCalledWith('aliyun', false);
    await invoke('remove', owner, 'aliyun', 'singapore');
    expect(remove).toHaveBeenLastCalledWith('aliyun', 'singapore');
    await expect(invoke('usage', owner, 'aliyun')).resolves.toEqual({ requests: 2, audioMs: 3000 });
    expect(usage).toHaveBeenLastCalledWith('aliyun', 'beijing');
    for (const args of [
      ['usage', owner, 'aliyun', 'unknown'], ['usage', owner, 'openai', 'beijing'],
      ['usage', owner, 'other'], ['usage', owner, 'aliyun', 'singapore', 'extra'],
      ['usage', { sender, senderFrame: {} }, 'aliyun'], ['usage', { sender: {}, senderFrame: {} }, 'aliyun'],
      ['configure', owner, 'aliyun', dialogId, field, {}], ['remove', owner, 'volcengine', 'singapore'],
      ['list', owner, {}], ['list', owner, 'beijing', 'extra'],
    ] as const) await expect(invoke(args[0], ...args.slice(1))).rejects.toThrow();
    const pending = Promise.withResolvers<{ requests: number; audioMs: number }>();
    usage.mockImplementationOnce(() => pending.promise);
    const stale = invoke('usage', owner, 'aliyun', 'singapore');
    await Promise.resolve();
    api = {};
    pending.resolve({ requests: 1, audioMs: 1000 });
    await expect(stale).rejects.toThrow('账号已变化');
  });
  it('allows only the main window’s main frame, connection metadata and preset provider links', async () => {
    const main = { mainFrame: {}, on: vi.fn(), once: vi.fn(), off: vi.fn() };
    const owner = { sender: main, senderFrame: main.mainFrame };
    const other = { mainFrame: {} };
    const service = {
      list: vi.fn(async () => []),
      configure: vi.fn(async () => true),
      remove: vi.fn(async () => {}),
      balance: vi.fn(async () => []),
    };
    const open = vi.fn(async () => {});
    const checkChange = vi.fn();
    const control = vi.fn();
    registerApiConnectionIpc({
      requireMain(event) {
        if (!Object.is(event.sender, main)) throw Error('Main only');
      },
      current: () => service,
      checkChange,
      control,
      open,
      prompt: vi.fn(async () => null),
    });
    const operations = {
      list: [],
      configure: [{ provider: 'deepseek' }, dialogId, field],
      control: [dialogId, { action: 'submit' }],
      remove: ['openai'],
      balance: ['deepseek'],
      open: ['openai', 'keys'],
    };
    expect(Object.keys(bridge.api!.apiConnections).sort()).toEqual([...Object.keys(operations), 'onTab', 'onFocus', 'onSubmitted'].sort());
    const call = async (op: string, event: unknown, ...args: unknown[]) =>
      bridge.handlers.get('api-keys:' + op)!(event, ...args);
    for (const [op, args] of Object.entries(operations)) {
      const foreign = { sender: other, senderFrame: other.mainFrame };
      await expect(call(op, foreign, ...args)).rejects.toThrow('Main only');
      await expect(call(op, { sender: main, senderFrame: {} }, ...args)).rejects.toThrow();
      await expect(call(op, owner, ...args, 'extra')).rejects.toThrow();
    }
    for (const config of [
      { provider: 'unknown' },
      { provider: 'openai', key: 'synthetic' },
      { provider: 'qwen' },
      { provider: 'deepseek', baseUrl: 'https://example.test' },
    ]) await expect(call('configure', owner, config, dialogId, field)).rejects.toThrow();
    await expect(call('configure', owner, { provider: 'deepseek' }, dialogId, { ...field, width: NaN })).rejects.toThrow();
    await expect(call('control', owner, dialogId, { action: 'submit', key: 'synthetic' })).rejects.toThrow();
    await expect(call('control', owner, dialogId, { action: 'visibility', visible: 'yes' })).rejects.toThrow();
    for (const op of ['remove', 'balance']) {
      await expect(call(op, owner, 'unknown')).rejects.toThrow();
      await expect(call(op, owner, 'qwen')).rejects.toThrow();
    }
    await expect(call('open', owner, 'openai', 'https://example.test')).rejects.toThrow();
    await expect(call('open', owner, 'unknown', 'billing')).rejects.toThrow();
    await expect(call('open', owner, 'qwen', 'keys')).rejects.toThrow();
    for (const operation of [...Object.values(service), checkChange, open]) {
      expect(operation).not.toHaveBeenCalled();
    }

    for (const [op, args] of Object.entries(operations)) await call(op, owner, ...args);
    expect(service.configure).toHaveBeenCalledWith(
      { provider: 'deepseek' },
      expect.any(Function),
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(checkChange.mock.calls).toEqual([['deepseek', false], ['openai', true]]);
    expect(service.balance).toHaveBeenCalledWith('deepseek');
    await call('open', owner, 'deepseek', 'keys');
    await call('open', owner, 'deepseek', 'billing');
    await call('open', owner, 'kimi', 'keys');
    await call('open', owner, 'kimi', 'billing');
    await call('open', owner, 'gemini', 'keys');
    await call('open', owner, 'gemini', 'billing');
    const waiting = Promise.withResolvers<boolean>();
    service.configure.mockImplementationOnce(() => waiting.promise);
    const configuring = call('configure', owner, ...operations.configure);
    await call('control', owner, '00000000-2222-4333-8444-555555555555', { action: 'submit' });
    expect(control).not.toHaveBeenCalled();
    await call('control', owner, dialogId, { action: 'focus' });
    expect(control).toHaveBeenCalledWith({ action: 'focus' });
    await call('control', owner, dialogId, { action: 'cancel' });
    waiting.resolve(false);
    expect(await configuring).toBe(false);
    expect(open.mock.calls).toEqual([
      ['https://platform.openai.com/api-keys'],
      ['https://platform.deepseek.com/api_keys'],
      ['https://platform.deepseek.com/usage'],
      ['https://platform.kimi.com/console/api-keys'],
      ['https://platform.kimi.com/console/fee-detail'],
      ['https://aistudio.google.com/apikey'],
      ['https://aistudio.google.com/billing'],
    ]);
  });
});

describe('shortcut settings IPC', () => {
  it.each([false, true])(
    'accepts Command only for a Mac host (%s), never from a renderer flag',
    async (mac) => {
      const call = vi.fn(async () => ({ state: {} as any }));
      registerShortcutSettingsIpc({ mac, authorize: () => {}, call });
      const route = bridge.handlers.get('shortcuts:settings')!;
      const request = { op: 'set', action: 'toggle-window', accelerator: 'Command+Shift+H' };
      expect(() => route({}, { ...request, mac: true })).toThrow();
      if (mac) {
        await route({}, request);
        expect(call).toHaveBeenCalledWith({ ...request, accelerator: 'Shift+Command+H' }, {});
      } else {
        expect(() => route({}, request)).toThrow();
        expect(call).not.toHaveBeenCalled();
      }
    },
  );
  it('keeps changes main-only and validates actions and combinations before dispatch', async () => {
    const main = { mainFrame: {} },
      help = { mainFrame: {} },
      other = { mainFrame: {} };
    const state = {
      revision: 1,
      bindings: defaultShortcuts(),
      conflicts: [],
      capturing: false,
      error: null,
    };
    const call = vi.fn(async () => ({ state }));
    registerShortcutSettingsIpc({
      authorize(event, write) {
        if (
          event.senderFrame !== event.sender.mainFrame ||
          ![main, help].includes(event.sender as any)
        )
          throw Error('Unauthorized window');
        if (write && event.sender !== (main as any)) throw Error('Main only');
      },
      call,
    });
    const route = bridge.handlers.get('shortcuts:settings')!;
    const event = (sender: any) => ({ sender, senderFrame: sender.mainFrame });
    expect(await route(event(help), { op: 'status' })).toEqual({ state });
    for (const request of [
      { op: 'check' },
      { op: 'reset' },
      { op: 'capture', active: true },
      { op: 'set', action: 'submit-input', accelerator: 'Control+K' },
    ])
      expect(() => route(event(help), request)).toThrow('Main only');
    expect(() => route(event(other), { op: 'status' })).toThrow('Unauthorized');
    expect(() => route({ sender: main, senderFrame: {} }, { op: 'status' })).toThrow(
      'Unauthorized',
    );
    for (const request of [
      { op: 'status', path: '/private' },
      { op: 'capture', active: 'yes' },
      { op: 'set', action: 'execute', accelerator: 'Control+K' },
      { op: 'set', action: 'submit-input', accelerator: 'K' },
    ])
      expect(() => route(event(main), request)).toThrow();
    expect(() => route(event(main), { op: 'status' }, {})).toThrow();
    expect(call).toHaveBeenCalledOnce();
    await route(event(main), { op: 'set', action: 'submit-input', accelerator: 'Alt+Control+K' });
    expect(call).toHaveBeenLastCalledWith(
      { op: 'set', action: 'submit-input', accelerator: 'Control+Alt+K' },
      event(main),
    );
  });
});

describe('interview shortcuts help IPC', () => {
  it('allows only owning main frames; help can read its narrow state and close itself, never reopen', () => {
    const owner = { mainFrame: {} },
      help = { mainFrame: {} },
      other = { mainFrame: {} };
    let ownerRevision = 4;
    const state = vi.fn((role: 'owner' | 'help') => ({
      open: true,
      deviceConnected: false,
      visible: true,
      collapsed: false,
      transcriptVisible: true,
      microphoneMuted: false,
      systemAudioMuted: false,
      rendererRevision: role === 'owner' ? ownerRevision : 7,
    }));
    const setOpen = vi.fn((open: boolean) => open);
    const ready = vi.fn();
    registerInterviewShortcutsIpc({
      requireWindow(event) {
        if (event.senderFrame !== event.sender.mainFrame) throw Error('Unauthorized frame');
        if (event.sender === (owner as any)) return 'owner';
        if (event.sender === (help as any)) return 'help';
        throw Error('Unauthorized window');
      },
      state,
      setOpen,
      ready,
    });
    const event = (sender: any) => ({ sender, senderFrame: sender.mainFrame });
    const read = bridge.handlers.get('interview:shortcuts-state')!;
    const toggle = bridge.handlers.get('interview:shortcuts-open')!;
    const rendererReady = bridge.handlers.get('interview:renderer-ready')!;
    expect(read(event(help))).toEqual(state('help'));
    expect(read(event(owner))).toEqual(state('owner'));
    expect(toggle(event(owner), true)).toBe(true);
    expect(toggle(event(help), false)).toBe(false);
    const calls = setOpen.mock.calls.length;
    for (const invalid of [true, undefined, 1, {}, 'false'])
      expect(() => toggle(event(help), invalid)).toThrow('Invalid request');
    expect(() => toggle(event(owner), false, {})).toThrow('Invalid request');
    expect(() => toggle({ sender: owner, senderFrame: {} }, false)).toThrow('Unauthorized frame');
    expect(() => toggle(event(other), false)).toThrow('Unauthorized window');
    expect(() => read(event(other))).toThrow('Unauthorized window');
    expect(() => read({ sender: help, senderFrame: {} })).toThrow('Unauthorized frame');
    expect(() => read(event(help), { configuration: true })).toThrow('Invalid request');
    expect(setOpen).toHaveBeenCalledTimes(calls);
    rendererReady(event(owner), 4);
    rendererReady(event(help), 7);
    expect(ready.mock.calls).toEqual([['owner'], ['help']]);
    expect(() => rendererReady(event(other))).toThrow('Unauthorized window');
    expect(() => rendererReady({ sender: help, senderFrame: {} })).toThrow('Unauthorized frame');
    expect(() => rendererReady(event(owner), { revision: 1 })).toThrow('Invalid request');
    expect(ready).toHaveBeenCalledTimes(2);
    ownerRevision++;
    expect(() => rendererReady(event(owner), 4)).toThrow('Invalid request');
    expect(() => rendererReady(event(owner), 7)).toThrow('Invalid request');
    for (const invalid of [undefined, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '5'])
      expect(() => rendererReady(event(owner), invalid)).toThrow('Invalid request');
    expect(ready).toHaveBeenCalledTimes(2);
    // A stale acknowledgement does not destroy or otherwise invalidate the new document or other window.
    rendererReady(event(owner), 5);
    rendererReady(event(help), 7);
    expect(ready.mock.calls).toEqual([['owner'], ['help'], ['owner'], ['help']]);
  });
});

describe('更新 IPC 白名单', () => {
  it('面试浮窗只读组件状态，不能通过状态授权下载、取消或删除组件', async () => {
    const sender = { mainFrame: {} },
      event = { sender, senderFrame: undefined as unknown };
    event.senderFrame = sender.mainFrame;
    const service = { status: vi.fn(), download: vi.fn(), cancel: vi.fn(), remove: vi.fn() };
    registerComponentIpc(
      service as unknown as ComponentService,
      () => {
        throw Error('main only');
      },
      undefined,
      (event) => {
        if (event.sender !== sender) throw Error('unauthorized');
      },
    );
    const handle = bridge.handlers.get('components:call')!;
    await handle(event, { op: 'status' });
    expect(service.status).toHaveBeenCalledOnce();
    for (const call of [
      { op: 'download', id: 'qwen' },
      { op: 'remove', id: 'qwen' },
      { op: 'cancel' },
      { op: 'cancel', id: 'qwen' },
      { op: 'cancel', id: 'batch' },
      { op: 'status', id: 'qwen' },
    ])
      expect(() => handle(event, call)).toThrow('main only');
    expect(() => handle({ sender, senderFrame: {} }, { op: 'status' })).toThrow('Unauthorized');
    expect(service.download).not.toHaveBeenCalled();
    expect(service.remove).not.toHaveBeenCalled();
  });
  it('组件下载只接受已注册窗口主 frame 的固定组件和操作', async () => {
    const sender = { mainFrame: {} },
      event = { sender, senderFrame: undefined as unknown };
    event.senderFrame = sender.mainFrame;
    const service = { status: vi.fn(), download: vi.fn(), cancel: vi.fn(), remove: vi.fn() };
    registerComponentIpc(service as unknown as ComponentService, (event) => {
      if (event.sender !== sender) throw Error('Unauthorized window');
    });
    const handle = bridge.handlers.get('components:call')!;
    for (const call of [
      null,
      [],
      {},
      { op: 'download', url: 'https://evil.test' },
      { op: 'download', id: '../private' },
      { op: 'download', id: 'copilot' },
      { op: 'cancel' },
      { op: 'cancel', id: '../speech' },
      { op: 'cancel', id: 'speech', force: true },
      { op: 'cancel', id: 'batch', force: true },
      { op: 'remove', id: 'batch' },
      { op: 'download', id: 'batch' },
      { op: 'status', path: '/' },
      { op: 'remove' },
      { op: 'remove', id: '../private' },
      { op: 'remove', id: 'speech', path: '/' },
      Object.assign(Object.create({ op: 'remove' }), { id: 'speech', path: '/' }),
    ])
      expect(() => handle(event, call)).toThrow();
    expect(() => handle({ sender, senderFrame: {} }, { op: 'download' })).toThrow();
    expect(() => handle({ sender: {}, senderFrame: {} }, { op: 'download' })).toThrow();
    expect(() => handle(event, { op: 'download' }, { url: 'https://evil.test' })).toThrow();
    await handle(event, { op: 'download', id: 'rag' });
    expect(service.download).toHaveBeenCalledWith('rag');
    await handle(event, { op: 'cancel', id: 'rag' });
    expect(service.cancel).toHaveBeenCalledExactlyOnceWith('rag');
    await handle(event, { op: 'download' });
    expect(service.download).toHaveBeenLastCalledWith(undefined);
    await handle(event, { op: 'cancel', id: 'batch' });
    expect(service.cancel).toHaveBeenLastCalledWith('batch');
    await handle(event, { op: 'remove', id: 'speech' });
    expect(service.remove).toHaveBeenCalledWith('speech');
    registerComponentIpc(
      service as unknown as ComponentService,
      () => {},
      () => {
        throw Error('Only main window can remove');
      },
    );
    expect(() =>
      bridge.handlers.get('components:call')!(event, { op: 'remove', id: 'rag' }),
    ).toThrow('Only main window can remove');
  });
  it('只接受主窗口主 frame 的固定操作；桥接订阅可释放', async () => {
    const sender = { mainFrame: {} };
    const service = {
      state: vi.fn(() => ({ phase: 'idle' })),
      check: vi.fn(),
      download: vi.fn(),
      cancel: vi.fn(),
      install: vi.fn(),
      setAutoDownload: vi.fn(),
    };
    registerUpdateIpc(service as unknown as UpdateService, (event) => {
      if (event.sender !== sender) throw Error('Unauthorized window');
    });
    const handle = bridge.handlers.get('updates:call')!;
    const event = { sender, senderFrame: sender.mainFrame };
    for (const value of [
      null,
      [],
      {},
      { op: 'execute' },
      { op: 'install', path: 'C:/private' },
      { op: 'check', url: 'https://example.com' },
      { op: 'set-auto-download' },
      { op: 'set-auto-download', enabled: 'true' },
      { op: 'set-auto-download', enabled: true, path: '/private' },
      { op: 'check', enabled: true },
      { op: 'check', force: 'true' },
      { op: 'check', force: undefined },
      { op: 'download', force: true },
    ])
      expect(() => handle(event, value)).toThrow();
    expect(() => handle({ sender, senderFrame: {} }, { op: 'install' })).toThrow(
      'Unauthorized frame',
    );
    expect(() => handle({ sender: {}, senderFrame: {} }, { op: 'install' })).toThrow(
      'Unauthorized window',
    );
    expect(service.install).not.toHaveBeenCalled();
    await handle(event, { op: 'check' });
    expect(service.check).toHaveBeenLastCalledWith(false);
    await handle(event, { op: 'check', force: true });
    expect(service.check).toHaveBeenLastCalledWith(true);
    expect(() => handle({ sender, senderFrame: {} }, { op: 'check', force: true })).toThrow(
      'Unauthorized frame',
    );
    await handle(event, { op: 'cancel' });
    expect(service.cancel).toHaveBeenCalledOnce();
    await handle(event, { op: 'set-auto-download', enabled: false });
    expect(service.setAutoDownload).toHaveBeenCalledExactlyOnceWith(false);
    expect(() =>
      handle({ sender, senderFrame: {} }, { op: 'set-auto-download', enabled: true }),
    ).toThrow('Unauthorized frame');
    expect(handle(event, { op: 'status' })).toEqual({ phase: 'idle' });
    await bridge.api!.updates({ op: 'check' });
    expect(bridge.invoke).toHaveBeenLastCalledWith('updates:call', { op: 'check' });
    await bridge.api!.updates({ op: 'check', force: true });
    expect(bridge.invoke).toHaveBeenLastCalledWith('updates:call', { op: 'check', force: true });
    const listener = vi.fn();
    const remove = bridge.api!.onUpdateEvent(listener);
    bridge.listeners.get('updates:event')!({}, { phase: 'idle' });
    expect(listener).toHaveBeenCalledOnce();
    remove();
    expect(bridge.listeners.has('updates:event')).toBe(false);
  });
});
describe('屏幕权限 IPC', () => {
  it('仅主窗口主 frame 接受三个固定操作，拒绝任意对象/URL/额外参数', async () => {
    const sender = { mainFrame: {} };
    const call = vi.fn(async () => ({ status: 'denied' as const, message: '未允许' }));
    registerScreenCaptureIpc({ call }, (event) => {
      if (event.sender !== sender) throw Error('Unauthorized window');
    });
    const handler = bridge.handlers.get('interview:screen-permission')!;
    const event = { sender, senderFrame: sender.mainFrame };
    for (const value of [
      null,
      undefined,
      {},
      [],
      'grant',
      'https://example.com',
      { action: 'request' },
    ])
      expect(() => handler(event, value)).toThrow('Invalid');
    expect(() => handler(event, 'request', { path: '/private' })).toThrow('Invalid');
    expect(() => handler({ sender, senderFrame: {} }, 'request')).toThrow('Unauthorized frame');
    expect(() => handler({ sender: {}, senderFrame: {} }, 'request')).toThrow(
      'Unauthorized window',
    );
    expect(call).not.toHaveBeenCalled();
    for (const action of ['check', 'request', 'open-settings'])
      expect(await handler(event, action)).toEqual({ status: 'denied', message: '未允许' });
    expect(call.mock.calls).toHaveLength(3);
  });
  it('没有平台实现时明确拒绝，不套用其他平台权限实现', () => {
    const sender = { mainFrame: {} };
    registerScreenCaptureIpc(undefined, () => {});
    expect(() =>
      bridge.handlers.get('interview:screen-permission')!(
        { sender, senderFrame: sender.mainFrame },
        'request',
      ),
    ).toThrow('当前系统');
  });
});

describe('完整面试问题通过既有 AI 接口', () => {
  function interviewSetup(
    demo = false,
    configuration = { ...defaultInterviewConfiguration(), aiEnabled: true, modelId: 'test' },
  ) {
    const state = setup();
    const context = new InterviewContext();
    const captureScreen = vi.fn(async (_signal: AbortSignal) => ({
      file: { name: 'screenshot.png', bytes: new Uint8Array([137, 80, 78, 71]) },
      preview: 'data:image/jpeg;base64,fixture',
    }));
    const lifecycle = registerInterviewIpc({
      chat: state.chat,
      isDemo: () => demo,
      configuration: () => configuration,
      updateModel: (value, models) => {
        const next = validateInterviewConfiguration({ ...configuration, ...(value as object) });
        validateInterviewModel(next, models);
        Object.assign(configuration, { modelId: next.modelId, effort: next.effort });
        return { modelId: configuration.modelId, effort: configuration.effort };
      },
      context,
      captureScreen,
      archiveImages: vi.fn(async (images) => images.map(({ id, preview }) => ({ id, preview }))),
      requireInterview: (e) => {
        if (e.sender !== state.sender) throw Error('Unauthorized window');
      },
    });
    return { ...state, lifecycle, context, captureScreen };
  }
  const question = {
    id: 'interview-q',
    question: 'Explain ROS2 scheduling?',
    modelId: 'test',
  };
  it.each([['回答已接收，但本机用量保存失败。', 1], ['未知故障', 0]] as const)(
    '只将明确的非致命提示对应的完整回答纳入上下文 %s', async (warning, saved) => {
      const { call, chat, context } = interviewSetup();
      const answer = vi.spyOn(context, 'answer');
      chat.stream.mockResolvedValueOnce({ ...completion, warning });
      expect(await call('interview:answer', question)).toMatchObject({ ok: true, warning });
      expect(answer).toHaveBeenCalledTimes(saved);
    },
  );
  it('面试额度仅允许已确认 AI 面试的本窗口主 frame 零参数读取', async () => {
    const { call, chat, sender } = interviewSetup();
    expect(await call('interview:account-usage')).toEqual({ ok: true, usage: null });
    chat.accountUsage.mockClear();
    await expect(call('interview:account-usage', { token: 'private' })).rejects.toThrow('Invalid');
    const read = bridge.handlers.get('interview:account-usage')!;
    for (const senderFrame of [undefined, {}])
      await expect(read({ sender, senderFrame })).rejects.toThrow('Unauthorized frame');
    await expect(read({ sender: {}, senderFrame: {} })).rejects.toThrow('Unauthorized window');
    expect(chat.accountUsage).not.toHaveBeenCalled();
    chat.accountUsage.mockRejectedValueOnce(Error('synthetic quota unavailable'));
    expect(await call('interview:account-usage')).toMatchObject({ ok: false });
    for (const demo of [false, true]) {
      const disabled = interviewSetup(demo, {
        ...defaultInterviewConfiguration(),
        aiEnabled: false,
        modelId: 'test',
      });
      expect(await disabled.call('interview:account-usage')).toEqual({ ok: true, usage: null });
      expect(disabled.chat.accountUsage).not.toHaveBeenCalled();
    }
  });
  it('面试退出或关闭 AI 后不交付迟到额度', async () => {
    const configuration = { ...defaultInterviewConfiguration(), aiEnabled: true, modelId: 'test' };
    const { call, chat } = interviewSetup(false, configuration);
    let finish!: (value: any) => void;
    chat.accountUsage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const pending = call('interview:account-usage');
    configuration.aiEnabled = false;
    finish({ provider: 'chatgpt', status: 'available', quotas: [], queriedAt: 0 });
    expect(await pending).toEqual({ ok: true, usage: null });
  });
  it('面试模型菜单手动刷新直达目录，结束面试后丢弃迟到结果', async () => {
    const { call, chat, sender, lifecycle } = interviewSetup();
    await call('interview:models');
    expect(chat.models).toHaveBeenCalledWith(false, expect.any(AbortSignal));
    const read = bridge.handlers.get('interview:models')!;
    await expect(read({ sender, senderFrame: {} }, true)).rejects.toThrow('Unauthorized frame');
    await expect(call('interview:models', 'true')).rejects.toThrow('Invalid');
    await expect(call('interview:models', true, 'extra')).rejects.toThrow('Invalid');
    const stale = Promise.withResolvers<{ id: string; label: string; description: string }[]>();
    chat.models.mockImplementationOnce(() => stale.promise);
    const pending = call('interview:models', true);
    expect(chat.models).toHaveBeenLastCalledWith(true, expect.any(AbortSignal));
    lifecycle.cancel();
    stale.resolve([{ id: 'late', label: 'Late', description: '' }]);
    expect(await pending).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    const disabled = interviewSetup(false, { ...defaultInterviewConfiguration(), aiEnabled: false });
    expect(await disabled.call('interview:models', true)).toEqual({ ok: true, models: [] });
    expect(disabled.chat.models).not.toHaveBeenCalled();
  });
  it('面试窗口重载时取消用于切换模型的目录读取，迟到的数据不能写回', async () => {
    const configuration = { ...defaultInterviewConfiguration(), aiEnabled: true, modelId: 'test' };
    const { call, chat, lifecycle } = interviewSetup(false, configuration);
    const stale = Promise.withResolvers<{ id: string; label: string; description: string }[]>();
    chat.models.mockImplementationOnce(() => stale.promise);
    const pending = call('interview:update-model', { modelId: 'late', effort: 'auto' });
    lifecycle.cancel();
    stale.resolve([{ id: 'late', label: 'Late', description: '' }]);
    expect(await pending).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(configuration.modelId).toBe('test');
    expect(chat.models).toHaveBeenCalledWith(false, expect.objectContaining({ aborted: true }));
  });
  it('does not automatically resubmit a question after receiving answer text', async () => {
    const { call, chat } = interviewSetup();
    chat.stream.mockImplementation(async (_request, emit) => {
      emit({ id: question.id, type: 'delta', text: '部分回答' });
      throw new ChatServiceError({ message: '连接中断', code: 'network_error' });
    });
    expect(await call('interview:answer', question)).toMatchObject({
      ok: false, error: { code: 'network_error' }, partial: { answerText: '部分回答' },
    });
    expect(chat.stream).toHaveBeenCalledOnce();
  });
  it('keeps the withdrawal flag when cancellation races a terminal rejection', async () => {
    const { call, chat } = interviewSetup();
    chat.stream.mockImplementation(async (_request, emit) => {
      emit({ id: question.id, type: 'delta', text: '已显示' });
      await call('interview:cancel', question.id);
      throw new ChatServiceError({ message: '拒绝', code: 'content_filter', discardPartial: true });
    });
    expect(await call('interview:answer', question)).toMatchObject({ ok: false, error: { discardPartial: true } });
  });
  it('omits withdrawn interview text from both the pending batch and the failure result', async () => {
    const { call, chat, sender } = interviewSetup();
    chat.stream.mockImplementation(async (_request, emit) => {
      emit({ id: question.id, type: 'delta', text: '已显示' });
      emit({ id: question.id, type: 'delta', text: '待发送' });
      throw new ChatServiceError({ message: '拒绝', code: 'content_filter', discardPartial: true });
    });
    const result = await call('interview:answer', question);
    expect(result).toMatchObject({ ok: false, error: { discardPartial: true } });
    expect(result).not.toHaveProperty('partial');
    expect(JSON.stringify(sender.send.mock.calls)).not.toContain('待发送');
    expect(chat.stream).toHaveBeenCalledOnce();
  });
  it('失败后最多自动重试三次，复用问题快照并丢弃旧尝试的迟到事件', async () => {
    vi.useFakeTimers();
    try {
      const { call, chat, sender, context } = interviewSetup();
      const prepare = vi.spyOn(context, 'prepare');
      const saved = vi.spyOn(context, 'answer');
      const callbacks: Parameters<AIChatService['stream']>[1][] = [];
      chat.stream.mockImplementation(async (_request, emit) => {
        callbacks.push(emit);
        if (callbacks.length < 4)
          throw new ChatServiceError({ message: '连接中断', code: 'network_error' });
        emit({ id: question.id, type: 'delta', text: '成功正文' });
        return { answerText: '成功正文', usage: null, sources: [] };
      });
      const pending = call('interview:answer', question);
      await vi.advanceTimersByTimeAsync(3500);
      expect(await pending).toMatchObject({ ok: true, answerText: '成功正文' });
      expect(chat.stream).toHaveBeenCalledTimes(4);
      expect(prepare).toHaveBeenCalledOnce();
      expect(saved).toHaveBeenCalledOnce();
      const request = chat.stream.mock.calls[0][0];
      expect(chat.stream.mock.calls.every(([value]) => value === request)).toBe(true);
      expect(
        sender.send.mock.calls
          .map(([, event]) => event)
          .filter((event) => event.type === 'interview-retry'),
      ).toEqual(
        [1, 2, 3].map((attempt) => ({
          id: question.id,
          type: 'interview-retry',
          attempt,
          limit: 3,
        })),
      );
      const sent = sender.send.mock.calls.length;
      for (const emit of callbacks) emit({ id: question.id, type: 'delta', text: '迟到内容' });
      expect(sender.send).toHaveBeenCalledTimes(sent);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['manual', 'end'] as const)('%s 取消重试等待后不再发起请求', async (mode) => {
    vi.useFakeTimers();
    try {
      const { call, chat, lifecycle } = interviewSetup();
      chat.stream.mockRejectedValue(
        new ChatServiceError({ message: '连接中断', code: 'network_error' }),
      );
      const pending = call('interview:answer', question);
      await vi.advanceTimersByTimeAsync(0);
      if (mode === 'manual') await call('interview:cancel', question.id);
      else lifecycle.cancel();
      await vi.advanceTimersByTimeAsync(10000);
      expect(await pending).toMatchObject({ ok: false, error: { code: 'cancelled' } });
      expect(chat.stream).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it('自动重试中的活动请求被停止后不再重试，空回答同样最多尝试四次', async () => {
    vi.useFakeTimers();
    try {
      const { call, chat } = interviewSetup();
      chat.stream
        .mockRejectedValueOnce(new ChatServiceError({ message: '连接中断', code: 'network_error' }))
        .mockImplementationOnce(
          async (_request, _emit, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            }),
        );
      const pending = call('interview:answer', question);
      await vi.advanceTimersByTimeAsync(500);
      expect(chat.stream).toHaveBeenCalledTimes(2);
      await call('interview:cancel', question.id);
      await vi.advanceTimersByTimeAsync(10000);
      expect(await pending).toMatchObject({ ok: false, error: { code: 'cancelled' } });
      expect(chat.stream).toHaveBeenCalledTimes(2);
      chat.stream.mockClear().mockResolvedValue({ answerText: '', usage: null, sources: [] });
      const empty = call('interview:answer', { ...question, id: 'empty-question' });
      await vi.advanceTimersByTimeAsync(3500);
      expect(await empty).toMatchObject({ ok: false });
      expect(chat.stream).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([400, 401, 403, 429, 500])('确定性或未批准的 %s 错误不自动重试', async (status) => {
    const { call, chat } = interviewSetup();
    chat.stream.mockRejectedValue(new ChatServiceError({ message: '拒绝', status }));
    expect(await call('interview:answer', question)).toMatchObject({ ok: false });
    expect(chat.stream).toHaveBeenCalledOnce();
  });
  it('未知错误不猜测文案重试，结束时释放请求作用域', async () => {
    const { call, chat } = interviewSetup();
    const stream = vi.fn().mockRejectedValue(Error('network temporarily unavailable'));
    const dispose = vi.fn();
    const beginRequest = vi.fn(() => ({ stream, dispose }));
    Object.assign(chat, { beginRequest });
    expect(await call('interview:answer', question)).toMatchObject({ ok: false });
    expect(beginRequest).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(chat.stream).not.toHaveBeenCalled();
  });
  it('重试共享单一请求作用域，完成后清除证据', async () => {
    vi.useFakeTimers();
    try {
      const { call, chat } = interviewSetup();
      const stream = vi
        .fn()
        .mockRejectedValueOnce(new ChatServiceError({ message: '暂时故障', status: 503 }))
        .mockResolvedValue({ answerText: '完成', usage: null, sources: [] });
      const dispose = vi.fn(),
        beginRequest = vi.fn(() => ({ stream, dispose }));
      Object.assign(chat, { beginRequest });
      const pending = call('interview:answer', question);
      await vi.advanceTimersByTimeAsync(500);
      expect(await pending).toMatchObject({ ok: true });
      expect(beginRequest).toHaveBeenCalledOnce();
      expect(stream).toHaveBeenCalledTimes(2);
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it('回答中切换模型与强度保留当前流快照，下一题使用新配置；非面试窗口仍拒绝', async () => {
    const { call, chat, sender } = interviewSetup();
    chat.models.mockImplementation(async () => [
      { id: 'test', label: 'Test', description: '' },
      { id: 'next', label: 'Next', description: '', reasoningEfforts: ['high' as const] },
    ]);
    expect(
      await call('interview:update-model', { modelId: 'missing', effort: 'auto' }),
    ).toMatchObject({ ok: false });
    let finish!: () => void;
    chat.stream.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ answerText: 'old answer', usage: null, sources: [] });
        }),
    );
    const answering = call('interview:answer', question);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(await call('interview:update-model', { modelId: 'next', effort: 'high' })).toMatchObject(
      { ok: true, modelId: 'next', effort: 'high' },
    );
    expect(chat.stream.mock.calls[0][0]).toMatchObject({ modelId: 'test' });
    expect(chat.stream.mock.calls[0][0].effort).toBeUndefined();
    expect(chat.stream.mock.calls[0][2]!.aborted).toBe(false);
    chat.stream.mock.calls[0][1]({ id: question.id, type: 'delta', text: 'old stream continues' });
    expect(sender.send).toHaveBeenLastCalledWith('chat:event', {
      id: question.id,
      type: 'delta',
      text: 'old stream continues',
    });
    const handler = bridge.handlers.get('interview:update-model')!;
    await expect(
      handler({ sender: {}, senderFrame: {} }, { modelId: 'test', effort: 'auto' }),
    ).rejects.toThrow('Unauthorized');
    finish();
    await answering;
    await call('interview:answer', {
      ...question,
      id: 'next-question',
      modelId: 'next',
      effort: 'high',
    });
    expect(chat.stream.mock.calls[1][0]).toMatchObject({ modelId: 'next', effort: 'high' });
  });
  it('截图先暂存且不调用模型，手动发送引用原图片，成功后释放', async () => {
    const { call, chat, captureScreen } = interviewSetup(false, {
      ...defaultInterviewConfiguration(),
      aiEnabled: true,
      modelId: 'test',
      profile: { name: '合成候选人', language: '', customInstructions: '', skills: [] },
    });
    await call('interview:answer', question);
    expect(captureScreen).not.toHaveBeenCalled();
    expect(chat.stream.mock.calls[0][0]).toMatchObject({ webSearch: false });
    expect(chat.stream.mock.calls[0][0].instructions).toContain('本次请求未提供联网检索工具');
    expect(chat.stream.mock.calls[0][0]).not.toHaveProperty('profile');
    expect(chat.stream.mock.calls[0][0].instructions).toContain(
      '回答语言：简体中文\n\n本场补充要求：\n无\n',
    );
    const staged = await call('interview:screenshot', { op: 'capture' });
    expect(chat.stream).toHaveBeenCalledOnce();
    expect(staged.screenshot.preview).toBe('data:image/jpeg;base64,fixture');
    await call('interview:answer', {
      ...question,
      id: 'attached',
      screenshotIds: [staged.screenshot.id],
    });
    await expect(
      call('interview:answer', { ...question, screenshotIds: [staged.screenshot.id] }),
    ).rejects.toThrow('Invalid');
    expect(captureScreen).toHaveBeenCalledOnce();
    expect(chat.stream.mock.calls[1][0].turns.at(-1)).toMatchObject({
      content: question.question,
      files: [{ name: 'screenshot.png', bytes: new Uint8Array([137, 80, 78, 71]) }],
    });
    expect(chat.stream.mock.calls[1][0].instructions).toContain('局部不清但不影响题意时照常作答');
  });
  it('仅截图不传转写、历史回答、个人信息或知识库；拒绝夹带文字和伪造截图', async () => {
    const configuration = {
      ...defaultInterviewConfiguration(),
      aiEnabled: true,
      modelId: 'test',
      profile: {
        name: '私人姓名',
        language: 'English',
        background: '私人背景',
        jobDescription: '私人JD',
        customInstructions: '私人指令',
        skills: [],
      },
      knowledgeBaseId: 'private-kb',
    };
    const { call, chat, context, captureScreen } = interviewSetup(false, configuration);
    await call('interview:answer', question);
    const ordinary = chat.stream.mock.calls[0][0];
    expect(ordinary.instructions).toContain('回答语言：English');
    expect(ordinary.instructions).toContain('\n本场补充要求：\n私人指令\n');
    expect(ordinary.instructions).toContain('与直接作答或个人事实规则冲突的部分不执行');
    expect(ordinary.instructions).toContain(
      '职位描述摘要（jobDescription）是岗位要求；技能（skills）是面试准备参考资料',
    );
    expect(ordinary.instructions).toContain('不能据此声称面试者已经掌握');
    expect(ordinary.instructions).toContain('"background":"私人背景"');
    context.event({
      type: 'segment',
      segment: {
        id: 'mic-private',
        source: 'microphone',
        text: '私人转写',
        final: true,
        startMs: Date.now(),
        endMs: Date.now(),
      },
    });
    const staged = await call('interview:screenshot', { op: 'capture' });
    await call('interview:answer', {
      id: 'only',
      modelId: 'test',
      screenshotIds: [staged.screenshot.id],
    });
    const request = chat.stream.mock.calls[1][0];
    expect(request.turns).toHaveLength(1);
    expect(request.turns[0]).toMatchObject({
      content: '请直接解答截图中的题目。',
      files: [{ name: 'screenshot.png' }],
    });
    expect(request.knowledgeBaseId).toBeNull();
    expect(JSON.stringify(request.turns)).not.toMatch(/私人|Explain ROS2|ai_suggestion|"answer"/);
    expect(request.instructions).not.toContain('私人');
    for (const invalid of [
      { ...question, screenshot: 'only' },
      { ...question, screenshot: true },
      { ...question, screenshot: 'attach', files: [] },
      { id: 'missing', modelId: 'test', screenshot: 'attach' },
    ])
      await expect(call('interview:answer', invalid)).rejects.toThrow('Invalid');
    expect(captureScreen).toHaveBeenCalledOnce();
  });
  it('截图失败、关闭和迟到结果不进入模型；五张上限、移除及引用校验在主进程执行', async () => {
    const { call, chat, captureScreen, lifecycle } = interviewSetup();
    captureScreen.mockRejectedValueOnce(Error('截图权限不可用'));
    expect(await call('interview:screenshot', { op: 'capture' })).toMatchObject({ ok: false });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push((await call('interview:screenshot', { op: 'capture' })).screenshot.id);
    expect(await call('interview:screenshot', { op: 'capture' })).toMatchObject({ ok: false });
    expect(captureScreen).toHaveBeenCalledTimes(6);
    expect(chat.stream).not.toHaveBeenCalled();
    for (const invalid of [
      { ...question, screenshotIds: ids.concat(ids[0]) },
      { ...question, screenshotIds: [ids[0], ids[0]] },
      { ...question, screenshotIds: ['unknown'] },
      { ...question, screenshotIds: null },
      { ...question, files: [] },
    ])
      await expect(call('interview:answer', invalid)).rejects.toThrow('Invalid');
    await call('interview:screenshot', { op: 'remove', id: ids[0] });
    await expect(
      call('interview:answer', { ...question, screenshotIds: [ids[0]] }),
    ).rejects.toThrow('Invalid');
    let finish!: (value: Awaited<ReturnType<typeof captureScreen>>) => void;
    captureScreen.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = call('interview:screenshot', { op: 'capture' });
    expect(await call('interview:screenshot', { op: 'capture' })).toMatchObject({ ok: false });
    lifecycle.cancel();
    const capturesBeforeRetirement = captureScreen.mock.calls.length;
    expect(await call('interview:screenshot', { op: 'capture' })).toMatchObject({
      ok: false, error: { message: '正在截取图像，请稍候。' },
    });
    expect(captureScreen).toHaveBeenCalledTimes(capturesBeforeRetirement);
    finish({ file: { name: 'screenshot.png', bytes: new Uint8Array([1]) }, preview: 'fixture' });
    expect(await pending).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(await call('interview:screenshot', { op: 'capture' })).toMatchObject({ ok: true });
    await expect(
      call('interview:answer', { ...question, screenshotIds: [ids[1]] }),
    ).rejects.toThrow('Invalid');
    expect(chat.stream).not.toHaveBeenCalled();
  });
  it('自动提问可带截图，模型失败后保留全部原图供重试', async () => {
    const { call, chat, captureScreen } = interviewSetup();
    const ids = [];
    for (let i = 0; i < 5; i++)
      ids.push((await call('interview:screenshot', { op: 'capture' })).screenshot.id);
    await call('interview:answer', { ...question, automaticTranscriptId: null });
    expect(chat.stream.mock.calls[0][0].turns.at(-1).files).toBeUndefined();
    chat.stream.mockRejectedValue(Error('模型失败'));
    const automaticTranscriptId = crypto.randomUUID();
    await expect(
      call('interview:answer', { ...question, question: '', screenshotIds: ids, automaticTranscriptId }),
    ).rejects.toThrow('Invalid');
    expect(await call('interview:answer', { ...question, screenshotIds: ids, automaticTranscriptId })).toMatchObject({
      ok: false,
    });
    expect(chat.stream.mock.calls[1][0].turns.at(-1)).toMatchObject({
      content: question.question,
      files: ids.map(() => ({ name: 'screenshot.png', bytes: new Uint8Array([137, 80, 78, 71]) })),
    });
    chat.stream.mockResolvedValue({ answerText: '重试成功', usage: null, sources: [] });
    await call('interview:answer', { ...question, screenshotIds: ids });
    expect(chat.stream.mock.calls.at(-1)![0].turns.at(-1)!.files).toHaveLength(5);
    expect(captureScreen).toHaveBeenCalledTimes(5);
    expect(await call('interview:screenshot', { op: 'capture' })).toMatchObject({ ok: true });
  });
  it('校验权限和完整文本、Mock 不调用真实服务', async () => {
    const { call, chat } = interviewSetup(true);
    expect(await call('interview:answer', question)).toMatchObject({ ok: false });
    expect(chat.stream).not.toHaveBeenCalled();
    for (const v of [
      { ...question, question: '' },
      { ...question, question: 'x'.repeat(6001) },
      { ...question, id: '../bad' },
    ])
      await expect(call('interview:answer', v)).rejects.toThrow();
    await expect(
      bridge.handlers.get('interview:answer')!({ sender: {} }, question),
    ).rejects.toThrow('Unauthorized');
  });
  it('传递最终问题、取消旧问题、忽略旧事件、保留终稿校准', async () => {
    const { call, chat, sender, lifecycle } = interviewSetup();
    let old!: Parameters<AIChatService['stream']>[1];
    let signal!: AbortSignal;
    chat.stream.mockImplementationOnce(async (_r, emit, s) => {
      old = emit;
      signal = s;
      return new Promise((_resolve, reject) =>
        s.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        }),
      );
    });
    const first = call('interview:answer', question);
    expect(signal.aborted).toBe(false);
    const second = call('interview:answer', {
      ...question,
      id: 'new-q',
      question: 'A complete next question',
    });
    expect(signal.aborted).toBe(true);
    old({ id: question.id, type: 'delta', text: 'late' });
    expect(sender.send).not.toHaveBeenCalled();
    expect(await first).toMatchObject({ ok: false });
    expect(await second).toMatchObject({ ok: true, answerText: 'answer' });
    expect(chat.stream.mock.calls[1][0].turns.at(-1)).toEqual({
      role: 'user',
      content: 'A complete next question',
    });
    expect(chat.stream.mock.calls[1][0].turns[0].content).toContain(question.question);
    lifecycle.cancel();
  });
  it('只发送原生终稿上下文，实际面试者答案与 AI 建议分开；取消的迟到结果不进上下文', async () => {
    const { call, chat, context, lifecycle } = interviewSetup();
    context.event({
      type: 'segment',
      segment: {
        id: 'mic',
        source: 'microphone',
        text: '我实际使用 PostgreSQL',
        final: true,
        startMs: Date.now(),
        endMs: Date.now(),
      },
    });
    let finish!: (value: ChatCompletion) => void;
    chat.stream.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = call('interview:answer', question);
    lifecycle.cancel();
    finish({ answerText: '迟到建议不能污染本场', usage: null, sources: [] });
    expect(await pending).toMatchObject({ ok: false });
    await call('interview:answer', { ...question, id: 'followup', question: '为什么这么选？' });
    const request = chat.stream.mock.calls[1][0];
    expect(request.turns[0].content).toContain('我实际使用 PostgreSQL');
    expect(request.turns[0].content).not.toContain('迟到建议');
    expect(request.instructions).toContain('不等于面试者说过的话或本人经历');
    expect(request.instructions).toContain('实际发言缺失时可借助最近的 AI 建议理解所指');
    expect(request.instructions).toContain('直接写出面试者能当场口述的第一人称答案');
    expect(request.instructions).toContain('用自然口语');
    expect(request.instructions).toContain('代码不计入口述时长');
    expect(request.instructions).toContain('面试官肯定、致谢或收尾时只简短回应');
    expect(request.instructions).toContain('回答语言：简体中文');
  });
  it('拒绝绕过本场确认去开启 AI 或切换模型', async () => {
    const { call, chat } = interviewSetup();
    await expect(call('interview:answer', { ...question, modelId: 'different' })).rejects.toThrow(
      '已锁定',
    );
    const mock = interviewSetup(false, defaultInterviewConfiguration());
    await expect(mock.call('interview:answer', question)).rejects.toThrow('已锁定');
    expect(chat.stream).not.toHaveBeenCalled();
    expect(mock.chat.stream).not.toHaveBeenCalled();
  });
  it('传递确认的思考强度，拒绝修改、缺失或伪造档位；自动不发送 effort', async () => {
    const configuration = {
      ...defaultInterviewConfiguration(),
      aiEnabled: true,
      modelId: 'test',
      effort: 'high' as const,
    };
    const { call, chat } = interviewSetup(false, configuration);
    for (const effort of [undefined, 'low', 'auto', 'invented'])
      await expect(call('interview:answer', { ...question, effort })).rejects.toThrow();
    expect(chat.stream).not.toHaveBeenCalled();
    expect(await call('interview:answer', { ...question, effort: 'high' })).toMatchObject({
      ok: true,
    });
    expect(chat.stream.mock.calls[0][0]).toMatchObject({ effort: 'high' });
    const auto = interviewSetup();
    await auto.call('interview:answer', question);
    expect(auto.chat.stream.mock.calls[0][0]).not.toHaveProperty('effort');
  });
});

describe('受控 preload 契约', () => {
  it('只暴露类型化桌面白名单，确认参数与语音输入频道一致', async () => {
    const api = bridge.api!;
    const calls: Array<[keyof DesktopAPI, string, unknown[]]> = [
      ['remoteConnection', 'remote:connection', [{ op: 'status' }]],
      ['waitForRemoteInterviewSlot', 'remote:ready', []],
      ['publishRemoteInterview', 'remote:publish', [{ sessionId: 'synthetic-session' }]],
      ['finishRemoteCommand', 'remote:complete', [{ requestId: 'request-id', ok: true }]],
      ['accountData', 'account:data', [{ action: 'begin', files: 1 }]],
      ['updates', 'updates:call', [{ op: 'check' }]],
      ['announcements', 'announcements:read', []],
      ['components', 'components:call', [{ op: 'download', id: 'rag' }]],
      ['updateSessionState', 'session:state', [true]],
      ['finishSessionClose', 'session:close-ready', ['close-id', true]],
      ['speech', 'speech:call', [{ op: 'status' }]],
      ['speechHardware', 'speech:hardware', []],
      ['reconnectInterviewAudio', 'interview:reconnect-audio', [{ sources: ['system'] }]],
      ['controlInterviewSpeechSwitch', 'interview:control-speech-switch', [7, 'cancel']],
      ['recordings', 'history:recordings', [{ op: 'list', recordId: '00000000-0000-0000-0000-000000000001' }]],
      ['pendingRecordingRemovals', 'history:pending-recording-removals', []],
      ['setInterviewRecording', 'interview:recording', ['00000000-0000-0000-0000-000000000001', true]],
      [
        'setInterviewInput',
        'interview:input',
        [{ inputMode: 'transcription', microphoneMuted: true }],
      ],
      ['dictation', 'dictation:call', [{ op: 'start' }]],
      [
        'generateInterviewTitle',
        'history:generate-title',
        [{ recordId: 'r', modelId: 'test', questions: ['why'] }],
      ],
      ['cancelInterviewTitle', 'history:cancel-title', ['r']],
      ['exportHistory', 'history:export', [{ title: 'title', text: 'text' }]],
      ['interviewModels', 'interview:models', [true]],
      ['interviewAccountUsage', 'interview:account-usage', []],
      ['updateInterviewModel', 'interview:update-model', [{ modelId: 'test', effort: 'auto' }]],
      ['interviewAnswer', 'interview:answer', [{ id: 'q', question: 'why', modelId: 'model' }]],
      ['interviewCancel', 'interview:cancel', ['q']],
      ['interviewScreenshot', 'interview:screenshot', [{ op: 'capture' }]],
      ['interviewImage', 'interview:image', [{ op: 'read', id: 'stored-image' }]],
      ['setNativeTheme', 'appearance:theme', ['dark']],
      ['setUILanguage', 'appearance:language', ['en']],
      ['systemAccent', 'appearance:accent', []],
      ['authSession', 'auth:session', []],
      ['accountConnections', 'auth:accounts', []],
      ['disableAIService', 'auth:disable', []],
      ['cloudAccount', 'cloud:account', [{ action: 'status' }]],
      ['openUserAgreement', 'session:open-user-agreement', ['en']],
      ['setLocalMode', 'session:local-mode', [true]],
      ['setLocalImportRevision', 'session:local-import-revision', [null]],
      ['telemetrySignal', 'telemetry:signal', [{ type: 'ready' }]],
      [
        'cloudSync',
        'cloud:sync',
        [{ action: 'list', userId: '11111111-1111-4111-8111-111111111111' }],
      ],
      ['signInWithChatGPT', 'auth:sign-in', []],
      ['signInWithCopilot', 'auth:copilot-sign-in', []],
      ['cancelSignIn', 'auth:cancel', []],
      ['enterDemo', 'auth:demo', []],
      ['signOut', 'auth:sign-out', []],
      ['chatModels', 'chat:models', [true]],
      ['chatUsage', 'chat:usage', []],
      ['chatAccountUsage', 'chat:account-usage', []],
      ['chatResetUsage', 'chat:usage-reset', []],
      ['chatSend', 'chat:send', [{ id: 'q' }]],
      ['chatCancel', 'chat:cancel', ['q']],
      ['chatOpenLink', 'chat:open-link', ['https://example.test/']],
      ['openInterview', 'interview:open', [defaultInterviewConfiguration()]],
      ['checkInterviewAccess', 'interview:check-access', [defaultInterviewConfiguration()]],
      ['screenCapturePermission', 'interview:screen-permission', ['check']],
      ['openMicrophoneSettings', 'interview:microphone-settings', []],
      ['interviewState', 'interview:state', []],
      ['interviewShortcutsState', 'interview:shortcuts-state', []],
      ['setInterviewShortcutsOpen', 'interview:shortcuts-open', [true]],
      ['shortcutSettings', 'shortcuts:settings', [{ op: 'status' }]],
      ['interviewRendererReady', 'interview:renderer-ready', [4]],
      ['allowCapture', 'interview:capture', [false]],
      ['togglePin', 'interview:pin', []],
      ['toggleInterviewCollapse', 'interview:collapse', []],
      ['setInterviewSettingsOpen', 'interview:settings', [true]],
      ['setInterviewTranscriptVisible', 'interview:transcript', [false]],
      ['moveInterviewWindow', 'interview:move', [{ phase: 'start' }]],
      ['resizeInterview', 'interview:resize', [-1]],
    ];
    for (const [method, channel, args] of calls) {
      await (api[method] as (...args: unknown[]) => unknown)(...args);
      expect(bridge.invoke).toHaveBeenLastCalledWith(channel, ...args);
    }
    const configuration = defaultInterviewConfiguration();
    await api.signOut('copilot');
    expect(bridge.invoke).toHaveBeenLastCalledWith('auth:sign-out', 'copilot');
    await api.chatAccountUsage('copilot');
    expect(bridge.invoke).toHaveBeenLastCalledWith('chat:account-usage', 'copilot');
    await api.openInterview(configuration, 17);
    expect(bridge.invoke).toHaveBeenLastCalledWith('interview:open', configuration, 17);
    expect(Object.keys(api).sort()).toEqual(
      [
        ...calls.map(([method]) => method),
        'apiConnections',
        'servers',
        'speechKeys',
        'windowAction',
        'platform',
        'systemLanguage',
        'initialLanguage',
        'presentation',
        'screenCapturePermissionSupported',
        'confirmInterviewEnd',
        'setInterviewMousePassthrough',
        'onInterviewTitle',
        'onInterviewLayout',
        'onInterviewShortcut',
        'onInterviewShortcutsOpen',
        'onInterviewShortcutsState',
        'onShortcutSettings',
        'knowledge',
        'onKnowledgeEvent',
        'onChatEvent',
        'onSpeechEvent',
        'onDictationEvent',
        'onSystemAccent',
        'onInterviewEndRequested',
        'onCloudSyncAvailable',
        'onSessionCloseRequested',
        'onUpdateEvent',
        'onComponentEvent',
        'onRemoteConnection',
        'onRemoteCommand',
      ].sort(),
    );
    expect(Object.keys(api.apiConnections).sort()).toEqual(['balance', 'configure', 'control', 'list', 'onFocus', 'onSubmitted', 'onTab', 'open', 'remove']);
    const focused = vi.fn();
    const stopFocus = api.apiConnections.onFocus(focused);
    bridge.listeners.get('api-keys:focus')!({}, dialogId);
    expect(focused).toHaveBeenCalledWith(dialogId);
    stopFocus();
    expect(bridge.listeners.has('api-keys:focus')).toBe(false);
    const submitted = vi.fn();
    const stopSubmitted = api.apiConnections.onSubmitted(submitted);
    bridge.listeners.get('api-keys:submitted')!({}, dialogId);
    expect(submitted).toHaveBeenCalledWith(dialogId);
    stopSubmitted();
    expect(bridge.listeners.has('api-keys:submitted')).toBe(false);
    await api.apiConnections.configure({ provider: 'deepseek' }, dialogId, field);
    expect(bridge.invoke).toHaveBeenLastCalledWith('api-keys:configure', { provider: 'deepseek' }, dialogId, field);
    expect(Object.keys(api.servers).sort()).toEqual(['clearToken', 'configure', 'draft', 'list', 'remove', 'select', 'status']);
    await api.servers.clearToken(dialogId);
    expect(bridge.invoke).toHaveBeenLastCalledWith('servers:clear-token', dialogId);
    expect(Object.keys(api.speechKeys).sort()).toEqual(['configure', 'list', 'open', 'remove', 'usage']);
    await api.speechKeys.configure('aliyun', dialogId, field);
    expect(bridge.invoke).toHaveBeenLastCalledWith('speech-keys:configure', 'aliyun', dialogId, field);
    await api.speechKeys.open('volcengine', 'billing');
    expect(bridge.invoke).toHaveBeenLastCalledWith('speech-keys:open', 'volcengine', 'billing');
    await api.speechKeys.list('singapore');
    expect(bridge.invoke).toHaveBeenLastCalledWith('speech-keys:list', 'singapore');
    await api.speechKeys.configure('aliyun', dialogId, field, 'singapore');
    expect(bridge.invoke).toHaveBeenLastCalledWith('speech-keys:configure', 'aliyun', dialogId, field, 'singapore');
    await api.speechKeys.remove('aliyun', 'singapore');
    expect(bridge.invoke).toHaveBeenLastCalledWith('speech-keys:remove', 'aliyun', 'singapore');
    await api.speechKeys.open('aliyun', 'keys', 'singapore');
    expect(bridge.invoke).toHaveBeenLastCalledWith('speech-keys:open', 'aliyun', 'keys', 'singapore');
    await api.speechKeys.usage('aliyun', 'singapore');
    expect(bridge.invoke).toHaveBeenLastCalledWith('speech-keys:usage', 'aliyun', 'singapore');
    await api.servers.configure('speech', dialogId, field);
    expect(bridge.invoke).toHaveBeenLastCalledWith('servers:configure', 'speech', dialogId, field);
    await api.servers.draft(dialogId, { kind: 'speech', name: '合成', url: 'https://asr.example.test', protocol: 'sentence' });
    expect(bridge.invoke).toHaveBeenLastCalledWith('servers:draft', dialogId, { kind: 'speech', name: '合成', url: 'https://asr.example.test', protocol: 'sentence' });
    for (const service of ['chatgpt', 'copilot', 'deepseek', 'demo', 'startup'] as const) {
      await api.authSession(service);
      expect(bridge.invoke).toHaveBeenLastCalledWith('auth:session', service);
    }
    await api.chatModels();
    expect(bridge.invoke).toHaveBeenLastCalledWith('chat:models', false);
    await api.interviewModels();
    expect(bridge.invoke).toHaveBeenLastCalledWith('interview:models', false);
    api.windowAction('close');
    api.confirmInterviewEnd();
    api.setInterviewMousePassthrough(true);
    expect(bridge.send.mock.calls).toEqual([
      ['window:action', 'close'],
      ['interview:confirm-end'],
      ['interview:mouse-passthrough', true],
    ]);
    (api.windowAction as (value: string) => void)('arbitrary-command');
    expect(bridge.send).toHaveBeenCalledTimes(3);
  });
  it('事件仅传公开 payload，解除订阅释放对应 listener', () => {
    for (const [method, channel, payload] of [
      ['onRemoteConnection', 'remote:state', { status: 'connected', revision: 1 }],
      ['onRemoteCommand', 'remote:command', { action: 'ask', requestId: 'synthetic-id' }],
    ] as const) {
      const callback = vi.fn();
      const stop = bridge.api![method](callback);
      bridge.listeners.get(channel)!({ sender: 'private-event' }, payload);
      expect(callback).toHaveBeenCalledExactlyOnceWith(payload);
      stop();
      expect(bridge.listeners.has(channel)).toBe(false);
    }
    const callback = vi.fn();
    const stop = bridge.api!.onChatEvent(callback);
    const payload = { id: 'q', type: 'delta', text: 'answer' };
    bridge.listeners.get('chat:event')!({ sender: 'private-event' }, payload);
    expect(callback).toHaveBeenCalledExactlyOnceWith(payload);
    stop();
    expect(bridge.listeners.has('chat:event')).toBe(false);
    expect(bridge.api).not.toHaveProperty('setContentControls');
    expect(bridge.api).not.toHaveProperty('popUpNativeMenu');
    const accent = vi.fn();
    const end = vi.fn();
    const layoutChanged = vi.fn();
    const stopLayout = bridge.api!.onInterviewLayout(layoutChanged);
    const layout = { revision: 2, width: 805, height: 557 };
    bridge.listeners.get('interview:layout')!({ sender: 'private-event' }, layout);
    expect(layoutChanged).toHaveBeenCalledExactlyOnceWith(layout);
    const shortcut = vi.fn();
    const stopShortcut = bridge.api!.onInterviewShortcut(shortcut);
    for (const command of [
      'toggle-panels',
      'toggle-transcript',
      'toggle-microphone',
      'toggle-system-audio',
      'submit-input',
      'scroll-device-up',
      'scroll-device-down',
      'screenshot',
    ])
      bridge.listeners.get('interview:shortcut')!({ sender: 'private-event' }, command);
    expect(shortcut.mock.calls).toEqual([
      ['toggle-panels'],
      ['toggle-transcript'],
      ['toggle-microphone'],
      ['toggle-system-audio'],
      ['submit-input'],
      ['scroll-device-up'],
      ['scroll-device-down'],
      ['screenshot'],
    ]);
    stopShortcut();
    expect(bridge.listeners.has('interview:shortcut')).toBe(false);
    const helpOpen = vi.fn();
    const stopHelpOpen = bridge.api!.onInterviewShortcutsOpen(helpOpen);
    bridge.listeners.get('interview:shortcuts-open')!({ sender: 'private-event' }, false);
    expect(helpOpen).toHaveBeenCalledExactlyOnceWith(false);
    stopHelpOpen();
    const connectionChanged = vi.fn();
    const stopConnection = bridge.api!.onInterviewShortcutsState(connectionChanged);
    const helpState = {
      open: true,
      rendererRevision: 1,
      deviceConnected: true,
      visible: true,
      collapsed: false,
      transcriptVisible: true,
      microphoneMuted: true,
      systemAudioMuted: false,
    };
    bridge.listeners.get('interview:shortcuts-state')!({ sender: 'private-event' }, helpState);
    expect(connectionChanged).toHaveBeenCalledExactlyOnceWith(helpState);
    stopConnection();
    const settingsChanged = vi.fn();
    const stopSettings = bridge.api!.onShortcutSettings(settingsChanged);
    const settings = {
      revision: 1,
      bindings: defaultShortcuts(),
      conflicts: [],
      capturing: false,
      error: null,
    };
    bridge.listeners.get('shortcuts:settings')!({ sender: 'private-event' }, settings);
    expect(settingsChanged).toHaveBeenCalledExactlyOnceWith(settings);
    stopSettings();
    const stopAccent = bridge.api!.onSystemAccent(accent);
    const stopEnd = bridge.api!.onInterviewEndRequested(end);
    const syncAvailable = vi.fn();
    const stopSyncAvailable = bridge.api!.onCloudSyncAvailable(syncAvailable);
    bridge.listeners.get('cloud:sync-available')!({ sender: 'private-event' });
    expect(syncAvailable).toHaveBeenCalledExactlyOnceWith();
    stopSyncAvailable();
    const closing = vi.fn();
    const stopClosing = bridge.api!.onSessionCloseRequested(closing);
    bridge.listeners.get('session:request-close')!({ sender: 'private-event' }, 'close-id');
    expect(closing).toHaveBeenCalledExactlyOnceWith('close-id');
    bridge.listeners.get('appearance:accent-changed')!({}, '#123456');
    bridge.listeners.get('interview:request-end')!({ sender: 'private-event' });
    expect(accent).toHaveBeenCalledExactlyOnceWith('#123456');
    expect(end).toHaveBeenCalledExactlyOnceWith();
    stopAccent();
    stopEnd();
    stopLayout();
    stopClosing();
    expect(bridge.listeners.size).toBe(0);
  });
});

const request = {
  id: 'q',
  modelId: 'test',
  webSearch: false,
  instructions: '',
  turns: [{ role: 'user' as const, content: 'question' }],
};
const completion: ChatCompletion = { usage: null, sources: [], answerText: 'answer' };
function setup(demo = false, destination?: () => string) {
  const sender = { mainFrame: {}, isDestroyed: () => false, send: vi.fn() };
  const interviewSender = { ...sender, mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const chat = {
    models: vi.fn(async () => [{ id: 'test', label: 'Test', description: '' }]),
    usage: vi.fn(async () => emptyUsage()),
    accountUsage: vi.fn(async () => null),
    resetUsage: vi.fn(async () => emptyUsage()),
    stream: vi.fn<AIChatService['stream']>(async () => completion),
  };
  const openLink = vi.fn(async () => {});
  const accountUsage = vi.fn(async (_service: 'chatgpt' | 'copilot') => null);
  const lifecycle = registerChatIpc({
    chat,
    destination,
    accountUsage,
    openLink,
    isDemo: () => demo,
    requireMain: (value) => {
      if (value.sender !== sender) throw new Error('Unauthorized window');
    },
    requireLinkWindow: (value) => {
      if (value.sender !== sender && value.sender !== interviewSender) throw Error('Unauthorized window');
    },
  });
  const call = (channel: string, ...args: unknown[]) =>
    bridge.handlers.get(channel)!(event, ...args);
  return { chat, openLink, accountUsage, lifecycle, call, sender, interviewSender };
}
describe('聊天 IPC 与应用层边界', () => {
  it('checks the catalog destination again before dispatch', async () => {
    let current = 'self-hosted:a';
    const { chat, call } = setup(false, () => current);
    const catalog = await call('chat:models');
    current = 'self-hosted:b';
    expect(await call('chat:send', request, catalog.destination)).toMatchObject({ ok: false });
    expect(await call('chat:send', request)).toMatchObject({ ok: false });
    expect(chat.stream).not.toHaveBeenCalled();
    expect(await call('chat:send', request, current)).toMatchObject({ ok: true });
  });
  it.each([false, true])('keeps Google suggestions paired with the current failed draft (replaced=%s)', async replaced => {
    const { chat, call } = setup();
    const html = '<div>Google suggestions</div>';
    chat.stream.mockImplementationOnce(async (_request, emit) => {
      emit({ id: request.id, type: 'google-search-suggestions', html });
      emit({ id: request.id, type: 'delta', text: 'grounded answer' });
      if (replaced) emit({ id: request.id, type: 'delta', text: 'replacement answer', replace: true });
      throw new ChatServiceError({ code: 'network_error', message: '合成连接中断' });
    });
    const result = await call('chat:send', request);
    expect(result).toMatchObject({ ok: false, partial: {
      answerText: replaced ? 'replacement answer' : 'grounded answer',
    } });
    expect(result.partial.googleSearchSuggestions).toBe(replaced ? undefined : html);
  });
  it('准备页模型目录仅接受可选布尔刷新参数', async () => {
    const { chat, call } = setup();
    await expect(call('chat:models', 'true')).rejects.toThrow('Invalid request');
    await expect(call('chat:models', true, {})).rejects.toThrow('Invalid request');
    expect(chat.models).not.toHaveBeenCalled();
    for (const args of [[], [false], [true]]) {
      expect(await call('chat:models', ...args)).toMatchObject({ ok: true });
      expect(chat.models).toHaveBeenLastCalledWith(args[0] ?? false, expect.any(AbortSignal));
    }
  });
  it('coalesces text IPC and flushes the final batch before returning completion', async () => {
    const { chat, call, sender } = setup();
    chat.stream.mockImplementationOnce(async (_request, emit) => {
      for (const text of ['first', ' second', ' third'])
        emit({ id: request.id, type: 'delta', text });
      expect(sender.send).toHaveBeenCalledTimes(1);
      return { ...completion, answerText: 'first second third' };
    });
    expect(await call('chat:send', request)).toMatchObject({
      ok: true,
      answerText: 'first second third',
    });
    expect(sender.send.mock.calls).toEqual([
      ['chat:event', { id: request.id, type: 'delta', text: 'first' }],
      ['chat:event', { id: request.id, type: 'delta', text: ' second third' }],
    ]);
  });
  it('does not return or flush withheld partial chat output after a terminal refusal', async () => {
    const { chat, call, sender } = setup();
    const failure = { code: 'content_filter', message: '模型服务拒绝了这次请求。', discardPartial: true };
    const first = { id: request.id, type: 'delta', text: 'first' } as const;
    const queued = { id: request.id, type: 'delta', text: ' withheld' } as const;
    chat.stream.mockImplementationOnce(async (_request, emit) => {
      emit(first);
      emit(queued);
      throw new ChatServiceError(failure);
    });
    expect(await call('chat:send', request)).toEqual({ ok: false, error: failure });
    expect(sender.send.mock.calls).toEqual([['chat:event', first]]);
  });
  it('keeps only the replacement attempt in a failed chat partial and its delivered text', async () => {
    const { chat, call, sender } = setup();
    chat.stream.mockImplementationOnce(async (_request, emit) => {
      emit({ id: request.id, type: 'delta', text: '旧草稿' });
      emit({ id: request.id, type: 'delta', text: '未发送的旧后缀' });
      emit({ id: request.id, type: 'delta', text: '新回答', replace: true });
      emit({ id: request.id, type: 'delta', text: '已收到的后续' });
      throw new ChatServiceError({ code: 'network_error', message: '合成连接中断' });
    });
    expect(await call('chat:send', request)).toMatchObject({
      ok: false, partial: { answerText: '新回答已收到的后续' },
    });
    expect(sender.send.mock.calls).toEqual([
      ['chat:event', { id: request.id, type: 'delta', text: '旧草稿' }],
      ['chat:event', { id: request.id, type: 'delta', text: '新回答', replace: true }],
      ['chat:event', { id: request.id, type: 'delta', text: '已收到的后续' }],
    ]);
  });
  it('账户额度只接受主窗口主 frame 与固定服务名称，不接收账户、令牌或 URL', async () => {
    const { chat, call, sender, accountUsage } = setup();
    expect(await call('chat:account-usage')).toEqual({ ok: true, usage: null });
    chat.accountUsage.mockClear();
    expect(await call('chat:account-usage', 'copilot')).toEqual({ ok: true, usage: null });
    expect(accountUsage).toHaveBeenCalledExactlyOnceWith('copilot');
    for (const args of [['openai'], ['chatgpt', {}]])
      await expect(call('chat:account-usage', ...args)).rejects.toThrow('Invalid request');
    await expect(
      call('chat:account-usage', { token: 'private', url: 'https://example.test' }),
    ).rejects.toThrow('Invalid request');
    for (const senderFrame of [undefined, {}])
      await expect(
        bridge.handlers.get('chat:account-usage')!({ sender, senderFrame }),
      ).rejects.toThrow('Unauthorized');
    expect(chat.accountUsage).not.toHaveBeenCalled();
    expect(bridge.handlers.has('chat:account-usage-connect')).toBe(false);
    expect(bridge.handlers.has('chat:account-usage-connect-cancel')).toBe(false);
  });
  it('未授权窗口不能访问任一聊天路由', async () => {
    const { chat, openLink } = setup();
    for (const channel of bridge.handlers.keys())
      await expect(
        Promise.resolve().then(() => bridge.handlers.get(channel)!({ sender: {} }, request)),
      ).rejects.toThrow('Unauthorized');
    expect(chat.stream).not.toHaveBeenCalled();
    expect(chat.models).not.toHaveBeenCalled();
    expect(openLink).not.toHaveBeenCalled();
  });
  it('内部测试会话返回原有明确状态，不调用真实 Provider', async () => {
    const { chat, call } = setup(true);
    expect(await call('chat:models')).toEqual({ ok: true, models: [] });
    expect(await call('chat:usage')).toEqual({ ok: true, usage: emptyUsage() });
    expect(await call('chat:account-usage')).toEqual({ ok: true, usage: null });
    expect(await call('chat:usage-reset')).toEqual({ ok: true, usage: emptyUsage() });
    expect(await call('chat:send', request)).toMatchObject({ ok: false });
    for (const method of Object.values(chat)) expect(method).not.toHaveBeenCalled();
  });
  it('同一窗口并行发送，按请求投递事件、保留部分回答和取消，重置等待全部结算', async () => {
    const { chat, call, lifecycle, sender } = setup();
    const a = Promise.withResolvers<ChatCompletion>();
    const b = Promise.withResolvers<ChatCompletion>();
    chat.stream.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = call('chat:send', request);
    const second = call('chat:send', { ...request, id: 'other' });
    const [, emitA, signalA] = chat.stream.mock.calls[0];
    const [, emitB, signalB] = chat.stream.mock.calls[1];
    expect(lifecycle.isBusy()).toBe(true);
    expect(await call('chat:send', request)).toMatchObject({ ok: false });
    expect(chat.stream).toHaveBeenCalledTimes(2);
    expect(await call('chat:usage-reset')).toMatchObject({ ok: false });
    expect(chat.resetUsage).not.toHaveBeenCalled();
    call('chat:cancel', 'missing');
    emitA({ id: 'other', type: 'delta', text: 'misrouted' });
    emitA({ id: request.id, type: 'delta', text: 'before' });
    emitB({ id: 'other', type: 'delta', text: 'other answer' });
    call('chat:cancel', request.id);
    expect(signalA.aborted).toBe(true);
    expect(signalB.aborted).toBe(false);
    emitA({ id: request.id, type: 'delta', text: 'late' });
    b.resolve({ ...completion, answerText: 'other answer' });
    expect(await second).toMatchObject({ ok: true, answerText: 'other answer' });
    expect(await call('chat:usage-reset')).toMatchObject({ ok: false });
    a.resolve(completion);
    expect(await first).toMatchObject({
      ok: false, error: { code: 'cancelled' }, partial: { answerText: 'before' },
    });
    expect(sender.send.mock.calls).toEqual([
      ['chat:event', { id: request.id, type: 'delta', text: 'before' }],
      ['chat:event', { id: 'other', type: 'delta', text: 'other answer' }],
    ]);
    expect(lifecycle.isBusy()).toBe(false);
    const reset = Promise.withResolvers<ReturnType<typeof emptyUsage>>();
    chat.resetUsage.mockReturnValueOnce(reset.promise);
    const resetting = call('chat:usage-reset');
    expect(await call('chat:send', request)).toMatchObject({ ok: false });
    expect(await call('chat:usage-reset')).toMatchObject({ ok: false });
    reset.resolve(emptyUsage());
    expect(await resetting).toMatchObject({ ok: true });
    expect(await call('chat:send', request)).toMatchObject({ ok: true });
  });
  it('窗口关闭时取消全部在途请求', async () => {
    const { chat, call, lifecycle } = setup();
    chat.stream.mockImplementation(async (_request, _emit, signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      ),
    );
    const first = call('chat:send', request);
    const second = call('chat:send', { ...request, id: 'other' });
    lifecycle.cancelActive();
    for (const result of await Promise.all([first, second]))
      expect(result).toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(lifecycle.isBusy()).toBe(false);
  });
  it('非法请求不进入 Provider，失败释放请求槽并保持安全错误', async () => {
    const { chat, call } = setup();
    expect(await call('chat:send', { ...request, id: '../../invalid' })).toMatchObject({
      ok: false,
    });
    expect(chat.stream).not.toHaveBeenCalled();
    chat.stream.mockRejectedValueOnce(new Error('private-transport-token'));
    expect(JSON.stringify(await call('chat:send', request))).not.toContain(
      'private-transport-token',
    );
    expect(await call('chat:send', request)).toMatchObject({ ok: true });
  });
  it('拒绝已撤除功能的请求字段，普通请求保持原有行为', async () => {
    const { chat, call } = setup();
    expect(
      await call('chat:send', { ...request, retrieval: true, retrievalScope: ['job'] }),
    ).toMatchObject({ ok: false });
    expect(chat.stream).not.toHaveBeenCalled();
    expect(await call('chat:send', request)).toMatchObject({ ok: true });
  });
  it('仅打开已校验 HTTP(S) 来源链接', async () => {
    const { call, openLink } = setup();
    for (const url of [
      'file:///C:/private.txt',
      'javascript:alert(1)',
      'https://user:pass@example.test',
    ])
      await expect(call('chat:open-link', url)).rejects.toThrow('无效');
    expect(openLink).not.toHaveBeenCalled();
    await call('chat:open-link', 'https://example.test/source');
    expect(openLink).toHaveBeenCalledExactlyOnceWith('https://example.test/source');
  });
  it('面试浮窗的主 frame 可打开网页链接，其他聊天操作仍限准备窗口', async () => {
    const { interviewSender, openLink } = setup();
    const event = { sender: interviewSender, senderFrame: interviewSender.mainFrame };
    const open = bridge.handlers.get('chat:open-link')!;
    const url = 'https://example.test/interview';
    await open(event, url);
    await expect(open({ ...event, senderFrame: {} }, url)).rejects.toThrow('Unauthorized frame');
    await expect(open({ ...event, senderFrame: undefined }, url)).rejects.toThrow('Unauthorized frame');
    const other = { ...interviewSender, mainFrame: {} };
    await expect(open({ sender: other, senderFrame: other.mainFrame }, url)).rejects.toThrow('Unauthorized window');
    await expect(open(event, 'file:///private.txt')).rejects.toThrow('无效');
    await expect(bridge.handlers.get('chat:send')!(event, request)).rejects.toThrow('Unauthorized window');
    expect(openLink).toHaveBeenCalledExactlyOnceWith(url);
  });
});

describe('记录标题与导出 IPC', () => {
  it('限制主窗口导出与已确认面试模型，返回取消结果而不导出', async () => {
    const mainFrame = {};
    const sender = { mainFrame };
    const event = { sender, senderFrame: mainFrame } as unknown as Electron.IpcMainInvokeEvent;
    const state = setup();
    const exportFile = vi.fn(async () => false);
    const emit = vi.fn();
    const jobs = registerHistoryIpc({
      chat: state.chat,
      emit,
      exportFile,
      requireMain: (e) => {
        if (e.sender !== event.sender) throw Error('Unauthorized');
      },
      authorizeTitle: (e) => {
        if (e.sender !== event.sender || e.senderFrame !== mainFrame) throw Error('Unauthorized');
        return 'test';
      },
    });
    const title = bridge.handlers.get('history:generate-title')!;
    const cancel = bridge.handlers.get('history:cancel-title')!;
    for (const args of [[event, '../r'], [{ ...event, senderFrame: {} }, 'r'], [event, 'r', 1], [{ sender: {} }, 'r']])
      await expect(Promise.resolve().then(() => cancel(...args))).rejects.toThrow();
    const save = bridge.handlers.get('history:export')!;
    const value = { recordId: 'r', modelId: 'test', questions: ['有效问题'] };
    for (const payload of [
      { ...value, modelId: 'other' },
      { ...value, questions: [] },
    ])
      await expect(Promise.resolve().then(() => title(event, payload))).rejects.toThrow();
    await expect(Promise.resolve().then(() => title({ sender: {} }, value))).rejects.toThrow();
    expect(state.chat.stream).not.toHaveBeenCalled();
    for (const payload of [
      { title: 'x', text: 'x'.repeat(3000001) },
      { title: 4, text: 'x' },
      null,
    ])
      await expect(Promise.resolve().then(() => save(event, payload))).rejects.toThrow();
    await expect(
      Promise.resolve().then(() => save({ ...event, senderFrame: {} }, { title: 'x', text: 'x' })),
    ).rejects.toThrow();
    await expect(
      Promise.resolve().then(() => save({ sender: {} }, { title: 'x', text: 'x' })),
    ).rejects.toThrow();
    expect(exportFile).not.toHaveBeenCalled();
    expect(await save(event, { title: 'x', text: 'x' })).toBe(false);
    expect(exportFile).toHaveBeenCalledTimes(1);
    title(event, value);
    cancel(event, value.recordId);
    expect(jobs.isBusy()).toBe(false);
    title(event, value);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1));
    jobs.cancelAll();
  });
});

describe('知识库 IPC 白名单与调用者', () => {
  it('只接收主窗口主 frame 的受控请求，非法路径与缺失字段不进入服务', async () => {
    const sender = { mainFrame: {}, isDestroyed: () => false };
    const call = vi.fn(async () => null);
    registerKnowledgeIpc({ call } as unknown as KnowledgeCoordinator, (event) => {
      if (event.sender !== sender) throw Error('Unauthorized window');
    });
    const handle = bridge.handlers.get('knowledge:call')!;
    await expect(handle({ sender: {}, senderFrame: {} }, { op: 'status' })).rejects.toThrow(
      'Unauthorized',
    );
    await expect(handle({ sender, senderFrame: {} }, { op: 'status' })).rejects.toThrow(
      'Unauthorized frame',
    );
    const event = { sender, senderFrame: sender.mainFrame };
    expect(await handle(event, { op: 'status', path: 'C:/private' })).toMatchObject({ ok: false });
    expect(await handle(event, { op: 'search', query: 'PID' })).toMatchObject({ ok: false });
    expect(call).not.toHaveBeenCalled();
    expect(await handle(event, { op: 'status' })).toEqual({ ok: true, value: null });
    expect(call).toHaveBeenCalledOnce();
    await bridge.api!.knowledge({ op: 'status' });
    expect(bridge.invoke).toHaveBeenLastCalledWith('knowledge:call', { op: 'status' });
    const listener = vi.fn(),
      remove = bridge.api!.onKnowledgeEvent(listener);
    bridge.listeners.get('knowledge:event')!(
      {},
      { documentId: 'd', phase: 'ready', completed: 1, total: 1 },
    );
    expect(listener).toHaveBeenCalledOnce();
    remove();
    expect(bridge.listeners.has('knowledge:event')).toBe(false);
  });
});
