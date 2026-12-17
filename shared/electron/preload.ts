import { contextBridge, ipcRenderer } from 'electron';
import type {
  DesktopAPI,
  DesktopInvokeMap,
  DesktopSendMap,
  DesktopEventMap,
} from './contracts/desktop';

// This is display metadata from BrowserWindow, not permission to call native APIs.
const presentationArgument = process.argv.find((value) =>
  value.startsWith('--voxcue-presentation='),
);
let presentationFlags: Record<string, unknown> = {};
try {
  const parsed: unknown = JSON.parse(
    presentationArgument?.slice('--voxcue-presentation='.length) ?? '{}',
  );
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
    presentationFlags = parsed as Record<string, unknown>;
} catch {
  /* Missing metadata leaves platform effects pending. */
}
const presentation = Object.freeze({
  frostedTransparency: presentationFlags.frostedTransparency === true,
  nativeTheme: presentationFlags.nativeTheme === true,
  screenCapturePermission: presentationFlags.screenCapturePermission === true,
  interviewMousePassthrough: presentationFlags.interviewMousePassthrough === true,
  interviewIconVisibility: presentationFlags.interviewIconVisibility === true,
});

// Keep all project imports type-only: sandboxed preload cannot require local modules.
function invoke<K extends keyof DesktopInvokeMap>(
  channel: K,
  ...args: DesktopInvokeMap[K]['args']
): Promise<DesktopInvokeMap[K]['result']> {
  return ipcRenderer.invoke(channel, ...args);
}
function send<K extends keyof DesktopSendMap>(channel: K, ...args: DesktopSendMap[K]) {
  ipcRenderer.send(channel, ...args);
}
function subscribe<K extends keyof DesktopEventMap>(
  channel: K,
  callback: (...args: DesktopEventMap[K]) => void,
) {
  const listener = (_event: Electron.IpcRendererEvent, ...args: DesktopEventMap[K]) =>
    callback(...args);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
const desktop: DesktopAPI = {
  shortcutSettings: (call) => invoke('shortcuts:settings', call),
  onShortcutSettings: (callback) => subscribe('shortcuts:settings', callback),
  remoteConnection: (call) => invoke('remote:connection', call),
  onRemoteConnection: (callback) => subscribe('remote:state', callback),
  waitForRemoteInterviewSlot: () => invoke('remote:ready'),
  publishRemoteInterview: (snapshot) => invoke('remote:publish', snapshot),
  onRemoteCommand: (callback) => subscribe('remote:command', callback),
  finishRemoteCommand: (result) => invoke('remote:complete', result),
  telemetrySignal: (signal) => invoke('telemetry:signal', signal),
  accountData: (call) => invoke('account:data', call),
  cloudAccount: (call) => invoke('cloud:account', call),
  setLocalMode: (enabled) => invoke('session:local-mode', enabled),
  openUserAgreement: (language) => invoke('session:open-user-agreement', language),
  setLocalImportRevision: (revision) => invoke('session:local-import-revision', revision),
  cloudSync: (call) => invoke('cloud:sync', call),
  onCloudSyncAvailable: (callback) => subscribe('cloud:sync-available', callback),
  platform:
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'unknown',
  presentation,
  systemLanguage: process.argv.includes('--voxcue-system-language=zh-CN') ? 'zh-CN' : 'en',
  initialLanguage: process.argv.includes('--voxcue-initial-language=zh-CN') ? 'zh-CN' : 'en',
  screenCapturePermissionSupported: presentation.screenCapturePermission,
  screenCapturePermission: (action) => invoke('interview:screen-permission', action),
  updates: (call) => invoke('updates:call', call),
  components: (call) => invoke('components:call', call),
  onComponentEvent: (callback) => subscribe('components:event', callback),
  onUpdateEvent: (callback) => subscribe('updates:event', callback),
  updateSessionState: (hasContent) => invoke('session:state', hasContent),
  onSessionCloseRequested: (callback) => subscribe('session:request-close', callback),
  finishSessionClose: (id, saved) => invoke('session:close-ready', id, saved),
  knowledge: (call) => invoke('knowledge:call', call),
  onKnowledgeEvent: (callback) => subscribe('knowledge:event', callback),
  generateInterviewTitle: (request) => invoke('history:generate-title', request),
  cancelInterviewTitle: (recordId) => invoke('history:cancel-title', recordId),
  onInterviewTitle: (callback) => subscribe('history:title', callback),
  exportHistory: (request) => invoke('history:export', request),
  recordings: (call) => invoke('history:recordings', call),
  pendingRecordingRemovals: () => invoke('history:pending-recording-removals'),
  setInterviewRecording: (id, enabled) => invoke('interview:recording', id, enabled),
  speech: (call) => invoke('speech:call', call),
  speechHardware: () => invoke('speech:hardware'),
  onSpeechEvent: (callback) => subscribe('speech:event', callback),
  dictation: (call) => invoke('dictation:call', call),
  reconnectInterviewAudio: (options) => invoke('interview:reconnect-audio', options),
  controlInterviewSpeechSwitch: (id, action) => invoke('interview:control-speech-switch', id, action),
  setInterviewInput: (state) => invoke('interview:input', state),
  onDictationEvent: (callback) => subscribe('dictation:event', callback),
  interviewModels: (force = false) => invoke('interview:models', force),
  interviewAccountUsage: () => invoke('interview:account-usage'),
  updateInterviewModel: (value) => invoke('interview:update-model', value),
  interviewAnswer: (request) => invoke('interview:answer', request),
  interviewScreenshot: (call) => invoke('interview:screenshot', call),
  interviewImage: (call) => invoke('interview:image', call),
  interviewCancel: (id) => invoke('interview:cancel', id),
  setNativeTheme: (theme) => invoke('appearance:theme', theme),
  setUILanguage: (language) => invoke('appearance:language', language),
  systemAccent: () => invoke('appearance:accent'),
  onSystemAccent: (callback) => subscribe('appearance:accent-changed', callback),
  authSession: (...args) => invoke('auth:session', ...args),
  accountConnections: () => invoke('auth:accounts'),
  disableAIService: () => invoke('auth:disable'),
  apiConnections: {
    list: () => invoke('api-keys:list'),
    configure: (config, requestId, field) => invoke('api-keys:configure', config, requestId, field),
    control: (requestId, command) => invoke('api-keys:control', requestId, command),
    onTab: (callback) => subscribe('api-keys:tab', callback),
    onFocus: (callback) => subscribe('api-keys:focus', callback),
    onSubmitted: (callback) => subscribe('api-keys:submitted', callback),
    remove: (provider) => invoke('api-keys:remove', provider),
    balance: (provider) => invoke('api-keys:balance', provider),
    open: (provider, destination) => invoke('api-keys:open', provider, destination),
  },
  servers: {
    list: () => invoke('servers:list'),
    configure: (kind, requestId, field) => invoke('servers:configure', kind, requestId, field),
    draft: (requestId, input) => invoke('servers:draft', requestId, input),
    clearToken: (id) => invoke('servers:clear-token', id),
    remove: (id) => invoke('servers:remove', id),
    select: (id) => invoke('servers:select', id),
    status: (id) => invoke('servers:status', id),
  },
  speechKeys: {
    list: (region) => region === undefined ? invoke('speech-keys:list') : invoke('speech-keys:list', region),
    configure: (provider, requestId, field, region) => region === undefined
      ? invoke('speech-keys:configure', provider, requestId, field) : invoke('speech-keys:configure', provider, requestId, field, region),
    remove: (provider, region) => region === undefined ? invoke('speech-keys:remove', provider) : invoke('speech-keys:remove', provider, region),
    open: (provider, destination, region) => region === undefined
      ? invoke('speech-keys:open', provider, destination) : invoke('speech-keys:open', provider, destination, region),
    usage: (provider, region) => region === undefined ? invoke('speech-keys:usage', provider) : invoke('speech-keys:usage', provider, region),
  },
  signInWithChatGPT: () => invoke('auth:sign-in'),
  signInWithCopilot: () => invoke('auth:copilot-sign-in'),
  cancelSignIn: () => invoke('auth:cancel'),
  enterDemo: () => invoke('auth:demo'),
  signOut: (...args) => invoke('auth:sign-out', ...args),
  chatModels: (force = false) => invoke('chat:models', force),
  chatUsage: () => invoke('chat:usage'),
  chatAccountUsage: (...args) => invoke('chat:account-usage', ...args),
  chatResetUsage: () => invoke('chat:usage-reset'),
  chatSend: (...args) => invoke('chat:send', ...args),
  chatCancel: (id) => invoke('chat:cancel', id),
  chatOpenLink: (url) => invoke('chat:open-link', url),
  announcements: () => invoke('announcements:read'),
  onChatEvent: (callback) => subscribe('chat:event', callback),
  openInterview: (...args) => invoke('interview:open', ...args),
  checkInterviewAccess: (configuration) => invoke('interview:check-access', configuration),
  openMicrophoneSettings: (source) =>
    source === undefined
      ? invoke('interview:microphone-settings')
      : invoke('interview:microphone-settings', source),
  interviewState: () => invoke('interview:state'),
  onInterviewLayout: (callback) => subscribe('interview:layout', callback),
  onInterviewShortcut: (callback) => subscribe('interview:shortcut', callback),
  interviewShortcutsState: () => invoke('interview:shortcuts-state'),
  setInterviewShortcutsOpen: (open) => invoke('interview:shortcuts-open', open),
  onInterviewShortcutsOpen: (callback) => subscribe('interview:shortcuts-open', callback),
  onInterviewShortcutsState: (callback) => subscribe('interview:shortcuts-state', callback),
  interviewRendererReady: (revision) => invoke('interview:renderer-ready', revision),
  allowCapture: (allowed) => invoke('interview:capture', allowed),
  togglePin: () => invoke('interview:pin'),
  toggleInterviewCollapse: () => invoke('interview:collapse'),
  setInterviewSettingsOpen: (open) => invoke('interview:settings', open),
  setInterviewTranscriptVisible: (visible) => invoke('interview:transcript', visible),
  setInterviewMousePassthrough: (ignore) => {
    if (typeof ignore === 'boolean') send('interview:mouse-passthrough', ignore);
  },
  moveInterviewWindow: (change) => invoke('interview:move', change),
  resizeInterview: (direction) => invoke('interview:resize', direction),
  confirmInterviewEnd: () => send('interview:confirm-end'),
  onInterviewEndRequested: (callback) => subscribe('interview:request-end', callback),
  windowAction: (action) => {
    if (['minimize', 'maximize', 'close'].includes(action)) send('window:action', action);
  },
};
contextBridge.exposeInMainWorld('desktop', desktop);
