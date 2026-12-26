import type { MainReadonlyGuard } from '../adapters/harnix/bridge.js';
import type { SessionTaskScopeType, WorkSession } from '../domain/types.js';

/**
 * Per-session live turn callbacks registered while a turn is active so both in-process
 * plugins and out-of-process ACP MCP calls (`OrcIpcServer.getContext`) observe the exact
 * same turn hooks (cooperative `session_dispatch`, task mutations, and Main pre-write guard).
 */
export interface ActiveTurnHooks {
  readonly mainReadonlyGuard?: MainReadonlyGuard;
  readonly getActiveWorkSessionId?: () => string | undefined;
  readonly getActiveSessionCode?: () => string | undefined;
  readonly onWorkSessionCreated?: (session: WorkSession) => void;
  readonly onWorkSessionDispatched?: (workSessionId: string) => void;
  readonly onWorkSessionFocused?: (session: WorkSession | null) => void;
  readonly onTasksChanged?: (scopeType: SessionTaskScopeType, scopeId: string) => void;
  readonly onStateChanged?: () => void;
}

export class ActiveTurnHookRegistry {
  private readonly hooksBySessionId = new Map<string, ActiveTurnHooks>();

  register(sessionId: string, hooks: ActiveTurnHooks): () => void {
    this.hooksBySessionId.set(sessionId, hooks);
    return () => {
      if (this.hooksBySessionId.get(sessionId) === hooks) {
        this.hooksBySessionId.delete(sessionId);
      }
    };
  }

  get(sessionId?: string): ActiveTurnHooks | undefined {
    if (!sessionId) return undefined;
    return this.hooksBySessionId.get(sessionId);
  }

  clear(sessionId: string): void {
    this.hooksBySessionId.delete(sessionId);
  }

  clearAll(): void {
    this.hooksBySessionId.clear();
  }
}
