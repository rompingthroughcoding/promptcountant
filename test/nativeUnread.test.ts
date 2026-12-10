import { unreadHostSessions, unreadLocalSessions, HostChatRow } from '../src/providers/copilot/nativeUnread';

const local = (id: string): string => `vscode-chat-session://local/${Buffer.from(id).toString('base64')}`;

describe('native unread state', () => {
  it('uses the VS Code baseline, grace period, explicit unread marker and nested chats', () => {
    const model = JSON.stringify([
      { providerType: 'local', resource: local('nested'), timing: { created: 9000 },
        children: [{ resource: local('child'), timing: { lastRequestEnded: 12001 } }] },
      { providerType: 'local', resource: local('grace'), timing: { lastRequestEnded: 12000 } },
      { providerType: 'local', resource: local('marked'), timing: { created: 1 } },
      { providerType: 'local', resource: local('archived'), archived: true, timing: { created: 20000 } },
      { providerType: 'other', resource: local('other'), timing: { created: 20000 } }
    ]);
    const state = JSON.stringify([{ resource: local('marked'), read: -1 }]);
    expect(unreadLocalSessions(model, state, '10000')).toEqual(new Set(['nested', 'marked']));
  });

  it('includes any unread visible agent-host chat, excluding tool descendants and archived chats', () => {
    const row = (session: string, chat: string, overrides: Partial<HostChatRow> = {}): HostChatRow => ({
      session_uri: `copilotcli:/${session}`, chat_uri: chat, parent_chat: null,
      origin: null, is_read: 1, archived: 0, ...overrides
    });
    const rows = [
      row('a', 'main'),
      row('a', 'peer', { parent_chat: 'main', origin: '{"kind":"user"}', is_read: 0 }),
      row('b', 'tool', { origin: '{"kind":"tool"}', is_read: 0 }),
      row('b', 'tool-child', { parent_chat: 'tool', origin: '{"kind":"user"}', is_read: 0 }),
      row('c', 'archived', { is_read: 0, archived: 1 }),
      row('d', 'unknown', { is_read: null })
    ];
    expect(unreadHostSessions(rows)).toEqual(new Set(['a']));
  });
});
