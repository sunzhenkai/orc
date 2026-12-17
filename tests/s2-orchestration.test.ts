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

describe('S2: task planning, heterogeneous multi-subtask DAG, handoff, retry & takeover', () => {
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

  it('promotes general chat to task, auto-repairs incomplete plan, revises, and approves', async () => {
    const bridge = new FakeBridge(async (_req, idx) => {
      if (idx === 0) return { text: 'Let us analyze this CSV tool requirement.' };
      if (idx === 1) return { text: '## 问题分析\n缺少其余三节内容。' }; // Incomplete -> triggers repair
      if (idx === 2) return { text: VALID_PLAN_V1 };
      return { text: VALID_PLAN_V2 };
    });
    app = setupConfiguredApp(bridge);
    app.domains.use('work');

    const chatSession = app.chat.createChatSession({ domainSlug: 'work' });
    await app.chat.sendMessage({ sessionId: chatSession.id, input: '我想做一个 CSV 统计工具' });

    const task = app.planner.promoteSessionToTask(chatSession.id, { title: 'CSV Stats CLI' });
    expect(task.code).toBe('W-1');
    expect(task.originSessionId).toBe(chatSession.id);
    expect(task.problem).toContain('CSV 统计工具');

    const planned = await app.planner.generatePlan(task.code);
    expect(planned.task.status).toBe('plan_ready');
    expect(planned.plan.version).toBe(1);
    expect(planned.plan.sections.acceptance).toContain('单元测试全部通过');
    // Confirmed 1 repair turn happened
    expect(bridge.calls.length).toBe(3);

    const revised = await app.planner.revisePlan(task.code, '增加 --json 输出支持');
    expect(revised.plan.version).toBe(2);
    expect(revised.plan.sections.steps).toContain('--json');

    const approved = app.planner.approvePlan(task.code);
    expect(approved.task.status).toBe('approved');
    expect(approved.plan.status).toBe('approved');
  });

  it('splits plan into DAG, runs heterogeneous agent+model per subtask with upstream handoff', async () => {
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Decompose Plan')) {
        return {
          text: [
            'Here is the decomposition:',
            '```json',
            JSON.stringify([
              {
                key: 'S1',
                title: 'Build CSV parser',
                objective: 'Create src/parser.ts',
                acceptance: 'Parser handles quoted fields',
                dependsOn: [],
              },
              {
                key: 'S2',
                title: 'Build CLI entrypoint',
                objective: 'Wire CLI to parser',
                acceptance: 'CLI prints stats',
                dependsOn: ['S1'],
              },
              {
                key: 'S3',
                title: 'Write tests & docs',
                objective: 'Add unit tests and README',
                acceptance: 'All tests pass',
                dependsOn: ['S1', 'S2'],
              },
            ]),
            '```',
          ].join('\n'),
        };
      }
      if (req.input.includes('Your Subtask (S1:')) {
        return {
          text: '## Summary\nImplemented RFC4180 CSV parser.\nARTIFACTS: src/parser.ts',
        };
      }
      if (req.input.includes('Your Subtask (S2:')) {
        return {
          text: '## Summary\nWired CLI flags and JSON output.\nARTIFACTS: src/cli.ts',
        };
      }
      return {
        text: '## Summary\nVerified parser & CLI tests green.\nARTIFACTS: tests/csv.test.ts, README.md',
      };
    });

    app = setupConfiguredApp(bridge);
    const task = app.planner.createTask({
      domainSlug: 'work',
      title: 'CSV Tool',
      problem: 'Build CSV stats tool',
    });
    app.store.createTaskPlan({
      taskId: task.id,
      markdown: VALID_PLAN_V1,
      sections: {
        analysis: 'Need CSV parser',
        steps: 'S1 parser, S2 CLI, S3 tests',
        risks: 'Quoted commas',
        acceptance: 'All green',
      },
    });
    app.planner.approvePlan(task.code);

    const split = await app.orchestrator.splitTaskWithAgent(task.code);
    expect(split.subtasks.map((s) => s.key)).toEqual(['S1', 'S2', 'S3']);

    // Bind 3 DISTINCT harness/agent + model combinations!
    app.orchestrator.assignSubtask(task.code, 'S1', {
      harnessKind: 'native',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      permissionMode: 'auto',
    });
    app.orchestrator.assignSubtask(task.code, 'S2', {
      harnessKind: 'acp',
      acpAgentId: 'opencode',
      model: 'claude-sonnet-4',
      permissionMode: 'auto',
    });
    app.orchestrator.assignSubtask(task.code, 'S3', {
      harnessKind: 'pi',
      providerId: 'anthropic',
      model: 'claude-3-7-sonnet',
      permissionMode: 'auto',
    });

    const run = await app.orchestrator.runTask(task.code, { concurrency: 2 });
    expect(run.task.status).toBe('completed');
    expect(run.failedKeys).toEqual([]);
    expect(run.subtasks.every((s) => s.status === 'completed')).toBe(true);

    // Inspect actual executed bindings for S1, S2, S3 (calls[0] was split)
    const s1Call = bridge.calls[1]!;
    const s2Call = bridge.calls[2]!;
    const s3Call = bridge.calls[3]!;

    expect(s1Call.binding.harnessKind).toBe('native');
    expect(s1Call.binding.providerId).toBe('openai');
    expect(s1Call.binding.model).toBe('gpt-4o-mini');

    expect(s2Call.binding.harnessKind).toBe('acp');
    expect(s2Call.binding.acpAgentId).toBe('opencode');
    expect(s2Call.binding.model).toBe('claude-sonnet-4');
    // S2 must receive S1's handoff summary & artifact!
    expect(s2Call.input).toContain('Implemented RFC4180 CSV parser.');
    expect(s2Call.input).toContain('src/parser.ts');

    expect(s3Call.binding.harnessKind).toBe('pi');
    expect(s3Call.binding.providerId).toBe('anthropic');
    expect(s3Call.binding.model).toBe('claude-3-7-sonnet');
    // S3 must receive both S1 and S2 handoffs!
    expect(s3Call.input).toContain('src/parser.ts');
    expect(s3Call.input).toContain('src/cli.ts');
  });

  it('supports failure handling, switching agent+model on retry, and /attach interactive takeover', async () => {
    let s1Attempts = 0;
    const bridge = new FakeBridge(async (req) => {
      if (req.input.includes('Your Subtask (S1:')) {
        s1Attempts += 1;
        if (s1Attempts === 1) throw new Error('Simulated timeout on weak model');
        return { text: '## Summary\nFixed S1 on stronger model.\nARTIFACTS: fix.ts' };
      }
      if (req.input.includes('Please add edge-case guard')) {
        return { text: 'Added null guard in S1 session.' };
      }
      return { text: '## Summary\nS2 completed after S1 recovery.' };
    });

    app = setupConfiguredApp(bridge);
    const task = app.planner.createTask({
      domainSlug: 'personal',
      title: 'Recovery Demo',
      problem: 'Test retry and attach',
    });
    app.orchestrator.addSubtask(task.code, {
      key: 'S1',
      title: 'First step',
      objective: 'Do S1',
      binding: { harnessKind: 'native', providerId: 'openai', model: 'gpt-4o-mini' },
    });
    app.orchestrator.addSubtask(task.code, {
      key: 'S2',
      title: 'Dependent step',
      objective: 'Do S2',
      dependsOn: ['S1'],
      binding: { harnessKind: 'acp', acpAgentId: 'opencode', model: 'claude-sonnet-4' },
    });

    // First run fails at S1 and does NOT execute S2
    const firstRun = await app.orchestrator.runTask(task.code);
    expect(firstRun.task.status).toBe('failed');
    expect(firstRun.failedKeys).toEqual(['S1']);
    expect(firstRun.subtasks.find((s) => s.key === 'S2')?.status).toBe('pending');

    // Retry S1 switching to anthropic/claude-sonnet-4
    const retried = await app.orchestrator.retrySubtask(task.code, 'S1', {
      newBinding: { harnessKind: 'pi', providerId: 'anthropic', model: 'claude-sonnet-4' },
    });
    expect(retried.subtask.status).toBe('completed');
    expect(retried.subtask.attempts).toBe(2);

    // Interactive /attach conversation on S1 retains history
    const attachReply = await app.orchestrator.chatWithSubtask(
      task.code,
      'S1',
      'Please add edge-case guard',
    );
    expect(attachReply.reply.content).toContain('Added null guard');
    expect(app.chat.listMessages(retried.subtask.sessionId).length).toBeGreaterThanOrEqual(4);

    // Resuming runTask now executes S2 and completes the task
    const resumed = await app.orchestrator.runTask(task.code);
    expect(resumed.task.status).toBe('completed');
    expect(resumed.subtasks.every((s) => s.status === 'completed')).toBe(true);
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
        '--json',
      ]);
      chunks.length = 0;

      await cliFactory().parseAsync([
        'node',
        'orc',
        'task',
        'new',
        'CLI Smoke Task',
        '--problem',
        'Verify CLI JSON pipeline',
        '--json',
      ]);
      const createdTask = JSON.parse(chunks.join('')) as { code: string };
      expect(createdTask.code).toBe('P-1');
      chunks.length = 0;

      await cliFactory().parseAsync(['node', 'orc', 'task', 'plan', 'P-1', '--json']);
      const planned = JSON.parse(chunks.join('')) as { plan: { version: number }; task: { status: string } };
      expect(planned.plan.version).toBe(1);
      expect(planned.task.status).toBe('plan_ready');
    } finally {
      process.stdout.write = origWrite;
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });
});
