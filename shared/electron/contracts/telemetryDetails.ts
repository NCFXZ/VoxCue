import { validTelemetryEnvelope, type TelemetryEvent } from './telemetry';
import { isAiRequestDetail, isCopilotCallUsageDetail, type AiRequestDetail, type CopilotCallUsageDetail } from './telemetryAi';
import { isUpdateDelivery, validTelemetryOperationData, type TelemetryOperationData, type UpdateDelivery } from './telemetryOperations';
import { isSpeechMeasurementExtension, isSpeechRecognitionDetail, type SpeechMeasurementExtension, type SpeechRecognitionDetail } from './telemetrySpeech';

export type TelemetryDetail =
  | AiRequestDetail | CopilotCallUsageDetail
  | SpeechRecognitionDetail | SpeechMeasurementExtension
  | TelemetryOperationData | UpdateDelivery;
export type TelemetryDetailEvent = Omit<TelemetryEvent, 'schemaVersion' | 'data'> & {
  schemaVersion: 3;
  data: TelemetryDetail;
};

export function validTelemetryDetailEvent(value: unknown): value is TelemetryDetailEvent {
  if (!validTelemetryEnvelope(value, 3)) return false;
  return (
    isAiRequestDetail(value.data) ||
    isSpeechRecognitionDetail(value.data) ||
    validTelemetryOperationData(value.data) ||
    isCopilotCallUsageDetail(value.data) ||
    isSpeechMeasurementExtension(value.data) ||
    isUpdateDelivery(value.data)
  );
}
