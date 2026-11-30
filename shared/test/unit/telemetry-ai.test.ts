import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Telemetry } from '../../electron/backend/telemetry/service';
import { chatCompletionWarnings, completedWithNonFatalWarning } from '../../electron/backend/chat/errors';
import { telemetryDetailQueueFile, telemetryQueueFile } from '../../electron/backend/telemetry/queue';
import { CopilotCallUsage } from '../../electron/backend/telemetry/copilotCalls';
import { aiUsageRoute, aiErrorCategory, copilotCallLimit, copilotCallRoute, isAiRequestDetail, isCopilotCallUsageDetail, type AiRequestDetail } from '../../electron/contracts/telemetryAi';

it('joins only dispatched user requests to v2, measures their own automatic final and strips private values', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'voxcue-ai-usage-'));
  let now = 0;
  const service = new Telemetry({ root, version: '1.5.0', platform: 'macos', monotonic: () => now });
  try {
    await service.settle();
    service.beginInterview();
    service.speechState('running');
    const final = randomUUID();
    const recognition = { source: 'local', model: 'qwen', device: 'metal' } as const;
    service.transcript(final, recognition, 240);
    now += 150;
    service.transcript(randomUUID(), { source: 'self_hosted', protocol: 'funasr' }, 300);
    service.transcript(final, undefined, 5000); // Duplicate final must not reset the captured timing.
    now += 200;
    const auto = service.answer('interview', { modelId: 'gpt-6.2-astra', effort: 'high', automaticTranscriptId: final });
    auto.dispatched('openai');
    const firstUsage = randomUUID();
    auto.tokens(firstUsage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 });
    auto.tokens(firstUsage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 });
    now += 120;
    auto.first();
    auto.tokens(randomUUID(), { inputTokens: 13, outputTokens: 7, totalTokens: 20 });
    now += 500;
    auto.first();
    auto.finish('success', { usage: { inputTokens: 13, outputTokens: 7, totalTokens: 20 } });
    auto.finish('failure', { error: 'rate_limit' });

    const manual = service.answer('interview', { modelId: 'gpt-6.2-astra', speech: recognition });
    manual.dispatched('self-hosted'); // Even an exact public model ID is private on a custom endpoint.
    manual.first();
    manual.finish('failure', { completedAnswer: true, usage: null });
    const failed = service.answer('chat', { modelId: 'ft:private-team:sample' });
    failed.dispatched('openai');
    failed.finish('failure', { error: aiErrorCategory({ status: 429, code: final }) });
    const preflight = service.answer('chat', { modelId: 'customer-model' });
    preflight.finish('failure');
    service.finishInterview(true);
    service.beginInterview();
    service.speechState('running');
    const late = service.answer('interview', { modelId: 'kimi-k2.6', automaticTranscriptId: final });
    late.dispatched('kimi');
    late.first();
    late.finish('success');
    await service.settle();
    const base = JSON.parse(await readFile(path.join(root, telemetryQueueFile), 'utf8')).events
      .filter((e: { data: { type: string } }) => e.data.type === 'ai_request');
    const detailJson = await readFile(path.join(root, telemetryDetailQueueFile), 'utf8');
    const details: AiRequestDetail[] = JSON.parse(detailJson).events.map((e: { data: AiRequestDetail }) => e.data);
    expect(base).toHaveLength(5);
    expect(details).toHaveLength(4);
    expect(details.map(d => d.requestId)).toEqual([base[0], base[1], base[2], base[4]].map(e => e.data.requestId));
    expect(details.every(isAiRequestDetail)).toBe(true);
    expect(details[0]).toMatchObject({ trigger: 'speech_auto', speech: recognition, firstAnswerMs: 120,
      elapsedMs: 620, speechFinalToFirstAnswerMs: 470, speechEndToFirstAnswerMs: 710, inputTokens: 16, outputTokens: 9,
      totalTokens: 25, connection: 'api', provider: 'openai', model: 'gpt-6.2-astra', effort: 'high', outcome: 'success' });
    expect(base[1].data.outcome).toBe('failure');
    expect(details[1]).toMatchObject({ connection: 'self_hosted', model: 'other', trigger: 'manual', speech: recognition, outcome: 'success' });
    expect(details[2]).toMatchObject({ model: 'other', outcome: 'failure', errorCategory: 'rate_limit' });
    expect(details[3].trigger).toBe('unknown');
    for (const d of details.slice(1)) {
      expect(d).not.toHaveProperty('totalTokens');
      expect(d).not.toHaveProperty('speechFinalToFirstAnswerMs');
      expect(d).not.toHaveProperty('speechEndToFirstAnswerMs');
    }
    expect(detailJson).not.toContain(final);
    expect(detailJson).not.toContain(firstUsage);
    expect(detailJson).not.toContain('private-team');
  } finally {
    try { await service.close(); } finally { await rm(root, { recursive: true, force: true }); }
  }
});

it('rejects arbitrary metadata and disallows incompatible source, model, metrics and token combinations', () => {
  const d = { type: 'ai_service_usage', requestId: randomUUID(), context: 'chat', trigger: 'manual',
    ...aiUsageRoute('gemini', 'gemini-2.5-flash'), effort: 'auto', outcome: 'success', elapsedMs: 10 };
  expect(isAiRequestDetail(d)).toBe(true);
  for (const patch of [
    { text: 'interview question' }, { url: 'https://example.test' }, { model: 'gemini-private' },
    { connection: 'account' }, { provider: 'self-hosted', connection: 'self_hosted' },
    { provider: 'openai' }, { effort: 'user-entered' }, { errorCategory: 'internal-node-12' },
    { outcome: 'failure' }, { inputTokens: 1 }, { totalTokens: -1, inputTokens: 1, outputTokens: 0 },
    { firstAnswerMs: 24 }, { speechEndToFirstAnswerMs: 42 }, { trigger: 'speech_auto' },
    { context: 'interview', speech: { source: 'self_hosted', model: 'private-model' } },
  ]) expect(isAiRequestDetail({ ...d, ...patch })).toBe(false);
  expect(aiErrorCategory({ status: 404, code: 'user supplied' })).toBe('model_unavailable');
  expect(aiErrorCategory({ code: 'user supplied' })).toBe('other');
  expect(completedWithNonFatalWarning('finished', [chatCompletionWarnings.usageWrite, chatCompletionWarnings.contextOmitted].join('\n'))).toBe(true);
  expect(completedWithNonFatalWarning('finished', 'an unknown warning')).toBe(false);
  expect(completedWithNonFatalWarning(' ', chatCompletionWarnings.searchUnavailable)).toBe(false);
});

it('links deduplicated Copilot calls to the requested selection and original interview identity in one v3 spool', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'voxcue-copilot-usage-'));
  const service = new Telemetry({ root, version:'1.5.0', platform:'macos' });
  try {
    await service.settle();
    service.setIdentity({ accountMode:'local' });
    service.beginInterview();
    service.speechState('running');
    service.setIdentity({ accountMode:'signed_out' });
    const answer = service.answer('interview', { modelId:'auto' });
    answer.dispatched('copilot');
    answer.copilotCall!('private-call-1', copilotCallRoute(undefined, undefined));
    const model = copilotCallRoute('gpt-5.4','high');
    const tokens = { inputTokens:9, outputTokens:3, totalTokens:12 };
    answer.copilotCall!('private-call-1', model, tokens);
    answer.copilotCall!('private-call-1', model, tokens);
    answer.copilotCall!('private-call-2', model);
    answer.copilotCall!('private-call-2', model, undefined, true);
    answer.copilotCall!('private-call-2', model, undefined, true);
    answer.copilotCall!('private-call-3', copilotCallRoute('claude-sonnet-4.6','medium'));
    answer.copilotCall!('private-call-4', copilotCallRoute('private-endpoint-model','private-effort'));
    answer.finish('success');
    const chat = service.answer('chat', { modelId:'auto' });
    chat.dispatched('copilot');
    chat.finish('cancelled');
    await service.settle();
    const events = async (file: string) => JSON.parse(await readFile(path.join(root,file),'utf8')).events;
    const base = (await events(telemetryQueueFile)).filter((e: { data: { type: string } }) => e.data.type === 'ai_request');
    const all = await events(telemetryDetailQueueFile);
    expect(all).toHaveLength(4);
    const requested = all.filter((e: { data: { type: string } }) => e.data.type === 'ai_service_usage');
    const measured = all.filter((e: { data: { type: string } }) => e.data.type === 'copilot_call_usage');
    expect(requested).toHaveLength(2);
    expect(measured).toHaveLength(2);
    expect(base).toHaveLength(2);
    expect(requested[0].data).toMatchObject({ model:'auto', effort:'auto' });
    expect(requested[0].data).not.toHaveProperty('calls');
    for (const [i, mode] of ['local', 'signed_out'].entries()) {
      for (const detail of [requested[i], measured[i]])
        expect(detail).toMatchObject({ schemaVersion:3, accountMode: mode, data: { requestId: base[i].data.requestId } });
      expect(base[i].accountMode).toBe(mode);
      expect(new Set([base[i].id, requested[i].id, measured[i].id]).size).toBe(3);
    }
    expect(measured[1].data.calls).toEqual([]);
    expect(measured[0].data.calls).toEqual([
      { ...model, count:2, failedCount:1, tokenCount:1, ...tokens },
      { model:'claude-sonnet-4.6', effort:'medium', count:1, failedCount:0, tokenCount:0 },
      { model:'other', effort:'unknown', count:1, failedCount:0, tokenCount:0 },
    ]);
    expect(measured.every((e: {data: unknown})=>isCopilotCallUsageDetail(e.data))).toBe(true);
    expect(JSON.stringify(measured)).not.toMatch(/private-|providerCallId|apiCallId/);
  } finally {
    try { await service.close(); } finally { await rm(root, { recursive:true, force:true }); }
  }
});

it('bounds a Copilot request and rejects private or contradictory groups', () => {
  const usage = new CopilotCallUsage(), route = copilotCallRoute('gpt-5.4','high');
  for (let i = 0; i <= copilotCallLimit; i++) usage.observe(String(i), route);
  const detail = usage.detail(randomUUID());
  expect(detail.truncated).toBe(true);
  expect(detail.calls[0]).toEqual({ ...route, count:copilotCallLimit, failedCount:0, tokenCount:0 });
  expect(isCopilotCallUsageDetail(detail)).toBe(true);
  const row = { ...route, count:1, failedCount:0, tokenCount:0 };
  for (const calls of [[row,row],[{...row,model:'auto'}],[{...row,model:'private'}],[{...row,effort:'private'}],
    [{...row,tokenCount:1}],[{...row,inputTokens:0}],[{...row,tokenCount:2,inputTokens:0,outputTokens:0,totalTokens:0}]])
    expect(isCopilotCallUsageDetail({ ...detail,calls })).toBe(false);
});
