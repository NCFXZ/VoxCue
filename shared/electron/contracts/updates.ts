export type UpdateAction = 'status' | 'check' | 'download' | 'cancel' | 'install';
export const storeUpdateMessage = '此版本由 Microsoft Store 提供更新。';
export type UpdateCall =
  | { op: Exclude<UpdateAction, 'check'> }
  | { op: 'check'; force?: boolean }
  | { op: 'set-auto-download'; enabled: boolean };

export interface UpdateState {
  revision: number;
  currentVersion: string;
  autoDownload: boolean;
  phase:
    | 'unavailable'
    | 'idle'
    | 'checking'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'installing'
    | 'error';
  /** Only while installing. Keep the downloaded caption during the initial 200 ms. */
  installCheck?: 'pending' | 'visible';
  /** The old install action is unavailable until a new check and local validation finish. */
  retryInstallCheck?: boolean;
  availableVersion: string | null;
  progress: number | null;
  lastCheckedAt: number | null;
  message: string | null;
  error: string | null;
  interviewActive: boolean;
}
