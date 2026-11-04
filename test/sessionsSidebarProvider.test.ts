import * as vm from 'vm';
import { SessionsSidebarProvider } from '../src/ui/SessionsSidebarProvider';

function createSidebar() {
  const provider = new SessionsSidebarProvider(
    {} as never, {} as never, {} as never, {} as never
  );
  const html = (provider as unknown as { getHtml(): string }).getHtml();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  const elements = new Map<string, any>();
  const listeners: Record<string, (event?: any) => void> = {};
  const elementListeners: Record<string, (event?: any) => void> = {};
  let ageElements: { dataset: { updatedAt: string }; textContent: string }[] = [];
  let treeWrites = 0;
  let treeHtml = '';
  for (const id of ['tree', 'scan-status', 'scan-status-text', 'ctx-menu', 'filter', 'filter-clear']) {
    elements.set(id, {
      addEventListener: (type: string, listener: (event?: any) => void) => {
        elementListeners[`${id}:${type}`] = listener;
      },
      removeAttribute: jest.fn(),
      setAttribute: jest.fn(),
      classList: { toggle: jest.fn() },
      value: ''
    });
  }
  Object.defineProperty(elements.get('tree'), 'innerHTML', {
    get: () => treeHtml,
    set: (value: string) => {
      treeWrites++;
      treeHtml = value;
      ageElements = Array.from(value.matchAll(
        /class="modified-age" data-updated-at="([^"]+)" title="[^"]*">([^<]*)<\/span>/g
      ), match => ({ dataset: { updatedAt: match[1] }, textContent: match[2] }));
    }
  });
  const document = {
    hidden: false,
    getElementById: (id: string) => elements.get(id),
    querySelectorAll: () => ageElements,
    addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; }
  };
  const postMessage = jest.fn();
  const loadSessions = (sessions: unknown[]) => listeners.message({ data: {
    type: 'data',
    workspaces: [{ hash: 'workspace', displayName: 'Workspace', sessions }]
  } });
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({ expanded: ['workspace'] }), setState: jest.fn(), postMessage }),
    document,
    window: {
      addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; }
    },
    Date,
    setInterval,
    setTimeout,
    clearTimeout
  });
  return {
    load: (timestamps: unknown[]) => loadSessions(timestamps.map((updatedAt, index) => ({
          sessionId: String(index), displayName: 'Chat', chatSessionsPath: '/chats',
          totalTurns: 1, updatedAt
        }))),
    loadSessions,
    search: (value: string) => {
      elements.get('filter').value = value;
      elementListeners['filter:input']();
    },
    ages: () => ageElements.map(element => element.textContent),
    html: () => treeHtml,
    treeWrites: () => treeWrites,
    show: () => listeners.visibilitychange(),
    postMessage
  };
}

describe('sidebar session ID filter', () => {
  afterEach(() => jest.useRealTimers());

  it('finds an agent-host session by a secondary Copilot CLI session ID', () => {
    jest.useFakeTimers();
    const sidebar = createSidebar();
    sidebar.loadSessions([{
      sessionId: 'host-456',
      displayName: 'Agent-host session',
      chatSessionsPath: '/home/user/.copilot/session-state/sdk-default',
      cliSessionId: 'sdk-default',
      additionalCliSessionIds: ['sdk-peer'],
      totalTurns: 2,
      updatedAt: Date.UTC(2026, 9, 29, 16)
    }]);

    sidebar.search('SDK-PEER');
    jest.advanceTimersByTime(120);

    expect(sidebar.html()).toContain('data-session="host-456"');
    expect(sidebar.html()).toContain('Copilot CLI session ID: sdk-peer');
  });
});

describe('sidebar last-modified age', () => {
  const now = Date.UTC(2026, 9, 29, 16);
  const minute = 60000;
  const day = 24 * 60 * minute;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(now);
  });

  afterEach(() => jest.useRealTimers());

  it('renders relative ages and exact modification times on hover', () => {
    const sidebar = createSidebar();
    sidebar.load([
      now, now - 30000, now - minute, now - 2 * minute, now - 59 * minute, now - 60 * minute,
      now - 120 * minute, now - day, now - 2 * day,
      now - 7 * day, now - 14 * day, now - 30 * day, now - 60 * day,
      now - 365 * day, now - 730 * day
    ]);

    expect(sidebar.ages()).toEqual([
      'now', '30 secs ago', '1 min ago', '2 mins ago', '59 mins ago', '1 hr ago', '2 hrs ago',
      '1 day ago', '2 days ago', '1 wk ago', '2 wks ago', '1 mo ago', '2 mos ago', '1 yr ago', '2 yrs ago'
    ]);
    expect(sidebar.html()).toContain('title="Last modified: ' + new Date(now).toLocaleString() + '"');
  });

  it('updates with elapsed time without rebuilding the tree or requesting data', () => {
    const sidebar = createSidebar();
    sidebar.load([now - 40000]);
    expect(sidebar.ages()).toEqual(['40 secs ago']);
    const writes = sidebar.treeWrites();

    jest.advanceTimersByTime(30000);

    expect(sidebar.ages()).toEqual(['1 min ago']);
    expect(sidebar.treeWrites()).toBe(writes);
    expect(sidebar.postMessage.mock.calls).toEqual([[{ type: 'ready' }]]);
  });

  it('refreshes after the webview becomes visible again', () => {
    const sidebar = createSidebar();
    sidebar.load([now]);
    jest.setSystemTime(now + 2 * day);
    sidebar.show();
    expect(sidebar.ages()).toEqual(['2 days ago']);
  });

  it('rounds elapsed time like the VS Code relative-time formatter', () => {
    const sidebar = createSidebar();
    sidebar.load([now - 90000, now - 90 * minute, now - 1.5 * day, now - 10.5 * day]);
    expect(sidebar.ages()).toEqual(['2 mins ago', '2 hrs ago', '2 days ago', '2 wks ago']);
  });

  it('omits missing or invalid timestamps and clamps future timestamps to now', () => {
    const sidebar = createSidebar();
    sidebar.load([null, undefined, NaN, Infinity, 8640000000000001, now + day, 0]);
    expect(sidebar.ages()).toEqual(['now', '57 yrs ago']);
  });
});