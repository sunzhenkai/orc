import type {
  AcpSessionModelsState,
  DiscoveredLocalAgent,
  HarnessDescriptor,
  HarnessHealthCheckResult,
  HarnessKind,
  HarnessSlashCommand,
} from 'harnix';
import { BUILT_IN_HARNESS_DESCRIPTORS } from 'harnix';
import type { ProbeAcpCommandsResult } from '../../src/adapters/acp/acp-review.js';
import type {
  AgentExecutionPort,
  ExecuteAgentRequest,
  ExecuteAgentResponse,
} from '../../src/adapters/harnix/bridge.js';

export type FakeHandler = (
  request: ExecuteAgentRequest,
  callIndex: number,
) => Promise<{
  readonly text: string;
  readonly thinking?: string;
  readonly warnings?: readonly string[];
  readonly stopReason?: 'completed' | 'cancelled' | 'error';
}>;

export class FakeBridge implements AgentExecutionPort {
  readonly calls: ExecuteAgentRequest[] = [];
  readonly closedSessions: string[] = [];
  private handler: FakeHandler;
  private readonly acpCommandsByAgent = new Map<string, readonly HarnessSlashCommand[]>();
  private readonly acpProbeResultsByAgent = new Map<string, ProbeAcpCommandsResult>();
  private readonly acpSemaphores = new Map<
    string,
    { limit: number; active: number; queue: Array<() => void> }
  >();

  constructor(handler?: FakeHandler) {
    this.handler =
      handler ??
      (async (req) => ({
        text: `Echo[${req.binding.harnessKind}:${req.binding.acpAgentId ?? req.binding.providerId ?? 'default'}@${req.binding.model ?? 'default'}]: ${req.input}`,
      }));
  }

  setHandler(handler: FakeHandler): void {
    this.handler = handler;
  }

  setCachedAcpCommands(acpAgentId: string, commands: readonly HarnessSlashCommand[]): void {
    this.acpCommandsByAgent.set(acpAgentId, commands);
  }

  setProbeAcpCommandsResult(acpAgentId: string, result: ProbeAcpCommandsResult): void {
    this.acpProbeResultsByAgent.set(acpAgentId, result);
  }

  getCachedAcpCommands(acpAgentId: string): readonly HarnessSlashCommand[] | undefined {
    return this.acpCommandsByAgent.get(acpAgentId);
  }

  async probeAcpCommands(options: {
    readonly acpAgentId: string;
  }): Promise<ProbeAcpCommandsResult> {
    const custom = this.acpProbeResultsByAgent.get(options.acpAgentId);
    if (custom) return custom;
    const cached = this.acpCommandsByAgent.get(options.acpAgentId);
    if (cached) return { ok: true, commands: cached };
    return { ok: true, commands: [] };
  }

  listDescriptors(): readonly HarnessDescriptor[] {
    return BUILT_IN_HARNESS_DESCRIPTORS;
  }

  async discoverLocalAcpAgents(): Promise<readonly DiscoveredLocalAgent[]> {
    return [];
  }

  async probe(options: { readonly kind: HarnessKind }): Promise<HarnessHealthCheckResult> {
    return {
      kind: options.kind,
      ok: true,
      status: 'ok',
      message: `fake ${options.kind} ok`,
    };
  }

  async probeAcpModels(): Promise<AcpSessionModelsState> {
    return {
      currentModelId: 'fake-model-a',
      availableModels: [
        { id: 'fake-model-a', name: 'Fake Model A' },
        { id: 'fake-model-b', name: 'Fake Model B' },
      ],
      source: 'config_option',
      configId: 'model',
    };
  }

  private async runWithAcpLimit<T>(
    acpAgentId: string,
    limit: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    const safeLimit = Math.max(1, limit);
    let slot = this.acpSemaphores.get(acpAgentId);
    if (!slot || slot.limit !== safeLimit) {
      slot = { limit: safeLimit, active: 0, queue: [] };
      this.acpSemaphores.set(acpAgentId, slot);
    }
    if (slot.active >= slot.limit) {
      await new Promise<void>((resolve) => slot!.queue.push(resolve));
    }
    slot.active += 1;
    try {
      return await fn();
    } finally {
      slot.active -= 1;
      const next = slot.queue.shift();
      if (next) next();
    }
  }

  async execute(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    if (request.binding.harnessKind === 'acp') {
      const acpAgentId =
        request.binding.acpAgentId ?? request.settings?.acp?.defaultAgentId ?? 'default';
      const limit = request.settings?.acp?.maxConcurrentSessions ?? 2;
      return this.runWithAcpLimit(acpAgentId, limit, () => this.executeInner(request));
    }
    return this.executeInner(request);
  }

  private async executeInner(request: ExecuteAgentRequest): Promise<ExecuteAgentResponse> {
    const callIndex = this.calls.length;
    this.calls.push(request);
    const out = await this.handler(request, callIndex);

    if (request.onEvent) {
      if (out.thinking) {
        await request.onEvent({
          type: 'thought.delta',
          runId: `fake_run_${callIndex}`,
          timestamp: new Date().toISOString(),
          text: out.thinking,
        });
      }
      await request.onEvent({
        type: 'text.delta',
        runId: `fake_run_${callIndex}`,
        timestamp: new Date().toISOString(),
        text: out.text,
      });
    }

    return {
      result: {
        runId: `fake_run_${callIndex}`,
        sessionId: request.sessionId,
        text: out.text,
        ...(out.thinking ? { thinking: out.thinking } : {}),
        stopReason: out.stopReason ?? 'completed',
        messages: [
          { role: 'user', content: request.input },
          { role: 'assistant', content: out.text },
        ],
        usage: { turns: 1, toolCalls: 0, inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
      ...(request.binding.harnessKind === 'acp' ? { remoteAcpSessionId: `remote_${request.sessionId}` } : {}),
      warnings: out.warnings ?? [],
    };
  }

  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.push(sessionId);
  }

  async closeAll(): Promise<void> {
    // no-op
  }
}
