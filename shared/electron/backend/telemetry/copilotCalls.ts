import { createHash } from 'node:crypto';
import { copilotCallGroupLimit, copilotCallLimit, type CopilotCallRoute, type CopilotCallUsageDetail } from '../../contracts/telemetryAi';
import type { TokenUsage } from '../../contracts/chat';

/** Kept only while one user answer is in progress. Vendor call IDs never leave this process. */
export class CopilotCallUsage {
  private calls = new Map<string, CopilotCallRoute & { usage?: TokenUsage; failed: boolean }>();
  private truncated = false;
  observe(id: string, actual: CopilotCallRoute, usage?: TokenUsage, failed = false) {
    if (!id || id.length > 512) { this.truncated = true; return; }
    const key = createHash('sha256').update(id).digest('hex');
    const existing = this.calls.get(key);
    if (existing) {
      // A repeated SDK event may fill in a missing model, effort or token sample.
      if (existing.model === 'unknown' || actual.model === 'other') existing.model = actual.model;
      if (existing.effort === 'unknown') existing.effort = actual.effort;
      existing.usage ??= usage;
      existing.failed ||= failed;
    } else if (this.calls.size < copilotCallLimit) this.calls.set(key, { ...actual, usage, failed });
    else this.truncated = true;
  }
  detail(requestId: string): CopilotCallUsageDetail {
    const groups = new Map<string, CopilotCallUsageDetail['calls'][number]>();
    let truncated = this.truncated;
    for (const { model, effort, usage, failed } of this.calls.values()) {
      const key = model + ':' + effort;
      let row = groups.get(key);
      if (!row) {
        if (groups.size >= copilotCallGroupLimit) { truncated = true; continue; }
        row = { model, effort, count: 0, failedCount: 0, tokenCount: 0 };
        groups.set(key, row);
      }
      row.count++;
      if (failed) row.failedCount++;
      if (!usage) continue;
      const total = (row.totalTokens ?? 0) + usage.totalTokens;
      if (!Number.isSafeInteger(total)) { truncated = true; continue; }
      row.tokenCount++;
      row.inputTokens = (row.inputTokens ?? 0) + usage.inputTokens;
      row.outputTokens = (row.outputTokens ?? 0) + usage.outputTokens;
      row.totalTokens = total;
    }
    return { type: 'copilot_call_usage', requestId, calls: [...groups.values()], ...(truncated ? { truncated: true } : {}) };
  }
}
