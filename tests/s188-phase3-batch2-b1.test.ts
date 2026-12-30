import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPermissionPolicyHandler } from '../src/domain/permission-policy.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { resolveSymbolReadEnabled } from '../src/domain/efficiency-flags.js';
import {
  codeOutline,
  readSymbol,
  SymbolReadError,
} from '../src/domain/symbol-reader.js';
import {
  AgentPluginRegistry,
  createSymbolReadPlugin,
  registerBuiltInReadOnlySymbolTools,
} from '../src/plugins/registry.js';
import type { AgentPluginContext, RegisteredPluginTool } from '../src/plugins/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'orc-s188-b1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLargeTsSource(): string {
  const parts: string[] = [
    'export interface LedgerEntry {',
    '  readonly id: string;',
    '  readonly amountCents: number;',
    '  readonly createdAt: string;',
    '}',
    '',
    'export type SettlementStatus = "pending" | "settled" | "failed";',
    '',
    'export enum SettlementMode {',
    '  Immediate = "immediate",',
    '  Batch = "batch",',
    '}',
    '',
  ];

  // Add realistic bulk helper functions so file is >35 KiB
  for (let i = 0; i < 65; i += 1) {
    parts.push(`export function computeSegmentMetric${i}(entries: readonly LedgerEntry[]): number {`);
    parts.push(`  let total = ${i};`);
    parts.push('  for (const entry of entries) {');
    parts.push(`    const weight = (entry.amountCents % ${(i % 7) + 2}) + 1;`);
    parts.push('    total += entry.amountCents * weight;');
    parts.push('  }');
    parts.push('  // Padding comment to reflect realistic business validation notes and audit formulas.');
    parts.push('  // Ensures full-file read cost substantially exceeds targeted symbol read.');
    parts.push('  return total;');
    parts.push('}');
    parts.push('');
  }

  parts.push('export class OrderProcessor {');
  parts.push('  private readonly mode: SettlementMode;');
  parts.push('');
  parts.push('  constructor(mode: SettlementMode) {');
  parts.push('    this.mode = mode;');
  parts.push('  }');
  parts.push('');
  parts.push('  get currentMode(): SettlementMode {');
  parts.push('    return this.mode;');
  parts.push('  }');
  parts.push('');
  parts.push('  async settleBatch(entries: readonly LedgerEntry[]): Promise<SettlementStatus> {');
  parts.push('    if (entries.length === 0) {');
  parts.push('      return "settled";');
  parts.push('    }');
  parts.push('    const sum = entries.reduce((acc, item) => acc + item.amountCents, 0);');
  parts.push('    return sum >= 0 ? "settled" : "failed";');
  parts.push('  }');
  parts.push('}');
  parts.push('');

  for (let i = 65; i < 120; i += 1) {
    parts.push(`export function archiveSegmentMetric${i}(entries: readonly LedgerEntry[]): string {`);
    parts.push(`  const prefix = "seg-${i}";`);
    parts.push('  return `${prefix}:${entries.length}`;');
    parts.push('}');
    parts.push('');
  }

  return parts.join('\n');
}

function getTool(tools: readonly RegisteredPluginTool[], name: string): RegisteredPluginTool {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    throw new Error(`Expected tool ${name} to be registered`);
  }
  return tool;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('S-188 Phase 3 Batch 2 B1: symbol-level code reading (code_outline / read_symbol)', () => {
  it('registers code_outline and read_symbol as readonly tools across main, work_session, and task_worker and passes write-gated permission policy', async () => {
    const workspace = makeTempDir('orc-s188-b1-ws-');
    const dataDir = makeTempDir('orc-s188-b1-data-');
    const app = createOrcApp({ dataDir, defaultCwd: workspace });

    try {
      const domain = app.domains.resolve();
      const toolTierByName = new Map<string, RegisteredPluginTool['tier']>();

      for (const mode of ['main', 'work_session', 'task_worker'] as const) {
        const bundle = app.plugins.resolve({
          mode,
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: `ses-${mode}`,
          cwd: workspace,
          permissionMode: 'readonly',
        });
        const outlineTool = getTool(bundle.tools, 'code_outline');
        const readTool = getTool(bundle.tools, 'read_symbol');
        expect(outlineTool.tier).toBe('readonly');
        expect(outlineTool.annotations?.readOnlyHint).toBe(true);
        expect(readTool.tier).toBe('readonly');
        expect(readTool.annotations?.readOnlyHint).toBe(true);
        expect(bundle.systemPrompt).toContain('code_outline');
        expect(bundle.systemPrompt).toContain('read_symbol');
        for (const t of bundle.tools) {
          toolTierByName.set(t.name, t.tier);
        }
      }

      // Verify permission policy treats both tools as read-only even under readonly + phaseGate
      const policy = createPermissionPolicyHandler({
        mode: 'readonly',
        cwd: workspace,
        phaseGate: () => true,
        toolTierResolver: (name) => toolTierByName.get(name),
      });
      const outlineDecision = await policy({
        toolName: 'code_outline',
        rawInput: { path: 'src/sample.ts' },
      });
      const readDecision = await policy({
        toolName: 'read_symbol',
        rawInput: { path: 'src/sample.ts', symbol: 'foo' },
      });
      expect(outlineDecision.outcome).toBe('allow');
      expect(readDecision.outcome).toBe('allow');
    } finally {
      await app.close();
    }
  });

  it('does not assume typescript is in runtime dependencies and supports both typescript-ast and zero-dep structural-fallback identically', async () => {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    expect(pkgJson.dependencies?.['typescript']).toBeUndefined();

    const workspace = makeTempDir('orc-s188-b1-large-');
    const relPath = 'src/processor.ts';
    const fullPath = path.join(workspace, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const source = makeLargeTsSource();
    fs.writeFileSync(fullPath, source, 'utf8');
    const fullBytes = Buffer.byteLength(source, 'utf8');
    expect(fullBytes).toBeGreaterThan(30 * 1024);

    // 1. Default path (typescript-ast in dev environment)
    const astOutline = codeOutline({
      workspaceRoot: workspace,
      filePath: relPath,
      query: 'OrderProcessor',
    });
    expect(astOutline.parserEngine).toBe('typescript-ast');
    expect(astOutline.relativePath).toBe(relPath);
    expect(astOutline.contentVersion).toMatch(/^[0-9a-f]{16}$/u);
    const settleEntry = astOutline.symbols.find((s) => s.qualifiedName === 'OrderProcessor.settleBatch');
    expect(settleEntry).toBeDefined();
    expect(settleEntry!.kind).toBe('method');

    const astRead = readSymbol({
      workspaceRoot: workspace,
      filePath: relPath,
      symbol: 'OrderProcessor.settleBatch',
      expectedVersion: astOutline.contentVersion,
      expectedStartLine: settleEntry!.startLine,
      expectedEndLine: settleEntry!.endLine,
    });
    expect(astRead.relativePath).toBe(relPath);
    expect(astRead.contentVersion).toBe(astOutline.contentVersion);
    expect(astRead.startLine).toBe(settleEntry!.startLine);
    expect(astRead.endLine).toBe(settleEntry!.endLine);
    expect(astRead.snippet).toContain('async settleBatch(entries: readonly LedgerEntry[])');
    expect(astRead.snippet).toContain('return sum >= 0 ? "settled" : "failed";');

    // Verify dramatic byte reduction vs reading full file (outline + symbol read combined)
    const combinedPayloadBytes =
      Buffer.byteLength(JSON.stringify(astOutline), 'utf8') +
      Buffer.byteLength(JSON.stringify(astRead), 'utf8');
    const reductionRatio = 1 - combinedPayloadBytes / fullBytes;
    expect(reductionRatio).toBeGreaterThan(0.8);

    // 2. Zero-dep structural-fallback (simulated runtime without devDependencies/typescript)
    const fallbackOutline = codeOutline({
      workspaceRoot: workspace,
      filePath: relPath,
      query: 'OrderProcessor',
      disableTypeScriptAst: true,
    });
    expect(fallbackOutline.parserEngine).toBe('structural-fallback');
    expect(fallbackOutline.contentVersion).toBe(astOutline.contentVersion);
    const fallbackEntry = fallbackOutline.symbols.find(
      (s) => s.qualifiedName === 'OrderProcessor.settleBatch',
    );
    expect(fallbackEntry).toBeDefined();
    expect(fallbackEntry!.startLine).toBe(settleEntry!.startLine);
    expect(fallbackEntry!.endLine).toBe(settleEntry!.endLine);

    const fallbackRead = readSymbol({
      workspaceRoot: workspace,
      filePath: relPath,
      symbol: 'OrderProcessor.settleBatch',
      expectedVersion: fallbackOutline.contentVersion,
      disableTypeScriptAst: true,
    });
    expect(fallbackRead.parserEngine).toBe('structural-fallback');
    expect(fallbackRead.snippet).toBe(astRead.snippet);
    expect(fallbackRead.startLine).toBe(astRead.startLine);
    expect(fallbackRead.endLine).toBe(astRead.endLine);

    // Verify interface/type/enum/getter extraction in structural-fallback too
    const allFallback = codeOutline({
      workspaceRoot: workspace,
      filePath: relPath,
      limit: 200,
      disableTypeScriptAst: true,
    });
    expect(allFallback.symbols.some((s) => s.name === 'LedgerEntry' && s.kind === 'interface')).toBe(
      true,
    );
    expect(allFallback.symbols.some((s) => s.name === 'SettlementStatus' && s.kind === 'type')).toBe(
      true,
    );
    expect(allFallback.symbols.some((s) => s.name === 'SettlementMode' && s.kind === 'enum')).toBe(
      true,
    );
    expect(
      allFallback.symbols.some(
        (s) => s.qualifiedName === 'OrderProcessor.currentMode' && s.kind === 'getter',
      ),
    ).toBe(true);
  });

  it('uses text-locator for non-TS/JS files without guessing and allows confirmed line ranges', async () => {
    const workspace = makeTempDir('orc-s188-b1-py-');
    const relPath = 'scripts/score.py';
    const fullPath = path.join(workspace, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(
      fullPath,
      [
        'def compute_score(items):',
        '    return sum(items)',
        '',
        'class Scorer:',
        '    def run(self):',
        '        return 42',
      ].join('\n'),
      'utf8',
    );

    const outline = codeOutline({ workspaceRoot: workspace, filePath: relPath });
    expect(outline.parserEngine).toBe('text-locator');
    expect(outline.requiresLocationConfirm).toBe(true);
    expect(outline.symbols.some((s) => s.name === 'compute_score' && s.startLine === 1)).toBe(true);

    // Must not guess declaration boundaries on text-locator files
    expect(() =>
      readSymbol({
        workspaceRoot: workspace,
        filePath: relPath,
        symbol: 'compute_score',
        expectedVersion: outline.contentVersion,
      }),
    ).toThrowError(SymbolReadError);
    try {
      readSymbol({
        workspaceRoot: workspace,
        filePath: relPath,
        symbol: 'compute_score',
        expectedVersion: outline.contentVersion,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(SymbolReadError);
      expect((err as SymbolReadError).code).toBe('LOCATION_CONFIRM_REQUIRED');
    }

    // Confirmed explicit line range with matching contentVersion succeeds
    const confirmed = readSymbol({
      workspaceRoot: workspace,
      filePath: relPath,
      startLine: 1,
      endLine: 2,
      expectedVersion: outline.contentVersion,
    });
    expect(confirmed.snippet).toBe('def compute_score(items):\n    return sum(items)');
    expect(confirmed.startLine).toBe(1);
    expect(confirmed.endLine).toBe(2);
  });

  it('rejects stale contentVersion and stale line ranges after file edits', async () => {
    const workspace = makeTempDir('orc-s188-b1-stale-');
    const relPath = 'src/service.ts';
    const fullPath = path.join(workspace, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(
      fullPath,
      ['export function alpha() {', '  return 1;', '}', '', 'export function beta() {', '  return 2;', '}'].join('\n'),
      'utf8',
    );

    const registry = new AgentPluginRegistry();
    registerBuiltInReadOnlySymbolTools(registry);
    const ctx: AgentPluginContext = {
      mode: 'task_worker',
      domainId: 'dom-1',
      domainSlug: 'personal',
      sessionId: 'ses-1',
      cwd: workspace,
      permissionMode: 'readonly',
    };
    const tools = registry.resolve(ctx).tools;
    const outlineTool = getTool(tools, 'code_outline');
    const readTool = getTool(tools, 'read_symbol');

    const outlineRes = await outlineTool.execute({ path: relPath });
    expect(outlineRes.isError).toBe(false);
    const outline = JSON.parse(outlineRes.content) as ReturnType<typeof codeOutline>;
    const betaBefore = outline.symbols.find((s) => s.name === 'beta')!;
    expect(betaBefore.startLine).toBe(5);
    expect(betaBefore.endLine).toBe(7);

    // Edit file: prepend 3 comment lines above alpha/beta
    fs.writeFileSync(
      fullPath,
      [
        '// header line 1',
        '// header line 2',
        '// header line 3',
        'export function alpha() {',
        '  return 1;',
        '}',
        '',
        'export function beta() {',
        '  return 2;',
        '}',
      ].join('\n'),
      'utf8',
    );

    // 1. Old contentVersion -> STALE_VERSION
    const staleVersionRes = await readTool.execute({
      path: relPath,
      symbol: 'beta',
      expectedVersion: outline.contentVersion,
    });
    expect(staleVersionRes.isError).toBe(true);
    const staleVersionPayload = JSON.parse(staleVersionRes.content) as Record<string, unknown>;
    expect(staleVersionPayload['code']).toBe('STALE_VERSION');
    expect(staleVersionPayload['currentVersion']).toBeDefined();
    expect(staleVersionPayload['currentVersion']).not.toBe(outline.contentVersion);

    // 2. Fresh version but stale expectedStartLine/expectedEndLine -> STALE_RANGE
    const refreshedOutline = codeOutline({ workspaceRoot: workspace, filePath: relPath });
    const staleRangeRes = await readTool.execute({
      path: relPath,
      symbol: 'beta',
      expectedVersion: refreshedOutline.contentVersion,
      expectedStartLine: betaBefore.startLine,
      expectedEndLine: betaBefore.endLine,
    });
    expect(staleRangeRes.isError).toBe(true);
    const staleRangePayload = JSON.parse(staleRangeRes.content) as Record<string, unknown>;
    expect(staleRangePayload['code']).toBe('STALE_RANGE');
    expect(staleRangePayload['actualStartLine']).toBe(8);
    expect(staleRangePayload['actualEndLine']).toBe(10);
  });

  it('rejects ambiguous duplicate symbols and allows disambiguation by qualifiedName, kind, or startLine', () => {
    const workspace = makeTempDir('orc-s188-b1-ambig-');
    const relPath = 'src/duplicates.ts';
    const fullPath = path.join(workspace, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(
      fullPath,
      [
        'export interface Token {',
        '  value: string;',
        '}',
        '',
        'export function Token(value: string): Token {',
        '  return { value };',
        '}',
        '',
        'export class Alpha {',
        '  execute(): number {',
        '    return 1;',
        '  }',
        '}',
        '',
        'export class Beta {',
        '  execute(): number {',
        '    return 2;',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );

    const outline = codeOutline({ workspaceRoot: workspace, filePath: relPath });

    // Bare "execute" matches Alpha.execute and Beta.execute -> AMBIGUOUS_SYMBOL
    let capturedErr: SymbolReadError | undefined;
    try {
      readSymbol({
        workspaceRoot: workspace,
        filePath: relPath,
        symbol: 'execute',
        expectedVersion: outline.contentVersion,
      });
    } catch (err) {
      capturedErr = err as SymbolReadError;
    }
    expect(capturedErr).toBeInstanceOf(SymbolReadError);
    expect(capturedErr?.code).toBe('AMBIGUOUS_SYMBOL');
    expect(Array.isArray(capturedErr?.details?.['candidates'])).toBe(true);
    expect((capturedErr?.details?.['candidates'] as unknown[]).length).toBe(2);

    // Disambiguate with qualifiedName
    const betaExec = readSymbol({
      workspaceRoot: workspace,
      filePath: relPath,
      symbol: 'Beta.execute',
      expectedVersion: outline.contentVersion,
    });
    expect(betaExec.snippet).toContain('return 2;');

    // Disambiguate "Token" by kind
    expect(() =>
      readSymbol({ workspaceRoot: workspace, filePath: relPath, symbol: 'Token' }),
    ).toThrowError(SymbolReadError);
    const tokenFn = readSymbol({
      workspaceRoot: workspace,
      filePath: relPath,
      symbol: 'Token',
      kind: 'function',
    });
    expect(tokenFn.symbol?.kind).toBe('function');
    expect(tokenFn.snippet).toContain('export function Token');

    // Disambiguate "execute" by startLine
    const alphaLine = outline.symbols.find((s) => s.qualifiedName === 'Alpha.execute')!.startLine;
    const alphaExec = readSymbol({
      workspaceRoot: workspace,
      filePath: relPath,
      symbol: 'execute',
      startLine: alphaLine,
    });
    expect(alphaExec.snippet).toContain('return 1;');
  });

  it('protects against path traversal, symlink escape, oversized files, binary files, directories, and bounds snippet bytes', () => {
    const workspace = makeTempDir('orc-s188-b1-sec-ws-');
    const outsideDir = makeTempDir('orc-s188-b1-sec-out-');
    const secretPath = path.join(outsideDir, 'secret.ts');
    fs.writeFileSync(secretPath, 'export const SECRET = "top-secret";\n', 'utf8');

    // Symlink pointing outside workspace
    const symlinkPath = path.join(workspace, 'escape-link.ts');
    fs.symlinkSync(secretPath, symlinkPath);

    // 1. Lexical traversal escape
    expect(() =>
      codeOutline({
        workspaceRoot: workspace,
        filePath: path.relative(workspace, secretPath),
      }),
    ).toThrowError(expect.objectContaining({ code: 'PATH_ESCAPE' }));

    // 2. Symlink escape
    expect(() =>
      codeOutline({
        workspaceRoot: workspace,
        filePath: 'escape-link.ts',
      }),
    ).toThrowError(expect.objectContaining({ code: 'PATH_ESCAPE' }));
    expect(() =>
      readSymbol({
        workspaceRoot: workspace,
        filePath: 'escape-link.ts',
        symbol: 'SECRET',
      }),
    ).toThrowError(expect.objectContaining({ code: 'PATH_ESCAPE' }));

    // 3. Oversized file
    const bigPath = path.join(workspace, 'big.ts');
    fs.writeFileSync(bigPath, `export const BIG = "${'x'.repeat(2048)}";\n`, 'utf8');
    expect(() =>
      codeOutline({
        workspaceRoot: workspace,
        filePath: 'big.ts',
        maxFileBytes: 1024,
      }),
    ).toThrowError(expect.objectContaining({ code: 'FILE_TOO_LARGE' }));

    // 4. Binary file
    const binPath = path.join(workspace, 'blob.ts');
    fs.writeFileSync(binPath, Buffer.from([0x65, 0x78, 0x00, 0x01, 0x02]));
    expect(() =>
      codeOutline({
        workspaceRoot: workspace,
        filePath: 'blob.ts',
      }),
    ).toThrowError(expect.objectContaining({ code: 'BINARY_FILE' }));

    // 5. Directory path
    fs.mkdirSync(path.join(workspace, 'nested'));
    expect(() =>
      codeOutline({
        workspaceRoot: workspace,
        filePath: 'nested',
      }),
    ).toThrowError(expect.objectContaining({ code: 'NOT_A_FILE' }));

    // 6. Snippet truncation cap
    const longFnPath = path.join(workspace, 'long.ts');
    const longLines = ['export function longTask() {'];
    for (let i = 0; i < 40; i += 1) {
      longLines.push(`  const step${i} = "${'a'.repeat(40)}";`);
    }
    longLines.push('  return true;');
    longLines.push('}');
    fs.writeFileSync(longFnPath, longLines.join('\n'), 'utf8');

    const truncated = readSymbol({
      workspaceRoot: workspace,
      filePath: 'long.ts',
      symbol: 'longTask',
      maxBytes: 300,
    });
    expect(truncated.truncated).toBe(true);
    expect(truncated.snippetBytes).toBeLessThanOrEqual(300);
    expect(truncated.fullEndLine).toBeGreaterThan(truncated.endLine);
  });

  it('supports ORC_EXP_SYMBOL_READ=0 rollback switch cleanly', async () => {
    expect(resolveSymbolReadEnabled({ env: {} })).toBe(true);
    expect(resolveSymbolReadEnabled({ env: { ORC_EXP_SYMBOL_READ: '0' } })).toBe(false);
    expect(resolveSymbolReadEnabled({ env: { ORC_EXP_SYMBOL_READ: 'false' } })).toBe(false);
    expect(resolveSymbolReadEnabled({ env: { ORC_EXP_SYMBOL_READ: 'off' } })).toBe(false);
    expect(resolveSymbolReadEnabled({ env: { ORC_EXP_SYMBOL_READ: '1' } })).toBe(true);

    const workspace = makeTempDir('orc-s188-b1-rb-ws-');
    const dataDir = makeTempDir('orc-s188-b1-rb-data-');
    const disabledApp = createOrcApp({
      dataDir,
      defaultCwd: workspace,
      env: { ORC_EXP_SYMBOL_READ: '0' },
    });

    try {
      const domain = disabledApp.domains.resolve();
      for (const mode of ['main', 'work_session', 'task_worker'] as const) {
        const bundle = disabledApp.plugins.resolve({
          mode,
          domainId: domain.id,
          domainSlug: domain.slug,
          sessionId: `rb-${mode}`,
          cwd: workspace,
          permissionMode: 'readonly',
        });
        const names = bundle.tools.map((t) => t.name);
        expect(names).not.toContain('code_outline');
        expect(names).not.toContain('read_symbol');
        expect(bundle.systemPrompt).not.toContain('code_outline');
      }
    } finally {
      await disabledApp.close();
    }

    // Dynamic process.env toggle when plugin uses default env resolution
    const prevEnv = process.env['ORC_EXP_SYMBOL_READ'];
    try {
      const registry = new AgentPluginRegistry();
      registry.register(createSymbolReadPlugin());
      const ctx: AgentPluginContext = {
        mode: 'task_worker',
        domainId: 'dom-dyn',
        domainSlug: 'personal',
        sessionId: 'ses-dyn',
        cwd: workspace,
        permissionMode: 'readonly',
      };

      process.env['ORC_EXP_SYMBOL_READ'] = '0';
      expect(registry.resolve(ctx).tools).toHaveLength(0);

      process.env['ORC_EXP_SYMBOL_READ'] = '1';
      expect(registry.resolve(ctx).tools.map((t) => t.name)).toEqual([
        'code_outline',
        'read_symbol',
      ]);
    } finally {
      if (prevEnv === undefined) {
        delete process.env['ORC_EXP_SYMBOL_READ'];
      } else {
        process.env['ORC_EXP_SYMBOL_READ'] = prevEnv;
      }
    }
  });
});
