import { randomUUID } from 'node:crypto';
import { speechSegmentationSilenceMs } from '../../contracts/speechSettings';
import { isSpeechApiProvider } from '../../contracts/speechApi';
import type {
  SpeechEvent,
  SpeechOptions,
  SpeechSegment,
  SpeechServerAccess,
  SpeechServiceCall,
  SpeechStatus,
  SpeechTransferSample,
} from '../../contracts/speech';
import {
  speechFailureKinds,
  speechFinalLatencyLimits,
  speechRecognitionSource,
  type SpeechRecognitionDetail,
  type SpeechRecognitionRun,
  type SpeechMeasurementExtension,
} from '../../contracts/telemetrySpeech';

type Owner = {
  interviewId?: string;
  record(data: SpeechRecognitionDetail | SpeechMeasurementExtension): void;
};
type Slice = { audioMs: number; requests: number; sequence: number; dirty: boolean };
const checkpointMs = 15000;
// Speech uploads have a 30s deadline and a 35s stop budget. Hold retired owners for delayed worker IPC.
const retiredOwnerMs = 120000;
type Run = {
  data: SpeechRecognitionRun;
  began: number;
  record: Owner['record'];
  sequence: number;
  lastCheckpoint: number;
  wallOffset: number;
  trustedFrom: number;
  retiredAt?: number;
  slices: Map<number, Slice>;
  lastTransfer: Map<string, number>;
  ended: boolean;
  failed: boolean;
  requests: number;
  sentAudioMs: number;
  seenUsage: Set<string>;
  seenFinal: Set<string>;
};

/** One owner for each attempted recognizer. A staged recognizer cannot claim the current one's work. */
export class SpeechMeasurements {
  private runs = new Map<string, Run>();
  private active?: Run;
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private now = Date.now,
    private mono = () => performance.now(),
  ) {}
  async call(
    call: SpeechServiceCall,
    capture: (() => Owner | undefined) | undefined,
    signal: AbortSignal | undefined,
    dispatch: (measurementId?: string) => Promise<SpeechStatus>,
  ) {
    if (!capture) return dispatch();
    if (call.op === 'stop' || call.op === 'pause') {
      const previous = this.currentId();
      try {
        const status = await dispatch();
        this.finish(
          previous,
          status.state === 'error' || status.transcriptTailIncomplete ? 'error' : call.op,
          status.failureSource,
        );
        return status;
      } catch (error) {
        this.finish(previous, 'error');
        throw error;
      }
    }
    if (call.op !== 'start' && call.op !== 'switch-recognizer') return dispatch();
    const id = this.begin(
      capture(),
      call.options,
      call.op === 'switch-recognizer' ? 'switch' : call.reconnect ? 'reconnect' : 'start',
    );
    try {
      const status = await dispatch(id);
      if (id && this.currentId() !== id) {
        if (status.state === 'running' && !status.switchCancelled)
          this.runs.delete(id); // Already using this recognizer.
        else this.finish(id, status.state === 'error' ? 'error' : 'cancel', status.failureSource);
      }
      return status;
    } catch (error) {
      this.finish(id, signal?.aborted ? 'cancel' : 'error');
      throw error;
    }
  }
  begin(
    owner: Owner | undefined,
    options: SpeechOptions,
    trigger: SpeechRecognitionRun['trigger'],
  ) {
    if (!owner?.interviewId) return undefined;
    this.pruneRetired();
    const segmentId = randomUUID();
    const began = this.mono(),
      startedAt = this.now();
    const run: Run = {
      began,
      record: owner.record,
      sequence: 0,
      lastCheckpoint: -Infinity,
      wallOffset: startedAt - began,
      trustedFrom: -Infinity,
      slices: new Map(),
      lastTransfer: new Map(),
      ended: false,
      failed: false,
      requests: 0,
      sentAudioMs: 0,
      seenUsage: new Set(),
      seenFinal: new Set(),
      data: {
        type: 'speech_recognition',
        interviewId: owner.interviewId,
        segmentId,
        startedAt,
        recognition: speechRecognitionSource(options),
        trigger,
        outcome: 'cancelled',
        endedBy: 'cancel',
        elapsedMs: 0,
        audioMs: 0,
        finalSegments: 0,
        failedSegments: 0,
        gaps: 0,
        automaticReconnects: 0,
        endToFinalBuckets: Array(speechFinalLatencyLimits.length + 1).fill(0),
        endToFinalUnknown: 0,
        failures: {},
      },
    };
    this.runs.set(segmentId, run);
    if (!this.timer) {
      this.timer = setInterval(() => {
        for (const r of this.runs.values()) if (!r.ended && r.sequence > 0) this.checkpoint(r, true);
        this.pruneRetired();
      }, checkpointMs);
      this.timer.unref();
    }
    return segmentId;
  }
  resolved(id: string | undefined, options: SpeechOptions, server?: SpeechServerAccess) {
    const run = id && this.runs.get(id);
    if (run && !run.ended) run.data.recognition = speechRecognitionSource(options, server);
  }
  currentSource() {
    return this.active?.data.recognition;
  }
  runningSource() {
    return this.active?.failed ? undefined : this.currentSource();
  }
  currentId() {
    return this.active?.data.segmentId;
  }
  private elapsed(run: Run) {
    return Math.max(0, Math.round(this.mono() - run.began));
  }
  private observeClock(run: Run, now = this.now()) {
    const offset = now - this.mono();
    if (Math.abs(offset - run.wallOffset) > 100) {
      run.trustedFrom = now;
      run.wallOffset = offset;
    }
  }
  private checkpoint(run: Run, force = false) {
    if (!force && this.mono() - run.lastCheckpoint < checkpointMs) return;
    run.lastCheckpoint = this.mono();
    const { type: _type, endedBy: _end, outcome: _outcome, ...counts } = run.data;
    run.record({
      ...counts,
      failures: { ...counts.failures },
      endToFinalBuckets: [...counts.endToFinalBuckets],
      type: 'speech_recognition_checkpoint',
      sequence: ++run.sequence,
      elapsedMs: this.elapsed(run),
      phase: run.failed ? 'error' : run.data.startupMs === undefined ? 'starting' : 'running',
    });
    for (const [minute, slice] of run.slices) this.flushSlice(run, minute, slice);
  }
  meter(event: Extract<SpeechEvent, { type: 'recognition-meter' }>) {
    const run = this.runs.get(event.id);
    if (!run || run.ended) return;
    this.observeClock(run);
    if (Number.isFinite(event.audioMs))
      run.data.audioMs = Math.max(run.data.audioMs, Math.round(event.audioMs));
    if (event.phase === 'retry') run.data.automaticReconnects++;
    if (event.phase === 'error') {
      this.error(event.failureSource, run.data.segmentId);
      return;
    }
    if (event.phase !== 'running') {
      this.checkpoint(run);
      return;
    }
    const changed = this.active !== run || run.failed;
    if (this.active !== run) {
      if (this.active) this.finish(this.currentId(), 'switch');
      this.active = run;
      run.data.startupMs = this.elapsed(run);
    }
    run.failed = false;
    delete run.data.failureSource;
    this.checkpoint(run, changed);
  }
  final(
    segment: Pick<SpeechSegment, 'id' | 'silenceStartMs' | 'uncertainEndpointClock'> &
      Partial<Pick<SpeechSegment, 'endMs' | 'reason'>>,
  ) {
    const run = this.active;
    if (!run || run.seenFinal.has(segment.id)) return;
    this.remember(run.seenFinal, segment.id);
    run.data.finalSegments++;
    run.data.firstFinalMs ??= this.elapsed(run);
    // Only a VAD/native-confirmed speech endpoint is eligible. Drop clock steps,
    // future timestamps and cuts with no measured pause instead of inventing a latency.
    // The remote engine intentionally omits an older sentence's silence gate after
    // the next speech-start, but its VAD cut is still known for measurement.
    const remoteCut =
      run.data.recognition.source !== 'local' &&
      segment.reason === 'silence' &&
      segment.endMs !== undefined
        ? segment.endMs - speechSegmentationSilenceMs
        : undefined;
    const now = this.now();
    const endpoint = segment.silenceStartMs ?? remoteCut ?? NaN;
    this.observeClock(run, now);
    const delay = now - endpoint;
    if (
      segment.uncertainEndpointClock ||
      endpoint < run.trustedFrom ||
      !Number.isFinite(delay) ||
      delay < 0 ||
      delay > 600000
    ) {
      run.data.endToFinalUnknown++;
      return;
    }
    const ms = Math.round(delay);
    const index = speechFinalLatencyLimits.findIndex((limit) => ms <= limit);
    run.data.endToFinalBuckets[index < 0 ? speechFinalLatencyLimits.length : index]++;
    return ms;
  }
  private remember(seen: Set<string>, id: string) {
    if (seen.size >= 1024) seen.delete(seen.values().next().value!);
    seen.add(id);
  }
  gap(event: Extract<SpeechEvent, { type: 'gap' }>) {
    const run = this.active;
    if (!run) return;
    run.data.gaps++;
    if (!event.segmentId) return;
    run.data.failedSegments++;
    const reason = speechFailureKinds.find((kind) => kind === event.failure) ?? 'provider';
    run.data.failures[reason] = (run.data.failures[reason] ?? 0) + 1;
  }
  error(source: SpeechStatus['failureSource'], id = this.currentId()) {
    const run = id && this.runs.get(id);
    if (!run || run.ended) return;
    const changed = !run.failed || (source !== undefined && run.data.failureSource !== source);
    run.failed = true;
    run.data.failureSource = source ?? run.data.failureSource ?? 'service';
    if (changed) this.checkpoint(run, true);
  }
  transfer(id: string, sample: SpeechTransferSample) {
    const run = this.runs.get(id);
    if (
      !run ||
      !isSpeechApiProvider(run.data.recognition.source) ||
      !Number.isSafeInteger(sample.minuteAt) ||
      sample.minuteAt < 0 ||
      sample.minuteAt % 60000 !== 0 ||
      !Number.isSafeInteger(sample.sequence) ||
      sample.sequence <= (run.lastTransfer.get(sample.id) ?? 0) ||
      !Number.isFinite(sample.audioMs) ||
      sample.audioMs < 0 ||
      sample.audioMs > 60000 ||
      (sample.requests !== 0 && sample.requests !== 1)
    )
      return;
    run.lastTransfer.set(sample.id, sample.sequence);
    // Per-socket messages are ordered; bounded history suffices for late settlements and duplicate delivery.
    if (run.lastTransfer.size > 1024)
      run.lastTransfer.delete(run.lastTransfer.keys().next().value!);
    let slice = run.slices.get(sample.minuteAt);
    const newMinute = !slice;
    if (!slice) {
      // Retain recent minute totals for out-of-order messages from the two independent audio sources.
      if (run.slices.size >= 10080) {
        const oldest = Math.min(...run.slices.keys());
        if (sample.minuteAt <= oldest) return;
        this.flushSlice(run, oldest, run.slices.get(oldest)!);
        run.slices.delete(oldest);
      }
      slice = { audioMs: 0, requests: 0, sequence: 0, dirty: false };
      run.slices.set(sample.minuteAt, slice);
    }
    slice.audioMs += sample.audioMs;
    slice.requests += sample.requests;
    slice.dirty = true;
    if (newMinute || run.ended) this.flushSlice(run, sample.minuteAt, slice);
  }
  private flushSlice(run: Run, minuteAt: number, slice: Slice) {
    if (!slice.dirty || (!slice.requests && !Math.round(slice.audioMs))) return;
    slice.dirty = false;
    const { interviewId, segmentId, recognition } = run.data;
    run.record({
      type: 'speech_api_transfer_slice',
      interviewId,
      segmentId,
      recognition,
      minuteAt,
      sequence: ++slice.sequence,
      requests: slice.requests,
      sentAudioMs: Math.round(slice.audioMs),
    });
  }
  usage(report: Extract<SpeechEvent, { type: 'usage' }>['usage']) {
    const run = report.measurementId && this.runs.get(report.measurementId);
    const region = report.provider === 'aliyun' ? (report.region ?? 'beijing') : report.region;
    if (
      !run ||
      run.data.recognition.source !== report.provider ||
      run.data.recognition.region !== region ||
      !Number.isFinite(report.audioMs) ||
      report.audioMs < 0 ||
      report.audioMs > 60000 ||
      run.seenUsage.has(report.id)
    )
      return;
    this.remember(run.seenUsage, report.id);
    run.requests++;
    run.sentAudioMs += report.audioMs;
    if (run.ended) this.flushUsage(run);
  }
  private flushUsage(run: Run) {
    if (!run.requests) return;
    const { interviewId, segmentId, recognition } = run.data;
    run.record({
      type: 'speech_api_transfer',
      interviewId,
      segmentId,
      recognition,
      requests: run.requests,
      sentAudioMs: Math.round(run.sentAudioMs),
    });
    run.requests = run.sentAudioMs = 0;
  }
  finish(
    id: string | undefined,
    reason: SpeechRecognitionRun['endedBy'],
    source?: SpeechStatus['failureSource'],
  ) {
    const run = id && this.runs.get(id);
    if (!run || run.ended) return;
    if (this.active === run) this.active = undefined;
    run.ended = true;
    const failed = run.failed || reason === 'error';
    run.data.outcome = failed
      ? 'failure'
      : run.data.startupMs !== undefined && reason !== 'release' && reason !== 'cancel'
        ? 'success'
        : 'cancelled';
    run.data.endedBy = reason;
    if (failed) run.data.failureSource = source ?? run.data.failureSource ?? 'service';
    else delete run.data.failureSource;
    run.data.elapsedMs = this.elapsed(run);
    run.retiredAt = this.mono();
    run.failed = failed;
    this.checkpoint(run, true);
    run.record(run.data);
    this.flushUsage(run);
    run.seenFinal.clear();
    if (!isSpeechApiProvider(run.data.recognition.source)) this.runs.delete(run.data.segmentId);
    this.pruneRetired();
  }
  private pruneRetired() {
    const cutoff = this.mono() - retiredOwnerMs;
    for (const [id, run] of this.runs)
      if (run.retiredAt !== undefined && run.retiredAt < cutoff) this.runs.delete(id);
    if (!this.runs.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  release() {
    for (const id of this.runs.keys()) this.finish(id, 'release');
  }
}
