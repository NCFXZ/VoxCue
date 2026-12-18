import { BrowserWindow, app, dialog, protocol } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { handleDesktop, isMainDocumentNavigation } from './handle';
import { recordingRecordId } from '../contracts/recordings';
import { exportRecording, type RecordingLibrary, type LocalRecording } from '../backend/interview/recordings';
import { recordingResponse } from '../backend/interview/recordingStream';
import { abortable } from '../backend/cancellable';

let schemeRegistered = false;
export function registerRecordingScheme() {
  if (schemeRegistered) return;
  protocol.registerSchemesAsPrivileged([
    { scheme: 'voxcue-recording', privileges: { standard: true, secure: true, stream: true } },
  ]);
  schemeRegistered = true;
}

async function createExportDirectory(parent: string, name: string) {
  for (let index = 1; ; index++) {
    const directory = path.join(parent, index === 1 ? name : name + ' (' + index + ')');
    try {
      await mkdir(directory, { mode: 0o700 });
      return directory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

export function registerRecordings(d: {
  requireMain(e: Electron.IpcMainInvokeEvent): void;
  requireInterview(e: Electron.IpcMainInvokeEvent): void;
  owner(): string | undefined;
  setRecording(prepare?: () => string): Promise<boolean>;
  text(key: string): string;
}, library: RecordingLibrary) {
  const grants = new Map<string, LocalRecording>();
  const activeExports = new Map<AbortController, Promise<void>>();
  async function cancelExports() {
    for (const controller of activeExports.keys()) controller.abort();
    await Promise.all(activeExports.values());
  }
  let reader: Electron.WebContents | undefined;
  let readerOwner: string | undefined;
  let readerRecord: string | undefined;
  let revision = 0;
  let writer: { sender: Electron.WebContents; owner: string; recordId: string } | undefined;

  const playbackSessions = new WeakSet<Electron.Session>();
  function enablePlayback(session: Electron.Session) {
    if (playbackSessions.has(session)) return;
    session.protocol.handle('voxcue-recording', (request) => {
      const clip = grants.get(request.url);
      if (!clip || !reader || reader.isDestroyed() || reader.session !== session ||
        !readerOwner || readerOwner !== d.owner()) return new Response(null, { status: 404 });
      return recordingResponse(request, clip);
    });
    playbackSessions.add(session);
  }
  handleDesktop('interview:recording', async (event, recordId, enabled, ...extra: unknown[]) => {
    d.requireInterview(event);
    const owner = d.owner();
    if (!owner || extra.length || !recordingRecordId(recordId) || typeof enabled !== 'boolean')
      throw Error('无效的录音操作。');
    if (!enabled) return d.setRecording();
    return d.setRecording(() => {
      d.requireInterview(event);
      if (d.owner() !== owner) throw Error('录音操作已取消。');
      const same =
        writer?.sender === event.sender && writer.owner === owner && writer.recordId === recordId;
      const directory = library.prepare(owner, recordId, same);
      writer = { sender: event.sender, owner, recordId };
      return directory;
    });
  });
  handleDesktop('history:pending-recording-removals', async (event, ...extra: unknown[]) => {
    d.requireMain(event);
    const owner = d.owner();
    if (extra.length || event.senderFrame !== event.sender.mainFrame) throw Error('无效的录音操作。');
    if (!owner) return [];
    const pending = await library.pendingRemovals(owner);
    d.requireMain(event);
    if (event.sender.isDestroyed() || d.owner() !== owner) throw Error('录音操作已取消。');
    return pending;
  });
  handleDesktop('history:recordings', async (event, call, ...extra: unknown[]) => {
    d.requireMain(event);
    const owner = d.owner();
    if (
      !owner ||
      event.senderFrame !== event.sender.mainFrame ||
      extra.length ||
      !call ||
      !recordingRecordId(call.recordId) ||
      !['list', 'remove', 'export', 'stage-remove', 'restore-remove', 'finish-remove'].includes(call.op) ||
      Object.keys(call).some(
        (k) =>
          !(
            call.op === 'export' ? ['op', 'recordId', 'ids', 'title'] : ['op', 'recordId']
          ).includes(k),
      )
    )
      throw Error('无效的录音操作。');
    const check = () => {
      d.requireMain(event);
      if (event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame || d.owner() !== owner)
        throw Error('录音操作已取消。');
    };
    if (call.op === 'remove' || call.op === 'stage-remove' || call.op === 'restore-remove' || call.op === 'finish-remove') {
      if (
        writer?.recordId === call.recordId &&
        writer.owner === owner &&
        !writer.sender.isDestroyed()
      )
        throw Error('请先结束面试。');
      if (readerRecord === call.recordId && (call.op === 'remove' || call.op === 'finish-remove')) {
        ++revision;
        grants.clear();
      }
      if (call.op === 'stage-remove' || call.op === 'restore-remove')
        await library.moveRemoval(owner, call.recordId, call.op === 'restore-remove');
      else await library.remove(owner, call.recordId, call.op === 'finish-remove');
      check();
      return [];
    }
    if (call.op === 'list') {
      const generation = ++revision;
      grants.clear();
      reader = event.sender;
      readerOwner = owner;
      readerRecord = call.recordId;
      const clips = await library.inspect(owner, call.recordId);
      check();
      if (generation !== revision) return [];
      return clips.map((clip) => {
        if ('unavailable' in clip) return clip;
        const url = 'voxcue-recording://local/' + randomUUID();
        grants.set(url, clip);
        return { id: clip.id, startedAt: clip.startedAt, durationMs: clip.durationMs, url };
      });
    }
    if (
      call.op !== 'export' ||
      !Array.isArray(call.ids) ||
      !call.ids.length ||
      call.ids.length > 1000 ||
      !call.ids.every(recordingRecordId) ||
      new Set(call.ids).size !== call.ids.length ||
      typeof call.title !== 'string' ||
      call.title.length > 200
    )
      throw Error('无效的录音操作。');
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) throw Error('录音操作已取消。');
    const title = call.title
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, 80);
    const name = 'VoxCue - ' + (title || d.text('面试记录'));
    const controller = new AbortController();
    let done!: () => void;
    activeExports.set(controller, new Promise<void>(resolve => { done = resolve; }));
    const cancel = () => controller.abort();
    const navigation = (details: Electron.WebContentsDidStartNavigationEventParams) => {
      if (isMainDocumentNavigation(details)) cancel();
    };
    event.sender.once('destroyed', cancel);
    event.sender.once('render-process-gone', cancel);
    event.sender.on('did-start-navigation', navigation);
    try {
      const clips = await library.inspect(owner, call.recordId);
      controller.signal.throwIfAborted();
      check();
      const selected = clips.filter((clip): clip is LocalRecording => 'file' in clip && call.ids.includes(clip.id));
      if (selected.length !== call.ids.length) throw Error('无法读取本地录音。');
      if (selected.length === 1) {
        const result = await abortable(dialog.showSaveDialog(win, {
          title: d.text('导出录音'),
          defaultPath: path.join(app.getPath('downloads'), name + '.wav'),
          filters: [{ name: 'WAV', extensions: ['wav'] }],
        }), controller.signal);
        check();
        if (!result.canceled && result.filePath) {
          // Resolve the chosen parent once, never the destination file. Publication
          // and rollback must keep checking the same physical path.
          const parent = await realpath(path.dirname(result.filePath));
          check();
          await exportRecording(selected[0], path.join(parent, path.basename(result.filePath)),
            controller.signal, check, { userData: app.getPath('userData') });
        }
      } else {
        const result = await abortable(dialog.showOpenDialog(win, {
          title: d.text('导出录音'),
          properties: ['openDirectory', 'createDirectory'],
        }), controller.signal);
        check();
        controller.signal.throwIfAborted();
        if (result.canceled || !result.filePaths[0]) return [];
        const parent = await realpath(result.filePaths[0]);
        controller.signal.throwIfAborted();
        check();
        const directory = await createExportDirectory(parent, name);
        const outputs: (() => Promise<void>)[] = [];
        try {
          for (const clip of selected) {
            check();
            const file = path.join(
              directory,
              d.text('录音') + ' ' + (clips.indexOf(clip) + 1) + '.wav',
            );
            const rollback = await exportRecording(clip, file, controller.signal, check, {
              userData: app.getPath('userData'), exclusive: true,
            });
            if (rollback) outputs.push(rollback);
            controller.signal.throwIfAborted();
          }
        } catch (error) {
          await Promise.allSettled(outputs.map(rollback => rollback()));
          await rmdir(directory);
          throw error;
        }
      }
      return [];
    } catch {
      throw Error('导出失败，请重新选择保存位置。');
    } finally {
      event.sender.off('destroyed', cancel);
      event.sender.off('render-process-gone', cancel);
      event.sender.off('did-start-navigation', navigation);
      activeExports.delete(controller);
      done();
    }
  });
  return { enablePlayback, cancelExports };
}
