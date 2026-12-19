import {
  CHAT_FILE_BYTES_LIMIT,
  CHAT_FILE_LIMIT,
  CHAT_FILE_NAME_LIMIT,
  reasoningEfforts,
  type ChatModel,
  type ReasoningEffort,
} from '../../electron/contracts/chat';
export const chatModels: ChatModel[] = [
  {
    id: 'mock-general',
    label: 'GPT · 通用',
    description: 'Mock · 日常准备与简历表达',
    reasoningEfforts: ['low', 'medium', 'high'],
  },
  {
    id: 'mock-reasoning',
    label: 'GPT · 推理',
    description: 'Mock · 项目梳理与分析',
    reasoningEfforts: ['low', 'medium', 'high'],
  },
];
export const effortLabels: Record<ReasoningEffort | 'auto', string> = {
  auto: '自动',
  on: '开启',
  none: '无思考',
  minimal: '极低',
  low: '轻度',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};
export function missingModelLabel(loading: boolean, catalogVerified: boolean, canRequest = false) {
  if (loading) return '加载模型…';
  if (canRequest) return '选择模型';
  return catalogVerified ? '模型不可用' : '暂时无法验证模型';
}
export function supportedReasoningEfforts(model?: ChatModel): ReasoningEffort[] {
  return reasoningEfforts.filter((effort) => model?.reasoningEfforts?.includes(effort));
}
export function resolveReasoningEffort(
  model?: ChatModel,
  effort?: ReasoningEffort | 'auto',
): ReasoningEffort | 'auto' {
  const supported = supportedReasoningEfforts(model);
  if (effort && effort !== 'auto' && supported.includes(effort)) return effort;
  return 'auto';
}
export interface ChatAttachment {
  id: string;
  name: string;
  size: number;
  /** Stored conversations keep the original in IndexedDB until its content is needed. */
  file?: File;
}
export interface ChatRequestOptions {
  modelId: string;
  webSearch: boolean;
  attachments: ChatAttachment[];
  modelLabel?: string;
  live?: boolean;
  effort?: ReasoningEffort;
  profileTask?: 'skills';
}
export const chatFileAccept =
  '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.txt,.md,.png,.jpg,.jpeg,.webp';
const chatFileExtensions = new Set(chatFileAccept.split(','));
export function attachmentName(file: File): string {
  return file.webkitRelativePath || file.name;
}
export function stageAttachments(existing: ChatAttachment[], files: File[]): ChatAttachment[] {
  if (!files.length) throw new Error('没有找到可添加的文件。');
  const result = [...existing];
  for (const file of files) {
    const name = attachmentName(file);
    if (name.length > CHAT_FILE_NAME_LIMIT)
      throw new Error('附件路径过长，请缩短文件名或减少文件夹层级。');
    const dot = file.name.lastIndexOf('.');
    if (dot < 0 || !chatFileExtensions.has(file.name.slice(dot).toLowerCase()))
      throw new Error(`不支持的文件格式：${file.name}`);
    if (!file.size || file.size > CHAT_FILE_BYTES_LIMIT)
      throw new Error(`文件需为 1 字节至 20 MB：${file.name}`);
    const index = result.findIndex((item) => item.name === name);
    const attachment = { id: crypto.randomUUID(), name, size: file.size, file };
    if (index >= 0) result[index] = attachment;
    else result.push(attachment);
    if (result.length > CHAT_FILE_LIMIT) throw new Error('每条消息最多添加 20 个文件。');
  }
  return result;
}

interface DropEntry {
  name: string;
  isFile: boolean;
  file(success: (file: File) => void, failure: (error: DOMException) => void): void;
  createReader(): {
    readEntries(
      success: (entries: DropEntry[]) => void,
      failure: (error: DOMException) => void,
    ): void;
  };
}
// Chromium cannot cancel an entry callback. Stop waiting for it and let a
// late completion settle only its already rejected promise.
function readEntry<T>(
  signal: AbortSignal,
  start: (resolve: (value: T) => void, reject: (error: DOMException) => void) => void,
) {
  signal.throwIfAborted();
  let abort: () => void;
  const pending = new Promise<T>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    start(resolve, reject);
  });
  return pending.finally(() => signal.removeEventListener('abort', abort));
}
// Folder entries may arrive in batches; drain every batch and enforce a small bounded import.
export async function readDroppedFiles(
  data: DataTransfer,
  batchSignal?: AbortSignal,
  onSelection?: (names: string[], cancel: (name: string) => void) => ReadonlySet<string>,
  onFile?: (path: string) => void,
): Promise<File[]> {
  const entries = Array.from(data.items)
    .map((item) => item.webkitGetAsEntry() as unknown as DropEntry | null)
    .filter((entry): entry is DropEntry => !!entry);
  if (!entries.length) {
    const files = Array.from(data.files);
    onSelection?.(files.map(attachmentName), () => {});
    return files;
  }
  // Capture the names while the drag data store is still readable. A folder
  // occupies one pending slot until enumeration discovers the relative paths.
  const names = entries.map(entry => entry.isFile ? entry.name : entry.name + '/');
  let files: File[] = [];
  let active: { name: string; controller: AbortController } | undefined;
  let child: { path: string; controller: AbortController } | undefined;
  const excluded = onSelection?.(names, name => {
    if (active?.name === name) active.controller.abort();
    if (child?.path === name) child.controller.abort();
    // Earlier entries stay cancellable until the entire drop is staged.
    files = files.filter(file => name.endsWith('/')
      ? !attachmentName(file).startsWith(name)
      : attachmentName(file) !== name);
  });
  let visited = 0;
  async function visit(entry: DropEntry, signal: AbortSignal, depth = 0, prefix = ''): Promise<void> {
    signal.throwIfAborted();
    if (++visited > 500) throw new Error('文件夹内容过多，请选择具体文件。');
    if (depth > 10) throw new Error('文件夹层级过深，请使用添加文件。');
    if (entry.isFile) {
      const path = prefix + entry.name;
      if (excluded?.has(path)) return;
      onFile?.(path);
      if (files.length >= CHAT_FILE_LIMIT) throw new Error('每条消息最多添加 20 个文件。');
      // Replacing a child must release its read without abandoning the folder.
      if (prefix) child = { path, controller: new AbortController() };
      let file: File;
      try {
        file = await readEntry(child ? AbortSignal.any([signal, child.controller.signal]) : signal,
          entry.file.bind(entry));
      } catch (error) {
        if (excluded?.has(path)) return;
        throw error;
      } finally {
        child = undefined;
      }
      signal.throwIfAborted();
      if (excluded?.has(path)) return;
      files.push(
        prefix
          ? new File([file], prefix + file.name, {
              type: file.type,
              lastModified: file.lastModified,
            })
          : file,
      );
    } else {
      const reader = entry.createReader();
      while (true) {
        const batch = await readEntry(signal, reader.readEntries.bind(reader));
        if (!batch.length) break;
        for (const child of batch) await visit(child, signal, depth + 1, prefix + entry.name + '/');
      }
    }
  }
  // A late error from a cancelled item must not discard its siblings.
  for (const [index, entry] of entries.entries()) {
    if (excluded?.has(names[index])) continue;
    active = { name: names[index], controller: new AbortController() };
    const signal = active.controller.signal;
    try {
      await visit(entry, batchSignal ? AbortSignal.any([batchSignal, signal]) : signal);
    } catch (error) {
      if (!excluded?.has(names[index])) throw error;
    }
  }
  return files;
}
