import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { useInterview } from '../../../shared/src/stores/interview';
import { recoverLocalHistoryImages } from '../../src/services/history';
import type { SpeechEvent } from '../../../shared/electron/contracts/speech';
import type { ChatEvent } from '../../../shared/electron/contracts/chat';
let emit: (event: SpeechEvent) => void;
let emitChat: (event: ChatEvent) => void;
const answer = vi.fn();
const screenshot = vi.fn();
let captureCount = 0;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
  captureCount = 0;
  screenshot.mockReset().mockImplementation(async (call) =>
    call.op === 'capture'
      ? {
          ok: true,
          screenshot: { id: 'shot-' + ++captureCount, preview: 'data:image/jpeg;base64,fixture' },
        }
      : call.op === 'archive'
        ? {
            ok: true,
            images: call.ids.map((id: string) => ({
              id,
              preview: 'data:image/jpeg;base64,fixture',
            })),
          }
        : { ok: true },
  );
  answer.mockReset().mockResolvedValue({ ok: true, answerText: '回答', usage: null, sources: [] });
  vi.stubGlobal('window', {
    desktop: {
      speech: vi.fn(async () => ({ state: 'running', model: 'test' })),
      onSpeechEvent: (callback: typeof emit) => {
        emit = callback;
        return () => {};
      },
      onChatEvent: (callback: typeof emitChat) => {
        emitChat = callback;
        return () => {};
      },
      interviewAnswer: answer,
      interviewScreenshot: screenshot,
      interviewCancel: vi.fn(async () => {}),
    },
  });
  useInterview.getState().reset();
  useInterview.setState({ configurationLocked: false });
  useInterview.getState().configure({ mode: 'local', aiEnabled: true, modelId: 'test' });
  useInterview.getState().setAutoAnswer(false);
  useInterview.getState().start();
  emit({ type: 'status', status: { state: 'running', model: 'test' } });
});
afterEach(() => {
  useInterview.getState().reset();
  useInterview.setState({ configurationLocked: false });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('截取只暂存、不消耗草稿或发送请求，手动发送包含原图片引用', async () => {
  useInterview.setState({ draftQuestion: '未发送转写' });
  await useInterview.getState().captureScreenshot();
  expect(answer).not.toHaveBeenCalled();
  expect(useInterview.getState().draftQuestion).toBe('未发送转写');
  expect(useInterview.getState().screenshots).toHaveLength(1);
  await useInterview.getState().submitTranscript('', true);
  expect(answer.mock.calls[0][0]).toMatchObject({ screenshotIds: ['shot-1'] });
  expect(answer.mock.calls[0][0]).not.toHaveProperty('question');
  expect(useInterview.getState().screenshots).toHaveLength(0);
  expect(useInterview.getState().draftQuestion).toBe('未发送转写');
  expect(useInterview.getState().answers[0].screenshot).toBe('only');
  expect(useInterview.getState().answers[0].images).toEqual([
    { id: 'shot-1', preview: 'data:image/jpeg;base64,fixture' },
  ]);
  expect(screenshot).toHaveBeenCalledWith({ op: 'archive', ids: ['shot-1'] });
});
it('限制五张，移除后可继续截取；手动问题带全部图像引用', async () => {
  for (let i = 0; i < 6; i++) await useInterview.getState().captureScreenshot();
  expect(useInterview.getState().screenshots).toHaveLength(5);
  expect(captureCount).toBe(5);
  await useInterview.getState().removeScreenshot('shot-2');
  await useInterview.getState().captureScreenshot();
  await useInterview.getState().submitTranscript('解释这些图', true);
  expect(answer.mock.calls[0][0]).toMatchObject({
    question: '解释这些图',
    screenshotIds: ['shot-1', 'shot-3', 'shot-4', 'shot-5', 'shot-6'],
  });
  expect(useInterview.getState().screenshots).toHaveLength(0);
});
it.each([true, false])('自动问题一次发送转写和待发截图并保留触发片段关联（原生 ID：%s）', async (nativeId) => {
  await useInterview.getState().captureScreenshot();
  await useInterview.getState().captureScreenshot();
  useInterview.getState().setAutoAnswer(true);
  const finalId = nativeId ? crypto.randomUUID() : 'synthetic-segment';
  answer.mockResolvedValueOnce({ ok: false, error: { message: '测试错误' } });
  emit({
    type: 'segment',
    segment: {
      id: finalId,
      source: 'system',
      text: '自动问题',
      final: true,
      startMs: 1,
      endMs: Date.now(),
      silenceStartMs: Date.now() - 800,
      reason: 'silence',
    },
  });
  await vi.advanceTimersByTimeAsync(1000);
  emit({
    type: 'audio-progress',
    source: 'system',
    pending: false,
    processedThroughMs: Date.now(),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(answer).toHaveBeenCalledOnce();
  expect(answer.mock.calls[0][0]).toMatchObject({
    question: '自动问题',
    automaticTranscriptId: nativeId ? finalId : null,
    screenshotIds: ['shot-1', 'shot-2'],
  });
  expect(useInterview.getState().screenshots).toHaveLength(2);
  await useInterview.getState().retryAnswer(useInterview.getState().answers.at(-1)!.id);
  expect(answer.mock.calls[1][0]).not.toHaveProperty('automaticTranscriptId');
  expect(answer.mock.calls[1][0]).toMatchObject({ screenshotIds: ['shot-1', 'shot-2'] });
  expect(useInterview.getState().screenshots).toHaveLength(0);
  expect(captureCount).toBe(2);
});
it('有待发截图时，空转写及纯语气词仍不触发自动回答', async () => {
  await useInterview.getState().captureScreenshot();
  await useInterview.getState().submitTranscript(undefined, false, true);
  emit({
    type: 'segment',
    segment: { id: 'filler', source: 'system', text: '嗯。', final: true, startMs: 1, endMs: 2 },
  });
  await useInterview.getState().submitTranscript(undefined, false, true);
  expect(answer).not.toHaveBeenCalled();
  expect(useInterview.getState().screenshots).toHaveLength(1);
});
it.each([
  { automatic: true, hasOther: false }, { automatic: true, hasOther: true },
  { automatic: false, hasOther: false }, { automatic: false, hasOther: true },
])('发送排除仍在移除的截图（自动：$automatic，有其他待发截图：$hasOther）', async ({ automatic, hasOther }) => {
  await useInterview.getState().captureScreenshot();
  if (hasOther) await useInterview.getState().captureScreenshot();
  const handleScreenshot = screenshot.getMockImplementation()!;
  let finishRemoval!: () => void;
  screenshot.mockImplementation(async (call) => {
    if (call.op === 'remove')
      return new Promise((resolve) => {
        finishRemoval = () => resolve({ ok: true });
      });
    if (call.op === 'archive' && call.ids.includes('shot-1'))
      throw Error('Invalid screenshot operation');
    return handleScreenshot(call);
  });
  const removal = useInterview.getState().removeScreenshot('shot-1');
  try {
    emit({
      type: 'segment',
      segment: { id: 'question', source: 'system', text: '合成转写', final: true, startMs: 1, endMs: 2 },
    });
    if (automatic) {
      await useInterview.getState().submitTranscript(undefined, false, true);
    } else {
      const state = useInterview.getState();
      if (hasOther) state.setInputDraft('手动输入', state.inputDraftRevision);
      else {
        state.setInputDraft('', state.inputDraftRevision);
        expect(state.submitInput()).toBe(false);
      }
      expect(state.submitInput({ fallbackQuestion: '手动输入' })).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
    }
    const request = answer.mock.calls[0]?.[0];
    expect(request).toMatchObject({ question: automatic ? '合成转写' : '手动输入' });
    expect(request.screenshotIds).toEqual(hasOther ? ['shot-2'] : undefined);
  } finally {
    finishRemoval();
    await removal;
  }
  expect(useInterview.getState().screenshots).toHaveLength(0);
});
it('失败重试使用相同截图而不重新采集，移除中或已移除时拒绝重试', async () => {
  await useInterview.getState().captureScreenshot();
  answer.mockResolvedValueOnce({ ok: false, error: { message: '模型失败' } });
  await useInterview.getState().submitTranscript('带图问题', true);
  const failed = useInterview.getState().answers.at(-1)!;
  expect(useInterview.getState().screenshots).toHaveLength(1);
  let failRemoval!: () => void;
  screenshot.mockImplementationOnce(() => new Promise((resolve) => {
    failRemoval = () => resolve({ ok: false, error: { message: '合成移除失败' } });
  }));
  const removal = useInterview.getState().removeScreenshot('shot-1');
  try {
    await useInterview.getState().retryAnswer(failed.id);
    expect(answer).toHaveBeenCalledOnce();
    expect(screenshot.mock.calls.filter(([call]) => call.op === 'archive')).toHaveLength(1);
    expect(useInterview.getState().error).toContain('原截图已移除');
  } finally {
    failRemoval();
    await removal;
  }
  await useInterview.getState().retryAnswer(failed.id);
  expect(answer.mock.calls[1][0]).toMatchObject({
    question: '带图问题',
    screenshotIds: ['shot-1'],
  });
  expect(captureCount).toBe(1);
  expect(useInterview.getState().screenshots).toHaveLength(0);
  await useInterview.getState().retryAnswer(failed.id);
  expect(answer).toHaveBeenCalledTimes(2);
  expect(useInterview.getState().error).toContain('原截图已移除');
});
it('捕获串行，结束或重置丢弃迟到图像；未发送的截图不归档', async () => {
  let finish!: (value: unknown) => void;
  screenshot.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = useInterview.getState().captureScreenshot();
  await useInterview.getState().captureScreenshot();
  expect(useInterview.getState().capturingScreenshot).toBe(true);
  useInterview.getState().reset();
  finish({ ok: true, screenshot: { id: 'late', preview: 'data:image/png;base64,fixture' } });
  await pending;
  expect(useInterview.getState().screenshots).toHaveLength(0);
  expect(useInterview.getState().capturingScreenshot).toBe(false);
  expect(answer).not.toHaveBeenCalled();
  expect(screenshot.mock.calls.some(([call]) => call.op === 'archive')).toBe(false);
});

  it('失败结果补齐迟到的正文且不重复追加', async () => {
    answer.mockImplementationOnce(async ({ id }) => {
      emitChat({ type: 'delta', id, text: '合成' });
      return { ok: false, error: { message: '断线' }, partial: { answerText: '合成片段' } };
    });
    await useInterview.getState().ask('合成问题');
    expect(useInterview.getState().answers.at(-1)).toMatchObject({ status: 'failed', content: '合成片段' });
  });
it('停止与终审拒绝同时到达仍撤回当前回答，保留停止状态', async () => {
  answer.mockImplementationOnce(async ({ id }) => {
    emitChat({ type: 'delta', id, text: '合成片段' });
    emitChat({ type: 'reasoning-summary', id, text: '合成摘要' });
    emitChat({ type: 'activity', id, activity: { phase: 'writing', detail: '合成活动' } });
    useInterview.getState().stopAnswer();
    return { ok: false, error: { message: '终审拒绝', discardPartial: true } };
  });
  await useInterview.getState().ask('合成问题');
  const row = useInterview.getState().answers.at(-1)!;
  expect(row).toMatchObject({ status: 'stopped', content: '' });
  expect(row.reasoningSummary).toBeFalsy();
  expect(row.activity?.detail).toBeUndefined();
});
  it('终审拒绝后清空已输出的正文、摘要与活动详情', async () => {
  answer.mockImplementationOnce(async ({ id }) => {
    emitChat({ type: 'delta', id, text: '合成片段' });
    emitChat({ type: 'reasoning-summary', id, text: '合成摘要' });
    emitChat({ type: 'activity', id, activity: { phase: 'writing', detail: '合成活动' } });
    return { ok: false, error: { message: '终审拒绝', discardPartial: true } };
  });
  await useInterview.getState().ask('合成问题');
  const row = useInterview.getState().answers.at(-1)!;
  expect(row).toMatchObject({ status: 'failed', content: '', error: '终审拒绝' });
  expect(row.reasoningSummary).toBeFalsy();
  expect(row.activity?.detail).toBeUndefined();
});
it('截图落盘后停止，主窗口仅清理没有被重试记录引用的图片', async () => {
  const rows = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
    removeItem: (key: string) => rows.delete(key),
  });
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  useInterview.setState({ screenshots: ids.map(id => ({ id, preview: 'data:image/jpeg;base64,fixture' })) });
  const remove = vi.fn(async () => ({ ok: true }));
  Object.assign(window.desktop!, { interviewImage: remove });
  screenshot.mockImplementationOnce(async () => {
    useInterview.getState().stopAnswer();
    return { ok: true, images: ids.map(id => ({ id })) };
  });
  await useInterview.getState().ask('带图问题', [], ids);
  expect(answer).not.toHaveBeenCalled();
  await useInterview.getState().ask('重试一张', [], [ids[1]]);
  await recoverLocalHistoryImages();
  expect(remove).toHaveBeenCalledExactlyOnceWith({ op: 'remove', ids: [ids[0]] });
});
it('原图保存失败不发送模型请求，保留待发送图片和明确错误', async () => {
  const writes = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: writes });
  await useInterview.getState().captureScreenshot();
  screenshot.mockImplementation(async (call) =>
    call.op === 'archive' ? { ok: false, error: { message: '截图保存失败' } } : { ok: true },
  );
  await useInterview.getState().submitTranscript('带图问题', true);
  expect(answer).not.toHaveBeenCalled();
  expect(useInterview.getState().screenshots).toHaveLength(1);
  expect(useInterview.getState().answers.at(-1)).toMatchObject({
    status: 'failed',
    error: '截图保存失败',
  });
  expect(await useInterview.getState().archive('ended')).toBe(true);
  const saved = JSON.parse(writes.mock.calls.at(-1)![1])[0];
  expect(saved.answers[0].images).toBeUndefined();
  expect(useInterview.getState().answers[0].images?.[0].preview).toContain('data:image/');
});

it('已发送图在实时回答中保留缩略图，归档仅写ID；未发送图不进入记录', async () => {
  let raw: string | null = null;
  vi.stubGlobal('localStorage', {
    getItem: () => raw,
    setItem: (_key: string, value: string) => {
      raw = value;
    },
  });
  await useInterview.getState().captureScreenshot();
  await useInterview.getState().captureScreenshot();
  await useInterview.getState().ask('只发送第一张', undefined, ['shot-1']);
  await useInterview.getState().archive('ended');
  const saved = JSON.parse(raw!)[0];
  expect(saved.answers[0].images).toEqual([{ id: 'shot-1' }]);
  expect(JSON.stringify(saved)).not.toMatch(/data:image|preview|bytes|shot-2/);
  expect(useInterview.getState().answers[0].images?.[0].preview).toContain('data:image/');
  expect(useInterview.getState().screenshots.map((shot) => shot.id)).toEqual(['shot-2']);
});

it('请求发出即清空对应的待发预览，停止恢复原图供重试', async () => {
  await useInterview.getState().captureScreenshot();
  await useInterview.getState().captureScreenshot();
  let finish!: (value: unknown) => void;
  answer.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = useInterview.getState().ask('带图问题', undefined, ['shot-2']);
  await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
  expect(useInterview.getState().screenshots.map((shot) => shot.id)).toEqual(['shot-1']);
  expect(useInterview.getState().answers.at(-1)).toMatchObject({
    status: 'streaming',
    images: [{ id: 'shot-2' }],
  });
  useInterview.getState().stopAnswer();
  expect(useInterview.getState().screenshots.map((shot) => shot.id)).toEqual(['shot-1', 'shot-2']);
  const stopped = useInterview.getState().answers.at(-1)!;
  finish({ ok: true, answerText: '迟到回答', usage: null, sources: [] });
  await pending;
  expect(useInterview.getState().answers.at(-1)?.status).toBe('stopped');
  await useInterview.getState().retryAnswer(stopped.id);
  expect(answer.mock.calls[1][0]).toMatchObject({ screenshotIds: ['shot-2'] });
  expect(useInterview.getState().screenshots.map((shot) => shot.id)).toEqual(['shot-1']);
  expect(captureCount).toBe(2);
});

it('自动重试保留已有正文到新输出到达，随后替换而不拼接；停止忽略重试和迟到输出', async () => {
  let finish!: (value: unknown) => void;
  answer.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = useInterview.getState().submitTranscript('需要重试的问题');
  const requestId = answer.mock.calls[0][0].id;
  emitChat({ id: requestId, type: 'delta', text: '旧尝试正文' });
  emitChat({ id: requestId, type: 'reasoning-summary', text: '旧摘要' });
  emitChat({ id: requestId, type: 'interview-retry', attempt: 1, limit: 3 });
  expect(useInterview.getState().answers.at(-1)).toMatchObject({
    content: '旧尝试正文',
    retry: { attempt: 1, limit: 3 },
    reasoningSummary: undefined,
  });
  emitChat({ id: requestId, type: 'delta', text: '新尝试' });
  emitChat({ id: requestId, type: 'delta', text: '正文' });
  expect(useInterview.getState().answers.at(-1)?.content).toBe('新尝试正文');
  useInterview.getState().stopAnswer();
  emitChat({ id: requestId, type: 'interview-retry', attempt: 2, limit: 3 });
  emitChat({ id: requestId, type: 'delta', text: '停止后的迟到内容' });
  finish({ ok: false, error: { message: '已取消' } });
  await pending;
  expect(useInterview.getState().answers.at(-1)).toMatchObject({
    status: 'stopped',
    content: '新尝试正文',
    retry: { attempt: 1, limit: 3 },
  });
  expect(useInterview.getState().error).toBeNull();
  expect(useInterview.getState().generating).toBe(false);
  expect(answer).toHaveBeenCalledOnce();
});
