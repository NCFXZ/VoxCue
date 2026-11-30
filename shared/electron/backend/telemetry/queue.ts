import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { atomicFile } from '../atomicFile';
import { telemetryUuid, validTelemetryEvent, type TelemetryEvent, type TelemetrySchema } from '../../contracts/telemetry';
import {
  validTelemetryDetailEvent,
  type TelemetryDetailEvent,
} from '../../contracts/telemetryDetails';

export const telemetryDetailQueueFile = 'telemetry-usage-v3.json';
export const telemetryQueueFile = 'telemetry-queue.json';
export const queueLimit = 2000;
export const queueFileByteLimit = 4 * 1024 * 1024;
export const queueMaxAge = 30 * 86400000;
export async function atomicJson(file: string, value: unknown) {
  await atomicFile(file, JSON.stringify(value));
}

class PendingTelemetryQueue<E extends TelemetryEvent | TelemetryDetailEvent> {
  available = true;
  events: E[] = [];
  sequence = 0;
  healthPending = false;
  lastFailure?: string;
  attempts = 0;
  failures = 0;
  dropped = 0;
  nextAttemptAt = 0;
  retryFailures = 0;
  counterId = randomUUID() as string;
  active?: E;
  private writing?: Promise<void>;
  private dirty = false;
  private eventSizes = new WeakMap<E, number>();
  constructor(
    private file: string,
    readonly version: TelemetrySchema,
    private valid: (value: unknown) => value is E,
  ) {}
  async load(now: number, installationId?: string) {
    try {
      if ((await stat(this.file)).size > queueFileByteLimit) throw Error('Invalid telemetry queue');
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      if (
        (saved?.schemaVersion !== this.version &&
          !(this.version === 2 && saved?.schemaVersion === 1)) ||
        !Array.isArray(saved.events)
      )
        throw Error('Invalid telemetry queue');
      const convert = (event: unknown) => {
        if (saved.schemaVersion === this.version) return this.valid(event) ? event : undefined;
        if (!event || typeof event !== 'object' || Array.isArray(event)) return;
        const old = event as Record<string, unknown>;
        if (old.schemaVersion !== 1 || old.accountMode === 'account' || 'userId' in old) return;
        const next = { ...old, schemaVersion: 2 };
        return this.valid(next) ? next : undefined;
      };
      this.events = saved.events.map(convert).filter((e: E | undefined): e is E => !!e);
      const discarded = saved.events.length - Math.min(this.events.length, queueLimit);
      this.events = this.events.slice(-queueLimit);
      if (telemetryUuid(saved.counterId)) this.counterId = saved.counterId;
      for (const key of [
        'sequence',
        'attempts',
        'failures',
        'dropped',
        'nextAttemptAt',
        'retryFailures',
      ] as const) {
        if (saved[key] === undefined) continue;
        if (!Number.isSafeInteger(saved[key]) || saved[key] < 0)
          throw Error('Invalid telemetry counter');
        this[key] = saved[key];
      }
      this.dropped = Math.min(Number.MAX_SAFE_INTEGER, this.dropped + discarded);
      this.failures = Math.min(this.failures, this.attempts);
      this.healthPending = saved.healthPending === true || discarded > 0;
      if (discarded)
        this.lastFailure =
          saved.schemaVersion === 1 ? 'legacy_unverifiable' : 'invalid_queue_event';
      const active = convert(saved.active);
      if (active?.data.type === 'interview_progress') this.active = active;
      else if (saved.active !== undefined) {
        this.drop();
        this.lastFailure =
          saved.schemaVersion === 1 ? 'legacy_unverifiable' : 'invalid_queue_event';
      }
      this.nextAttemptAt = Math.min(this.nextAttemptAt, now + 86400000);
      this.prune(now);
      if (installationId) {
        const before = this.events.length;
        this.events = this.events.filter(event => event.installationId === installationId);
        this.drop(before - this.events.length);
        if (this.active?.installationId !== installationId) this.active = undefined;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // A partially parsed spool cannot be sent, overwritten or used to prune shared tickets.
        this.available = false;
        this.events = [];
        this.active = undefined;
      }
    }
  }
  add(event: E, now = event.occurredAt) {
    this.events.push(event);
    this.prune(now);
    while (this.events.length > queueLimit) {
      const expendable = this.events.findIndex((e) =>
        ['feature', 'interview_progress'].includes(e.data.type),
      );
      this.events.splice(expendable < 0 ? 0 : expendable, 1);
      this.drop();
    }
  }
  removeIds(ids: Set<string>) {
    this.events = this.events.filter((e) => !ids.has(e.id));
  }
  prune(now: number) {
    const retained = this.events.filter(
      (e) => e.occurredAt >= now - queueMaxAge && e.occurredAt <= now + 86400000,
    );
    this.drop(this.events.length - retained.length);
    this.events = retained;
    // Copilot call groups can be large. Every persisted detail spool must fit its read limit.
    if (this.version === 2) return;
    let bytes = 2048; // Envelope, counters and separators outside the event array.
    for (let i = retained.length - 1; i >= 0; i--) {
      const event = retained[i];
      let size = this.eventSizes.get(event);
      if (size === undefined) {
        size = Buffer.byteLength(JSON.stringify(event)) + 1;
        this.eventSizes.set(event, size);
      }
      bytes += size;
      if (bytes > queueFileByteLimit) {
        this.drop(i + 1);
        this.events = retained.slice(i + 1);
        break;
      }
    }
  }
  drop(count = 1) {
    if (count <= 0) return;
    this.dropped = Math.min(Number.MAX_SAFE_INTEGER, this.dropped + count);
    this.healthPending = true;
  }
  save() {
    if (!this.available) return Promise.resolve();
    this.dirty = true;
    if (!this.writing) {
      this.writing = (async () => {
        try {
          while (this.dirty) {
            this.dirty = false;
            await atomicJson(this.file, {
              schemaVersion: this.version,
              sequence: this.sequence,
              healthPending: this.healthPending,
              lastFailure: this.lastFailure,
              events: [...this.events],
              attempts: this.attempts,
              failures: this.failures,
              dropped: this.dropped,
              nextAttemptAt: this.nextAttemptAt,
              retryFailures: this.retryFailures,
              counterId: this.counterId,
              active: this.active,
            });
          }
        } finally {
          this.writing = undefined;
        }
      })();
    }
    return this.writing;
  }
}

export class TelemetryQueue extends PendingTelemetryQueue<TelemetryEvent> {
  constructor(file: string) {
    super(file, 2, validTelemetryEvent);
  }
}

export class TelemetryDetailQueue extends PendingTelemetryQueue<TelemetryDetailEvent> {
  constructor(file: string) {
    super(file, 3, validTelemetryDetailEvent);
  }
  override add(event: TelemetryDetailEvent, now = event.occurredAt) {
    const next = event.data;
    if (next.type === 'speech_recognition_checkpoint' || next.type === 'speech_api_transfer_slice') {
      const superseded = new Set<string>();
      for (const prior of this.events) {
        const data = prior.data;
        if (data.type !== next.type || data.interviewId !== next.interviewId || data.segmentId !== next.segmentId ||
            prior.accountMode !== event.accountMode || prior.identityRef !== event.identityRef ||
            prior.installationId !== event.installationId) continue;
        if (next.type === 'speech_api_transfer_slice' &&
            data.type === 'speech_api_transfer_slice' && data.minuteAt !== next.minuteAt) continue;
        if (data.sequence >= next.sequence) return;
        superseded.add(prior.id);
      }
      // Retain the new envelope ID. An in-flight receipt for an older snapshot cannot remove it.
      if (superseded.size) this.removeIds(superseded);
    }
    super.add(event, now);
  }
}
