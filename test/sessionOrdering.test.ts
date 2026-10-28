import {
  sortSessionsByPinAndRecency,
  sortWorkspacesByPinnedSession
} from '../src/ui/sessionOrdering';

describe('session ordering', () => {
  it('puts pinned sessions first and otherwise sorts by most recent update', () => {
    const sessions = [
      { sessionId: 'old-pinned', updatedAt: 10 },
      { sessionId: 'new-unpinned', updatedAt: 30 },
      { sessionId: 'new-pinned', updatedAt: 20 },
      { sessionId: 'old-unpinned', updatedAt: 5 }
    ];

    expect(sortSessionsByPinAndRecency(sessions, new Set(['old-pinned', 'new-pinned']))).toEqual([
      sessions[2],
      sessions[0],
      sessions[1],
      sessions[3]
    ]);
  });

  it('keeps unpinned sessions in recent-first order when no sessions are pinned', () => {
    const sessions = [
      { sessionId: 'older', updatedAt: 10 },
      { sessionId: 'newer', updatedAt: 20 }
    ];

    expect(sortSessionsByPinAndRecency(sessions, new Set())).toEqual([sessions[1], sessions[0]]);
  });

  it('puts workspaces with pinned sessions first, then orders by latest activity', () => {
    const workspaces = [
      { latestActivity: 30, sessions: [{ isPinned: false }] },
      { latestActivity: 10, sessions: [{ isPinned: true }] },
      { latestActivity: 20, sessions: [{ isPinned: false }] }
    ];

    expect(sortWorkspacesByPinnedSession(workspaces)).toEqual([
      workspaces[1],
      workspaces[0],
      workspaces[2]
    ]);
  });
});
