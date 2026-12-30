import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecuteAgentRequest } from '../src/adapters/harnix/bridge.js';
import { createOrcApp, type OrcApp } from '../src/app/orc-app.js';
import {
  captureTaskHandoffEvidence,
  evaluateUpstreamHandoffs,
} from '../src/domain/artifact-handoff.js';
import { resolveArtifactHandoffEnabled } from '../src/domain/efficiency-flags.js';
import { computeContentVersion } from '../src/domain/symbol-reader.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const openApps: OrcApp[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedProviders(app: OrcApp): void {
  app.agents.addProvider({
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-key-s188-b2',
    defaultModel: 'gpt-5',
    models: ['gpt-5', 'gpt-5-mini'],
    enabled: true,
  });
  app.agents.useProvider('openai');
  app.agents.setDefaultHarnessKind('native');
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('S-188 Phase 3 Batch 2 B2: structured upstream artifact handoff & staleness detection', () => {
  it('passes structured upstream conclusion, file+line ranges, contentVersion, evidence refs, and unresolved items while preserving user constraints', async () => {
    const dir = await makeTempDir('orc-s188-b2-handoff-');
    const billingPath = path.join(dir, 'src/billing.ts');
    await fs.mkdir(path.dirname(billingPath), { recursive: true });
    const billingSource = [
      'export function settleInvoice(cents: number): number {',
      '  if (cents < 0) throw new Error("invalid");',
      '  return Math.round(cents * 1.05);',
      '}',
      '',
    ].join('\n');
    await fs.writeFile(billingPath, billingSource, 'utf8');
    const expectedVersion = computeContentVersion(billingSource);

    const capturedBriefs: string[] = [];
    let callIndex = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      capturedBriefs.push(req.input);
      callIndex += 1;
      if (callIndex === 1) {
        return {
          text: [
            '## Summary',
            'Located tax rounding logic in src/billing.ts:L1-L4; negative amounts throw.',
            '',
            '## Evidence',
            '- vitest run tests/billing.test.ts passed (4/4)',
            '',
            '## Unresolved',
            '- Confirm whether zero-cent invoices bypass rounding',
            '',
            '## Artifacts',
            '- src/billing.ts:L1-L4',
          ].join('\n'),
        };
      }
      return { text: '## Summary\nImplemented fix.\n## Artifacts\n- src/billing.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B2 Handoff test',
      goal: 'ORIGINAL_USER_CONSTRAINT_NEVER_DROP_TAX_PRECISION',
      cwd: dir,
    });
    app.checkpoints.saveCheckpoint(ws.id, {
      stage: 'active',
      confirmedIntent: 'CONFIRMED_INTENT_KEEP_BACKWARD_COMPAT',
      criterion: 'All billing tests pass',
      decisions: ['DECISION_DO_NOT_CHANGE_SCHEMA'],
      blockers: [],
      nextAction: 'run fixer',
      contextSummary: 'active',
    });

    const exploreTask = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'EXPLORE',
      title: 'Inspect billing logic',
      objective: 'Locate settlement rounding',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'FIX',
      title: 'Fix rounding',
      objective: 'Update rounding safely',
      roleId: 'fixer',
      dependsOn: ['EXPLORE'],
    });

    await app.sessionTasks.runTask(ws.id, 'EXPLORE');

    // Add a pending worker proposal attributed to EXPLORE to verify unresolved propagation
    app.sessionTasks.proposeDynamicTask(ws.id, {
      proposedByTaskRef: 'EXPLORE',
      title: 'Audit refund rounding edge case',
      objective: 'Check refund path',
    });

    // Verify captured in-session record
    const captured = app.sessionTasks.getCapturedTaskHandoff(exploreTask.id, {
      workSessionId: ws.id,
      domainId: ws.domainId,
    });
    expect(captured).toBeDefined();
    expect(captured!.files).toHaveLength(1);
    expect(captured!.files[0]!.relativePath).toBe('src/billing.ts');
    expect(captured!.files[0]!.startLine).toBe(1);
    expect(captured!.files[0]!.endLine).toBe(4);
    expect(captured!.files[0]!.capturedVersion).toBe(expectedVersion);

    await app.sessionTasks.runTask(ws.id, 'FIX');
    const fixBrief = capturedBriefs[1]!;

    // User original request and confirmed constraints strictly preserved
    expect(fixBrief).toContain('ORIGINAL_USER_CONSTRAINT_NEVER_DROP_TAX_PRECISION');
    expect(fixBrief).toContain('CONFIRMED_INTENT_KEEP_BACKWARD_COMPAT');
    expect(fixBrief).toContain('DECISION_DO_NOT_CHANGE_SCHEMA');

    // Structured upstream handoff fields present
    expect(fixBrief).toContain('## Upstream Results');
    expect(fixBrief).toContain('Structured Upstream Handoff');
    expect(fixBrief).toContain('[EXPLORE] Inspect billing logic (done)');
    expect(fixBrief).toContain(`src/billing.ts:L1-L4 [v=${expectedVersion}, stale=false]`);
    expect(fixBrief).toContain('vitest run tests/billing.test.ts passed');
    expect(fixBrief).toContain('Confirm whether zero-cent invoices bypass rounding');
    expect(fixBrief).toContain('pending proposal');
    expect(fixBrief).toContain('Audit refund rounding edge case');
  });

  it('marks modified and deleted upstream files as stale=true when disk state changes before downstream run', async () => {
    const dir = await makeTempDir('orc-s188-b2-stale-');
    const modPath = path.join(dir, 'src/rate.ts');
    const delPath = path.join(dir, 'src/temp-helper.ts');
    await fs.mkdir(path.dirname(modPath), { recursive: true });
    const v1Content = 'export const RATE = 1.05;\n';
    await fs.writeFile(modPath, v1Content, 'utf8');
    await fs.writeFile(delPath, 'export const TMP = true;\n', 'utf8');
    const v1Hash = computeContentVersion(v1Content);

    const capturedBriefs: string[] = [];
    let step = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      capturedBriefs.push(req.input);
      step += 1;
      if (step === 1) {
        return {
          text: [
            '## Summary',
            'Captured rate constant and temp helper.',
            '## Artifacts',
            '- src/rate.ts:L1-L1',
            '- src/temp-helper.ts',
          ].join('\n'),
        };
      }
      return { text: '## Summary\nRe-read fresh files and completed.\n## Artifacts\n- src/rate.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B2 Stale test',
      goal: 'Detect stale upstream files',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'UP',
      title: 'Explore rate',
      objective: 'Read rate files',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DOWN',
      title: 'Update rate',
      objective: 'Modify rate safely',
      roleId: 'fixer',
      dependsOn: ['UP'],
    });

    await app.sessionTasks.runTask(ws.id, 'UP');

    // Mutate one file and delete the other after upstream completed
    const v2Content = 'export const RATE = 1.12;\n// updated externally\n';
    await fs.writeFile(modPath, v2Content, 'utf8');
    await fs.rm(delPath);
    const v2Hash = computeContentVersion(v2Content);
    expect(v2Hash).not.toBe(v1Hash);

    await app.sessionTasks.runTask(ws.id, 'DOWN');
    const downBrief = capturedBriefs[1]!;

    expect(downBrief).toContain(
      `src/rate.ts:L1 [v=${v1Hash}->${v2Hash}, stale=true [modified — re-read source]]`,
    );
    expect(downBrief).toContain('src/temp-helper.ts');
    expect(downBrief).toContain('stale=true [deleted — re-check workspace]');
  });

  it('forbids cross-domain handoff reuse even when sharing the same workspace directory', async () => {
    const dir = await makeTempDir('orc-s188-b2-xdom-');
    const sharedFile = path.join(dir, 'src/shared.ts');
    await fs.mkdir(path.dirname(sharedFile), { recursive: true });
    await fs.writeFile(sharedFile, 'export const SHARED = 1;\n', 'utf8');

    const capturedBriefs: string[] = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      capturedBriefs.push(req.input);
      return {
        text: [
          '## Summary',
          'DOMAIN_A_SECRET_FINDING_SHOULD_NOT_LEAK',
          '## Evidence',
          '- DOMAIN_A_PRIVATE_EVIDENCE',
          '## Artifacts',
          '- src/shared.ts:L1-L1',
        ].join('\n'),
      };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const domA = app.domains.create({ slug: 'alpha', name: 'Alpha', cwd: dir });
    const domB = app.domains.create({ slug: 'beta', name: 'Beta', cwd: dir });

    const wsA = app.workSessions.createWorkSession({
      domainSlug: domA.slug,
      title: 'Alpha session',
      goal: 'Alpha goal',
      cwd: dir,
    });
    const tA = app.sessionTasks.upsertTask('work_session', wsA.id, {
      key: 'T1',
      title: 'Alpha task',
      objective: 'Analyze in Alpha',
      roleId: 'explorer',
    });
    await app.sessionTasks.runTask(wsA.id, 'T1');

    // Service getter blocks cross-domain lookup
    expect(
      app.sessionTasks.getCapturedTaskHandoff(tA.id, { domainId: domA.id }),
    ).toBeDefined();
    expect(
      app.sessionTasks.getCapturedTaskHandoff(tA.id, { domainId: domB.id }),
    ).toBeUndefined();

    // Direct evaluateUpstreamHandoffs strictly rejects captured evidence from another domain
    const wsB = app.workSessions.createWorkSession({
      domainSlug: domB.slug,
      title: 'Beta session',
      goal: 'Beta goal',
      cwd: dir,
    });
    const tBUp = app.sessionTasks.upsertTask('work_session', wsB.id, {
      key: 'T1',
      title: 'Beta upstream',
      objective: 'Beta own task',
      roleId: 'explorer',
    });
    const tBDown = app.sessionTasks.upsertTask('work_session', wsB.id, {
      key: 'T2',
      title: 'Beta downstream',
      objective: 'Beta follow-up',
      roleId: 'fixer',
      dependsOn: ['T1'],
    });

    const poisonedCaptured = captureTaskHandoffEvidence({
      workSessionId: wsA.id,
      domainId: domA.id,
      workspaceRoot: dir,
      task: { ...tBUp, summary: 'CROSS_DOMAIN_POISON', artifacts: ['src/shared.ts'] },
      rawOutput: '## Summary\nCROSS_DOMAIN_POISON\n## Evidence\n- CROSS_DOMAIN_LEAK',
    });
    const mapWithPoison = new Map([[tBUp.id, poisonedCaptured]]);
    const evalB = evaluateUpstreamHandoffs({
      workSessionId: wsB.id,
      domainId: domB.id,
      workspaceRoot: dir,
      task: tBDown,
      allTasks: [tBUp, tBDown],
      capturedByTaskId: mapWithPoison,
    });
    expect(evalB).toHaveLength(1);
    expect(evalB[0]!.conclusion).not.toContain('CROSS_DOMAIN_POISON');
    expect(evalB[0]!.evidenceRefs.join(' ')).not.toContain('CROSS_DOMAIN_LEAK');

    // End-to-end: running Beta downstream task does not leak Alpha's T1 findings
    await app.sessionTasks.runTask(wsB.id, 'T2');
    const betaBrief = capturedBriefs[1]!;
    expect(betaBrief).not.toContain('DOMAIN_A_SECRET_FINDING_SHOULD_NOT_LEAK');
    expect(betaBrief).not.toContain('DOMAIN_A_PRIVATE_EVIDENCE');
  });

  it('preserves independent reviewer isolation by marking upstream claims unverified and requiring disk verification', async () => {
    const dir = await makeTempDir('orc-s188-b2-review-');
    const implPath = path.join(dir, 'src/auth.ts');
    await fs.mkdir(path.dirname(implPath), { recursive: true });
    await fs.writeFile(implPath, 'export function verify() { return true; }\n', 'utf8');

    const capturedBriefs: string[] = [];
    let idx = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      capturedBriefs.push(req.input);
      idx += 1;
      if (idx === 1) {
        return {
          text: '## Summary\nEverything is 100% bug-free.\n## Artifacts\n- src/auth.ts:L1-L1',
        };
      }
      return { text: '## Summary\nReviewed independently.\n## Artifacts\n- src/auth.ts' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B2 Review isolation',
      goal: 'USER_SECURITY_REQUIREMENT_VERIFY_AUTH',
      cwd: dir,
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'IMPL',
      title: 'Implement auth',
      objective: 'Add verify helper',
      roleId: 'fixer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'REVIEW',
      title: 'Independent security review',
      objective: 'Review auth implementation',
      roleId: 'reviewer',
      dependsOn: ['IMPL'],
    });

    await app.sessionTasks.runTask(ws.id, 'IMPL');
    await app.sessionTasks.runTask(ws.id, 'REVIEW');

    const reviewBrief = capturedBriefs[1]!;
    expect(reviewBrief).toContain('USER_SECURITY_REQUIREMENT_VERIFY_AUTH');
    expect(reviewBrief).toContain('Independent Review Isolation');
    expect(reviewBrief).toContain('upstreamClaim(unverified): Everything is 100% bug-free.');
    expect(reviewBrief).toContain('src/auth.ts:L1');
  });

  it('supports ORC_EXP_ARTIFACT_HANDOFF=0 rollback switch cleanly', async () => {
    expect(resolveArtifactHandoffEnabled({ env: {} })).toBe(true);
    expect(resolveArtifactHandoffEnabled({ env: { ORC_EXP_ARTIFACT_HANDOFF: '0' } })).toBe(false);
    expect(resolveArtifactHandoffEnabled({ env: { ORC_EXP_ARTIFACT_HANDOFF: 'off' } })).toBe(false);
    expect(resolveArtifactHandoffEnabled({ env: { ORC_EXP_ARTIFACT_HANDOFF: '1' } })).toBe(true);

    const dir = await makeTempDir('orc-s188-b2-rollback-');
    const filePath = path.join(dir, 'src/mod.ts');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, 'export const X = 1;\n', 'utf8');

    const capturedBriefs: string[] = [];
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      capturedBriefs.push(req.input);
      return {
        text: '## Summary\nLegacy upstream summary.\n## Artifacts\n- src/mod.ts:L1-L1',
      };
    });

    const app = createOrcApp({
      dbPath: ':memory:',
      homeDir: dir,
      bridge,
      env: { ORC_EXP_ARTIFACT_HANDOFF: '0' },
    });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B2 Rollback',
      goal: 'Rollback test',
      cwd: dir,
    });
    const up = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'UP',
      title: 'Upstream',
      objective: 'Run upstream',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DOWN',
      title: 'Downstream',
      objective: 'Run downstream',
      roleId: 'fixer',
      dependsOn: ['UP'],
    });

    await app.sessionTasks.runTask(ws.id, 'UP');
    expect(app.sessionTasks.getCapturedTaskHandoff(up.id)).toBeUndefined();

    await app.sessionTasks.runTask(ws.id, 'DOWN');
    const downBrief = capturedBriefs[1]!;
    expect(downBrief).toContain('## Upstream Results');
    expect(downBrief).toContain('- [UP] Upstream (done): Legacy upstream summary. | artifacts: src/mod.ts:L1-L1');
    expect(downBrief).not.toContain('Structured Upstream Handoff');
    expect(downBrief).not.toContain('stale=');
  });

  it('marks >512 KiB existing files as staleReason=unverified (not deleted)', async () => {
    const dir = await makeTempDir('orc-s188-b2-large-');
    const hugePath = path.join(dir, 'src/huge-bundle.ts');
    await fs.mkdir(path.dirname(hugePath), { recursive: true });
    await fs.writeFile(hugePath, `export const BIG = "${'a'.repeat(530 * 1024)}";\n`, 'utf8');

    const capturedBriefs: string[] = [];
    let step = 0;
    const bridge = new FakeBridge(async (req: ExecuteAgentRequest) => {
      capturedBriefs.push(req.input);
      step += 1;
      if (step === 1) {
        return {
          text: [
            '## Summary',
            'Located symbol in large generated bundle.',
            '## Artifacts',
            '- src/huge-bundle.ts:L1-L1',
          ].join('\n'),
        };
      }
      return { text: '## Summary\nChecked target range.' };
    });

    const app = createOrcApp({ dbPath: ':memory:', homeDir: dir, bridge });
    openApps.push(app);
    seedProviders(app);

    const ws = app.workSessions.createWorkSession({
      title: 'B2 large file unverified',
      goal: 'Distinguish too_large from deleted',
      cwd: dir,
    });
    const up = app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'UP_BIG',
      title: 'Inspect huge file',
      objective: 'Check src/huge-bundle.ts',
      roleId: 'explorer',
    });
    app.sessionTasks.upsertTask('work_session', ws.id, {
      key: 'DOWN_BIG',
      title: 'Use huge file ref',
      objective: 'Inspect src/huge-bundle.ts range',
      roleId: 'fixer',
      dependsOn: ['UP_BIG'],
    });

    await app.sessionTasks.runTask(ws.id, 'UP_BIG');
    const captured = app.sessionTasks.getCapturedTaskHandoff(up.id);
    expect(captured?.files[0]?.stale).toBe(true);
    expect(captured?.files[0]?.staleReason).toBe('unverified');

    const evaluated = evaluateUpstreamHandoffs({
      workSessionId: ws.id,
      domainId: ws.domainId,
      workspaceRoot: dir,
      task: app.store.getSessionTaskByKey('work_session', ws.id, 'DOWN_BIG')!,
      allTasks: app.store.listSessionTasks('work_session', ws.id),
      capturedByTaskId: new Map([[up.id, captured!]]),
    });
    expect(evaluated[0]?.files[0]?.stale).toBe(true);
    expect(evaluated[0]?.files[0]?.staleReason).toBe('unverified');

    await app.sessionTasks.runTask(ws.id, 'DOWN_BIG');
    const downBrief = capturedBriefs[1]!;
    expect(downBrief).toContain('stale=true [unverified');
    expect(downBrief).not.toContain('[deleted');
  });
});
