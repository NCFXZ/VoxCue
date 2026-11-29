import { expect, it, vi } from 'vitest';
import type { ChatEvent, ChatRequest } from '../../electron/contracts/chat';
import type { UsageLedger } from '../../electron/backend/chat/usage';
import { createServerChatService } from '../../electron/backend/selfHosted/service';

const profile = { name: '合成甲', background: '合成自动化项目经历', jobDescription: '合成测试工程师', language: '简体中文' };
const proposal = '<profile_intent>proposal</profile_intent>\n已生成待确认提案。\n' +
  '<profile_proposal>{"changes":{"name":"合成乙"},"skillScope":null}</profile_proposal>';
const request = (): ChatRequest => ({
  id: 'synthetic-permission', modelId: 'synthetic-model', instructions: '回答合成问题。', webSearch: false,
  profile: { ...profile }, turns: [{ role: 'user', content: '请把姓名改成合成乙。' }],
});
function fixture(allowProfileChanges: boolean | undefined, answer: string) {
  const ledger = { add: vi.fn(async () => {}) };
  const fetcher = vi.fn<typeof fetch>(async () => new Response('data: ' + JSON.stringify({
    id: 'synthetic-response', choices: [{ delta: { content: answer }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const service = createServerChatService(async () => ({
    config: { id: '11111111-1111-4111-8111-111111111111', kind: 'model', name: '合成服务器',
      url: 'https://synthetic.example.test/v1', model: 'synthetic-model',
      ...(allowProfileChanges === undefined ? {} : { allowProfileChanges }) }, token: '',
  }), ledger as unknown as UsageLedger, fetcher);
  const events: ChatEvent[] = [];
  const run = (input: ChatRequest) => service.stream(input, event => events.push(event), new AbortController().signal);
  const body = () => JSON.parse(String(fetcher.mock.calls[0][1]!.body));
  return { run, body, events, fetcher, ledger };
}

it('keeps profile context for answers while the server forbids profile proposals', async () => {
  const input = request();
  const before = structuredClone(input);
  const f = fixture(false, '你当前的背景是合成自动化项目经历。');
  const result = await f.run(input);
  expect(result.answerText).toBe('你当前的背景是合成自动化项目经历。');
  expect(result.profileChanges).toBeUndefined();
  expect(result.profileWarning).toBeUndefined();
  expect(result.provider).toMatchObject({ id: 'self-hosted', serverId: '11111111-1111-4111-8111-111111111111' });
  expect(f.fetcher).toHaveBeenCalledOnce();
  expect(f.events.some(event => event.type === 'profile-preview')).toBe(false);
  const system = f.body().messages[0].content;
  expect(system).toContain(JSON.stringify(profile));
  expect(system).toContain(input.instructions);
  expect(system).not.toContain('<profile_intent>');
  expect(system).not.toContain('DeepSeek 输出协议');
  expect(f.ledger.add).toHaveBeenCalledOnce();
  expect(input).toEqual(before);
});

it('never turns a model-supplied proposal into profile changes when this server forbids them', async () => {
  const f = fixture(false, proposal);
  const result = await f.run(request());
  expect(result.profileChanges).toBeUndefined();
  expect(f.events.some(event => event.type === 'profile-preview')).toBe(false);
  expect(f.fetcher).toHaveBeenCalledOnce();
});

it.each([undefined, true])('keeps profile proposals enabled for server permission %s', async permission => {
  const f = fixture(permission, proposal);
  const result = await f.run(request());
  expect(result.profileChanges).toEqual({ name: '合成乙' });
  expect(f.body().messages[0].content).toContain('<profile_intent>');
  expect(f.fetcher).toHaveBeenCalledOnce();
});

it('does not change an interview request without profile context', async () => {
  const input = request();
  delete input.profile;
  const enabled = fixture(true, '普通回答。');
  const disabled = fixture(false, '普通回答。');
  expect((await enabled.run(input)).answerText).toBe('普通回答。');
  expect((await disabled.run(input)).answerText).toBe('普通回答。');
  expect(disabled.body()).toEqual(enabled.body());
});

it('keeps skill requests read-only without enabling a profile recovery request', async () => {
  const input = { ...request(), profileTask: 'skills' as const };
  const f = fixture(false, '可以围绕合成项目整理技能。');
  const result = await f.run(input);
  expect(result.profileChanges).toBeUndefined();
  expect(f.body().messages[0].content).toContain(profile.background);
  expect(f.body().messages[0].content).not.toContain('本次任务：按技能规则生成技能更新提案');
  expect(f.fetcher).toHaveBeenCalledOnce();
});
