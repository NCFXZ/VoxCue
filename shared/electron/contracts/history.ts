export interface InterviewTitleRequest {
  recordId: string;
  destination?: string;
  modelId: string;
  questions: string[];
}
export interface InterviewTitleEvent {
  recordId: string;
  title?: string;
  error?: string;
}
export interface HistoryExportRequest {
  title: string;
  text: string;
}
