import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { localChats, openChatDatabase, storedMessage, transferStoredChats } from '../../src/services/chats';

afterEach(() => vi.unstubAllGlobals());
it('reads older chat rows and retains profile warnings only on completed assistant messages', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  const profileWarning = '资料提案格式无效，个人信息未修改。';
  const provider = { id: 'self-hosted', name: '合成服务器', dataRecipient: 'server.example.test',
    serverId: '11111111-1111-4111-8111-111111111111' };
  const messages = [
    { id: 'completed', role: 'assistant' as const, content: '完整正文', status: 'completed' as const, profileWarning, provider },
    { id: 'failed', role: 'assistant' as const, content: '失败正文', status: 'failed' as const, error: '真实失败', profileWarning },
    { id: 'streaming', role: 'assistant' as const, content: '未完成正文', status: 'streaming' as const, profileWarning },
    { id: 'user', role: 'user' as const, content: '用户内容', profileWarning },
    { id: 'legacy', role: 'assistant' as const, content: '原有历史', status: 'completed' as const },
  ];
  expect(storedMessage({ ...messages[0], profileWarning: 123 })).toBe(false);
  expect(storedMessage(messages.at(-1))).toBe(true);
  expect(storedMessage({ ...messages[0], provider: { ...provider, serverId: '../escape' } })).toBe(false);
  expect(storedMessage({ ...messages[0], provider: { ...provider, id: 'openai' } })).toBe(false);
  const db = await openChatDatabase();
  await transferStoredChats(db, () => ({ version: 1, conversations: [{ id: 'history', title: '合成历史', messages }],
    activeConversation: 'history', draft: '', attachments: [], modelId: 'test', effort: 'auto', webSearch: false }));
  db.close();
  const restored = (await localChats.read())!.conversations[0].messages;
  expect(restored.map(message => message.profileWarning)).toEqual([profileWarning, undefined, undefined, undefined, undefined]);
  expect(restored[1]).toMatchObject({ status: 'failed', error: '真实失败' });
  expect(restored[2].status).toBe('stopped');
  expect(restored[0].provider).toEqual(provider);
});
