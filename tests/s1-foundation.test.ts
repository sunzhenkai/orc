import { afterEach, describe, expect, it } from 'vitest';
import { buildPermissionHandler } from '../src/adapters/harnix/bridge.js';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { MessageFeedComponent } from '../src/cli/tui/components/message-feed.js';
import { FakeBridge } from './helpers/fake-bridge.js';

describe('S1: multi-domain foundation, harnix settings & general chat', () => {
  let app: OrcApp | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  it('seeds personal & work domains, switches domains, and enforces allowedProviders', () => {
    const bridge = new FakeBridge();
    app = createOrcApp({
      dbPath: ':memory:',
      secrets: new MemorySecretStore(),
      bridge,
    });

    const domains = app.domains.list();
    expect(domains.map((d) => d.slug).sort()).toEqual(['personal', 'work']);
    expect(app.domains.getActive().slug).toBe('personal');

    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyEnv: 'OPENAI_API_KEY',
      defaultModel: 'gpt-4o',
    });
    app.agents.addProvider({
      id: 'anthropic',
      name: 'Anthropic',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      defaultModel: 'claude-sonnet-4',
    });

    app.domains.update('work', {
      allowedProviders: ['anthropic'],
      defaultBinding: { harnessKind: 'native', providerId: 'anthropic', model: 'claude-sonnet-4' },
    });
    const work = app.domains.use('work');
    expect(work.isActive).toBe(true);

    const resolvedWork = app.agents.resolveBinding({ domain: work });
    expect(resolvedWork.binding.providerId).toBe('anthropic');
    expect(resolvedWork.binding.model).toBe('claude-sonnet-4');

    // Trying to use a disallowed provider in work domain fails
    expect(() =>
      app!.agents.resolveBinding({
        domain: work,
        overrideBinding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o' },
      }),
    ).toThrow(/not permitted in domain 'work'/);
  });

  it('preserves native/pi/acp sub-settings across harness switches', () => {
    app = createOrcApp({
      dbPath: ':memory:',
      secrets: new MemorySecretStore(),
      bridge: new FakeBridge(),
    });

    app.agents.updateHarnixSettings({
      defaultKind: 'native',
      native: { providerInstanceId: 'openai', model: 'gpt-4o', maxTurns: 12 },
    });
    app.agents.updateHarnixSettings({
      defaultKind: 'pi',
      pi: { providerInstanceId: 'anthropic', model: 'claude-sonnet-4', reasoning: true },
    });
    app.agents.setDefaultHarnessKind('acp');
    const restored = app.agents.setDefaultHarnessKind('native');

    expect(restored.defaultKind).toBe('native');
    expect(restored.native.providerInstanceId).toBe('openai');
    expect(restored.native.model).toBe('gpt-4o');
    expect(restored.native.maxTurns).toBe(12);
    expect(restored.pi.providerInstanceId).toBe('anthropic');
    expect(restored.pi.model).toBe('claude-sonnet-4');
    expect(restored.pi.reasoning).toBe(true);
  });

  it('runs multi-turn general chat per domain and persists messages & runs', async () => {
    const bridge = new FakeBridge();
    app = createOrcApp({
      dbPath: ':memory:',
      secrets: new MemorySecretStore(),
      bridge,
    });
    app.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
    });
    app.domains.update('personal', { systemPrompt: 'Personal domain rule' });

    const session = app.chat.createChatSession({ domainSlug: 'personal' });
    const turn1 = await app.chat.sendMessage({
      sessionId: session.id,
      input: 'Hello orc',
    });
    expect(turn1.reply.content).toContain('Hello orc');
    expect(turn1.session.title).toBe('Hello orc');

    const turn2 = await app.chat.sendMessage({
      sessionId: session.id,
      input: 'Follow-up question',
    });
    expect(turn2.reply.content).toContain('Follow-up question');
    expect(bridge.calls[1]?.history?.length).toBe(2);
    expect(bridge.calls[1]?.systemPrompt).toContain('Personal domain rule');

    const messages = app.chat.listMessages(session.id);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(app.store.listRuns({}).length).toBe(2);
  });

  it('enforces interactive ask permission handler and readonly guards', async () => {
    const prompted: string[] = [];
    const handler = buildPermissionHandler({
      mode: 'ask',
      onAsk: async (req, kind) => {
        prompted.push(`${req.toolName}:${kind}`);
        return kind === 'edit' ? 'allow_kind' : 'deny';
      },
    });
    const ac = new AbortController();

    // Read tool is auto-allowed without prompting
    const readRes = await handler({ requestId: '1', toolName: 'read_file' }, ac.signal);
    expect(readRes.outcome).toBe('allow');
    expect(prompted).toEqual([]);

    // First edit prompts and remembers allow_kind
    const edit1 = await handler({ requestId: '2', toolName: 'write_file' }, ac.signal);
    expect(edit1.outcome).toBe('allow');
    const edit2 = await handler({ requestId: '3', toolName: 'write_file' }, ac.signal);
    expect(edit2.outcome).toBe('allow');
    expect(prompted).toEqual(['write_file:edit']);

    // Execute is denied by user
    const execRes = await handler({ requestId: '4', toolName: 'run_command' }, ac.signal);
    expect(execRes.outcome).toBe('deny');
  });

  it('respects permissionMode (ask/auto/readonly) for ACP entries without silent readonlyOnly override', async () => {
    const acpEntry = {
      id: 'antigravity',
      name: 'Antigravity',
      enabled: true,
      command: 'agy',
      args: ['acp'],
      envPassthrough: ['PATH', 'HOME'],
      cwdPolicy: 'workspace' as const,
      initTimeoutMs: 30000,
      promptTimeoutMs: 600000,
      idleTimeoutMs: 120000,
      permission: {
        mode: 'ask' as const,
        allowRead: true,
        allowSearch: true,
        allowFetch: false,
        allowWrite: false,
        allowExecute: false,
      },
    };
    const ac = new AbortController();

    // ask mode with acpReadonlyOnly=false MUST invoke onAsk for run_command (never silently deny)
    const asked: string[] = [];
    const askHandler = buildPermissionHandler({
      mode: 'ask',
      acpEntry,
      acpReadonlyOnly: false,
      onAsk: async (req, kind) => {
        asked.push(`${req.toolName}:${kind}`);
        return 'allow_once';
      },
    });
    const askExec = await askHandler(
      {
        requestId: 'call_1',
        toolName: 'run_command',
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
        ],
      },
      ac.signal,
    );
    expect(asked).toEqual(['run_command:execute']);
    expect(askExec.outcome).toBe('allow');
    expect(askExec.optionId).toBe('allow');

    // auto mode with acpReadonlyOnly=false auto-allows run_command
    const autoHandler = buildPermissionHandler({
      mode: 'auto',
      acpEntry,
      acpReadonlyOnly: false,
    });
    const autoExec = await autoHandler(
      {
        requestId: 'call_2',
        toolName: 'run_command',
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
      },
      ac.signal,
    );
    expect(autoExec.outcome).toBe('allow');

    // readonly mode denies run_command without prompting
    const roAsked: string[] = [];
    const roHandler = buildPermissionHandler({
      mode: 'readonly',
      acpEntry,
      acpReadonlyOnly: true,
      onAsk: async (req) => {
        roAsked.push(req.toolName);
        return 'allow_once';
      },
    });
    const roExec = await roHandler(
      {
        requestId: 'call_3',
        toolName: 'run_command',
        options: [{ optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
      },
      ac.signal,
    );
    expect(roAsked).toEqual([]);
    expect(roExec.outcome).toBe('deny');

    // Compact MessageFeed surfaces deniedReason directly under failed tool card
    const feed = new MessageFeedComponent();
    feed.setExpandDetails(false);
    const ast = feed.startAssistantMessage('acp:antigravity@gemini-4-neon');
    ast.tools.push({
      id: 'call_3',
      name: 'run_command',
      title: 'hostname && uname -a',
      status: 'error',
      deniedReason: 'user_denied',
      startedAt: Date.now() - 19,
      durationMs: 19,
    });
    ast.status = 'done';
    const rendered = feed.render(100).join('\n');
    expect(rendered).toContain('denied: user_denied');
  });

  it('matches existing chat and orchestrator sessions by resolved cwd instead of reusing stale directories', () => {
    app = createOrcApp({
      dbPath: ':memory:',
      secrets: new MemorySecretStore(),
      bridge: new FakeBridge(),
    });
    const domain = app.domains.resolve('personal');

    const chatA = app.chat.getOrCreateLatestChatSession(domain, '/tmp/orc-cwd-a');
    expect(chatA.cwd).toBe('/tmp/orc-cwd-a');
    expect(app.chat.getOrCreateLatestChatSession(domain, '/tmp/orc-cwd-a').id).toBe(chatA.id);

    const chatB = app.chat.getOrCreateLatestChatSession(domain, '/tmp/orc-cwd-b');
    expect(chatB.id).not.toBe(chatA.id);
    expect(chatB.cwd).toBe('/tmp/orc-cwd-b');

    const orchA = app.chat.getOrCreateOrchestratorSession(domain, '/tmp/orc-cwd-a');
    expect(orchA.cwd).toBe('/tmp/orc-cwd-a');
    const orchPwd = app.chat.getOrCreateOrchestratorSession(domain);
    expect(orchPwd.cwd).toBe(process.cwd());
    expect(orchPwd.id).not.toBe(orchA.id);

    const withDefaultCwd = app.domains.update('personal', { defaultCwd: '/tmp/orc-domain-default' });
    const orchDefault = app.chat.getOrCreateOrchestratorSession(withDefaultCwd);
    expect(orchDefault.cwd).toBe('/tmp/orc-domain-default');
    const orchExplicit = app.chat.getOrCreateOrchestratorSession(withDefaultCwd, '/tmp/orc-explicit');
    expect(orchExplicit.cwd).toBe('/tmp/orc-explicit');
  });
});
