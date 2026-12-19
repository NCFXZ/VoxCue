export type ComponentId = 'speech' | 'qwen' | 'rag';
export type ComponentDownloadId = ComponentId | 'batch';
export const componentPresentation = {
  speech: { label: '轻量语音识别', description: '支持中英文，资源占用低。' },
  qwen: { label: '多语言语音识别', description: '支持30种语言，建议启用硬件加速。' },
  rag: { label: '知识库检索', description: '用于知识库索引与语义检索。' },
} as const;
export interface ComponentState {
  revision: number;
  /** Set for the entire selected download, including cache and source checks. */
  downloadId?: ComponentDownloadId;
  phase:
    | 'checking'
    | 'needed'
    | 'downloading'
    | 'verifying'
    | 'removing'
    | 'ready'
    | 'cancelled'
    | 'error';
  error: string | null;
  /** Retry a failed local scan without starting a network operation. */
  retryCheck?: boolean;
  removable?: boolean;
  items: {
    id: ComponentId;
    label: string;
    bytes: number;
    received: number;
    removable?: boolean;
    optional?: boolean;
    phase: 'pending' | 'checking' | 'downloading' | 'verifying' | 'removing' | 'ready';
  }[];
}
export type ComponentCall =
  | { op: 'status' }
  | { op: 'cancel'; id: ComponentDownloadId }
  | { op: 'download'; id?: ComponentId }
  | { op: 'remove'; id: ComponentId };

export function hasReadySpeechModel(state: ComponentState) {
  return state.items.some(
    (item) => (item.id === 'speech' || item.id === 'qwen') && item.phase === 'ready',
  );
}
