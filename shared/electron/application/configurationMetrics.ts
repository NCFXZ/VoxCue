import type {
  ConfigurationAction,
  ConfigurationTarget,
  OperationRecorder,
} from '../contracts/telemetryOperations';

/** Only report the category and outcome of a completed operation. The return value and failure
 * belong exclusively to the caller and can contain private connection details. */
export async function observeConfiguration<T>(
  scope: OperationRecorder | undefined,
  target: ConfigurationTarget,
  action: ConfigurationAction,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    const result = await operation();
    scope?.record({ type: 'service_configuration', target, action, outcome: 'success' });
    return result;
  } catch (error) {
    scope?.record({
      type: 'service_configuration',
      target,
      action,
      outcome: signal?.aborted ? 'cancelled' : 'failure',
    });
    throw error;
  }
}
