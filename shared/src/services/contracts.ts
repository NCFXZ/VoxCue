export interface SpeechRecognitionService {
  start(onTranscript: (text: string, final: boolean) => void, signal: AbortSignal): Promise<void>;
}
export interface AIModelService {
  streamAnswer(
    question: string,
    onChunk: (chunk: string) => void,
    signal: AbortSignal,
  ): Promise<void>;
}
export interface Transcript {
  inputMode?: import('../../electron/contracts/speech').InterviewInputMode;
  speechModel?: import('../../electron/contracts/speech').SpeechModelId;
  reason?: import('../../electron/contracts/speech').SpeechSegment['reason'];
  source?: 'microphone' | 'system';
  startMs?: number;
  endMs?: number;
  id: string;
  text: string;
  time: string;
  final: boolean;
}
export interface Answer {
  images?: import('../../electron/contracts/interviewImages').InterviewImage[];
  retry?: { attempt: number; limit: number };
  screenshot?: import('../../electron/contracts/speech').InterviewScreenshotMode;
  status?: 'streaming' | 'completed' | 'stopped' | 'failed';
  error?: string;
  sourceTranscriptIds?: string[];
  questionSource?: import('../../electron/contracts/speech').AudioSource;
  createdAt?: number;
  reasoningSummary?: string;
  activity?: import('../../electron/contracts/chat').ChatActivity;
  provider?: string | import('../../electron/contracts/chat').ModelProvider;
  id: string;
  question: string;
  content: string;
}
