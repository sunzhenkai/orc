import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemorySecretStore } from '../src/adapters/secrets/secret-store.js';
import { createLocalWorkspaceTools } from '../src/adapters/tools/local-tools.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import { buildCli } from '../src/cli/bin.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const VALID_PLAN_V1 = `
## 问题分析
需要构建一个轻量 CSV 统计命令行工具，目前缺少解析、汇总与单测。

## 实施步骤
1. S1：实现 CSV 解析与列统计模块
2. S2：编写命令行入口与格式化输出
3. S3：补充端到端验证与 README

## 风险与应对
- 带逗号引号字段解析异常：采用状态机解析并覆盖边界用例。

## 验收标准
- 输入样例 CSV 可输出正确行数、均值与最值，单元测试全部通过。
`;

const VALID_PLAN_V2 = `
## 问题分析
需要构建一个轻量 CSV 统计命令行工具，并额外支持 JSON 输出格式。

## 实施步骤
1. S1：实现 CSV 解析与统计模块
2. S2：实现 CLI 入口（支持 --json）
3. S3：编写验收测试

## 风险与应对
- 空文件输入异常：返回清晰错误码与提示。

## 验收标准
- 普通与 --json 输出均准确，单测全绿。
`;

describe('S2: work session planning, heterogeneous multi-task DAG, handoff, retry & takeover', () => {
  let app: OrcApp | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  function setupConfiguredApp(bridge: FakeBridge): OrcApp {
    const instance = createOrcApp({
      dbPath: ':memory:',
      secrets: new MemorySecretStore(),
      bridge,
    });
    instance.agents.addProvider({
      id: 'openai',
      name: 'OpenAI',
      kind: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini',
    });
    instance.agents.addProvider({
      id: 'anthropic',
      name: 'Anthropic',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4',
    });
    instance.agents.upsertAcpAgent(
      {
        id: 'opencode',
        name: 'OpenCode',
        enabled: true,
        command: 'opencode',
        args: ['acp'],
        envPassthrough: ['PATH', 'HOME'],
        cwdPolicy: 'workspace',
        initTimeoutMs: 30_000,
        promptTimeoutMs: 300_000,
        idleTimeoutMs: 120_000,
        permission: {
          mode: 'ask',
          allowRead: true,
          allowSearch: true,
          allowFetch: true,
          allowWrite: false,
          allowExecute: false,
        },
      },
      true,
    );
    return instance;
  }

  it('promotes main session to work session, auto-repairs incomplete plan, revises, and approves', async () => {
    const bridge = new FakeBridge(async (_req, idx) => {
      if (idx === 0) return { text: 'Let us analyze this CSV tool requirement.' };
      if (idx === 1) return { text: '## 问题分析\n缺少其余三节内容。' }; // Incomplete -> triggers repair
      if (idx === 2) return { text: VALID_PLAN_V1 };
      return { text: VALID_PLAN_V2 };
    });
    app = setupConfiguredApp(bridge);
    app.domains.create({ slug: 'work', name: 'Work' });
    app.domains.use('work');

    const mainSession = app.chat.createMainSession({ domainSlug: 'work' });
    await app.chat.sendMessage({ sessionId: mainSession.id, input: '我想做一个 CSV 统计工具' });

    const ws = app.workSessions.promoteMainToWorkSession(mainSession.id, { title: 'CSV Stats CLI' });
    expect(ws.code).toBe('S-1');
    expect(ws.originSessionId).toBe(mainSession.id);
    expect(ws.goal).toContain('CSV 统计工具');

    const planned = await app.workSessions.generatePlan(ws.code);
    expect(planned.session.status).toBe('waiting');
    expect(planned.plan.version).toBe(1);
    expect(planned.plan.sections.acceptance).toContain('单元测试全部通过');
    // Confirmed 1 repair turn happened
    expect(bridge.calls.length).toBe(3);

    const revised = await app.workSessions.revisePlan(ws.code, '增加 --json 输出支持');
    expect(revised.plan.version).toBe(2);
    expect(revised.plan.sections.steps).toContain('--json');

    const approved = app.workSessions.approvePlan(ws.code);
    expect(approved.session.status).toBe('active');
    expect(approved.plan.status).toBe('approved');
  });

  it('splits plan into DAG, runs heterogeneous agent+model per session task with upstream handoff', async () => {
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Decompose session')) {
        return {
          text: [
            'Here is the decomposition:',
            '```json',
            JSON.stringify([
              {
                key: 'T1',
                title: 'Build CSV parser',
                objective: 'Create src/parser.ts',
                acceptance: 'Parser handles quoted fields',
                dependsOn: [],
              },
              {
                key: 'T2',
                title: 'Build CLI entrypoint',
                objective: 'Wire CLI to parser',
                acceptance: 'CLI prints stats',
                dependsOn: ['T1'],
              },
              {
                key: 'T3',
                title: 'Write tests & docs',
                objective: 'Add unit tests and README',
                acceptance: 'All tests pass',
                dependsOn: ['T1', 'T2'],
              },
            ]),
            '```',
          ].join('\n'),
        };
      }
      if (req.input.includes('· T1 —')) {
        return {
          text: '## Summary\nImplemented RFC4180 CSV parser.\n\n## Artifacts\n- src/parser.ts',
        };
      }
      if (req.input.includes('· T2 —')) {
        return {
          text: '## Summary\nWired CLI flags and JSON output.\n\n## Artifacts\n- src/cli.ts',
        };
      }
      return {
        text: '## Summary\nVerified parser & CLI tests green.\n\n## Artifacts\n- tests/csv.test.ts\n- README.md',
      };
    });

    app = setupConfiguredApp(bridge);
    app.domains.create({ slug: 'work', name: 'Work' });
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'work',
      title: 'CSV Tool',
      goal: 'Build CSV stats tool',
      useWorktree: false,
    });
    app.store.createSessionPlan({
      workSessionId: ws.id,
      markdown: VALID_PLAN_V1,
      sections: {
        analysis: 'Need CSV parser',
        steps: 'T1 parser, T2 CLI, T3 tests',
        risks: 'Quoted commas',
        acceptance: 'All green',
      },
    });
    app.workSessions.approvePlan(ws.code);

    const split = await app.sessionTasks.splitSessionWithAgent(ws.code);
    expect(split.tasks.map((t) => t.key)).toEqual(['T1', 'T2', 'T3']);

    // Bind 3 DISTINCT harness/agent + model combinations!
    app.sessionTasks.assignTaskWorker(ws.code, 'T1', {
      harnessKind: 'native',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      permissionMode: 'auto',
    });
    app.sessionTasks.assignTaskWorker(ws.code, 'T2', {
      harnessKind: 'acp',
      acpAgentId: 'opencode',
      model: 'claude-sonnet-4',
      permissionMode: 'auto',
    });
    app.sessionTasks.assignTaskWorker(ws.code, 'T3', {
      harnessKind: 'pi',
      providerId: 'anthropic',
      model: 'claude-3-7-sonnet',
      permissionMode: 'auto',
    });

    const run = await app.sessionTasks.runSessionTasks(ws.code, { concurrency: 2 });
    expect(run.session.status).toBe('done');
    expect(run.failedKeys).toEqual([]);
    expect(run.tasks.every((t) => t.status === 'done')).toBe(true);

    // Inspect actual executed bindings for T1, T2, T3 (calls[0] was split)
    const t1Call = bridge.calls[1]!;
    const t2Call = bridge.calls[2]!;
    const t3Call = bridge.calls[3]!;

    expect(t1Call.binding.harnessKind).toBe('native');
    expect(t1Call.binding.providerId).toBe('openai');
    expect(t1Call.binding.model).toBe('gpt-4o-mini');

    expect(t2Call.binding.harnessKind).toBe('acp');
    expect(t2Call.binding.acpAgentId).toBe('opencode');
    expect(t2Call.binding.model).toBe('claude-sonnet-4');
    // T2 must receive T1's handoff summary & artifact!
    expect(t2Call.input).toContain('Implemented RFC4180 CSV parser.');
    expect(t2Call.input).toContain('src/parser.ts');

    expect(t3Call.binding.harnessKind).toBe('pi');
    expect(t3Call.binding.providerId).toBe('anthropic');
    expect(t3Call.binding.model).toBe('claude-3-7-sonnet');
    // T3 must receive both T1 and T2 handoffs!
    expect(t3Call.input).toContain('src/parser.ts');
    expect(t3Call.input).toContain('src/cli.ts');
  });

  it('supports failure handling, switching agent+model on retry, and $attach interactive takeover', async () => {
    let t1Attempts = 0;
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('· T1 —')) {
        t1Attempts += 1;
        if (req.binding.model === 'gpt-4o-mini') throw new Error('Simulated timeout on weak model');
        return { text: '## Summary\nFixed T1 on stronger model.\n\n## Artifacts\n- fix.ts' };
      }
      if (req.input.includes('Please add edge-case guard')) {
        return { text: 'Added null guard in T1 session.' };
      }
      return { text: '## Summary\nT2 completed after T1 recovery.' };
    });

    app = setupConfiguredApp(bridge);
    const ws = app.workSessions.createWorkSession({
      domainSlug: 'default',
      title: 'Recovery Demo',
      goal: 'Test retry and attach',
      useWorktree: false,
    });
    app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T1',
      title: 'First step',
      objective: 'Do T1',
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o-mini' },
    });
    app.sessionTasks.addExecutableTask(ws.code, {
      key: 'T2',
      title: 'Dependent step',
      objective: 'Do T2',
      dependsOn: ['T1'],
      binding: { harnessKind: 'acp', acpAgentId: 'opencode', model: 'claude-sonnet-4' },
    });

    // First run retries T1 up to 2 times on gpt-4o-mini (3 attempts total), then pauses and does NOT execute T2
    const firstRun = await app.sessionTasks.runSessionTasks(ws.code);
    expect(firstRun.session.status).toBe('paused');
    expect(firstRun.pausedByRetryExhaustion).toBe(true);
    expect(firstRun.failedKeys).toEqual(['T1']);
    expect(t1Attempts).toBe(3);
    expect(firstRun.tasks.find((t) => t.key === 'T2')?.status).toBe('pending');

    // User switches T1 to pi:anthropic@claude-sonnet-4 and manually retries
    app.sessionTasks.assignTaskWorker(ws.code, 'T1', {
      harnessKind: 'pi',
      providerId: 'anthropic',
      model: 'claude-sonnet-4',
    });
    const retried = await app.sessionTasks.retryTask(ws.code, 'T1');
    expect(retried.task.status).toBe('done');
    expect(retried.task.attempts).toBe(1);
    expect(bridge.calls[3]?.binding.harnessKind).toBe('pi');
    expect(bridge.calls[3]?.binding.providerId).toBe('anthropic');
    expect(bridge.calls[3]?.binding.model).toBe('claude-sonnet-4');

    // Interactive $attach conversation on T1 retains history
    const attachReply = await app.sessionTasks.chatWithTaskWorker(
      ws.code,
      'T1',
      'Please add edge-case guard',
    );
    expect(attachReply.reply.content).toContain('Added null guard');
    expect(app.chat.listMessages(retried.task.workerSessionId!).length).toBeGreaterThanOrEqual(4);

    // Resuming runSessionTasks now executes T2 and completes the work session
    const resumed = await app.sessionTasks.runSessionTasks(ws.code);
    expect(resumed.session.status).toBe('done');
    expect(resumed.tasks.every((t) => t.status === 'done')).toBe(true);
  });

  it('guards local workspace tools against path traversal outside cwd', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-tools-'));
    try {
      const tools = createLocalWorkspaceTools({ cwd: tmpDir, allowWriteAndExec: true });
      const writeTool = tools.find((t) => t.name === 'write_file')!;
      const readTool = tools.find((t) => t.name === 'read_file')!;
      const ctx = { runId: 'r1', signal: new AbortController().signal };

      const escaped = await writeTool.execute({ path: '../escape.txt', content: 'bad' }, ctx);
      expect(escaped.isError).toBe(true);
      expect(escaped.content).toMatch(/escapes workspace root/);

      const okWrite = await writeTool.execute({ path: 'sub/hello.txt', content: 'hello orc' }, ctx);
      expect(okWrite.isError).toBe(false);

      const okRead = await readTool.execute({ path: 'sub/hello.txt' }, ctx);
      expect(okRead.isError).toBe(false);
      expect(okRead.content).toBe('hello orc');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('wires CLI commands end-to-end with --json output', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orc-cli-'));
    const bridge = new FakeBridge(async () => ({ text: VALID_PLAN_V1 }));
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;

    try {
      const cliFactory = () =>
        buildCli(() =>
          createOrcApp({
            orcHome: tmpHome,
            secrets: new MemorySecretStore(),
            bridge,
          }),
        );

      await cliFactory().parseAsync([
        'node',
        'orc',
        'provider',
        'add',
        'openai',
        '--kind',
        'openai-compatible',
        '--base-url',
        'https://api.openai.com/v1',
        '--model',
        'gpt-4o',
        '-y',
        '--json',
      ]);
      chunks.length = 0;

      await cliFactory().parseAsync([
        'node',
        'orc',
        'session',
        'new',
        'CLI Smoke Session',
        '--goal',
        'Verify CLI JSON pipeline',
        '--no-worktree',
        '--json',
      ]);
      const createdSession = JSON.parse(chunks.join('')) as { code: string };
      expect(createdSession.code).toBe('S-1');
      chunks.length = 0;

      await cliFactory().parseAsync(['node', 'orc', 'session', 'plan', 'S-1', '--json']);
      const planned = JSON.parse(chunks.join('')) as {
        plan: { version: number };
        session: { status: string };
      };
      expect(planned.plan.version).toBe(1);
      expect(planned.session.status).toBe('waiting');
    } finally {
      process.stdout.write = origWrite;
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });
});
