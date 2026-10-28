export interface SessionOrderItem {
  sessionId: string;
  updatedAt: number | null;
}

export interface WorkspaceOrderItem {
  latestActivity: number | null;
  sessions: Array<{ isPinned: boolean }>;
}

export function sortSessionsByPinAndRecency<T extends SessionOrderItem>(
  sessions: T[],
  pinnedSessionIds: ReadonlySet<string>
): T[] {
  return [...sessions].sort((a, b) => {
    const pinnedOrder = Number(pinnedSessionIds.has(b.sessionId)) - Number(pinnedSessionIds.has(a.sessionId));
    if (pinnedOrder !== 0) return pinnedOrder;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
}

export function sortWorkspacesByPinnedSession<T extends WorkspaceOrderItem>(workspaces: T[]): T[] {
  return [...workspaces].sort((a, b) => {
    const aHasPinnedSession = a.sessions.some(session => session.isPinned);
    const bHasPinnedSession = b.sessions.some(session => session.isPinned);
    const pinnedOrder = Number(bHasPinnedSession) - Number(aHasPinnedSession);
    if (pinnedOrder !== 0) return pinnedOrder;
    return (b.latestActivity ?? 0) - (a.latestActivity ?? 0);
  });
}
