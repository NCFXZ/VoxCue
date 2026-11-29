import { afterEach, expect, it, vi } from 'vitest';
import type { ChatEvent, ChatRequest, ChatTurn, TokenUsage } from '../../electron/contracts/chat';
import type { UsageLedger } from '../../electron/backend/chat/usage';
import { deepSeekStructureRequest } from '../../electron/backend/api/deepseekProfile';
import { createServerChatService, structureFollowUpMs } from '../../electron/backend/selfHosted/service';

const none = '<profile_intent>none</profile_intent>';
const proposal = '<profile_intent>proposal</profile_intent>';
const pending = '\n\n[本机操作状态：这份提案尚未保存；用户可以继续普通聊天，不必先确认或拒绝。]';
const profile = Object.freeze({ name: '合成甲', background: '', jobDescription: '', language: '简体中文' });
const request = (turns: ChatTurn[] = [{ role: 'user', content: '请把姓名改为合成乙，其他资料保持原样。' }]): ChatRequest => ({
  id: 'synthetic-profile', modelId: 'local-model', instructions: '回答公开合成问题。', webSearch: false,
  profile: { ...profile }, turns,
});
const ask = (content: string) => request([{ role: 'user', content }]);
const update = (changes: object, answer = '') =>
  `${proposal}\n${answer}\n<profile_proposal>${JSON.stringify({ changes, skillScope: null })}</profile_proposal>`;
function completion(text: string, id: string) {
  return new Response('data: ' + JSON.stringify({ id, choices: [{ delta: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }) + '\n\ndata: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } });
}
function fixture(first: string, repair?: string | ((signal: AbortSignal) => Response | Promise<Response>)) {
  const ledger = { add: vi.fn(async (_account: string, _id: string, _usage: TokenUsage) => {}), get: vi.fn(), reset: vi.fn() };
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => fetcher.mock.calls.length === 1
    ? completion(first, 'first-response')
    : typeof repair === 'string' ? completion(repair, 'structure-response') : repair!(init!.signal!));
  const service = createServerChatService(async () => ({
    config: { id: '11111111-1111-4111-8111-111111111111', kind: 'model', name: '合成服务器',
      url: 'https://synthetic.example.test/v1', model: 'local-model' }, token: 'synthetic-token',
  }), ledger as unknown as UsageLedger, fetcher);
  const events: ChatEvent[] = [];
  const visible = () => events.flatMap(event => event.type === 'delta' ? [event.text] : []).join('');
  const run = (input: ChatRequest, signal = new AbortController().signal) =>
    service.stream(input, event => events.push(event), signal);
  return { service, fetcher, ledger, events, visible, run };
}
const bodyOf = (call: Parameters<typeof fetch>) => JSON.parse(String(call[1]!.body));
// A pending structure response; the client must cancel it and accept no later data.
function held(onStart: (signal: AbortSignal) => void) {
  const cancel = vi.fn();
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { output = controller; }, cancel });
  const respond = (signal: AbortSignal) => {
    onStart(signal);
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };
  const raw = (text: string) => output.enqueue(new TextEncoder().encode(text));
  const send = (event: object) => raw('data: ' + JSON.stringify(event) + '\n\n');
  return { body, cancel, respond, raw, send, late: () => raw('late structure') };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('keeps an ordinary visible answer and repairs only its missing intent using the same local model', async () => {
  const f = fixture('你好！', none);
  const input = ask('普通问候，不修改资料。');
  const before = structuredClone(input.profile);
  const result = await f.run(input);
  expect(result).toMatchObject({ answerText: '你好！', profileChanges: undefined, profileWarning: undefined, warning: undefined });
  expect(result.usage).toEqual({ inputTokens: 6, outputTokens: 4, totalTokens: 10 });
  expect(f.visible()).toBe('你好！');
  expect(input.profile).toEqual(before);
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  for (const call of f.fetcher.mock.calls) {
    expect(call[0]).toBe('https://synthetic.example.test/v1/chat/completions');
    expect(call[1]).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer synthetic-token' } });
    expect(bodyOf(call).model).toBe('local-model');
    expect(bodyOf(call)).not.toHaveProperty('tools');
    expect(bodyOf(call)).not.toHaveProperty('response_format');
  }
  expect(bodyOf(f.fetcher.mock.calls[1]).messages.slice(-3)).toEqual([
    { role: 'user', content: input.turns[0].content },
    { role: 'assistant', content: '你好！' },
    { role: 'user', content: deepSeekStructureRequest },
  ]);
  expect(f.ledger.add.mock.calls.map(([, id]) => id)).toEqual(['first-response', 'structure-response']);
  expect(f.events.filter(event => event.type === 'provider')).toHaveLength(1);
});

it('accepts a well-formed first reply without any follow-up', async () => {
  const answer = '已生成姓名修改提案，确认保存前资料保持原值。';
  for (const [wire, changes] of [[`${none}\n普通回答。`, undefined], [update({ name: '合成乙' }, answer), { name: '合成乙' }]] as const) {
    const f = fixture(wire);
    const input = request();
    const result = await f.run(input);
    expect(result).toMatchObject({ profileChanges: changes, profileWarning: undefined, warning: undefined });
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.visible()).not.toContain('profile_');
    expect(input.profile).toEqual(profile);
  }
});

it('repairs a missing proposal while retaining the original answer and validating the returned changes', async () => {
  const answer = '已生成姓名修改提案，确认保存前资料保持原值。';
  const f = fixture(`${proposal}\n${answer}`, update({ name: '合成乙' }));
  const input = request();
  const result = await f.run(input);
  expect(result.answerText).toBe(answer);
  expect(result.profileChanges).toEqual({ name: '合成乙' });
  expect(result.profileWarning).toBeUndefined();
  expect(input.profile).toEqual(profile);
  expect(f.visible()).toBe(answer);
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

it('keeps the latest request across turns: a revoked change proposes nothing and a new one only its own field', async () => {
  const history: ChatTurn[] = [
    { role: 'user', content: '把姓名改成合成乙' },
    { role: 'assistant', content: '已生成姓名的修改提案，确认保存前资料保持原值。' + pending },
  ];
  const revoked = fixture('好的，姓名保持原值。', none);
  const undo = request([...history, { role: 'user', content: '算了，不要改姓名了。' }]);
  expect(await revoked.run(undo)).toMatchObject({ answerText: '好的，姓名保持原值。', profileChanges: undefined, profileWarning: undefined });
  const sent = bodyOf(revoked.fetcher.mock.calls[0]).messages;
  expect(sent.slice(-3).map((message: { content: string }) => message.content))
    .toEqual([history[0].content, history[1].content, '算了，不要改姓名了。']);

  const next = fixture(update({ jobDescription: '合成岗位：测试工程师' }, '已生成职位描述的修改提案。'));
  const another = request([...history, { role: 'user', content: '另外把职位描述改成：合成岗位：测试工程师。' }]);
  expect((await next.run(another)).profileChanges).toEqual({ jobDescription: '合成岗位：测试工程师' });
  expect(another.profile).toEqual(profile);
});

it.each([
  ['still missing intent', '不完整的结构回答', '合成服务器 没有标明本轮是否修改资料，个人信息未修改。'],
  ['unknown profile field', update({ salary: '不允许的字段' }), '合成服务器 返回的资料提案格式无效，个人信息未修改。'],
  ['truncated proposal', `${proposal}\n<profile_proposal>{"changes":{"name":"合成乙`, '资料更新提案不完整，未修改个人信息，请重试。'],
  ['unchanged proposal', update({ name: profile.name }), '合成服务器 的资料提案与当前资料相同，没有可保存的修改。'],
])('completes with the answer and an unchanged-profile warning when the follow-up has %s', async (_name, repair, warning) => {
  const f = fixture('已收到公开问题。', repair);
  const input = request();
  const result = await f.run(input);
  expect(result).toMatchObject({ answerText: '已收到公开问题。', profileChanges: undefined, profileWarning: warning, warning: undefined });
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(f.visible()).toBe('已收到公开问题。');
  expect(input.profile).toEqual(profile);
});

it('keeps the answer and reports the first unresolved reason when the follow-up request fails', async () => {
  const f = fixture('正文已经收到。', () => new Response('synthetic failure', { status: 500 }));
  const result = await f.run(request());
  expect(result).toMatchObject({
    answerText: '正文已经收到。', profileChanges: undefined,
    profileWarning: '合成服务器 没有标明本轮是否修改资料，个人信息未修改。',
  });
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  { role: 'user' as const, content: 'Set my target role to Hardware Engineer. Store the role name in Chinese.' },
  { role: 'user' as const, content: '请按附件里的目标岗位更新职位描述。', files: [
    { name: 'synthetic-role.txt', bytes: new TextEncoder().encode('目标岗位：硬件工程师') },
  ] },
])('accepts a valid translated or attachment-derived proposal without matching user substrings', async turn => {
  const f = fixture(update({ jobDescription: '硬件工程师' }, '已生成职位描述修改提案。'));
  expect(await f.run(request([turn]))).toMatchObject({
    profileChanges: { jobDescription: '硬件工程师' }, profileWarning: undefined,
  });
  expect(f.fetcher).toHaveBeenCalledOnce();
});

it('expires after no meaningful structure progress, despite keepalives, roles and empty deltas', async () => {
  vi.useFakeTimers();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const stream = held(() => started());
  const f = fixture('保留已收到的正文。', stream.respond);
  const result = f.run(request());
  await ready;
  await vi.advanceTimersByTimeAsync(0);
  expect(stream.body.locked).toBe(true);
  const before = f.events.length;
  for (let index = 0; index < 3; index++) {
    await vi.advanceTimersByTimeAsync(structureFollowUpMs / 4);
    stream.raw(': synthetic keepalive\n\n');
    stream.send({ choices: [{ delta: { role: 'assistant', content: '', reasoning_content: '  ' } }] });
    await vi.advanceTimersByTimeAsync(0);
  }
  await vi.advanceTimersByTimeAsync(structureFollowUpMs / 4);
  expect(await result).toMatchObject({
    answerText: '保留已收到的正文。', profileChanges: undefined,
    profileWarning: '合成服务器 没有标明本轮是否修改资料，个人信息未修改。',
  });
  expect(stream.cancel).toHaveBeenCalledOnce();
  expect(() => stream.late()).toThrow();
  expect(f.events.slice(before).filter(event => event.type === 'delta' || event.type === 'profile-preview')).toEqual([]);
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['content', 'reasoning_content'])('allows a structure stream longer than five minutes while %s advances', async field => {
  vi.useFakeTimers();
  let started!: () => void;
  let signal!: AbortSignal;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const stream = held(incoming => { signal = incoming; started(); });
  const f = fixture('保留已展示的回答。', stream.respond);
  let settled = false;
  const result = f.run(request()).finally(() => { settled = true; });
  await ready;
  await vi.advanceTimersByTimeAsync(0);
  const parts = field === 'content' ? [none.slice(0, 10), none.slice(10, 20), none.slice(20)] : ['判断资料意图', '检查当前资料', '整理结构'];
  for (const text of parts) {
    await vi.advanceTimersByTimeAsync(structureFollowUpMs - 10000);
    expect(settled).toBe(false);
    stream.send({ choices: [{ delta: { [field]: text } }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(false);
  }
  stream.send({ choices: [{ delta: { content: field === 'content' ? '' : none }, finish_reason: 'stop' }] });
  stream.raw('data: [DONE]\n\n');
  expect(await result).toMatchObject({ answerText: '保留已展示的回答。', profileChanges: undefined, profileWarning: undefined });
  expect(f.visible()).toBe('保留已展示的回答。');
  expect(vi.getTimerCount()).toBe(0);
});

it('starts the structure idle budget while waiting for headers', async () => {
  vi.useFakeTimers();
  let started!: () => void;
  let signal!: AbortSignal;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const f = fixture('保留已展示的回答。', incoming => new Promise<Response>((_resolve, reject) => {
    signal = incoming;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    started();
  }));
  const result = f.run(request());
  await ready;
  await vi.advanceTimersByTimeAsync(structureFollowUpMs);
  expect(await result).toMatchObject({ answerText: '保留已展示的回答。', profileChanges: undefined,
    profileWarning: '合成服务器 没有标明本轮是否修改资料，个人信息未修改。' });
  expect(signal.aborted).toBe(true);
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['user cancellation', (abort: AbortController) => abort.abort(Error('synthetic structure cancellation')), 'synthetic structure cancellation'],
  ['a server change', (_abort: AbortController, f: ReturnType<typeof fixture>) => f.service.invalidateModels(), ''],
])('rejects a pending structure response after %s and never publishes its late data', async (_name, stop, message) => {
  const abort = new AbortController();
  let signal!: AbortSignal;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const stream = held(incoming => { signal = incoming; started(); });
  const f = fixture('保留已收到的正文。', stream.respond);
  const outcome = f.run(request(), abort.signal).then(value => ({ value }), error => ({ error }));
  await ready;
  await vi.waitFor(() => expect(stream.body.locked).toBe(true));
  const before = [...f.events];
  stop(abort, f);
  const settled = await outcome;
  expect(settled).toHaveProperty('error');
  if (message) expect(settled).toMatchObject({ error: { message } });
  expect(signal.aborted).toBe(true);
  expect(stream.cancel).toHaveBeenCalledOnce();
  expect(() => stream.late()).toThrow();
  expect(f.events).toEqual(before);
  expect(f.visible()).toBe('保留已收到的正文。');
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

it('does not start a structure follow-up after cancellation of the original visible answer', async () => {
  const abort = new AbortController();
  const f = fixture('正文已经收到。', none);
  await expect(f.service.stream(request(), event => {
    f.events.push(event);
    if (event.type === 'delta') abort.abort(Error('synthetic answer cancellation'));
  }, abort.signal)).rejects.toThrow('synthetic answer cancellation');
  expect(f.fetcher).toHaveBeenCalledOnce();
  expect(f.visible()).toBe('正文已经收到。');
});
