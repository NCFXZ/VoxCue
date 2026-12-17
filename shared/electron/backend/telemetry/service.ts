import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { CopilotCallUsage } from './copilotCalls';
import { aiUsageRoute, isAiUsageProvider, usageTokenCounts, type AiErrorCategory, type AiRequestDetail } from '../../contracts/telemetryAi';
import type { ReasoningEffort, TokenUsage } from '../../contracts/chat';
import type { SpeechRecognitionSource } from '../../contracts/telemetrySpeech';
import type { ChatUsageObserver } from '../chat/ports';
import {
  telemetryUuid,
  telemetryTimestamp,
  validTelemetryEvent,
  type TelemetryData,
  type TelemetryIdentity,
  type TelemetrySchema,
  type TelemetryFeature,
  type TelemetryStage,
  type InterviewMetrics,
} from '../../contracts/telemetry';
import { validTelemetryDetailEvent, type TelemetryDetail } from '../../contracts/telemetryDetails';
import { atomicJson, TelemetryQueue, TelemetryDetailQueue, telemetryQueueFile, telemetryDetailQueueFile } from './queue';

import { boundedJson } from '../boundedJson';
import {
  TelemetryProofs,
  isDeferredOwnerRef,
  storedTelemetryProofs,
  type TelemetryProofVault,
  type TelemetryIdentityProvider,
} from './identity';
import { receiptIds, retryAfter, telemetryRoute, telemetryDetailRoute, validCapabilities } from './protocol';
export { telemetryRoute } from './protocol';
type AnswerOutcome = 'success' | 'failure' | 'cancelled';
type AnyQueue = TelemetryQueue | TelemetryDetailQueue;
type AnswerMetric = ChatUsageObserver & {
  first(): void;
  finish(outcome: AnswerOutcome, result?: { usage?: TokenUsage | null; error?: AiErrorCategory; completedAnswer?: boolean }): void;
};
type AnswerOptions = { modelId: string; effort?: ReasoningEffort; automaticTranscriptId?: string | null; speech?: SpeechRecognitionSource };
type Interview = {
  metrics: InterviewMetrics;
  identity: TelemetryIdentity;
  running: boolean;
  at: number;
  saved?: boolean;
  lastStage?: TelemetryStage;
  seen: Map<string, { at: number; speech?: SpeechRecognitionSource; speechEndToFinalMs?: number } | null>;
};
export class Telemetry {
  private queue: TelemetryQueue;
  private detailQueue: TelemetryDetailQueue;
  private queues: Record<TelemetrySchema, AnyQueue>;
  private installation = { installationId: randomUUID() as string, firstSeenAt: 0, sequence: 0 };
  private identity: TelemetryIdentity = { accountMode: 'signed_out' };
  private readonly runId = randomUUID();
  private ready: Promise<void>;
  private enabled: boolean;
  private entered = new Set<string>();
  private features = new Map<string, number>();
  private appReady = false;
  private interview?: Interview;
  private suspended = false;
  private timer?: ReturnType<typeof setInterval>;
  private saving?: ReturnType<typeof setTimeout>;
  private uploads = new Map<TelemetrySchema, Promise<void>>();
  private controllers = new Set<AbortController>();
  private proofs?: TelemetryProofs;
  private pendingRecords = { 2: new Set<Promise<void>>(), 3: new Set<Promise<void>>() };
  private stopping = false;
  private capabilities = false;
  private detailNegotiated = false;
  private negotiation?: Promise<void>;
  private transmissionSaves = new Set<Promise<void>>();
  private negotiationController?: AbortController;
  private negotiateAt = 0;
  private pendingAnswers = new Map<AnswerMetric, string | undefined>();
  // An in-flight download or retiring recognizer can still observe its original
  // owner's result after logout. Its recorder keeps that owner's ticket usable.
  private capturedOwners = new Map<string, WeakRef<TelemetryIdentity>>();
  private closed = false;
  constructor(
    private options: {
      root: string;
      version: string;
      platform: 'macos' | 'windows';
      origin?: string;
      enabled?: boolean;
      fetcher?: typeof fetch;
      proofVault?: TelemetryProofVault;
      blockedErasureOwner?(userId: string): boolean;
      identityProvider?: TelemetryIdentityProvider;
      storageReady?: Promise<void>;
      now?: () => number;
      monotonic?: () => number;
    },
  ) {
    this.enabled = options.enabled !== false;
    this.queue = new TelemetryQueue(path.join(options.root, telemetryQueueFile));
    this.detailQueue = new TelemetryDetailQueue(path.join(options.root, telemetryDetailQueueFile));
    this.queues = { 2: this.queue, 3: this.detailQueue };
    this.ready = (options.storageReady ? options.storageReady.then(() => this.initialize()) : this.initialize()).catch(() => {
      this.enabled = false;
    });
  }
  private now() {
    return Math.max(0, Math.floor((this.options.now ?? Date.now)()));
  }
  /** Main-only maintenance gate, using the same installation binding as normal reads. */
  async validateStoredProofs(value: unknown) {
    await this.ready;
    if (!this.proofs) throw Error('Proof storage unavailable');
    storedTelemetryProofs(value, this.options.origin ?? '', this.installation.installationId);
  }
  private mono() {
    return (this.options.monotonic ?? (() => performance.now()))();
  }
  private async initialize() {
    if (!this.enabled) return;
    const file = path.join(this.options.root, 'telemetry-installation.json');
    this.installation.firstSeenAt = this.now();
    try {
      if ((await stat(file)).size > 1024) throw Error('Invalid installation');
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (
        !telemetryUuid(saved.installationId) ||
        !telemetryTimestamp(saved.firstSeenAt) ||
        (saved.sequence !== undefined &&
          (!Number.isSafeInteger(saved.sequence) || saved.sequence < 0))
      )
        throw Error('Invalid installation');
      this.installation = {
        installationId: saved.installationId,
        firstSeenAt: saved.firstSeenAt,
        sequence: saved.sequence ?? 0,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await atomicJson(file, this.installation);
    }
    await Promise.all(Object.values(this.queues).map(q => q.load(this.now(), this.installation.installationId)));
    if (this.queue.available) this.installation.sequence = Math.max(this.installation.sequence, this.queue.sequence);
    this.proofs = new TelemetryProofs({
      installationId: this.installation.installationId,
      origin: this.options.origin ?? '',
      vault: this.options.proofVault,
      now: () => this.now(),
      provider: this.options.identityProvider
        ? async (installationId, userId, signal) => {
            await this.negotiate();
            if (signal.aborted) throw Error('Closed');
            return this.options.identityProvider!(installationId, userId, signal);
          }
        : undefined,
    });
    void this.proofs.load();
    // A checkpoint never includes time while the application was not running.
    const previous = this.queue.active;
    if (previous?.data.type === 'interview_progress') {
      if (
        previous.data.sequence < Number.MAX_SAFE_INTEGER &&
        (previous.accountMode !== 'account' ||
          !this.proofs.readable || this.proofs.proof(previous.identityRef!, previous.occurredAt))
      )
        this.queue.add({
          ...previous,
          id: randomUUID(),
          data: {
            ...previous.data,
            type: 'interview_ended',
            sequence: previous.data.sequence + 1,
            outcome: previous.data.startedAt === null ? 'failed' : 'interrupted',
            stage: 'process',
          },
        }, this.now());
      else {
        this.queue.drop();
        this.queue.lastFailure = 'checkpoint_unverifiable';
      }
      this.queue.active = undefined;
      await this.queue.save().catch(() => { this.queue.available = false; });
    }
    this.timer = setInterval(() => {
      if (this.interview) this.checkpoint();
      void this.flush();
    }, 30000);
    this.timer.unref();
  }
  setIdentity(identity: TelemetryIdentity, fresh = false) {
    this.identity =
      identity.accountMode === 'account' && telemetryUuid(identity.userId)
        ? { accountMode: 'account', userId: identity.userId }
        : { accountMode: identity.accountMode === 'local' ? 'local' : 'signed_out' };
    const userId = this.identity.userId;
    if (userId && this.enabled && !this.closed && !this.stopping)
      void this.ready.then(() => this.proofs?.warm(userId, fresh)).catch(() => {});
  }
  captureDetail(scope: 'operation' | 'interview' = 'operation') {
    if (!this.enabled || this.closed || this.stopping || !this.detailQueue.available) return;
    const interview = scope === 'interview' ? this.interview : undefined;
    let identity = interview?.identity ?? this.identity;
    if (identity.userId) {
      const live = this.capturedOwners.get(identity.userId)?.deref();
      if (live) identity = live;
      else this.capturedOwners.set(identity.userId, new WeakRef(identity));
    }
    return {
      interviewId: interview?.metrics.interviewId,
      record: (data: TelemetryDetail) => this.recordDetail(data, identity),
    };
  }
  recordDetail(data: TelemetryDetail, identity = this.identity) {
    this.enqueue(data, identity, undefined, 3);
  }
  private record(data: TelemetryData, identity = this.identity, checkpoint?: Interview) {
    this.enqueue(data, identity, checkpoint, 2);
  }
  private enqueue(data: TelemetryData | TelemetryDetail, identity: TelemetryIdentity, checkpoint: Interview | undefined, version: TelemetrySchema) {
    if (!this.enabled || this.closed || this.stopping) return;
    const queue = this.queues[version];
    if (!queue.available) return;
    const pending = this.pendingRecords[version];
    if (pending.size >= 2000) {
      queue.drop();
      return;
    }
    const subject = { ...identity };
    const occurredAt = this.now();
    const work = this.ready
      .then(async () => {
        if (!this.enabled || this.closed || !queue.available) return;
        const identityRef =
          subject.accountMode === 'account'
            ? await this.proofs?.reference(subject.userId!, occurredAt, this.identity.userId)
            : undefined;
        if (subject.accountMode === 'account' && !identityRef) {
          queue.lastFailure = 'identity_unverifiable';
          queue.drop();
          this.persistSoon();
          return;
        }
        const event = {
          schemaVersion: version,
          id: randomUUID(),
          installationId: this.installation.installationId,
          firstSeenAt: this.installation.firstSeenAt,
          runId: this.runId,
          occurredAt,
          version: this.options.version,
          platform: this.options.platform,
          accountMode: subject.accountMode,
          ...(identityRef ? { identityRef } : {}),
          data,
        };
        if (version === 3 && validTelemetryDetailEvent(event)) {
          this.detailQueue.add(event);
        } else if (version === 2 && validTelemetryEvent(event)) {
          this.queue.add(event);
          if (
            checkpoint &&
            this.interview === checkpoint &&
            event.data.type === 'interview_progress' &&
            (this.queue.active?.data.type !== 'interview_progress' ||
              this.queue.active.data.sequence < event.data.sequence)
          )
            this.queue.active = event;
        } else {
          queue.drop();
          queue.lastFailure = 'invalid_local_event';
        }
        this.persistSoon();
      })
      .catch(() => {
        queue.drop();
        queue.lastFailure = 'storage_unavailable';
      })
      .finally(() => pending.delete(work));
    pending.add(work);
  }
  private persistSoon() {
    if (this.saving) return;
    this.saving = setTimeout(() => {
      this.saving = undefined;
      void this.saveQueues().catch(() => {});
    }, 250);
    this.saving.unref();
  }
  private async saveQueues() {
    await Promise.all(Object.values(this.queues).filter(q => q.version === 2 || q.events.length || q.healthPending || q.sequence || q.dropped).map(q => q.save()));
  }
  usable() {
    if (this.appReady) return;
    this.appReady = true;
    this.record({ type: 'app_ready' });
    void this.ready.then(() => this.flush()).catch(() => {});
  }
  entry(method: 'login' | 'register' | 'restore' | 'local', userCreatedAt?: number) {
    const key = `${method}:${this.identity.userId ?? this.identity.accountMode}`;
    if (this.entered.has(key)) return;
    this.entered.add(key);
    this.record({
      type: 'account_entry',
      method,
      ...(Number.isSafeInteger(userCreatedAt) && userCreatedAt! >= 0 ? { userCreatedAt } : {}),
    });
  }
  activity(feature: TelemetryFeature) {
    const key = `${this.identity.userId ?? this.identity.accountMode}:${feature}`;
    const now = this.now();
    const last = this.features.get(key);
    // Preserve minute boundaries, including midnight in the backend's reporting timezone.
    if (
      last !== undefined &&
      now >= last &&
      now - last < 30000 &&
      Math.floor(last / 60000) === Math.floor(now / 60000)
    )
      return;
    if (this.features.size >= 100) this.features.clear();
    this.features.set(key, now);
    this.record({ type: 'feature', feature });
  }
  beginInterview() {
    if (this.interview) return;
    const metrics: InterviewMetrics = {
      interviewId: randomUUID(),
      startedAt: null,
      activeMs: 0,
      transcriptCount: 0,
      manualQuestionCount: 0,
      answerCount: 0,
      effective: false,
      sequence: 0,
    };
    this.interview = {
      metrics,
      identity: { ...this.identity },
      running: false,
      at: this.mono(),
      seen: new Map(),
    };
    this.activity('interview');
    this.record({ type: 'interview_attempt', interviewId: metrics.interviewId });
    this.checkpoint();
  }
  private accrue() {
    const i = this.interview;
    if (!i) return;
    const at = this.mono();
    if (i.running && !this.suspended) i.metrics.activeMs += Math.max(0, Math.floor(at - i.at));
    i.at = at;
    i.metrics.effective =
      i.metrics.activeMs >= 120000 &&
      (i.metrics.transcriptCount >= 3 ||
        i.metrics.manualQuestionCount >= 1 ||
        i.metrics.answerCount >= 1);
  }
  speechState(state: string) {
    const i = this.interview;
    if (!i) return;
    if (state === 'error') i.lastStage = 'audio';
    if (state === 'running') i.lastStage = undefined;
    if (
      i.running === (state === 'running') &&
      (state !== 'running' || i.metrics.startedAt !== null)
    )
      return;
    this.accrue();
    i.running = state === 'running';
    if (i.running && i.metrics.startedAt === null) {
      i.metrics.startedAt = this.now();
      this.record(
        {
          type: 'interview_started',
          interviewId: i.metrics.interviewId,
          startedAt: i.metrics.startedAt,
        },
        i.identity,
      );
    }
    this.checkpoint();
  }
  audioFailed() {
    this.speechState('error');
    if (this.interview?.metrics.startedAt === null) this.finishInterview(false, 'audio');
  }
  suspend(suspended: boolean) {
    this.accrue();
    this.suspended = suspended;
    this.checkpoint();
  }
  transcript(id: string, speech?: SpeechRecognitionSource, speechEndToFinalMs?: number) {
    const i = this.interview;
    if (!i || i.metrics.startedAt === null || i.seen.has(id) || i.seen.size >= 5000) return;
    i.seen.set(id, { at: this.mono(), speech, speechEndToFinalMs });
    i.metrics.transcriptCount++;
  }
  manualQuestion() {
    if (this.interview?.metrics.startedAt !== null && this.interview)
      this.interview.metrics.manualQuestionCount++;
  }
  saved(saved: boolean) {
    if (this.interview) this.interview.saved = saved;
  }
  private checkpoint() {
    this.accrue();
    const i = this.interview;
    if (!i || !this.enabled || this.closed) return;
    const data = {
      type: 'interview_progress' as const,
      ...i.metrics,
      sequence: ++i.metrics.sequence,
    };
    this.record(data, i.identity, i);
  }
  finishInterview(normal: boolean, stage?: TelemetryStage) {
    this.accrue();
    const i = this.interview;
    if (!i) return;
    const completed = normal && i.saved === true && i.metrics.startedAt !== null;
    const outcome = completed
      ? 'completed'
      : i.metrics.startedAt === null || i.saved === false || (normal && !i.saved)
        ? 'failed'
        : 'interrupted';
    this.record(
      {
        type: 'interview_ended',
        ...i.metrics,
        sequence: ++i.metrics.sequence,
        outcome,
        ...(!completed
          ? {
              stage:
                i.saved === false
                  ? 'storage'
                  : (i.lastStage ??
                    stage ??
                    (i.metrics.startedAt === null ? 'audio' : normal ? 'storage' : 'process')),
            }
          : {}),
      },
      i.identity,
    );
    this.interview = undefined;
    void this.ready
      .then(() => {
        this.queue.active = undefined;
        this.persistSoon();
      })
      .catch(() => {});
  }
  answer(context: 'chat' | 'interview', options?: AnswerOptions): AnswerMetric {
    if (!this.enabled || this.closed) return { dispatched() {}, tokens() {}, first() {}, finish() {} };
    const started = this.mono();
    const i = context === 'interview' ? this.interview : undefined;
    const identity = { ...(i?.identity ?? this.identity) };
    const transcript = options?.automaticTranscriptId ? i?.seen.get(options.automaticTranscriptId) : undefined;
    if (transcript && options?.automaticTranscriptId) i?.seen.set(options.automaticTranscriptId, null);
    let route: ReturnType<typeof aiUsageRoute> | undefined;
    let copilotCalls: CopilotCallUsage | undefined;
    const seenUsage = new Set<string>();
    let reported: TokenUsage | undefined;
    let usageOverflow = false;
    let firstAnswerMs: number | undefined;
    let speechFinalToFirstAnswerMs: number | undefined;
    let finished = false;
    const metric: AnswerMetric = {
      dispatched(provider) {
        if (!finished && options && isAiUsageProvider(provider)) route = aiUsageRoute(provider, options.modelId);
        if (route?.provider === 'copilot' && !finished) copilotCalls ??= new CopilotCallUsage();
      },
      copilotCall(id, actual, usage, failed) {
        if (!finished && route?.provider === 'copilot') copilotCalls?.observe(id, actual, usage, failed);
      },
      tokens(id, usage) {
        if (finished || !route || usageOverflow || !usageTokenCounts(usage)) return;
        if (id) {
          const key = createHash('sha256').update(id).digest('hex');
          if (seenUsage.has(key)) return;
          if (seenUsage.size >= 1024) { usageOverflow = true; return; }
          seenUsage.add(key);
        }
        reported = {
          inputTokens: (reported?.inputTokens ?? 0) + usage.inputTokens,
          outputTokens: (reported?.outputTokens ?? 0) + usage.outputTokens,
          totalTokens: (reported?.totalTokens ?? 0) + usage.totalTokens,
        };
      },
      first: () => {
        if (finished || firstAnswerMs !== undefined) return;
        const now = this.mono();
        firstAnswerMs = Math.max(0, Math.floor(now - started));
        if (transcript) speechFinalToFirstAnswerMs = Math.max(0, Math.floor(now - transcript.at));
      },
      finish: (outcome, result) => {
        if (finished) return;
        finished = true;
        this.pendingAnswers.delete(metric);
        if (i && this.interview === i && outcome === 'success') i.metrics.answerCount++;
        const requestId = randomUUID();
        const timing = {
          elapsedMs: Math.max(0, Math.floor(this.mono() - started)),
          ...(firstAnswerMs === undefined ? {} : { firstAnswerMs }),
        };
        this.record(
          {
            type: 'ai_request',
            requestId,
            context,
            outcome,
            ...(i ? { interviewId: i.metrics.interviewId } : {}),
            ...timing,
          },
          identity,
        );
        // Background titles and intent lookups do not receive the user request's observer.
        if (route && options) {
          const automatic = options.automaticTranscriptId !== undefined;
          const speech = automatic ? transcript?.speech : options.speech;
          // v2 treats any application warning as a failure, even after a complete provider answer.
          const modelOutcome = result?.completedAnswer && outcome === 'failure' ? 'success' : outcome;
          const detail: AiRequestDetail = {
            type: 'ai_service_usage', requestId, context, ...route, ...timing,
            ...(i ? { interviewId: i.metrics.interviewId } : {}),
            trigger: transcript ? 'speech_auto' : automatic ? 'unknown' : 'manual',
            effort: options.effort ?? 'auto', outcome: modelOutcome,
            ...(modelOutcome === 'failure' ? { errorCategory: result?.error ?? 'other' } : {}),
            ...(!usageOverflow ? usageTokenCounts(reported ?? result?.usage) : undefined),
            ...(speech ? { speech } : {}),
            ...(speechFinalToFirstAnswerMs === undefined ? {} : { speechFinalToFirstAnswerMs }),
            ...(speechFinalToFirstAnswerMs === undefined || transcript?.speechEndToFinalMs === undefined ? {} :
              { speechEndToFirstAnswerMs: transcript.speechEndToFinalMs + speechFinalToFirstAnswerMs }),
          };
          this.recordDetail(detail, identity);
          if (route.provider === 'copilot' && copilotCalls)
            this.recordDetail(copilotCalls.detail(requestId), identity);
        }
      },
    };
    this.pendingAnswers.set(metric, identity.userId);
    return metric;
  }
  async flush() {
    await this.ready;
    if (!this.enabled || this.closed || this.stopping || !this.options.origin) return;
    await Promise.all(Object.values(this.queues).map(async queue => {
      if (!queue.available || this.now() < queue.nextAttemptAt) return;
      if (this.proofs?.readable || !queue.events.some(event => event.accountMode !== 'account'))
        await Promise.all(this.pendingRecords[queue.version]);
      if (!this.proofs?.readable && queue.events.some(event => event.accountMode === 'account')) {
        const loading = this.proofs?.load();
        // Wait before claiming the upload slot. A later flush can still send new
        // anonymous records from this same spool while the system vault is busy.
        if (queue.events.every(event => event.accountMode === 'account')) await loading;
      }
      if (this.closed || this.stopping || !queue.available || this.now() < queue.nextAttemptAt) return;
      const uploading = this.uploads.get(queue.version);
      if (uploading) return uploading;
      const job = this.send(queue).catch(() => {}).finally(() => this.uploads.delete(queue.version));
      this.uploads.set(queue.version, job);
      await job;
    }));
  }
  private async capabilityRetryAt(version: TelemetrySchema, signal: AbortSignal) {
    const response = await (this.options.fetcher ?? fetch)(
      this.options.origin + `/v${version}/telemetry/capabilities`,
      { method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal },
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      // Older servers return 401 for unrecognized anonymous routes.
      const unavailable = [404, 405, 501].includes(response.status) || (version === 3 && response.status === 401);
      const delay = unavailable
        ? 86400000
        : Math.max(60000, retryAfter(response, this.now()));
      return this.now() + delay;
    }
    return validCapabilities(await boundedJson(response, undefined, signal), version) ? 0 : this.now() + 86400000;
  }
  private async negotiate() {
    if (this.capabilities) return;
    if (this.closed || this.now() < this.negotiateAt) throw Error('Protocol unavailable');
    if (this.negotiation) return this.negotiation;
    const controller = new AbortController();
    this.negotiationController = controller;
    const timeout = setTimeout(() => controller.abort(), 8000);
    timeout.unref();
    this.negotiation = (async () => {
      this.negotiateAt = await this.capabilityRetryAt(2, controller.signal);
      if (this.negotiateAt) throw Error('Protocol unavailable');
      if (controller.signal.aborted || this.closed) throw Error('Closed');
      this.capabilities = true;
    })().finally(() => {
      clearTimeout(timeout);
      this.negotiation = undefined;
      if (this.negotiationController === controller) this.negotiationController = undefined;
    });
    return this.negotiation;
  }
  private async send(queue: AnyQueue) {
    queue.prune(this.now());
    const selected = [];
    const unusable = new Set<string>();
    const currentUser = this.identity.userId;
    const currentDeferred = currentUser && this.proofs?.deferredRef(currentUser);
    let warmCurrent = false;
    let bytes = 2048; // Bound the full envelope, including a maximum-size health snapshot.
    for (const event of queue.events) {
      const { identityRef, ...publicEvent } = event;
      const owner = identityRef && this.proofs?.owner(identityRef);
      if (owner && this.options.blockedErasureOwner?.(owner)) continue;
      const proof = identityRef && this.proofs?.proof(identityRef, event.occurredAt);
      if (event.accountMode === 'account' && !proof) {
        if (identityRef && isDeferredOwnerRef(identityRef)) {
          if (this.proofs?.readable) {
            if (!this.proofs.canResolveDeferred(identityRef, event.occurredAt)) unusable.add(event.id);
            else if (identityRef === currentDeferred) warmCurrent = true;
          }
        } else if (this.proofs?.readable) unusable.add(event.id);
        continue;
      }
      const item = { ...publicEvent, ...(proof ? { identityProof: proof } : {}) };
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (selected.length >= 50 || bytes + size > 131072) break;
      bytes += size;
      selected.push({ owner, item });
    }
    if (warmCurrent && currentUser) void this.proofs?.warm(currentUser).catch(() => {});
    if (unusable.size) {
      queue.removeIds(unusable);
      queue.drop(unusable.size);
      queue.lastFailure = 'identity_unverifiable';
    }
    if (!selected.length && !queue.healthPending) return;
    const controller = new AbortController();
    this.controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), 8000);
    timeout.unref();
    let retryMs = 60000;
    try {
      if (queue.version === 2) {
        await this.negotiate();
      } else if (!this.detailNegotiated) {
        const retryAt = await this.capabilityRetryAt(queue.version, controller.signal);
        if (retryAt) {
          retryMs = retryAt - this.now();
          throw Error('Details unavailable');
        }
        this.detailNegotiated = true;
      }
      if (this.closed || this.stopping || controller.signal.aborted) return;
      if (
        (queue.version === 2 ? this.installation.sequence : queue.sequence) >= Number.MAX_SAFE_INTEGER ||
        queue.attempts >= Number.MAX_SAFE_INTEGER
      ) {
        queue.available = false;
        queue.lastFailure = 'counter_exhausted';
        return;
      }
      queue.sequence = queue.version === 2 ? ++this.installation.sequence : queue.sequence + 1;
      queue.attempts++;
      queue.healthPending = true;
      const saving = (async () => {
        if (queue.version === 2) await atomicJson(
          path.join(this.options.root, 'telemetry-installation.json'),
          this.installation,
        );
        await queue.save(); // Both identities and health sequence are durable before transmission.
      })();
      this.transmissionSaves.add(saving);
      try { await saving; } finally { this.transmissionSaves.delete(saving); }
      if (this.closed || this.stopping || controller.signal.aborted) return;
      const droppedAtSend = queue.dropped;
      const pendingAtSend = queue.events.length;
      // A delete intent may have become durable while negotiating or saving this batch.
      const events = selected.filter(({ owner }) => !owner || !this.options.blockedErasureOwner?.(owner))
        .map(({ item }) => item);
      const body = JSON.stringify({
        schemaVersion: queue.version,
        installationId: this.installation.installationId,
        runId: this.runId,
        sentAt: this.now(),
        events,
        health: {
          counterId: queue.counterId,
          sequence: queue.sequence,
          attempts: queue.attempts,
          failures: queue.failures,
          pendingEvents: pendingAtSend,
          oldestPendingAt: queue.events.length
            ? Math.min(...queue.events.map((e) => e.occurredAt))
            : null,
          droppedEvents: droppedAtSend,
        },
      });
      if (Buffer.byteLength(body) > 131072) throw Error('Body limit');
      const route = queue.version === 2 ? telemetryRoute : telemetryDetailRoute;
      const response = await (this.options.fetcher ?? fetch)(this.options.origin + route, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body,
      });
      retryMs = Math.max(retryMs, retryAfter(response, this.now()));
      if ([400, 404, 405, 413, 415, 422, 501].includes(response.status)) retryMs = 86400000;
      if (!response.ok) {
        if (queue.version === 3 && [404, 405, 501].includes(response.status)) this.detailNegotiated = false;
        queue.lastFailure = 'http_' + response.status;
        void response.body?.cancel().catch(() => {});
        throw Error('Unavailable');
      }
      const { accepted, rejected } = receiptIds(await boundedJson(response, undefined, controller.signal), events, queue.version);
      if (this.closed || this.stopping) return;
      const present = new Set(queue.events.map((e) => e.id));
      queue.removeIds(new Set([...accepted, ...rejected]));
      queue.drop([...rejected].filter((id) => present.has(id)).length);
      queue.healthPending = events.length > 0 || queue.dropped !== droppedAtSend || queue.events.length !== pendingAtSend;
      queue.lastFailure = rejected.size ? 'event_rejected' : undefined;
      queue.retryFailures = 0;
      queue.nextAttemptAt = this.now() + 30000;
      const references = new Set(
        Object.values(this.queues).flatMap(q => q.events.flatMap(e => e.identityRef ? [e.identityRef] : [])),
      );
      if (this.queue.active?.identityRef) references.add(this.queue.active.identityRef);
      const users = new Set([...this.pendingAnswers.values()].filter((id): id is string => !!id));
      for (const [userId, owner] of this.capturedOwners) {
        if (owner.deref()) users.add(userId);
        else this.capturedOwners.delete(userId);
      }
      if (this.identity.userId) users.add(this.identity.userId);
      if (this.interview?.identity.userId) users.add(this.interview.identity.userId);
      if (Object.values(this.queues).every(q => q.available) && Object.values(this.pendingRecords).every(records => !records.size))
        await this.proofs?.prune(references, users);
    } catch {
      if (!this.closed && !this.stopping) {
        queue.failures = Math.min(queue.attempts, queue.failures + 1);
        const failures = (queue.retryFailures = Math.min(queue.retryFailures + 1, 6));
        const backoff = Math.min(3600000, 60000 * 2 ** failures) * (0.8 + Math.random() * 0.4);
        queue.nextAttemptAt = Math.max(
          queue.version === 2 ? this.negotiateAt : 0,
          this.now() + Math.max(retryMs, Math.floor(backoff)),
        );
        queue.lastFailure ??= 'transport_unavailable';
      }
    } finally {
      clearTimeout(timeout);
      this.controllers.delete(controller);
      if (!this.closed) await queue.save().catch(() => {});
    }
  }
  /** Flush disk only; shutdown never waits for the network. */
  async settle() {
    await this.ready;
    if (!this.enabled || this.closed) return;
    await Promise.all(Object.values(this.pendingRecords).flatMap(records => [...records]));
    clearTimeout(this.saving);
    this.saving = undefined;
    await this.saveQueues();
  }
  async close() {
    if (this.closed) return;
    for (const metric of this.pendingAnswers.keys()) metric.finish('cancelled');
    this.finishInterview(false);
    this.stopping = true;
    this.negotiationController?.abort();
    for (const controller of this.controllers) controller.abort();
    await this.ready;
    await this.proofs?.close();
    await Promise.all(Object.values(this.pendingRecords).flatMap(records => [...records]));
    await Promise.allSettled(this.transmissionSaves);
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.saving);
    this.saving = undefined;
    for (const controller of this.controllers) controller.abort();
    if (this.enabled) await this.saveQueues().catch(() => {});
  }
}
