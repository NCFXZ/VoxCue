import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { useInterview } from '../../../shared/src/stores/interview';
import { useHistory } from '../../src/stores/history';
import type { SpeechEvent } from '../../../shared/electron/contracts/speech';
import { copilotProvider, type ChatEvent } from '../../../shared/electron/contracts/chat';
import { defaultInterviewConfiguration } from '../../../shared/src/services/speech';
import { serviceModelPreferenceKey } from '../../../shared/src/services/serviceModelPreferences';
let emit: (e: SpeechEvent) => void;
const realAsk = useInterview.getState().ask;
async function advanceAudio(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  emit({
    type: 'audio-progress',
    source: 'system',
    pending: false,
    processedThroughMs: Date.now(),
  });
  await vi.advanceTimersByTimeAsync(0);
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
  vi.stubGlobal('window', {
    desktop: {
      speech: vi.fn(async (c) => ({
        state: c.op === 'start' ? 'running' : c.op === 'pause' ? 'paused' : 'idle',
        model: 'test',
      })),
      onSpeechEvent: vi.fn((callback) => {
        emit = callback;
        return () => {
          emit = () => {};
        };
      }),
    },
  });
  useInterview.getState().reset();
  useInterview.setState({ configurationLocked: false });
  useInterview
    .getState()
    .configure({ mode: 'local', aiEnabled: false, options: { sources: ['microphone', 'system'] } });
  useInterview.getState().setAutoAnswer(false);
  useInterview.getState().start();
  emit({ type: 'status', status: { state: 'running', model: 'test' } });
});
afterEach(() => {
  useInterview.getState().reset();
  useInterview.setState({ configurationLocked: false });
  useInterview.getState().configure({ mode: 'mock' });
  vi.restoreAllMocks();
  useInterview.setState({ ask: realAsk });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const segment = (id: string, text: string, final: boolean) => ({
  type: 'segment' as const,
  segment: {
    id,
    text,
    final,
    source: 'system' as const,
    startMs: Date.now(),
    endMs: Date.now(),
    silenceStartMs: Date.now() - 500,
    reason: 'silence' as const,
  },
});
it('只在本场仍要求录音时随采集恢复，手动关闭或写入失败不会自动重试', async () => {
  const calls = vi.fn(async (_id: string, enabled: boolean) => enabled);
  Object.assign(window.desktop!, { setInterviewRecording: calls });
  const recover = async () => {
    emit({ type: 'status', status: { state: 'error', model: 'test', error: 'interrupted' } });
    emit({ type: 'recording', active: false });
    emit({ type: 'status', status: { state: 'running', model: 'test' } });
    await vi.advanceTimersByTimeAsync(0);
  };
  await useInterview.getState().setRecording(true);
  await recover();
  expect(calls.mock.calls.map(call => call[1])).toEqual([true, true]);
  await useInterview.getState().setRecording(false);
  await recover();
  expect(calls).toHaveBeenCalledTimes(3);
  await useInterview.getState().setRecording(true);
  emit({ type: 'recording', active: false, error: 'disk full' });
  await recover();
  expect(calls).toHaveBeenCalledTimes(4);
  expect(useInterview.getState()).toMatchObject({ recordingNotice: 'disk full', recording: false });
  await useInterview.getState().setRecording(true);
  expect(useInterview.getState()).toMatchObject({ recordingNotice: null, recording: true, recordingError: 'disk full' });
  await useInterview.getState().setRecording(false);
  expect(useInterview.getState().recordingNotice).toBeNull();
});
it('停止录音的回执不能清除收尾时发生的写入失败', async () => {
  Object.assign(window.desktop!, {
    setInterviewRecording: async (_id: string, enabled: boolean) => {
      if (!enabled) emit({ type: 'recording', active: false, error: 'disk full' });
      return enabled;
    },
  });
  await useInterview.getState().setRecording(true);
  await useInterview.getState().setRecording(false);
  expect(useInterview.getState()).toMatchObject({
    recordingNotice: 'disk full', recordingError: 'disk full', recordingBusy: false, recording: false,
  });
});
it('首次加载Qwen时能改选轻量模型，保留自动录音意图并忽略旧启动的迟到失败', async () => {
  useInterview.getState().reset();
  const options = { sources: ['system' as const], speechModel: 'qwen' as const };
  useInterview.getState().configure({ mode: 'local', options, autoRecord: true });
  let fail!: (error: Error) => void;
  const recording = vi.fn(async () => true);
  Object.assign(window.desktop!, {
    speech: vi.fn(() => new Promise((_resolve, reject) => { fail = reject; })),
    reconnectInterviewAudio: vi.fn(async () => ({ state: 'running', model: 'Paraformer' })),
    setInterviewRecording: recording,
  });
  useInterview.getState().start();
  const light = { ...options, speechModel: 'paraformer' as const };
  expect(await useInterview.getState().reconnectAudio(light)).toBe(true);
  fail(Error('retired Qwen'));
  await vi.advanceTimersByTimeAsync(0);
  expect(useInterview.getState()).toMatchObject({ options: light, status: 'running', recording: true, speechError: null });
  expect(recording).toHaveBeenCalledOnce();
});
it('Paraformer 从静音起点累计1000ms自动回答，500ms分段计入其中', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  useInterview.getState().setAutoAnswer(true);
  emit(segment('normal', '请介绍项目', true));
  await advanceAudio(499);
  expect(ask).not.toHaveBeenCalled();
  await advanceAudio(1);
  expect(ask).toHaveBeenCalledWith('请介绍项目', ['normal'], []);
  expect(useInterview.getState()).not.toHaveProperty('autoSubmitAt');
  expect(useInterview.getState()).not.toHaveProperty('cancelAutoSubmit');
  expect(useInterview.getState().transcripts.at(-1)?.text).toBe('请介绍项目');
  ask.mockRestore();
});
it('远程旧句迟到时保留完整问题，后续说话结束并完成识别后只自动提交一次', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  useInterview.getState().setAutoAnswer(true);
  const first = segment('remote-first', '请介绍项目', true);
  emit({ type: 'speech-start', source: 'system' });
  await advanceAudio(2000);
  emit({ type: 'speech-start', source: 'system' });
  // The recognizer omits the old silence marker once a later sentence has started.
  emit({ ...first, segment: { ...first.segment, silenceStartMs: undefined } });
  await advanceAudio(2000);
  expect(ask).not.toHaveBeenCalled();
  expect(useInterview.getState().pendingQuestion).toBe('请介绍项目');
  emit(segment('remote-second', '以及你的职责', true));
  await advanceAudio(500);
  expect(ask).toHaveBeenCalledExactlyOnceWith('请介绍项目 以及你的职责', ['remote-first', 'remote-second'], []);
});
it('空终稿移除对应临时稿和迟到修订，下一题手动提交不夹入旧字或另一音源', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  emit({ ...segment('microphone-kept', '面试者发言', false),
    segment: { ...segment('microphone-kept', '面试者发言', false).segment, source: 'microphone' } });
  emit(segment('empty-remote', '应该撤回的旧字', false));
  emit(segment('empty-remote', '', true));
  expect(useInterview.getState().transcripts.map(row => row.id)).toEqual(['microphone-kept']);
  expect(useInterview.getState().draftQuestion).toBe('');
  emit(segment('empty-remote', '迟到旧字', false));
  expect(useInterview.getState().transcripts.map(row => row.id)).toEqual(['microphone-kept']);
  emit(segment('new-complete', '新的完整问题', true));
  expect(useInterview.getState().draftQuestion).toBe('新的完整问题');
  await useInterview.getState().submitTranscript();
  expect(ask).toHaveBeenCalledExactlyOnceWith('新的完整问题', ['new-complete'], []);
  expect(useInterview.getState().transcripts.find(row => row.id === 'microphone-kept')).toMatchObject({ text: '面试者发言', final: false });
});
it('语音服务失败退役该音源旧临时稿，恢复后的手动提问只使用新句', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  emit({ ...segment('other-source', '保留另一音源', false),
    segment: { ...segment('other-source', '保留另一音源', false).segment, source: 'microphone' } });
  emit(segment('failed-prefix', '服务失败前的片段', false));
  emit({ type: 'gap', source: 'system', message: '语音服务识别失败。' });
  emit(segment('recovered-manual', '恢复后的新问题', false));
  expect(useInterview.getState().draftQuestion).toBe('恢复后的新问题');
  await useInterview.getState().submitTranscript();
  expect(ask).toHaveBeenCalledExactlyOnceWith('恢复后的新问题', ['recovered-manual'], []);
  expect(useInterview.getState().transcripts.find(row => row.id === 'other-source')).toMatchObject({ text: '保留另一音源', final: false });
});
it('较旧语音任务失败只退役该句，保留已经开始的新句并正常提交其终稿', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  emit(segment('failed-old', '旧句临时字', false));
  emit({ type: 'speech-start', source: 'system' });
  emit(segment('live-new', '新句临时字', false));
  emit({ type: 'gap', source: 'system', segmentId: 'failed-old', message: '语音服务识别失败。' });
  expect(useInterview.getState().draftQuestion).toBe('新句临时字');
  emit(segment('live-new', '新句完整问题', true));
  expect(useInterview.getState().pendingQuestion).toBe('新句完整问题');
  await useInterview.getState().submitTranscript();
  expect(ask).toHaveBeenCalledExactlyOnceWith('新句完整问题', ['live-new'], []);
});
it('没有临时稿的空终稿不生成空行或自动问题', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  useInterview.getState().setAutoAnswer(true);
  emit(segment('empty-only', '', true));
  await advanceAudio(2000);
  expect(useInterview.getState().transcripts).toEqual([]);
  expect(useInterview.getState().pendingQuestion).toBe('');
  expect(ask).not.toHaveBeenCalled();
});
it('Qwen 标点固定不提交，静音累计1000ms提交；恢复说话取消提交', async () => {
  useInterview.setState({
    options: { sources: ['system'], speechModel: 'qwen', inferenceDevice: 'cuda' },
  });
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  useInterview.getState().setAutoAnswer(true);
  emit({
    ...segment('fixed', '第一句。', true),
    segment: {
      ...segment('fixed', '第一句。', true).segment,
      reason: 'sentence',
      speechModel: 'qwen',
    },
  });
  await advanceAudio(2000);
  expect(ask).not.toHaveBeenCalled();
  emit(segment('tail', '后三句。', true));
  await advanceAudio(499);
  expect(ask).not.toHaveBeenCalled();
  emit({ type: 'speech-start', source: 'system' });
  await advanceAudio(1000);
  expect(ask).not.toHaveBeenCalled();
  emit(segment('last', '接着说完。', true));
  await advanceAudio(1000);
  expect(ask).toHaveBeenCalledWith('第一句。 后三句。 接着说完。', ['fixed', 'tail', 'last'], []);
  ask.mockRestore();
});
it('手动发送过的 Qwen 临时稿，保留裁剪后的完整定稿且只自动发送下一问', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  const save = vi.spyOn(useHistory.getState(), 'save').mockResolvedValue(true);
  useInterview.getState().setAutoAnswer(true);
  emit(segment('original', '手动草稿。后续。', false));
  await useInterview.getState().submitTranscript();
  expect(ask).toHaveBeenCalledExactlyOnceWith('手动草稿。后续。', ['original'], []);
  ask.mockClear();
  emit({ type: 'segment', segment: { ...segment('original', '手动草稿。', true).segment, reason: 'sentence' } });
  emit({
    type: 'segment',
    segment: {
      ...segment('continuation', '后续修订。', false).segment,
      continuationOf: 'original',
    },
  });
  emit(segment('continuation', '后续修订。新增内容。', true));
  await advanceAudio(2000);
  expect(ask).not.toHaveBeenCalled();
  expect(useInterview.getState().draftQuestion).toBe('');
  emit(segment('next', '独立的新问题', true));
  await advanceAudio(1500);
  expect(ask).toHaveBeenCalledExactlyOnceWith('独立的新问题', ['next'], []);
  await useInterview.getState().end();
  expect(save.mock.calls.at(-1)?.[0].transcripts.map(row => [row.text, row.final])).toEqual([
    ['手动草稿。', true], ['后续修订。新增内容。', true], ['独立的新问题', true],
  ]);
});
it('语音进程没有发送 gap 即退出时重连不会拼回旧临时稿', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  emit(segment('old', '旧转录', false));
  emit({ type: 'status', status: { state: 'error', model: 'test', error: 'synthetic crash' } });
  Object.assign(window.desktop!, { reconnectInterviewAudio: async () => ({ state: 'running', model: 'test' }) });
  expect(await useInterview.getState().reconnectAudio()).toBe(true);
  emit(segment('new', '新问题', true));
  await useInterview.getState().submitTranscript();
  expect(ask).toHaveBeenCalledExactlyOnceWith('新问题', ['new'], []);
  expect(useInterview.getState().transcripts[0]).toMatchObject({ text: '旧转录', final: false });
});
it('设备重连期间到达的旧临时稿不进入新问题', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  Object.assign(window.desktop!, {
    reconnectInterviewAudio: async () => {
      emit(segment('late', '旧转录', false));
      return { state: 'running', model: 'test' };
    },
  });
  expect(await useInterview.getState().reconnectAudio({ sources: ['system'], system: 'changed' })).toBe(true);
  emit(segment('new', '新问题', true));
  await useInterview.getState().submitTranscript();
  expect(ask).toHaveBeenCalledExactlyOnceWith('新问题', ['new'], []);
});
it('重连音频保留本场记录和回答，恢复后继续接收两路活动及问题', async () => {
  emit(segment('before-reconnect', '已有问题', true));
  const sessionId = useInterview.getState().sessionId;
  useInterview.setState({
    answers: [{ id: 'saved-answer', question: '已有问题', content: '已有回答', createdAt: 0 }],
    screenshots: [{ id: 'shot', preview: 'synthetic' }],
  });
  emit({
    type: 'status',
    status: { state: 'error', model: 'test', error: 'synthetic disconnected' },
  });
  Object.assign(window.desktop!, {
    reconnectInterviewAudio: vi.fn(async () => ({ state: 'running', model: 'test' })),
  });
  expect(
    await useInterview.getState().reconnectAudio({ sources: ['system'], system: 'changed' }),
  ).toBe(true);
  expect(useInterview.getState()).toMatchObject({
    sessionId,
    status: 'running',
    options: { sources: ['system'], system: 'changed' },
  });
  expect(useInterview.getState().transcripts[0].text).toBe('已有问题');
  expect(useInterview.getState().answers[0].content).toBe('已有回答');
  expect(useInterview.getState().screenshots[0].id).toBe('shot');
  emit({ type: 'activity', source: 'system', speaking: true, level: 0.2 });
  emit(segment('after-reconnect', '新问题', true));
  expect(useInterview.getState().audioLevels.system?.level).toBe(0.2);
  expect(useInterview.getState().audioLevels.system?.inputAt).toBe(Date.now());
  expect(useInterview.getState().draftQuestion).toBe('新问题');
});
it.each(['model', 'device'] as const)(
  '后台切换语音 %s 保留问题、回答和原1000ms截止点',
  async (kind) => {
    const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
    try {
      if (kind === 'device')
        useInterview.setState({
          options: {
            ...useInterview.getState().options,
            speechModel: 'qwen',
            inferenceDevice: 'metal',
          },
        });
      useInterview.getState().setAutoAnswer(true);
      emit(segment('pending', '切换前的问题', true));
      let finish!: (value: any) => void;
      Object.assign(window.desktop!, {
        reconnectInterviewAudio: vi.fn(() => new Promise((resolve) => (finish = resolve))),
      });
      const options = {
        ...useInterview.getState().options,
        speechModel: 'qwen' as const,
        inferenceDevice: 'cpu' as const,
      };
      const sessionId = useInterview.getState().sessionId;
      const pending = useInterview.getState().reconnectAudio(options);
      expect(useInterview.getState()).toMatchObject({
        status: 'running',
        switchingSpeech: true,
        reconnecting: false,
        pendingQuestion: '切换前的问题',
        draftQuestion: '切换前的问题',
      });
      emit({ type: 'status', status: { state: 'running', model: 'old', switching: 'waiting' } });
      await advanceAudio(499);
      expect(ask).not.toHaveBeenCalled();
      finish({ state: 'running', model: 'new' });
      expect(await pending).toBe(true);
      expect(useInterview.getState()).toMatchObject({
        sessionId,
        options,
        switchingSpeech: false,
        draftQuestion: '切换前的问题',
      });
      await advanceAudio(1);
      expect(ask).toHaveBeenCalledWith('切换前的问题', ['pending'], []);
    } finally {
      ask.mockRestore();
    }
  },
);
it.each(['loading', 'waiting'] as const)('取消仅作用于当前切换，保留原选项和运行状态 (%s)', async phase => {
  const options = useInterview.getState().options;
  let confirmCancel!: () => void;
  const control = vi.fn(async () => confirmCancel());
  Object.assign(window.desktop!, {
    reconnectInterviewAudio: () => new Promise(resolve => {
      confirmCancel = () => resolve({ state: 'running', model: 'old', switchCancelled: true });
    }),
    controlInterviewSpeechSwitch: control,
  });
  const pending = useInterview.getState().reconnectAudio({ ...options, speechModel: 'qwen' });
  emit({ type: 'status', status: { state: 'running', model: 'old', switching: phase, switchId: 5 } });
  await useInterview.getState().controlSpeechSwitch(4, 'cancel');
  expect(control).not.toHaveBeenCalled();
  await useInterview.getState().controlSpeechSwitch(5, 'cancel');
  expect(control).toHaveBeenCalledWith(5, 'cancel');
  expect(await pending).toBe('cancelled');
  expect(useInterview.getState()).toMatchObject({
    options, status: 'running', switchingSpeech: false, speechSwitchError: null,
  });
});
it('honours cancellation clicked before the recognizer publishes its switch ID', async () => {
  const options = useInterview.getState().options;
  let finish!: () => void;
  const control = vi.fn(async () => finish());
  Object.assign(window.desktop!, {
    reconnectInterviewAudio: () => new Promise(resolve => {
      finish = () => resolve({ state: 'running', model: 'old', switchCancelled: true });
    }),
    controlInterviewSpeechSwitch: control,
  });
  const pending = useInterview.getState().reconnectAudio({ ...options, speechModel: 'qwen' });
  await useInterview.getState().controlSpeechSwitch(undefined, 'cancel');
  expect(control).not.toHaveBeenCalled();
  emit({ type: 'status', status: { state: 'running', model: 'old', switching: 'loading', switchId: 8 } });
  expect(await pending).toBe('cancelled');
  expect(control).toHaveBeenCalledExactlyOnceWith(8, 'cancel');
});
it('切换控制暂时失败后，候选模型正常启用会清除旧提示', async () => {
  const options = { ...useInterview.getState().options, speechModel: 'qwen' as const };
  let finish!: () => void;
  Object.assign(window.desktop!, {
    reconnectInterviewAudio: () => new Promise(resolve => {
      finish = () => resolve({ state: 'running', model: 'new' });
    }),
    controlInterviewSpeechSwitch: async () => { throw Error('合成控制失败'); },
  });
  const pending = useInterview.getState().reconnectAudio(options);
  emit({ type: 'status', status: { state: 'running', model: 'old', switching: 'waiting', switchId: 4 } });
  await useInterview.getState().controlSpeechSwitch(4, 'now');
  expect(useInterview.getState().speechSwitchError).toBeTruthy();
  finish();
  expect(await pending).toBe(true);
  expect(useInterview.getState().speechSwitchError).toBeNull();
});
it('后台语音切换失败恢复原选项，仍接收语音，避免误报采集中断', async () => {
  emit(segment('saved', '保留的问题', true));
  const options = useInterview.getState().options;
  Object.assign(window.desktop!, {
    reconnectInterviewAudio: vi.fn(async () => {
      throw Error("Error invoking remote method 'interview:reconnect-audio': Error: 新模型加载失败");
    }),
  });
  expect(
    await useInterview
      .getState()
      .reconnectAudio({ ...options, speechModel: 'qwen', inferenceDevice: 'metal' }),
  ).toBe(false);
  expect(useInterview.getState()).toMatchObject({
    options,
    status: 'running',
    reconnecting: false,
    switchingSpeech: false,
    speechError: null,
    speechSwitchError: '新模型加载失败',
    draftQuestion: '保留的问题',
  });
  emit(segment('later', '后续问题', true));
  expect(useInterview.getState().draftQuestion).toBe('保留的问题 后续问题');
});
it('明确回应按音频静音截止点自动提交，关闭自动回答后仍可手动发送', async () => {
  const desktop = window.desktop!;
  Object.assign(desktop, {
    onChatEvent: () => () => {},
    interviewCancel: vi.fn(async () => {}),
    interviewAnswer: vi.fn(async () => ({
      ok: true,
      answerText: '合成回答',
      sources: [],
      usage: null,
    })),
  });
  useInterview.setState({ aiEnabled: true, modelId: 'test', effort: 'high' });
  useInterview.getState().setAutoAnswer(true);
  emit(segment('ack-1', '嗯', true));
  emit(segment('ack-2', '好的，谢谢。', true));
  await advanceAudio(499);
  expect(desktop.interviewAnswer).not.toHaveBeenCalled();
  expect(useInterview.getState().draftQuestion).toBe('嗯 好的，谢谢。');
  await advanceAudio(1);
  expect(desktop.interviewAnswer).toHaveBeenCalledOnce();
  expect(useInterview.getState().draftQuestion).toBe('');
  expect(useInterview.getState().transcripts.map((row) => row.text)).toEqual([
    '嗯',
    '好的，谢谢。',
  ]);
  await useInterview.getState().submitTranscript();
  expect(desktop.interviewAnswer).toHaveBeenCalledOnce();
  useInterview.getState().setAutoAnswer(false);
  emit(segment('manual-ack', '谢谢', true));
  await advanceAudio(3000);
  expect(desktop.interviewAnswer).toHaveBeenCalledOnce();
  await useInterview.getState().submitTranscript();
  expect(desktop.interviewAnswer).toHaveBeenCalledTimes(2);
  expect(useInterview.getState().answers.at(-1)?.question).toBe('谢谢');
  expect(desktop.interviewAnswer).toHaveBeenCalledWith(
    expect.objectContaining({
      question: '嗯 好的，谢谢。',
      modelId: 'test',
      effort: 'high',
    }),
  );
});
it('明确有效问题在静音累计1000毫秒提交，保留无问号的提问和前置回应', async () => {
  const desktop = window.desktop!;
  Object.assign(desktop, {
    onChatEvent: () => () => {},
    interviewCancel: vi.fn(async () => {}),
    interviewAnswer: vi.fn(async () => ({
      ok: true,
      answerText: '合成回答',
      sources: [],
      usage: null,
    })),
  });
  useInterview.setState({ aiEnabled: true, modelId: 'test' });
  useInterview.getState().setAutoAnswer(true);
  emit(segment('ack', '好的', true));
  await advanceAudio(400);
  emit(segment('question', '讲讲你的项目', true));
  await advanceAudio(499);
  expect(desktop.interviewAnswer).not.toHaveBeenCalled();
  await advanceAudio(1);
  expect(desktop.interviewAnswer).toHaveBeenCalledOnce();
  expect(useInterview.getState().answers[0].question).toBe('好的 讲讲你的项目');
});
it('旧回答完成后正常提交排队致谢，后续纠正与追问仍正常提交', async () => {
  let finish!: (value: unknown) => void;
  const desktop = window.desktop!;
  Object.assign(desktop, {
    onChatEvent: () => () => {},
    interviewCancel: vi.fn(async () => {}),
    interviewAnswer: vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue({ ok: true, answerText: '合成追问回答', sources: [], usage: null }),
  });
  useInterview.setState({ aiEnabled: true, modelId: 'test' });
  useInterview.getState().setAutoAnswer(true);
  const first = useInterview.getState().ask('之前的问题');
  emit(segment('queued-ack', '谢谢', true));
  await advanceAudio(1000);
  finish({ ok: true, answerText: '原问题回答', sources: [], usage: null });
  await first;
  await advanceAudio(1);
  expect(desktop.interviewAnswer).toHaveBeenCalledTimes(2);
  expect(useInterview.getState().answers.at(-1)?.question).toBe('谢谢');
  expect(useInterview.getState().draftQuestion).toBe('');
  emit(segment('correction', '不对，我刚才说的是 PostgreSQL，为什么不用 Redis', true));
  await advanceAudio(1000);
  expect(desktop.interviewAnswer).toHaveBeenCalledTimes(3);
  expect(useInterview.getState().answers.at(-1)?.question).toContain('我刚才说的是 PostgreSQL');
});
it('麦克风间断不阻断系统提问；旧回答忙时保留草稿，完成后自动提交已静音的新问题', async () => {
  let finish!: (value: unknown) => void;
  const desktop = window.desktop!;
  Object.assign(desktop, {
    onChatEvent: () => () => {},
    interviewCancel: vi.fn(async () => {}),
    interviewAnswer: vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue({ ok: true, answerText: '新的回答', sources: [], usage: null }),
  });
  useInterview.setState({ aiEnabled: true, modelId: 'test' });
  useInterview.getState().setAutoAnswer(true);
  const first = useInterview.getState().ask('之前的问题');
  await advanceAudio(1);
  emit({ type: 'gap', source: 'microphone', message: '麦克风短暂间断' });
  emit(segment('recovered-interim', '恢复后新问题', false));
  expect(useInterview.getState().draftQuestion).toBe('恢复后新问题');
  emit(segment('recovered-interim', '恢复后的完整新问题', true));
  await advanceAudio(3000);
  expect(desktop.interviewAnswer).toHaveBeenCalledTimes(1);
  expect(useInterview.getState().draftQuestion).toBe('恢复后的完整新问题');
  finish({ ok: true, answerText: '旧回答完成', sources: [], usage: null });
  await first;
  await advanceAudio(1);
  expect(desktop.interviewAnswer).toHaveBeenCalledTimes(2);
  expect(useInterview.getState().answers.at(-1)?.question).toBe('恢复后的完整新问题');
  expect(useInterview.getState().draftQuestion).toBe('');
});
it('停止AI回答不停止转写，迟到结果丢弃，重试保留问题关联', async () => {
  let resolve!: (value: unknown) => void;
  let chatEvent!: (event: ChatEvent) => void;
  let requestId = '';
  const desktop = window.desktop!;
  Object.assign(desktop, {
    onChatEvent: (callback: typeof chatEvent) => {
      chatEvent = callback;
      return () => {};
    },
    interviewCancel: vi.fn(async () => {}),
    interviewAnswer: vi.fn(async (request: { id: string }) => {
      requestId = request.id;
      return await new Promise((r) => {
        resolve = r;
      });
    }),
  });
  useInterview.setState({ aiEnabled: true, modelId: 'test' });
  const pending = useInterview.getState().ask('待取消的问题', ['source-id']);
  await advanceAudio(1);
  chatEvent({ id: requestId, type: 'delta', text: '保留的部分' });
  const id = useInterview.getState().answers.at(-1)!.id;
  useInterview.getState().stopAnswer();
  expect(useInterview.getState().status).toBe('running');
  expect(desktop.interviewCancel).toHaveBeenCalledWith(requestId);
  chatEvent({ id: requestId, type: 'delta', text: '迟到内容' });
  resolve({ ok: true, answerText: '迟到终稿', usage: null, sources: [] });
  await pending;
  expect(useInterview.getState().answers.at(-1)?.content).toBe('保留的部分');
  expect(useInterview.getState().answers.at(-1)?.status).toBe('stopped');
  desktop.interviewAnswer = vi.fn(async () => ({
    ok: true as const,
    answerText: '重试完成',
    usage: null,
    sources: [],
  }));
  await useInterview.getState().retryAnswer(id);
  expect(useInterview.getState().answers.at(-1)).toMatchObject({
    question: '待取消的问题',
    content: '重试完成',
    sourceTranscriptIds: ['source-id'],
    status: 'completed',
  });
});
it('间断前的半句不自动回答，恢复后的新问题仍能提交，面试者发言继续只记录', async () => {
  useInterview.getState().setAutoAnswer(true);
  emit(segment('half', '中断前的半句', false));
  emit({ type: 'gap', source: 'system', message: '转写已继续，片段可能不完整' });
  emit({
    type: 'segment',
    segment: { ...segment('half', '中断前的半句', true).segment, reason: 'discontinuity' },
  });
  await advanceAudio(4000);
  expect(useInterview.getState().answers).toHaveLength(0);
  expect(useInterview.getState().draftQuestion).toBe('');
  expect(useInterview.getState().speechWarnings.system).toContain('转写已继续');
  emit(segment('recovered', '恢复后的完整问题', true));
  expect(useInterview.getState().speechWarnings.system).toBeUndefined();
  await advanceAudio(12000);
  expect(useInterview.getState().answers.at(-1)?.question).toBe('恢复后的完整问题');
});
it('各音源恢复只清除自身间断提示，静音活动也能恢复，语音错误不覆盖回答错误', async () => {
  await Promise.resolve();
  emit({ type: 'gap', source: 'system', message: '系统间断' });
  emit({ type: 'gap', source: 'microphone', message: '麦克风间断' });
  emit({ type: 'activity', source: 'microphone', speaking: false, level: 0 });
  expect(useInterview.getState().speechWarnings).toEqual({ system: '系统间断' });
  emit({ type: 'activity', source: 'system', speaking: false, level: 0 });
  expect(useInterview.getState().speechWarnings).toEqual({});
  useInterview.setState({ error: '回答服务失败' });
  emit({ type: 'status', status: { state: 'error', model: 'test', error: '系统转写失败' } });
  expect(useInterview.getState().speechError).toBe('系统转写失败');
  emit({ type: 'status', status: { state: 'running', model: 'test' } });
  expect(useInterview.getState().speechError).toBeNull();
  expect(useInterview.getState().error).toBe('回答服务失败');
});
it('中断后的迟到活动不恢复输入或清除故障提示，恢复时不复用旧电平', async () => {
  await Promise.resolve();
  emit({ type: 'activity', source: 'system', speaking: true, level: 0.2 });
  expect(useInterview.getState().audioLevels.system?.inputAt).toBe(Date.now());
  emit({ type: 'gap', source: 'system', message: '系统采集断开' });
  emit({
    type: 'status',
    status: { state: 'error', model: 'test', error: '系统采集断开', failureSource: 'system' },
  });
  emit({ type: 'activity', source: 'system', speaking: true, level: 0.2 });
  expect(useInterview.getState().audioLevels).toEqual({});
  expect(useInterview.getState().speechWarnings.system).toBe('系统采集断开');
  emit({ type: 'status', status: { state: 'running', model: 'test' } });
  expect(useInterview.getState().audioLevels).toEqual({});
});
it('临时结果原位替换，终稿冻结且去重，手动整理后消费一次', async () => {
  emit(segment('s', '请', false));
  emit(segment('s', '请介绍项目', false));
  expect(useInterview.getState().transcripts).toHaveLength(1);
  expect(useInterview.getState().answers).toHaveLength(0);
  emit(segment('s', '请介绍项目', true));
  emit(segment('s', '迟到旧字', false));
  emit(segment('s', '重复终稿', true));
  expect(useInterview.getState().transcripts[0].text).toBe('请介绍项目');
  const answer = useInterview.getState().submitTranscript('请介绍机器人项目');
  await advanceAudio(12000);
  await answer;
  expect(useInterview.getState().answers[0].question).toBe('请介绍机器人项目');
  await useInterview.getState().submitTranscript();
  expect(useInterview.getState().answers).toHaveLength(1);
});
it('短停顿后新文本阻止提前提交，暂停后不会自动触发AI', async () => {
  useInterview.getState().setAutoAnswer(true);
  emit(segment('one', '前半句', true));
  await advanceAudio(499);
  emit(segment('two', '后半句', false));
  await advanceAudio(2000);
  expect(useInterview.getState().answers).toHaveLength(0);
  emit(segment('two', '后半句', true));
  useInterview.getState().pause();
  await advanceAudio(4000);
  expect(useInterview.getState().answers).toHaveLength(0);
  expect(useInterview.getState().pendingQuestion).toBe('前半句 后半句');
});
it('初始化后开始一次，设备与回答设置锁定但自动回答可切换', async () => {
  useInterview.getState().reset();
  const desktop = window.desktop!;
  vi.mocked(desktop.speech).mockClear();
  const configuration = defaultInterviewConfiguration();
  useInterview.getState().initialize(configuration);
  useInterview.getState().initialize({ ...configuration, mode: 'mock' });
  useInterview.getState().start();
  expect(vi.mocked(desktop.speech).mock.calls.filter(([c]) => c.op === 'start')).toHaveLength(1);
  configuration.options.sources = ['system'];
  expect(useInterview.getState().options.sources).toEqual(['microphone', 'system']);
  await Promise.resolve();
  emit({ type: 'status', status: { state: 'running', model: 'test' } });
  useInterview.getState().pause();
  useInterview.getState().configure({
    mode: 'mock',
    aiEnabled: true,
    modelId: 'different',
    effort: 'high',
    options: { sources: ['system'] },
  });
  useInterview.getState().setAutoAnswer(true);
  expect(useInterview.getState()).toMatchObject({
    mode: 'local',
    aiEnabled: false,
    effort: 'auto',
    autoAnswer: true,
    options: { sources: ['microphone', 'system'] },
  });
  useInterview.getState().reset();
});
it('麦克风只记录面试者发言，不能成为问题或触发自动回答', async () => {
  useInterview.getState().setAutoAnswer(true);
  const microphone = segment('mic', '我的回答', true);
  emit({ ...microphone, segment: { ...microphone.segment, source: 'microphone' } });
  await advanceAudio(4000);
  expect(useInterview.getState().transcripts[0].source).toBe('microphone');
  expect(useInterview.getState().pendingQuestion).toBe('');
  expect(useInterview.getState().answers).toHaveLength(0);
  emit(segment('system', '面试官的问题', true));
  await advanceAudio(12000);
  expect(useInterview.getState().answers[0].question).toBe('面试官的问题');
});
it('面试回答使用确认的思考强度并传过前端服务适配', async () => {
  useInterview.getState().reset();
  window.desktop!.onChatEvent = vi.fn(() => () => {});
  window.desktop!.interviewAnswer = vi.fn(async () => ({
    ok: true,
    answerText: 'Answer',
    reasoningSummary: '公开摘要',
    usage: null,
    sources: [],
  }));
  useInterview.getState().initialize({
    ...defaultInterviewConfiguration(),
    aiEnabled: true,
    modelId: 'test',
    effort: 'high',
  });
  await useInterview.getState().ask('Explain scheduling');
  expect(window.desktop!.interviewAnswer).toHaveBeenCalledWith(
    expect.objectContaining({ modelId: 'test', effort: 'high' }),
  );
  expect(useInterview.getState().answers[0].content).toBe('Answer');
  expect(useInterview.getState().answers[0].reasoningSummary).toBe('公开摘要');
});
it('临时面试官文字可立即提交，迟到终稿不会重复进入下一题', async () => {
  emit(segment('early', '未等静音的问题', false));
  expect(useInterview.getState().draftQuestion).toBe('未等静音的问题');
  expect(useInterview.getState().pendingQuestion).toBe('');
  const sending = useInterview.getState().submitTranscript();
  await advanceAudio(12000);
  await sending;
  expect(useInterview.getState().answers[0].question).toBe('未等静音的问题');
  emit(segment('early', '迟到完整终稿', true));
  expect(useInterview.getState().draftQuestion).toBe('');
  emit(segment('next', '新的问题', false));
  expect(useInterview.getState().draftQuestion).toBe('新的问题');
});
it('面试中关闭自动回答取消已排队问题，仍保留草稿用于手动发送', async () => {
  useInterview.setState({ configurationLocked: true });
  useInterview.getState().setAutoAnswer(true);
  emit(segment('toggle', '待提交的问题', true));
  useInterview.getState().setAutoAnswer(false);
  await advanceAudio(4000);
  expect(useInterview.getState().answers).toHaveLength(0);
  expect(useInterview.getState().draftQuestion).toBe('待提交的问题');
});
it('结束等待较慢句末识别时只保存尾段，不重新触发自动回答', async () => {
  let finish!: () => void;
  vi.mocked(window.desktop!.speech).mockImplementationOnce(
    async () =>
      new Promise((resolve) => {
        finish = () => resolve({ state: 'idle', model: 'test' });
      }),
  );
  useInterview.getState().setAutoAnswer(true);
  const ending = useInterview.getState().end();
  emit(segment('tail', '句末识别迟到尾段', true));
  await advanceAudio(5000);
  expect(useInterview.getState().answers).toHaveLength(0);
  expect(useInterview.getState().transcripts.at(-1)?.text).toBe('句末识别迟到尾段');
  finish();
  await ending;
  expect(useInterview.getState().status).toBe('ended');
});

it('切换模型期间保留到期问题，后台成功后用新设置提交；结束后的迟到更新不回写', async () => {
  const ask = vi.spyOn(useInterview.getState(), 'ask').mockResolvedValue();
  const write = vi.spyOn(localStorage, 'setItem');
  const models = ['next', 'late'].map((id) => ({ id, label: id, description: '', provider: copilotProvider }));
  let finish!: (value: unknown) => void;
  Object.assign(window.desktop!, {
    updateInterviewModel: vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    ),
  });
  useInterview.getState().setAutoAnswer(true);
  const changing = useInterview.getState().updateModel('next', 'low', models);
  emit(segment('model-change', '如何设计接口', true));
  await advanceAudio(1000);
  expect(ask).not.toHaveBeenCalled();
  finish({ ok: true, modelId: 'next', effort: 'low' });
  expect(await changing).toBe(true);
  const preference = write.mock.calls.find(([key]) => key === serviceModelPreferenceKey('interview'));
  expect(JSON.parse(preference![1])).toMatchObject({ active: 'copilot', copilot: { modelId: 'next', effort: 'low' } });
  expect(useInterview.getState()).toMatchObject({
    modelId: 'next',
    effort: 'low',
    updatingModel: false,
  });
  expect(ask).toHaveBeenCalledWith('如何设计接口', ['model-change'], []);
  write.mockClear();
  const late = useInterview.getState().updateModel('late', 'high', models);
  useInterview.getState().reset();
  finish({ ok: true, modelId: 'late', effort: 'high' });
  expect(await late).toBe(false);
  expect(write.mock.calls.some(([key]) => key === serviceModelPreferenceKey('interview'))).toBe(false);
  expect(useInterview.getState().modelId).toBe('next');
  expect(useInterview.getState().updatingModel).toBe(false);
  ask.mockRestore();
});

it('面板关闭后保留当前会话回答模型的异步保存错误，成功重试后清除', async () => {
  const initial = useInterview.getState().modelId;
  const updateInterviewModel = vi.fn()
    .mockResolvedValueOnce({ ok: false, error: { message: '合成保存失败' } })
    .mockResolvedValueOnce({ ok: true, modelId: 'new' });
  Object.assign(window.desktop!, { updateInterviewModel });
  expect(await useInterview.getState().updateModel('new', 'auto')).toBe(false);
  expect(useInterview.getState()).toMatchObject({
    modelId: initial, updatingModel: false, modelUpdateError: '合成保存失败',
  });
  expect(await useInterview.getState().updateModel('new', 'auto')).toBe(true);
  expect(useInterview.getState()).toMatchObject({ modelId: 'new', modelUpdateError: null });
});

it('persists a self-hosted interview model selected in the floating window', async () => {
  const write = vi.spyOn(localStorage, 'setItem');
  Object.assign(window.desktop!, {
    updateInterviewModel: vi.fn(async () => ({ ok: true, modelId: 'self-next' })),
  });
  const models = [{ id: 'self-next', label: 'Local', description: '',
    provider: { id: 'self-hosted', name: 'Synthetic', dataRecipient: '127.0.0.1' } }];
  expect(await useInterview.getState().updateModel('self-next', 'auto', models)).toBe(true);
  const preference = write.mock.calls.find(([key]) => key === serviceModelPreferenceKey('interview'));
  expect(JSON.parse(preference![1])).toMatchObject({
    active: 'self-hosted', 'self-hosted': { modelId: 'self-next', effort: 'auto' },
  });
});

it('回答过程中设置下一题模型和强度，不取消当前回答，到期的后续问题使用新设置', async () => {
  let finish!: (value: unknown) => void;
  let onChat!: (event: ChatEvent) => void;
  const answer = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({ ok: true, answerText: 'next answer', provider: 'chatgpt' });
  const cancel = vi.fn(async () => {});
  Object.assign(window.desktop!, {
    onChatEvent: (listener: (event: ChatEvent) => void) => {
      onChat = listener;
      return () => {};
    },
    interviewAnswer: answer,
    interviewCancel: cancel,
    updateInterviewModel: vi.fn(async () => ({ ok: true, modelId: 'next', effort: 'high' })),
  });
  useInterview.setState({ aiEnabled: true, modelId: 'old', effort: 'low' });
  useInterview.getState().setAutoAnswer(true);
  const current = useInterview.getState().ask('当前问题');
  expect(answer.mock.calls[0][0]).toMatchObject({ modelId: 'old', effort: 'low' });
  expect(await useInterview.getState().updateModel('next', 'high')).toBe(true);
  expect(useInterview.getState().generating).toBe(true);
  expect(cancel).not.toHaveBeenCalled();
  onChat({ id: answer.mock.calls[0][0].id, type: 'delta', text: 'old stream continues' });
  expect(useInterview.getState().answers[0].content).toBe('old stream continues');
  emit(segment('next-question', '后续问题', true));
  await advanceAudio(1000);
  expect(answer).toHaveBeenCalledTimes(1);
  finish({ ok: true, answerText: 'old answer', provider: 'chatgpt' });
  await current;
  await advanceAudio(0);
  expect(answer).toHaveBeenCalledTimes(2);
  expect(answer.mock.calls[1][0]).toMatchObject({
    question: '后续问题',
    modelId: 'next',
    effort: 'high',
  });
  expect(useInterview.getState().answers[0].content).toBe('old answer');
  expect(cancel).not.toHaveBeenCalled();
});
