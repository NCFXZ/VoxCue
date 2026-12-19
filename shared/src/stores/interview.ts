import { create } from 'zustand';
import { isApiProvider } from '../../electron/contracts/apiConnections';
import { useShallow } from 'zustand/react/shallow';
import { telemetryUuid } from '../../electron/contracts/telemetry';
import type { Answer, Transcript } from '../services/contracts';
import { userError } from '../services/errors';
import { mockAI, createMockSpeech } from '../services/mock';
import { useHistory } from './history';
import type { InterviewRecord } from '../services/history';
import { stageHistoryImageIds } from '../services/historyImageRemoval';
import { interruptedAnswer, startInterviewDraft } from '../services/interviewDraft';
import type {
  SpeechOptions,
  SpeechStatus,
  InterviewConfiguration,
  InterviewInputMode,
  InterviewInputState,
  AudioSource,
  InterviewScreenshot,
} from '../../electron/contracts/speech';
import {
  AutomaticQuestionGate,
  QuestionBuffer,
  interviewAnswer,
  WithdrawnAnswer,
  isAutomaticQuestionFiller,
} from '../services/speech';
import type { ChatModel, ReasoningEffort } from '../../electron/contracts/chat';
import { rememberServiceModel } from '../services/serviceModelPreferences';
import { recordAudioLevel, type AudioLevels } from '../services/audioLevel';
import {
  questionSource,
  inputSources,
  sameAudioCapture,
  speechModelLabels,
  speechSelection,
} from '../../electron/contracts/speechSettings';
import { validInterviewImages } from '../../electron/contracts/interviewImages';
import { signalTelemetry } from '../services/telemetry';
type Status = 'idle' | 'running' | 'paused' | 'ended';
interface InterviewState {
  mode: 'local' | 'mock';
  inputMode: InterviewInputMode;
  speech: SpeechStatus;
  options: SpeechOptions;
  configurationLocked: boolean;
  autoRecord?: boolean;
  recording: boolean;
  recordingWanted: boolean;
  recordingBusy: boolean;
  recordingNotice: string | null;
  hadRecording: boolean;
  setRecording(enabled: boolean): Promise<void>;
  knowledgeBaseName?: string;
  destination?: string;
  initialize(configuration: InterviewConfiguration, inputState?: InterviewInputState, destination?: string): void;
  pendingQuestion: string;
  draftQuestion: string;
  latestQuestionId: string | null;
  inputDraft: string | null;
  inputDraftRevision: number;
  inputDraftComposing: boolean;
  setInputDraft(text: string | null, expectedRevision?: number): boolean;
  setInputDraftComposing(composing: boolean): void;
  submitInput(options?: { expectedRevision?: number; fallbackQuestion?: string }): boolean;
  aiEnabled: boolean;
  modelId: string;
  effort: ReasoningEffort | 'auto';
  configure(
    value: Partial<
      Pick<InterviewState, 'mode' | 'inputMode' | 'options' | 'aiEnabled' | 'modelId' | 'effort'>
    >,
  ): void;
  submitTranscript(
    editedQuestion?: string,
    includeScreenshots?: boolean,
    automatic?: boolean,
  ): Promise<void>;
  status: Status;
  autoAnswer: boolean;
  updatingModel: boolean;
  modelUpdateError: string | null;
  updateModel(modelId: string, effort: ReasoningEffort | 'auto', models?: readonly ChatModel[]): Promise<boolean>;
  audioLevels: AudioLevels;
  reconnecting: boolean;
  switchingSpeech: boolean;
  speechSwitchError: string | null;
  reconnectAudio(options?: SpeechOptions): Promise<boolean | 'cancelled'>;
  controlSpeechSwitch(id: number | undefined, action: 'now' | 'cancel'): Promise<void>;
  inputChanging: boolean;
  setInputMode(mode: InterviewInputMode): Promise<boolean>;
  microphoneMuted: boolean;
  microphoneToggling: boolean;
  toggleMicrophone(): Promise<boolean>;
  systemAudioMuted: boolean;
  systemAudioToggling: boolean;
  toggleSystemAudio(): Promise<boolean>;
  screenshots: InterviewScreenshot[];
  capturingScreenshot: boolean;
  captureScreenshot(): Promise<void>;
  removeScreenshot(id: string): Promise<void>;
  clearScreenshots(): void;
  transcripts: Transcript[];
  answers: Answer[];
  generating: boolean;
  stopAnswer(): void;
  retryAnswer(id: string): Promise<void>;
  error: string | null;
  speechError: string | null;
  speechWarnings: Partial<Record<AudioSource, string>>;
  sessionId: string | null;
  startedAt: number | null;
  endedAt: number | null;
  transcriptTailIncomplete: boolean;
  recordingError: string | null;
  archive(status: 'ended' | 'interrupted', preserveEmpty?: boolean, unloading?: boolean): Promise<boolean>;
  start(): void;
  pause(): void;
  end(options?: { preserveEmpty?: boolean; generateTitle?: boolean }): Promise<boolean>;
  reset(): void;
  setAutoAnswer(enabled: boolean): void;
  ask(question: string, sourceTranscriptIds?: string[], screenshotIds?: string[], source?: AudioSource): Promise<void>;
}

// ask() appends the new row synchronously before it waits for the provider.
type AnswerSnapshot = Pick<InterviewState, 'sessionId' | 'answers'>;
export function appendedAnswer(before: AnswerSnapshot, after: AnswerSnapshot) {
  if (before.sessionId === after.sessionId) return after.answers[before.answers.length];
}

// Track the last admitted question explicitly. A change of input can leave
// no transcript rows at all between two stretches of the same input mode.
export function latestInterviewQuestion(
  state: Pick<InterviewState, 'draftQuestion' | 'mode' | 'latestQuestionId' | 'transcripts'>,
) {
  if (state.draftQuestion) return state.draftQuestion;
  if (state.mode === 'mock') return state.transcripts.at(-1)?.text ?? '';
  if (!state.latestQuestionId) return '';
  for (let i = state.transcripts.length - 1; i >= 0; i--) {
    const row = state.transcripts[i];
    if (row.id === state.latestQuestionId) return row.text;
  }
  return '';
}

let speechController: AbortController | undefined;
let answerController: AbortController | undefined;
let sequence = 0;
let startAttempt = 0;
let cancelOnSwitchReady = false;
let finishingSession: string | null = null;
let endingOperation:
  | {
      sessionId: string | null;
      promise: Promise<boolean>;
      options: { preserveEmpty?: boolean; generateTitle?: boolean };
    }
  | undefined;
let unsubscribeSpeech: (() => void) | undefined;
let durableDraft: ReturnType<typeof startInterviewDraft>;
const automaticQuestion = new AutomaticQuestionGate();
let automaticQuestionReady = false;
const questions = new QuestionBuffer();
// Only the array freshly allocated for this automatic submission may carry its trigger.
// A manual retry can reuse the archived array after ask has consumed this one-shot association.
const automaticSubmissions = new WeakMap<string[], string | null>();
const answerScreenshots = new Map<string, string[]>();
// A stopped row may still receive a terminal withdrawal, including after a retry starts.
const pendingReviews = new Map<string, Promise<unknown>>();
async function settleAnswerReviews() {
  if (!pendingReviews.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(pendingReviews.values()),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// A live preview can precede the main process committing its original.
const unarchivedPreviews = new WeakSet<NonNullable<Answer['images']>>();
function titleBinding({ aiEnabled, destination, modelId }: InterviewState) {
  return aiEnabled && destination && modelId ? { titleDestination: destination, titleModelId: modelId } : {};
}
function archivedAnswer(answer: Answer, destination?: string): Answer {
  if ((answer.status === 'streaming' && destination === 'gemini') ||
      (answer.status === 'stopped' && pendingReviews.has(answer.id)))
    answer = { ...answer, content: '', reasoningSummary: undefined, activity: undefined };
  if (!answer.images?.length) return answer;
  return { ...answer, images: unarchivedPreviews.has(answer.images)
    ? undefined : answer.images.map(({ id }) => ({ id })) };
}
const pendingScreenshotRemovals = new Set<string>();
let screenshotEpoch = 0;
const submittedInterim = new Set<string>();
function retireInterim(rows: Transcript[]) {
  for (const row of rows) if (!row.final) submittedInterim.add(row.id);
}
const transcriptPositions = new Map<string, number>();
function transcriptPosition(id: string) {
  let position = transcriptPositions.get(id);
  if (position === undefined) transcriptPositions.set(id, position = transcriptPositions.size);
  return position;
}
// Rebuild from the last valid prefix. The full buffer may exceed the submission
// limit and must remain intact for validation and manual editing.
function questionDraft(transcripts: Transcript[], source: AudioSource, pending = '') {
  const interim = transcripts.filter(row => row.source === source && !row.final && !submittedInterim.has(row.id))
    .map(row => row.text).join(' ');
  return [pending, interim].filter(Boolean).join(' ');
}
let inputDraftSource = '';
const id = () => String(++sequence);
const stop = () => {
  automaticQuestion.reset();
  automaticQuestionReady = false;
  speechController?.abort();
  answerController?.abort();
};
function automaticInputAvailable(state: InterviewState) {
  if (state.reconnecting || state.inputChanging || state.status !== 'running' || state.speech.state !== 'running')
    return false;
  return questionSource(state.inputMode) === 'microphone'
    ? !state.microphoneMuted && !state.microphoneToggling
    : !state.systemAudioMuted && !state.systemAudioToggling;
}
// Recheck the current gate and buffer when a blocker clears. Speech or a
// manual action may have extended or cancelled the question in the meantime.
function submitReadyQuestion(state: InterviewState) {
  if (automaticQuestionReady && state.autoAnswer && !state.generating && !state.updatingModel)
    void state.submitTranscript(undefined, false, true);
}
async function changeInput(value: InterviewInputState, action: 'mode' | 'microphone' | 'system') {
  const state = useInterview.getState();
  if (
    state.mode !== 'local' ||
    !state.sessionId ||
    state.status === 'ended' ||
    state.reconnecting ||
    state.switchingSpeech ||
    state.microphoneToggling ||
    state.systemAudioToggling ||
    state.inputChanging ||
    !['running', 'paused'].includes(state.speech.state) ||
    finishingSession
  )
    return false;
  const attempt = startAttempt,
    session = state.sessionId;
  const flag =
    action === 'mode'
      ? 'inputChanging'
      : action === 'system'
        ? 'systemAudioToggling'
        : 'microphoneToggling';
  const failure =
    action === 'mode'
      ? '面试方式切换失败，请重试。'
      : action === 'system'
        ? '系统音频切换失败，请重试。'
        : '麦克风切换失败，请重试。';
  // Block queued sends during confirmation. A rejected mode change can still
  // reach the original deadline on fresh audio progress from the same source.
  if (action === 'mode' || action === questionSource(state.inputMode)) {
    if (action !== 'mode') automaticQuestion.reset();
    automaticQuestionReady = false;
  }
  useInterview.setState({ [flag]: true, error: null });
  try {
    const speech = await window.desktop!.setInterviewInput(value);
    const current = useInterview.getState();
    if (attempt !== startAttempt || current.sessionId !== session || current.status === 'ended')
      return false;
    if (
      !['running', 'paused'].includes(speech.state) ||
      !speech.inputState ||
      speech.inputState.inputMode !== value.inputMode ||
      speech.inputState.microphoneMuted !== value.microphoneMuted ||
      !!speech.inputState.systemAudioMuted !== !!value.systemAudioMuted
    )
      throw Error(speech.error ?? failure);
    const modeChanged = current.inputMode !== value.inputMode;
    if (
      modeChanged ||
      (value.inputMode === 'transcription' ? value.microphoneMuted : value.systemAudioMuted)
    ) {
      automaticQuestion.reset();
      automaticQuestionReady = false;
    }
    if (modeChanged) {
      questions.clear();
      // Retired interim fragments remain in the record but cannot be reused
      // when switching back to their previous question source.
      retireInterim(current.transcripts);
    }
    if (value.microphoneMuted)
      for (const row of current.transcripts)
        if (!row.final && row.source === 'microphone') submittedInterim.add(row.id);
    if (value.systemAudioMuted)
      for (const row of current.transcripts)
        if (!row.final && row.source === 'system') submittedInterim.add(row.id);
    useInterview.setState({
      inputMode: value.inputMode,
      microphoneMuted: value.microphoneMuted,
      systemAudioMuted: !!value.systemAudioMuted,
      speech,
      speechError: null,
      options: { ...current.options, sources: inputSources(value) },
      audioLevels: {
        ...current.audioLevels,
        ...(modeChanged || current.microphoneMuted !== value.microphoneMuted
          ? { microphone: undefined }
          : {}),
        ...(modeChanged || current.systemAudioMuted !== !!value.systemAudioMuted
          ? { system: undefined }
          : {}),
      },
      ...(modeChanged ? { pendingQuestion: '', draftQuestion: '', latestQuestionId: null } : {}),
    });
    return true;
  } catch (error) {
    const current = useInterview.getState();
    if (attempt === startAttempt && current.sessionId === session) {
      const message = userError(error, failure);
      useInterview.setState({ error: current.speechError === message ? null : message });
    }
    return false;
  } finally {
    if (attempt === startAttempt && useInterview.getState().sessionId === session)
      useInterview.setState({ [flag]: false });
  }
}
export const useInterview = create<InterviewState>((set, get) => ({
  mode: typeof window === 'undefined' ? 'mock' : 'local',
  inputMode: 'remote',
  speech: { state: 'idle', model: speechModelLabels.paraformer },
  options: { sources: ['microphone', 'system'] },
  configurationLocked: false,
  recording: false,
  recordingWanted: false,
  recordingBusy: false,
  recordingNotice: null,
  hadRecording: false,
  async setRecording(enabled) {
    const { sessionId, recordingBusy, speech, mode, recordingNotice } = get();
    if (!sessionId || recordingBusy || finishingSession || mode !== 'local' || speech.state !== 'running') return;
    set({ recordingBusy: true, recordingWanted: enabled });
    try {
      const active = await window.desktop!.setInterviewRecording(sessionId, enabled);
      const current = get();
      if (current.sessionId === sessionId && !finishingSession && current.speech.state === 'running' &&
          current.recordingWanted === enabled) {
        // The writer can report a final flush error before "stop" resolves.
        const recovered = active === enabled && (active || current.recordingNotice === recordingNotice);
        set({ recording: active, hadRecording: current.hadRecording || active,
          ...(recovered ? { recordingNotice: null } : {}) });
      }
    } catch {
      if (get().sessionId === sessionId)
        set({ recordingWanted: get().recording, recordingNotice: get().recordingNotice ?? '无法切换录音，请检查本地存储和音频状态。' });
    } finally {
      if (get().sessionId === sessionId) set({ recordingBusy: false });
    }
  },
  initialize(configuration, inputState, destination) {
    if (get().configurationLocked) return;
    set({
      ...structuredClone(configuration),
      destination,
      inputMode: inputState?.inputMode ?? configuration.inputMode ?? 'remote',
      microphoneMuted:
        inputState?.microphoneMuted ?? !configuration.options.sources.includes('microphone'),
      microphoneToggling: false,
      systemAudioMuted: !!inputState?.systemAudioMuted,
      systemAudioToggling: false,
      inputChanging: false,
      knowledgeBaseName: configuration.knowledgeBaseName,
      configurationLocked: true,
      autoRecord: configuration.autoRecord === true,
      screenshots: [],
      capturingScreenshot: false,
    });
    get().start();
  },
  pendingQuestion: '',
  draftQuestion: '',
  latestQuestionId: null,
  inputDraft: null,
  inputDraftRevision: 0,
  inputDraftComposing: false,
  setInputDraft(text, expectedRevision) {
    const state = get();
    if (
      (text !== null && (typeof text !== 'string' || text.length > 6000)) ||
      (expectedRevision !== undefined && expectedRevision !== state.inputDraftRevision)
    )
      return false;
    if (text === state.inputDraft) return true;
    inputDraftSource = state.draftQuestion;
    set({ inputDraft: text, inputDraftRevision: state.inputDraftRevision + 1 });
    return true;
  },
  setInputDraftComposing(inputDraftComposing) {
    set({ inputDraftComposing });
  },
  submitInput({ expectedRevision, fallbackQuestion = '' } = {}) {
    const state = get();
    if (expectedRevision !== undefined && (
      expectedRevision !== state.inputDraftRevision ||
      (fallbackQuestion && !state.inputDraft?.trim() && fallbackQuestion !== latestInterviewQuestion(state))
    )) {
      set({ error: '输入已变化，请确认内容后重新发送。' });
      return false;
    }
    if (
      !state.sessionId ||
      !['running', 'paused'].includes(state.status) ||
      finishingSession ||
      state.inputDraftComposing ||
      state.generating ||
      state.updatingModel ||
      state.capturingScreenshot
    )
      return false;
    const input = (state.inputDraft ?? state.draftQuestion).trim();
    const hasScreenshots = state.screenshots.some((shot) => !pendingScreenshotRemovals.has(shot.id));
    if (!input && !fallbackQuestion.trim() && !hasScreenshots) return false;
    const text = input || (hasScreenshots ? '' : fallbackQuestion.trim());
    if (text.length > 6000) {
      set({ error: '待提交问题超过6000字，请在输入框整理后手动发送。' });
      return false;
    }
    if (state.mode === 'local' && !input && text) {
      // Clearing the input can select the last transcript as a fallback; it is still unedited.
      try { questions.text(questionSource(state.inputMode)); }
      catch (error) { set({ error: (error as Error).message }); return false; }
    }
    const edited = state.inputDraft !== null || !input;
    const pending = state.mode === 'local'
      ? state.submitTranscript(edited ? text : undefined, true)
      : state.ask(text);
    const current = get();
    const accepted = !!appendedAnswer(state, current);
    if (accepted) current.setInputDraft(null, state.inputDraftRevision);
    void pending;
    return accepted;
  },
  aiEnabled: false,
  modelId: '',
  effort: 'auto',
  configure(value) {
    if (get().configurationLocked || get().status === 'running' || get().speech.state === 'loading')
      return;
    if (value.mode && value.mode !== get().mode) {
      get().reset();
      if (value.mode === 'mock') set({ aiEnabled: false, autoAnswer: false });
    }
    set(value);
    if (get().mode === 'mock' || !get().aiEnabled)
      set({
        aiEnabled: get().mode === 'mock' ? false : get().aiEnabled,
      });
    if (value.mode || value.inputMode) {
      questions.clear();
      submittedInterim.clear();
      set({ pendingQuestion: '', draftQuestion: '', latestQuestionId: null });
    }
  },
  async submitTranscript(editedQuestion, includeScreenshots = false, automatic = false) {
    if (finishingSession || get().status === 'ended') return;
    if (automatic && !automaticInputAvailable(get())) return;
    const withScreenshots = includeScreenshots || automatic;
    if (withScreenshots && get().capturingScreenshot) return;
    try {
      const screenshotIds = withScreenshots
        ? get().screenshots
            .filter((shot) => !pendingScreenshotRemovals.has(shot.id))
            .map((shot) => shot.id)
        : [];
      const source = questionSource(get().inputMode);
      const edit = automatic ? undefined : editedQuestion?.trim();
      let question = edit ?? '';
      // An untouched draft can still show the last valid prefix after ASR exceeded its limit.
      // Read the full source before accepting it. A deliberate edit has its own length check.
      if (!question && (edit === undefined || !screenshotIds.length)) {
        const original = questions.text(source);
        question = automatic ? original : get().draftQuestion || get().pendingQuestion || original;
      }
      if (
        (!question.trim() && (automatic || !screenshotIds.length)) ||
        get().generating ||
        get().updatingModel
      )
        return;
      if (automatic && isAutomaticQuestionFiller(question)) {
        automaticQuestion.cancel();
        automaticQuestionReady = false;
        return;
      }
      if (!automatic && get().mode === 'local') signalTelemetry({ type: 'manual_question' });
      if (!question.trim()) {
        await get().ask('', undefined, screenshotIds);
        return;
      }
      const finalIds = questions.ids(source);
      const sourceTranscriptIds = [
        ...new Set([
          ...finalIds,
          ...get()
            .transcripts.filter(
              (row) =>
                row.source === source &&
                !row.final &&
                !submittedInterim.has(row.id),
            )
            .map((row) => row.id),
        ]),
      ];
      questions.consume(source, question);
      automaticQuestion.cancel();
      automaticQuestionReady = false;
      for (const row of get().transcripts)
        if (row.source === source && !row.final)
          submittedInterim.add(row.id);
      set({ pendingQuestion: '', draftQuestion: '' });
      if (automatic) {
        const finalId = finalIds.at(-1);
        automaticSubmissions.set(sourceTranscriptIds, telemetryUuid(finalId) ? finalId : null);
      }
      await get().ask(question, sourceTranscriptIds, screenshotIds);
    } catch (error) {
      set({ error: (error as Error).message });
    }
  },
  status: 'idle',
  autoAnswer: true,
  audioLevels: {},
  reconnecting: false,
  switchingSpeech: false,
  speechSwitchError: null,
  updatingModel: false,
  modelUpdateError: null,
  async updateModel(modelId, effort, models) {
    if (finishingSession || get().updatingModel || get().status === 'ended') return false;
    const session = get().sessionId;
    set({ updatingModel: true, modelUpdateError: null });
    try {
      const result = await window.desktop!.updateInterviewModel({ modelId, effort });
      if (get().sessionId !== session || get().status === 'ended') return false;
      if (!result.ok) throw Error(result.error.message);
      const selection = { modelId: result.modelId, effort: result.effort ?? 'auto' };
      const service = models?.find((model) => model.id === selection.modelId)?.provider?.id;
      if (service === 'chatgpt' || service === 'copilot' || service === 'self-hosted' || isApiProvider(service))
        rememberServiceModel('interview', service, selection);
      set(selection);
      return true;
    } catch (error) {
      if (get().sessionId === session && get().status !== 'ended' && !finishingSession)
        set({ modelUpdateError: userError(error, '模型设置失败。') });
      return false;
    } finally {
      if (get().sessionId === session) {
        set({ updatingModel: false });
        submitReadyQuestion(get());
      }
    }
  },
  async controlSpeechSwitch(id, action) {
    const session = get().sessionId;
    if (!get().switchingSpeech) return;
    if (id === undefined) {
      if (action !== 'cancel') return;
      id = get().speech.switchId;
      if (id === undefined) {
        cancelOnSwitchReady = true;
        return;
      }
    }
    if (get().speech.switchId !== id) return;
    try {
      await window.desktop!.controlInterviewSpeechSwitch(id, action);
    } catch {
      if (get().sessionId === session && get().switchingSpeech && get().speech.switchId === id)
        set({ speechSwitchError: '语音切换操作失败，请重试。' });
    }
  },
  async reconnectAudio(options) {
    if (finishingSession) return false;
    const replacingLoad = get().speech.state === 'loading' && get().options.speechModel === 'qwen' &&
      options?.speechModel === 'paraformer' && sameAudioCapture(get().options, options);
    if (
      get().reconnecting ||
      get().switchingSpeech ||
      get().microphoneToggling ||
      get().systemAudioToggling ||
      get().inputChanging ||
      (get().speech.state === 'loading' && !replacingLoad) ||
      get().status === 'ended'
    )
      return false;
    const startRecording = replacingLoad && (get().status === 'idle' ? get().autoRecord : get().recordingWanted);
    const attempt = replacingLoad ? ++startAttempt : startAttempt,
      session = get().sessionId;
    const continuous =
      !!options &&
      get().status === 'running' &&
      get().speech.state === 'running' &&
      sameAudioCapture(get().options, options) &&
      JSON.stringify(speechSelection(get().options)) !== JSON.stringify(speechSelection(options));
    if (continuous) {
      cancelOnSwitchReady = false;
      set({ switchingSpeech: true, speechSwitchError: null,
        speech: { ...get().speech, switching: undefined, switchId: undefined } });
      try {
        const result = await window.desktop!.reconnectInterviewAudio(options);
        if (attempt !== startAttempt || get().sessionId !== session || get().status === 'ended')
          return false;
        if (result.state !== 'running') throw Error(result.error ?? '语音切换失败，仍使用原配置。');
        if (result.switchCancelled) {
          set({ speechSwitchError: null });
          return 'cancelled';
        }
        set({ speech: result, options, speechSwitchError: null });
        return true;
      } catch (error) {
        if (attempt === startAttempt && get().sessionId === session)
          set({ speechSwitchError: userError(error, '语音切换失败，仍使用原配置。') });
        return false;
      } finally {
        if (attempt === startAttempt && get().sessionId === session)
          set({ switchingSpeech: false });
      }
    }
    automaticQuestion.reset();
    automaticQuestionReady = false;
    retireInterim(get().transcripts);
    set({
      reconnecting: true,
      draftQuestion: get().pendingQuestion,
      latestQuestionId: null,
      speechSwitchError: null,
      status: 'paused',
      speechError: null,
      audioLevels: {},
      speech: { model: get().speech.model, state: 'loading' },
    });
    try {
      const result = await window.desktop!.reconnectInterviewAudio(options);
      if (attempt !== startAttempt || get().sessionId !== session || get().status === 'ended')
        return false;
      if (result.state !== 'running')
        throw Error(result.error ?? '音频连接失败，请检查设备后重试。');
      questions.clear();
      // The previous recognizer can emit its last partial while stopping.
      retireInterim(get().transcripts);
      set({
        speech: result,
        status: 'running',
        options: options ?? get().options,
        speechWarnings: {},
        microphoneMuted:
          result.inputState?.microphoneMuted ??
          !(options ?? get().options).sources.includes('microphone'),
        systemAudioMuted: result.inputState?.systemAudioMuted ?? get().systemAudioMuted,
        pendingQuestion: '',
        draftQuestion: '',
      });
      if (startRecording && !get().recording) void get().setRecording(true);
      return true;
    } catch (error) {
      if (attempt === startAttempt)
        set({
          speechError: userError(error, '音频连接失败，请重试。'),
          speech: { ...get().speech, state: 'error' },
          status: 'paused',
        });
      return false;
    } finally {
      if (attempt === startAttempt) set({ reconnecting: false });
    }
  },
  microphoneMuted: false,
  microphoneToggling: false,
  systemAudioMuted: false,
  systemAudioToggling: false,
  inputChanging: false,
  async setInputMode(inputMode) {
    if (inputMode === get().inputMode) return true;
    return changeInput(
      {
        inputMode,
        microphoneMuted: get().microphoneMuted,
        ...(get().systemAudioMuted ? { systemAudioMuted: true } : {}),
      },
      'mode',
    );
  },
  async toggleMicrophone() {
    return changeInput(
      {
        inputMode: get().inputMode,
        microphoneMuted: !get().microphoneMuted,
        ...(get().systemAudioMuted ? { systemAudioMuted: true } : {}),
      },
      'microphone',
    );
  },
  async toggleSystemAudio() {
    if (get().inputMode !== 'remote') return false;
    return changeInput(
      {
        inputMode: get().inputMode,
        microphoneMuted: get().microphoneMuted,
        systemAudioMuted: !get().systemAudioMuted,
      },
      'system',
    );
  },
  screenshots: [],
  capturingScreenshot: false,
  async captureScreenshot() {
    if (finishingSession || get().status === 'ended') return;
    if (get().capturingScreenshot || get().generating || get().screenshots.length >= 5) return;
    const epoch = screenshotEpoch;
    let failure: string | undefined;
    set({ capturingScreenshot: true, error: null });
    try {
      if (!get().aiEnabled || !window.desktop) throw Error('截图回答需要先连接模型服务。');
      const result = await window.desktop.interviewScreenshot({ op: 'capture' });
      if (epoch !== screenshotEpoch) return;
      if (!result.ok) throw Error(result.error.message);
      if (!result.screenshot) throw Error('未能获取截图，请重试。');
      set((state) => ({ screenshots: [...state.screenshots, result.screenshot!] }));
    } catch (error) {
      failure = userError(error, '未能获取截图，请重试。');
    } finally {
      if (epoch === screenshotEpoch) {
        set({ capturingScreenshot: false });
        submitReadyQuestion(get());
        // Starting an answer clears the previous error. Keep capture failures visible.
        if (failure && !get().error) set({ error: failure });
      }
    }
  },
  async removeScreenshot(id) {
    if (get().generating || pendingScreenshotRemovals.has(id)) return;
    const epoch = screenshotEpoch;
    pendingScreenshotRemovals.add(id);
    try {
      const result = await window.desktop?.interviewScreenshot({ op: 'remove', id });
      if (epoch !== screenshotEpoch) return;
      if (!result?.ok)
        throw Error(result && !result.ok ? result.error.message : '移除截图失败，请重试。');
      set((state) => ({ screenshots: state.screenshots.filter((shot) => shot.id !== id) }));
    } catch (error) {
      if (epoch === screenshotEpoch) set({ error: userError(error, '移除截图失败，请重试。') });
    } finally {
      if (epoch === screenshotEpoch) pendingScreenshotRemovals.delete(id);
    }
  },
  clearScreenshots() {
    ++screenshotEpoch;
    answerScreenshots.clear();
    pendingScreenshotRemovals.clear();
    set({ screenshots: [], capturingScreenshot: false });
    if (typeof window !== 'undefined')
      void window.desktop?.interviewScreenshot?.({ op: 'clear' }).catch(() => {});
  },
  transcripts: [],
  answers: [],
  generating: false,
  error: null,
  speechError: null,
  speechWarnings: {},
  sessionId: null,
  startedAt: null,
  endedAt: null,
  transcriptTailIncomplete: false,
  recordingError: null,
  setAutoAnswer(enabled) {
    automaticQuestion.cancel();
    automaticQuestionReady = false;
    set({ autoAnswer: enabled });
  },
  async archive(status, preserveEmpty = false, unloading = false) {
    const state = get();
    if (
      !state.sessionId ||
      state.startedAt === null ||
      (!preserveEmpty && !state.transcriptTailIncomplete && !state.recordingError && !state.hadRecording && !state.transcripts.length && !state.answers.length)
    )
      return true;
    const record: InterviewRecord = {
      id: state.sessionId,
      title: state.knowledgeBaseName ? `「${state.knowledgeBaseName}」面试记录` : '面试记录',
      ...titleBinding(state),
      ...(state.knowledgeBaseName ? { knowledgeBaseName: state.knowledgeBaseName } : {}),
      startedAt: state.startedAt,
      endedAt: state.endedAt ?? Date.now(),
      status: state.transcriptTailIncomplete || state.recordingError ? 'interrupted' : status,
      ...(state.transcriptTailIncomplete ? { transcriptTailIncomplete: true } : {}),
      ...(state.recordingError ? { recordingError: state.recordingError } : {}),
      transcripts: structuredClone(state.transcripts),
      answers: structuredClone(state.answers.map(answer => interruptedAnswer(archivedAnswer(answer, state.destination)))),
      mock: state.mode === 'mock',
    };
    const draft = durableDraft;
    if (unloading) draft?.checkpoint(record);
    const saved = await useHistory.getState().save(record);
    if (!saved && status === 'ended') await draft?.keep(record);
    return saved;
  },
  start() {
    if (finishingSession) return;
    if (get().status === 'running' || get().speech.state === 'loading') return;
    const attempt = ++startAttempt;
    speechController?.abort();
    if (get().mode === 'local') {
      const desktop = window.desktop;
      if (!desktop) {
        set({ error: '真实语音需要桌面应用。' });
        return;
      }
      const fresh = get().status !== 'paused';
      if (fresh) {
        get().archive(get().status === 'ended' ? 'ended' : 'interrupted');
        stop();
        questions.clear();
        set({
          transcripts: [],
          answers: [],
          pendingQuestion: '',
          draftQuestion: '',
          latestQuestionId: null,
          audioLevels: {},
          reconnecting: false,
          switchingSpeech: false,
          speechSwitchError: null,
          modelUpdateError: null,
          updatingModel: false,
          recording: false,
          recordingWanted: false,
          recordingBusy: false,
          hadRecording: false,
          sessionId: crypto.randomUUID(),
          startedAt: Date.now(),
          endedAt: null,
          transcriptTailIncomplete: false,
          recordingError: null,
          recordingNotice: null,
        });
      }
      unsubscribeSpeech?.();
      const listeningSession = get().sessionId;
      unsubscribeSpeech = desktop.onSpeechEvent((event) => {
        if (get().sessionId !== listeningSession) return;
        const source =
          event.type === 'segment'
            ? event.segment.source
            : 'source' in event
              ? event.source
              : undefined;
        if (
          source === 'system' &&
          (get().inputMode === 'transcription' ||
            get().systemAudioMuted ||
            get().systemAudioToggling)
        )
          return;
        if (source === 'microphone' && get().microphoneMuted) return;
        if (
          event.type === 'activity' &&
          (get().speech.state !== 'running' ||
            get().status !== 'running' ||
            !get().options.sources.includes(event.source))
        )
          return;
        if (event.type === 'audio-progress') {
          if (
            event.source !== questionSource(get().inputMode) ||
            !automaticInputAvailable(get()) ||
            finishingSession === get().sessionId
          )
            return;
          automaticQuestion.progress(event, questionSource(get().inputMode));
          automaticQuestionReady = automaticQuestion.ready();
          submitReadyQuestion(get());
          return;
        }
        if (event.type === 'activity')
          set((s) => ({
            audioLevels: {
              ...s.audioLevels,
              [event.source]: recordAudioLevel(
                s.audioLevels[event.source],
                event.level,
                event.speaking,
                Date.now(),
              ),
            },
          }));
        if (event.type === 'gap') {
          if (event.segmentId) submittedInterim.add(event.segmentId);
          for (const row of get().transcripts)
            if (row.source === event.source && !row.final && (!event.segmentId || row.id === event.segmentId))
              submittedInterim.add(row.id);
          set((s) => ({
            speechWarnings: { ...s.speechWarnings, [event.source]: event.message },
            audioLevels: { ...s.audioLevels, [event.source]: undefined },
          }));
          if (event.source === questionSource(get().inputMode)) {
            automaticQuestion.cancel();
            automaticQuestionReady = false;
            questions.clear();
            set({ pendingQuestion: '', draftQuestion: questionDraft(get().transcripts, event.source), latestQuestionId: null });
          }
        }
        if (event.type === 'speech-start' && event.source === questionSource(get().inputMode)) {
          automaticQuestion.cancel();
          automaticQuestionReady = false;
        }
        if (event.type === 'recording') {
          // A retry can clear the live warning, but the recording gap belongs in the archive.
          set({
            recording: event.active,
            hadRecording: get().hadRecording || event.active,
            recordingNotice: event.error ?? (event.active ? null : get().recordingNotice),
            ...(event.error ? { recordingError: event.error, recordingWanted: false } : {}),
          });
          return;
        }
        if (event.type === 'status') {
          if (event.status.state === 'error') {
            retireInterim(get().transcripts);
            set({ draftQuestion: get().pendingQuestion, latestQuestionId: null });
          }
          const restartingRecording = event.status.state === 'running' && get().speech.state !== 'running' && get().recordingWanted;
          if (event.status.state !== 'running') {
            automaticQuestion.reset();
            automaticQuestionReady = false;
          }
          set({
            speech: event.status,
            ...(event.status.state !== 'running' ? { audioLevels: {}, recording: false } : {}),
            ...(event.status.state === 'running'
              ? { status: 'running' as const, speechError: null }
              : event.status.state === 'paused'
                ? { status: 'paused' as const }
                : event.status.state === 'error'
                  ? { status: 'paused' as const, speechError: event.status.error ?? '语音服务失败' }
                  : {}),
          });
          if (cancelOnSwitchReady && get().switchingSpeech && event.status.switching && event.status.switchId !== undefined) {
            cancelOnSwitchReady = false;
            void get().controlSpeechSwitch(event.status.switchId, 'cancel');
          }
          if (restartingRecording && !get().recording) void get().setRecording(true);
        }
        // Only healthy events from the affected source clear its gap notice.
        // A discontinuity final belongs to the broken audio, not recovery.
        if (
          event.type === 'activity' ||
          (event.type === 'segment' && event.segment.reason !== 'discontinuity')
        ) {
          const source = event.type === 'activity' ? event.source : event.segment.source;
          if (get().speechWarnings[source])
            set((s) => {
              const speechWarnings = { ...s.speechWarnings };
              delete speechWarnings[source];
              return { speechWarnings };
            });
        }
        if (event.type === 'segment') {
          const segment = event.segment;
          const index = get().transcripts.findIndex((t) => t.id === segment.id);
          const existing = get().transcripts[index];
          if (existing?.final || (!existing && submittedInterim.has(segment.id))) return;
          // A Qwen split creates a new transcript row even when its text was
          // already submitted. Carry suppression forward only after admission.
          if (segment.continuationOf && submittedInterim.has(segment.continuationOf))
            submittedInterim.add(segment.id);
          if (segment.final && !segment.text.trim()) {
            // An empty final retracts an unconfirmed partial. Keep its id retired
            // so a late partial cannot recreate it or enter a later question.
            submittedInterim.add(segment.id);
            const transcripts = get().transcripts.filter(row => row.id !== segment.id);
            set({ transcripts });
            if (segment.source === questionSource(get().inputMode)) {
              automaticQuestion.cancel();
              automaticQuestionReady = false;
              set({ draftQuestion: questionDraft(transcripts, segment.source, get().pendingQuestion) });
            }
            return;
          }
          const position = transcriptPosition(segment.id);
          const row = {
            ...segment,
            inputMode: existing?.inputMode ?? get().inputMode,
            speechModel: segment.speechModel ?? existing?.speechModel ?? get().options.speechModel ?? 'paraformer',
            time: new Date(segment.startMs).toLocaleTimeString('zh-CN', { hour12: false }),
          };
          set((s) => ({
            transcripts: existing
              ? s.transcripts.map((t) => (t.id === row.id ? row : t))
              : [...s.transcripts, row],
          }));
          if (row.final) void durableDraft?.put(position, { transcript: row });
          // Only the confirmed question input can enter the draft and automatic-answer gate.
          if (segment.source !== questionSource(get().inputMode)) return;
          if (get().reconnecting) return;
          if (get().inputChanging) {
            automaticQuestion.cancel();
            return;
          }
          if (finishingSession === get().sessionId) return;
          if (segment.reason === 'discontinuity') {
            automaticQuestion.cancel();
            automaticQuestionReady = false;
            questions.clear();
            set({ pendingQuestion: '', draftQuestion: '', latestQuestionId: null });
            return;
          }
          if (submittedInterim.has(segment.id)) return;
          automaticQuestion.cancel();
          automaticQuestionReady = false;

          try {
            if (questions.add(segment)) {
              set({ pendingQuestion: questions.text(questionSource(get().inputMode)) });
              if (
                get().autoAnswer &&
                automaticInputAvailable(get()) &&
                segment.reason === 'silence'
              ) {
                automaticQuestion.final(segment, questionSource(get().inputMode));
                automaticQuestionReady = automaticQuestion.ready();
                submitReadyQuestion(get());
              }
            }
            set({
              draftQuestion: questionDraft(get().transcripts, segment.source, get().pendingQuestion),
              latestQuestionId: segment.id,
            });
          } catch (error) {
            set({ error: (error as Error).message });
          }
        }
      });
      set({
        error: null,
        speechError: null,
        speechWarnings: {},
        speech: { model: get().speech.model, state: 'loading' },
      });
      const sessionId = get().sessionId;
      void desktop
        .speech({ op: 'start', options: get().options })
        .then((speech) => {
          if (attempt !== startAttempt || get().sessionId !== sessionId || get().status === 'ended')
            return;
          set({
            speech,
            status: speech.state === 'running' ? 'running' : get().status,
            ...(speech.state === 'running'
              ? {
                  microphoneMuted:
                    speech.inputState?.microphoneMuted ??
                    !get().options.sources.includes('microphone'),
                  systemAudioMuted: speech.inputState?.systemAudioMuted ?? get().systemAudioMuted,
                }
              : {}),
            speechError: speech.error ?? null,
          });
          if (speech.state === 'running' && !get().recording && (fresh ? get().autoRecord : get().recordingWanted))
            void get().setRecording(true);
        })
        .catch((error) => {
          if (attempt !== startAttempt || get().sessionId !== sessionId || get().status === 'ended')
            return;
          set({
            status: 'paused',
            speechError: userError(error, '音频连接失败，请重试。'),
            speech: { ...get().speech, state: 'error' },
          });
        });
      return;
    }
    const controller = new AbortController();
    speechController = controller;
    const completed = get().status === 'paused' ? get().transcripts.filter((t) => t.final) : [];
    const startIndex = completed.length % 3;
    if (get().status !== 'paused') {
      get().archive(get().status === 'ended' ? 'ended' : 'interrupted');
      answerController?.abort();
      set({
        transcripts: [],
        answers: [],
        generating: false,
        updatingModel: false,
        modelUpdateError: null,
        sessionId: crypto.randomUUID(),
        startedAt: Date.now(),
        endedAt: null,
        transcriptTailIncomplete: false,
        recordingError: null,
        recordingNotice: null,
      });
    } else set({ transcripts: completed });
    set({ status: 'running', error: null });
    let currentId = id();
    void createMockSpeech(startIndex)
      .start((text, final) => {
        if (controller.signal.aborted) return;
        const row = {
          id: currentId,
          text,
          final,
          time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        };
        set((state) => ({
          transcripts: [...state.transcripts.filter((t) => t.id !== currentId), row],
        }));
        set({ draftQuestion: text });
        if (final) {
          if (get().autoAnswer) void get().ask(text);
          currentId = id();
        }
      }, controller.signal)
      .then(() => {
        if (!controller.signal.aborted) {
          set({ status: 'ended', endedAt: Date.now() });
          get().archive('ended');
        }
      })
      .catch((error) => {
        if (error.name !== 'AbortError')
          set({ error: '模拟转写失败，请重新开始。', status: 'paused' });
      });
  },
  pause() {
    ++startAttempt;
    stop();
    get().stopAnswer();
    if (get().mode === 'local')
      void window.desktop
        ?.speech({ op: 'pause' })
        .catch((error) => set({ error: userError(error, '语音服务失败') }));
    set({
      status: 'paused',
      generating: false,

      audioLevels: {},
      reconnecting: false,
      switchingSpeech: false,
      speechSwitchError: null,
      microphoneToggling: false,
      inputChanging: false,
      systemAudioToggling: false,
    });
  },
  end(options) {
    const sessionId = get().sessionId;
    if (endingOperation?.sessionId === sessionId) {
      if (options?.preserveEmpty) endingOperation.options.preserveEmpty = true;
      if (options?.generateTitle === false) endingOperation.options.generateTitle = false;
      return endingOperation.promise;
    }
    const policy = { ...options };
    const promise = (async () => {
      finishingSession = sessionId;
      get().clearScreenshots();
      ++startAttempt;
      stop();
      get().stopAnswer();
      if (get().mode === 'local') {
        const reviews = settleAnswerReviews();
        set({
          status: 'paused',
          generating: false,
          audioLevels: {},
          reconnecting: false,
          switchingSpeech: false,
          speechSwitchError: null,
          microphoneToggling: false,
          inputChanging: false,
          systemAudioToggling: false,
        });
        try {
          const stopped = await window.desktop?.speech({ op: 'stop' });
          if (stopped?.transcriptTailIncomplete && get().sessionId === sessionId)
            set({ transcriptTailIncomplete: true });
          if (stopped?.recordingError && get().sessionId === sessionId)
            set({ recordingError: stopped.recordingError, recordingNotice: stopped.recordingError });
        } catch {
          if (get().sessionId === sessionId) set({ transcriptTailIncomplete: true });
        }
        await reviews;
        if (get().sessionId !== sessionId) return false;
        unsubscribeSpeech?.();
        unsubscribeSpeech = undefined;
      }
      set({ status: 'ended', generating: false, endedAt: get().endedAt ?? Date.now() });
      const draft = durableDraft;
      const saved = await get().archive('ended', policy.preserveEmpty);
      if (draft && saved && durableDraft === draft) {
        durableDraft = undefined;
        await draft.close(true).catch(() => {});
      } else await draft?.drain();
      if (get().mode === 'local')
        await window.desktop
          ?.telemetrySignal?.({ type: 'interview_saved', saved })
          .catch(() => {});
      const current = get();
      if (
        policy.generateTitle !== false &&
        current.mode === 'local' &&
        current.aiEnabled &&
        current.sessionId === sessionId && current.sessionId && saved
      )
        await useHistory.getState().generateTitle(current.sessionId, current.modelId);
      return saved;
    })();
    endingOperation = { sessionId, promise, options: policy };
    return promise.finally(() => {
      if (endingOperation?.promise === promise) {
        endingOperation = undefined;
        if (finishingSession === sessionId) finishingSession = null;
      }
    });
  },
  reset() {
    get().clearScreenshots();
    finishingSession = null;
    ++startAttempt;
    stop();
    unsubscribeSpeech?.();
    unsubscribeSpeech = undefined;
    questions.clear();
    submittedInterim.clear();
    if (get().mode === 'local' && typeof window !== 'undefined')
      void window.desktop?.speech({ op: 'stop' }).catch(() => {});
    get().archive(get().status === 'ended' ? 'ended' : 'interrupted');
    set({
      status: 'idle',
      knowledgeBaseName: undefined,
      updatingModel: false,
      modelUpdateError: null,
      transcripts: [],
      answers: [],
      generating: false,
      error: null,
      speechError: null,
      speechWarnings: {},
      inputMode: 'remote',
      microphoneMuted: false,
      systemAudioMuted: false,
      systemAudioToggling: false,
      microphoneToggling: false,
      inputChanging: false,
      sessionId: null,
      transcriptTailIncomplete: false,
      recordingError: null,
      recordingNotice: null,
      hadRecording: false,
      recording: false,
      recordingWanted: false,
      recordingBusy: false,
      inputDraft: null,
      inputDraftRevision: 0,
      inputDraftComposing: false,
      startedAt: null,
      endedAt: null,
      pendingQuestion: '',
      draftQuestion: '',
      latestQuestionId: null,
      audioLevels: {},
      reconnecting: false,
      switchingSpeech: false,
      speechSwitchError: null,
      screenshots: [],
      capturingScreenshot: false,
      speech: { ...get().speech, state: 'idle' },
    });
  },
  async ask(question, sourceTranscriptIds = [], screenshotIds = [], source = questionSource(get().inputMode)) {
    const automaticTranscriptId = automaticSubmissions.get(sourceTranscriptIds);
    automaticSubmissions.delete(sourceTranscriptIds);
    if (get().updatingModel || (!question.trim() && !screenshotIds.length)) return;
    if (finishingSession || get().status === 'ended') return;
    if (!get().sessionId)
      set({ sessionId: crypto.randomUUID(), startedAt: Date.now(), endedAt: null });
    const screenshotMode = screenshotIds.length ? (question.trim() ? 'attach' : 'only') : undefined;
    answerController?.abort();
    set((state) => ({
      answers: state.answers.map((answer) =>
        answer.status === 'streaming' ? { ...answer, status: 'stopped' as const } : answer,
      ),
    }));
    const controller = new AbortController();
    answerController = controller;
    const answerId = id();
    const answerSession = get().sessionId;
    const draftEpoch = screenshotEpoch;
    let restoreScreenshots: (() => void) | undefined;
    const sentImages = get()
      .screenshots.filter((shot) => screenshotIds.includes(shot.id))
      .map((shot) => ({ ...shot }));
    if (sentImages.length) unarchivedPreviews.add(sentImages);
    if (screenshotIds.length) answerScreenshots.set(answerId, screenshotIds);
    set((state) => ({
      answers: [
        ...state.answers,
        {
          id: answerId,
          question: question.trim() || '截图中的题目',
          sourceTranscriptIds,
          ...(sourceTranscriptIds.length ? { questionSource: source } : {}),
          ...(screenshotMode ? { screenshot: screenshotMode } : {}),
          ...(sentImages.length ? { images: sentImages } : {}),
          createdAt: Date.now(),
          content: '',
          provider: state.aiEnabled ? 'unknown' : 'mock',
          activity: { phase: 'thinking' },
          status: 'streaming',
        },
      ],
      generating: true,
      error: null,
    }));
    // Persist the question before the first answer chunk arrives.
    const rows = get().answers;
    const position = rows.length - 1;
    const saveAnswer = () => {
      const row = get().answers[position];
      if (get().sessionId === answerSession && row?.id === answerId)
        void durableDraft?.put(position, { answer: archivedAnswer(row) });
    };
    saveAnswer();
    let nextDraftAt = 0, delayedDraft: ReturnType<typeof setTimeout> | undefined;
    try {
      if (screenshotMode && !get().aiEnabled) throw Error('截图回答需要先连接模型服务。');
      if (get().aiEnabled) {
        if (!get().modelId) throw Error('请选择账户模型后启用真实回答。');
        if (screenshotMode) {
          const saved = await window.desktop!.interviewScreenshot({
            op: 'archive',
            ids: screenshotIds,
          });
          // A stopped request may already have files on disk. Main checks all
          // durable references before removing them, including successful retries.
          if (saved.ok && controller.signal.aborted) stageHistoryImageIds(localStorage, screenshotIds);
          controller.signal.throwIfAborted();
          if (!saved.ok) throw Error(saved.error.message);
          if (
            !validInterviewImages(saved.images) ||
            saved.images.length !== screenshotIds.length ||
            saved.images.some((image, index) => image.id !== screenshotIds[index])
          )
            throw Error('截图保存未完成，请重试。');
          set((state) => ({
            answers: state.answers.map((answer) =>
              answer.id === answerId ? { ...answer, images: saved.images } : answer,
            ),
          }));
          await get().archive('interrupted');
          controller.signal.throwIfAborted();
        }
        const pending = interviewAnswer(
          question,
          get().modelId,
          get().effort,
          (text, final) => {
            if (controller.signal.aborted) return;
            set((state) => ({
              answers: state.answers.map((a) =>
                a.id === answerId ? { ...a, content: final ? text : a.content + text } : a,
              ),
            }));
            // Gemini can withdraw the entire answer during terminal review.
            if (!durableDraft || get().destination === 'gemini' || delayedDraft) return;
            const checkpoint = () => {
              delayedDraft = undefined;
              nextDraftAt = Date.now() + 500;
              if (!controller.signal.aborted) saveAnswer();
            };
            const delay = nextDraftAt - Date.now();
            if (delay > 0) delayedDraft = setTimeout(checkpoint, delay);
            else checkpoint();
          },
          controller.signal,
          (reasoningSummary) => {
            if (!controller.signal.aborted)
              set((state) => ({
                answers: state.answers.map((answer) =>
                  answer.id === answerId ? { ...answer, reasoningSummary } : answer,
                ),
              }));
          },
          (activity) => {
            if (!controller.signal.aborted)
              set((state) => ({
                answers: state.answers.map((answer) =>
                  answer.id === answerId ? { ...answer, activity } : answer,
                ),
              }));
          },
          (provider) => {
            if (!controller.signal.aborted)
              set((state) => ({
                answers: state.answers.map((answer) =>
                  answer.id === answerId ? { ...answer, provider } : answer,
                ),
              }));
          },
          screenshotIds,
          (attempt, limit) => {
            if (!controller.signal.aborted)
              set((state) => ({
                answers: state.answers.map((answer) =>
                  answer.id === answerId
                    ? {
                        ...answer,
                        retry: { attempt, limit },
                        reasoningSummary: undefined,
                        activity: { phase: 'waiting' },
                      }
                    : answer,
                ),
              }));
          },
          automaticTranscriptId,
        );
        pendingReviews.set(answerId, pending);
        if (screenshotMode && !controller.signal.aborted) {
          const draft = get().screenshots;
          restoreScreenshots = () => {
            if (draftEpoch !== screenshotEpoch) return;
            set(({ screenshots }) => {
              const remaining = new Set(screenshots);
              const restored = draft.filter(
                (shot) => remaining.delete(shot) || screenshotIds.includes(shot.id),
              );
              return { screenshots: [...restored, ...remaining] };
            });
          };
          // Restore before exposing retry on stop. The main process still owns the original files.
          controller.signal.addEventListener('abort', restoreScreenshots, { once: true });
          set({ screenshots: draft.filter((shot) => !screenshotIds.includes(shot.id)) });
        }
        const provider = await pending;
        controller.signal.throwIfAborted();
        answerScreenshots.delete(answerId);
        set((state) => ({
          answers: state.answers.map((a) =>
            a.id === answerId
              ? {
                  ...a,
                  provider: provider ?? a.provider,
                  status: 'completed' as const,
                  retry: undefined,
                }
              : a,
          ),
        }));
        return;
      }
      await mockAI.streamAnswer(
        question,
        (chunk) => {
          if (!controller.signal.aborted)
            set((state) => ({
              answers: state.answers.map((a) =>
                a.id === answerId ? { ...a, content: a.content + chunk } : a,
              ),
            }));
        },
        controller.signal,
      );
      controller.signal.throwIfAborted();
      set((state) => ({
        answers: state.answers.map((a) =>
          a.id === answerId ? { ...a, status: 'completed' as const } : a,
        ),
      }));
    } catch (error) {
      const stopped = controller.signal.aborted;
      if (!stopped) restoreScreenshots?.();
      const message = stopped ? undefined : userError(error, '回答失败，请重试。');
      set((state) => ({
        ...(answerController === controller && message ? { error: message } : {}),
        answers: state.answers.map((a) =>
          a.id === answerId
            ? {
                ...a,
                ...(error instanceof WithdrawnAnswer ? { content: '', reasoningSummary: undefined, activity: undefined } : {}),
                status: stopped ? ('stopped' as const) : ('failed' as const), error: message,
              }
            : a,
        ),
      }));
    } finally {
      pendingReviews.delete(answerId);
      clearTimeout(delayedDraft);
      if (restoreScreenshots) controller.signal.removeEventListener('abort', restoreScreenshots);
      saveAnswer();
      if (answerController === controller) {
        answerController = undefined;
        set({ generating: false });
        // A final question may have reached its silence deadline while the
        // preceding answer was busy. Keep it queued across microphone gaps.
        if (
          !controller.signal.aborted &&
          automaticQuestionReady &&
          get().autoAnswer &&
          get().status === 'running' &&
          questions.text(questionSource(get().inputMode)).trim()
        ) {
          const sessionId = get().sessionId;
          queueMicrotask(() => {
            if (get().sessionId === sessionId) submitReadyQuestion(get());
          });
        }
      }
    }
  },
  stopAnswer() {
    automaticQuestion.cancel();
    automaticQuestionReady = false;
    answerController?.abort();
    const previous = get().answers;
    set((state) => ({
      generating: false,
      answers: state.answers.map((a) =>
        a.status === 'streaming' ? { ...a, status: 'stopped' as const } : a,
      ),
    }));
    // Recovery otherwise treats the longer streaming row as newer than an empty
    // interruption checkpoint. Replace it now, even if the renderer exits before review.
    get().answers.forEach((answer, index) => {
      if (previous[index]?.status === 'streaming' && pendingReviews.has(answer.id))
        void durableDraft?.put(index, { answer: archivedAnswer(answer) });
    });
  },
  async retryAnswer(id) {
    if (finishingSession || get().status === 'ended') return;
    const answer = get().answers.find((a) => a.id === id);
    if (!answer || get().generating || !['failed', 'stopped'].includes(answer.status ?? '')) return;
    const screenshotIds = answerScreenshots.get(answer.id) ?? [];
    if (
      answer.screenshot &&
      (!screenshotIds.length ||
        screenshotIds.some((id) =>
          pendingScreenshotRemovals.has(id) || !get().screenshots.some((shot) => shot.id === id)))
    ) {
      set({ error: '原截图已移除，请重新截图后发送。' });
      return;
    }
    await get().ask(
      answer.screenshot === 'only' ? '' : answer.question,
      answer.sourceTranscriptIds,
      screenshotIds,
      answer.questionSource ?? 'system',
    );
  },
}));

// The waveform samples meters directly. A level change alone should not
// render every transcript, Markdown answer and settings control again.
export function useInterviewPanelState() {
  return useInterview(useShallow(({ audioLevels: _levels, ...panel }) => panel));
}

const stopInterviewCheckpoint = useInterview.subscribe((state, previous) => {
  if (state.sessionId !== previous.sessionId) {
    pendingReviews.clear();
    transcriptPositions.clear();
    void durableDraft?.close(false).catch(() => {});
    durableDraft = undefined;
    if (state.mode === 'local' && state.sessionId && state.startedAt !== null) {
      const sessionId = state.sessionId;
      durableDraft = startInterviewDraft({
        ...titleBinding(state),
        id: sessionId, startedAt: state.startedAt, knowledgeBaseName: state.knowledgeBaseName,
        title: state.knowledgeBaseName ? `「${state.knowledgeBaseName}」面试记录` : '面试记录',
      }, () => {
        if (useInterview.getState().sessionId === sessionId && useInterview.getState().status !== 'ended')
          useHistory.setState({ error: '记录保存失败，请检查本地存储空间。当前对话仍可查看。' });
      });
    }
  }
  if (state.hadRecording && !previous.hadRecording) void durableDraft?.put();
});
// The shared input follows ASR until somebody edits it. Clearing an edit only
// suppresses that candidate; new ASR resumes autofill, matching the desktop UI.
const stopSharedInputDraft = useInterview.subscribe((state, previous) => {
  if (state.sessionId !== previous.sessionId) {
    inputDraftSource = state.draftQuestion;
    if (state.inputDraft !== null || state.inputDraftRevision !== 0 || state.inputDraftComposing)
      useInterview.setState({
        inputDraft: null,
        inputDraftRevision: 0,
        inputDraftComposing: false,
      });
    return;
  }
  if (state.draftQuestion === previous.draftQuestion) return;
  if (state.inputDraft === null) {
    useInterview.setState({ inputDraftRevision: state.inputDraftRevision + 1 });
  } else if (state.inputDraft === '' && inputDraftSource !== state.draftQuestion) {
    inputDraftSource = state.draftQuestion;
    useInterview.setState({ inputDraft: null, inputDraftRevision: state.inputDraftRevision + 1 });
  }
});
if (import.meta.hot) import.meta.hot.dispose(() => {
  stopSharedInputDraft();
  stopInterviewCheckpoint();
  void durableDraft?.close(false).catch(() => {});
});
