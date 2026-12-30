import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const DEFAULT_MAX_SYMBOL_FILE_BYTES = 512 * 1024;
export const DEFAULT_MAX_SYMBOL_SNIPPET_BYTES = 24 * 1024;
export const MAX_SYMBOL_SNIPPET_BYTES = 64 * 1024;
export const DEFAULT_OUTLINE_LIMIT = 100;
export const MAX_OUTLINE_LIMIT = 500;

export type SymbolKind =
  | 'function'
  | 'class'
  | 'method'
  | 'getter'
  | 'setter'
  | 'constructor'
  | 'interface'
  | 'type'
  | 'enum'
  | 'variable'
  | 'namespace'
  | 'candidate';

export type SymbolParserEngine = 'typescript-ast' | 'structural-fallback' | 'text-locator';

export type SymbolReadErrorCode =
  | 'INVALID_PATH'
  | 'PATH_ESCAPE'
  | 'NOT_FOUND'
  | 'NOT_A_FILE'
  | 'FILE_TOO_LARGE'
  | 'BINARY_FILE'
  | 'STALE_VERSION'
  | 'STALE_RANGE'
  | 'AMBIGUOUS_SYMBOL'
  | 'SYMBOL_NOT_FOUND'
  | 'LOCATION_CONFIRM_REQUIRED'
  | 'INVALID_RANGE';

export interface SymbolEntry {
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: SymbolKind;
  readonly exported: boolean;
  readonly startLine: number;
  readonly endLine: number;
  readonly signature: string;
}

export class SymbolReadError extends Error {
  readonly code: SymbolReadErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: SymbolReadErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SymbolReadError';
    this.code = code;
    if (details) this.details = details;
  }
}

export interface CodeOutlineOptions {
  readonly workspaceRoot: string;
  readonly filePath: string;
  readonly query?: string;
  readonly kind?: string;
  readonly exportedOnly?: boolean;
  readonly limit?: number;
  readonly maxFileBytes?: number;
  readonly disableTypeScriptAst?: boolean;
}

export interface CodeOutlineResult {
  readonly relativePath: string;
  readonly contentVersion: string;
  readonly fileBytes: number;
  readonly totalLines: number;
  readonly parserEngine: SymbolParserEngine;
  readonly requiresLocationConfirm?: boolean;
  readonly truncated: boolean;
  readonly symbolCount: number;
  readonly symbols: readonly SymbolEntry[];
  readonly hint?: string;
}

export interface ReadSymbolOptions {
  readonly workspaceRoot: string;
  readonly filePath: string;
  readonly symbol?: string;
  readonly kind?: string;
  readonly expectedVersion?: string;
  readonly expectedStartLine?: number;
  readonly expectedEndLine?: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly maxBytes?: number;
  readonly maxFileBytes?: number;
  readonly disableTypeScriptAst?: boolean;
}

export interface ReadSymbolResult {
  readonly relativePath: string;
  readonly contentVersion: string;
  readonly parserEngine: SymbolParserEngine;
  readonly symbol?: SymbolEntry;
  readonly startLine: number;
  readonly endLine: number;
  readonly fullEndLine?: number;
  readonly truncated: boolean;
  readonly snippetBytes: number;
  readonly snippet: string;
}

interface RuntimeTypeScriptModule {
  readonly ScriptTarget: { readonly Latest: number };
  readonly ScriptKind: {
    readonly TS: number;
    readonly TSX: number;
    readonly JS: number;
    readonly JSX: number;
  };
  readonly SyntaxKind: Record<string, number>;
  createSourceFile(
    fileName: string,
    sourceText: string,
    languageVersion: number,
    setParentNodes?: boolean,
    scriptKind?: number,
  ): TsSourceFile;
  forEachChild<T>(node: TsNode, cbNode: (node: TsNode) => T | undefined): T | undefined;
  isFunctionDeclaration(node: TsNode): boolean;
  isClassDeclaration(node: TsNode): boolean;
  isInterfaceDeclaration(node: TsNode): boolean;
  isTypeAliasDeclaration(node: TsNode): boolean;
  isEnumDeclaration(node: TsNode): boolean;
  isModuleDeclaration(node: TsNode): boolean;
  isVariableStatement(node: TsNode): boolean;
  isMethodDeclaration(node: TsNode): boolean;
  isGetAccessorDeclaration(node: TsNode): boolean;
  isSetAccessorDeclaration(node: TsNode): boolean;
  isConstructorDeclaration(node: TsNode): boolean;
  isPropertyDeclaration(node: TsNode): boolean;
  isArrowFunction(node: TsNode): boolean;
  isFunctionExpression(node: TsNode): boolean;
  isIdentifier(node: TsNode): boolean;
  isStringLiteral(node: TsNode): boolean;
  isNumericLiteral(node: TsNode): boolean;
}

interface TsNode {
  readonly kind: number;
  readonly name?: TsNode & { readonly text?: string };
  readonly modifiers?: readonly TsNode[];
  readonly members?: readonly TsNode[];
  readonly body?: TsNode & { readonly statements?: readonly TsNode[] };
  readonly declarationList?: { readonly declarations: readonly TsNode[] };
  readonly initializer?: TsNode;
  getStart(sourceFile?: TsSourceFile): number;
  getEnd(): number;
  getText(sourceFile?: TsSourceFile): string;
}

interface TsSourceFile extends TsNode {
  readonly statements: readonly TsNode[];
  getLineAndCharacterOfPosition(pos: number): { readonly line: number; readonly character: number };
}

let cachedTsModule: RuntimeTypeScriptModule | null | undefined;

/**
 * Dynamically probes whether `typescript` is available at runtime.
 * Never assumes `devDependencies` exist in installed runtime packages.
 */
export function probeRuntimeTypeScript(): RuntimeTypeScriptModule | undefined {
  if (cachedTsModule !== undefined) {
    return cachedTsModule ?? undefined;
  }
  try {
    const req = createRequire(import.meta.url);
    const loaded = req('typescript') as RuntimeTypeScriptModule | undefined;
    if (loaded && typeof loaded.createSourceFile === 'function') {
      cachedTsModule = loaded;
      return loaded;
    }
  } catch {
    // TypeScript compiler not installed in runtime environment; fall back cleanly.
  }
  cachedTsModule = null;
  return undefined;
}

const TS_JS_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

function isTsJsFile(relativePath: string): boolean {
  return TS_JS_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

export function computeContentVersion(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

export interface WorkspaceFileVersionInfo {
  readonly exists: boolean;
  readonly relativePath?: string;
  readonly contentVersion?: string;
  readonly mtimeMs?: number;
  readonly reason?: 'invalid_path' | 'path_escape' | 'not_found' | 'not_a_file' | 'too_large';
}

/**
 * Safely computes the normalized workspace-relative path and 16-hex `contentVersion`
 * for a file inside `workspaceRoot`, enforcing lexical and symlink containment checks.
 * Never throws; returns structured failure reason when missing or outside workspace.
 */
export function inspectWorkspaceFileVersion(
  workspaceRoot: string,
  rawFilePath: string,
  maxFileBytes = DEFAULT_MAX_SYMBOL_FILE_BYTES,
): WorkspaceFileVersionInfo {
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { exists: false, reason: 'invalid_path' };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(workspaceRoot));
  } catch {
    return { exists: false, reason: 'not_found' };
  }

  const resolvedRoot = path.resolve(workspaceRoot);
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed);

  if (!isPathInsideRoot(resolvedRoot, candidate) && !isPathInsideRoot(realRoot, candidate)) {
    return { exists: false, reason: 'path_escape' };
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    const lexicalRel = path.relative(resolvedRoot, candidate).split(path.sep).join('/');
    return {
      exists: false,
      ...(lexicalRel && !lexicalRel.startsWith('..') ? { relativePath: lexicalRel } : {}),
      reason: 'not_found',
    };
  }

  if (!isPathInsideRoot(realRoot, realTarget)) {
    return { exists: false, reason: 'path_escape' };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return { exists: false, reason: 'not_found' };
  }
  const relativePath = path.relative(realRoot, realTarget).split(path.sep).join('/');
  if (!stat.isFile()) {
    return { exists: false, relativePath, reason: 'not_a_file' };
  }
  if (stat.size > maxFileBytes) {
    return { exists: true, relativePath, mtimeMs: stat.mtimeMs, reason: 'too_large' };
  }
  try {
    const content = fs.readFileSync(realTarget, 'utf8');
    return {
      exists: true,
      relativePath,
      contentVersion: computeContentVersion(content),
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return { exists: false, relativePath, reason: 'not_found' };
  }
}

function isPathInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  if (!rel) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveAndReadWorkspaceFile(
  workspaceRoot: string,
  rawFilePath: string,
  maxFileBytes = DEFAULT_MAX_SYMBOL_FILE_BYTES,
): {
  readonly relativePath: string;
  readonly realPath: string;
  readonly content: string;
  readonly lines: readonly string[];
  readonly fileBytes: number;
  readonly contentVersion: string;
} {
  const trimmed = rawFilePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new SymbolReadError('INVALID_PATH', 'File path must be a non-empty valid path.');
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(workspaceRoot));
  } catch {
    throw new SymbolReadError('NOT_FOUND', `Workspace root '${workspaceRoot}' does not exist.`);
  }

  const resolvedRoot = path.resolve(workspaceRoot);
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed);

  // Reject lexical traversal outside root before touching disk
  if (!isPathInsideRoot(resolvedRoot, candidate) && !isPathInsideRoot(realRoot, candidate)) {
    throw new SymbolReadError(
      'PATH_ESCAPE',
      `Path '${rawFilePath}' escapes the workspace root and is forbidden.`,
      { filePath: rawFilePath },
    );
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    throw new SymbolReadError('NOT_FOUND', `File '${rawFilePath}' not found.`, {
      filePath: rawFilePath,
    });
  }

  // Reject symlink escape outside real workspace root
  if (!isPathInsideRoot(realRoot, realTarget)) {
    throw new SymbolReadError(
      'PATH_ESCAPE',
      `Path '${rawFilePath}' resolves via symlink outside the workspace root and is forbidden.`,
      { filePath: rawFilePath },
    );
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new SymbolReadError('NOT_A_FILE', `Path '${rawFilePath}' is not a regular file.`, {
      filePath: rawFilePath,
    });
  }

  const effectiveLimit = Math.max(1024, Math.trunc(maxFileBytes));
  if (stat.size > effectiveLimit) {
    throw new SymbolReadError(
      'FILE_TOO_LARGE',
      `File '${rawFilePath}' is ${stat.size} bytes, exceeding the ${effectiveLimit}-byte safety limit for symbol parsing.`,
      {
        relativePath: path.relative(realRoot, realTarget).split(path.sep).join('/'),
        fileBytes: stat.size,
        maxFileBytes: effectiveLimit,
      },
    );
  }

  const buf = fs.readFileSync(realTarget);
  if (buf.includes(0)) {
    throw new SymbolReadError('BINARY_FILE', `File '${rawFilePath}' appears to be binary.`);
  }

  const content = buf.toString('utf8');
  const relativePath = path.relative(realRoot, realTarget).split(path.sep).join('/');
  const lines = content.split(/\r?\n/u);
  return {
    relativePath,
    realPath: realTarget,
    content,
    lines,
    fileBytes: stat.size,
    contentVersion: computeContentVersion(content),
  };
}

function makeSignatureFromLines(lines: readonly string[], startLine: number): string {
  const first = (lines[startLine - 1] ?? '').trim();
  const single = first.replace(/\s+/gu, ' ');
  return single.length <= 160 ? single : `${single.slice(0, 157)}...`;
}

function extractSymbolsWithTypeScriptAst(
  ts: RuntimeTypeScriptModule,
  relativePath: string,
  content: string,
  lines: readonly string[],
): SymbolEntry[] {
  const ext = path.extname(relativePath).toLowerCase();
  const scriptKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.js' || ext === '.mjs' || ext === '.cjs'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relativePath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const exportKeyword = ts.SyntaxKind['ExportKeyword'];
  const symbols: SymbolEntry[] = [];

  const hasExport = (node: TsNode): boolean =>
    Boolean(node.modifiers?.some((m) => m.kind === exportKeyword));

  const getNodeName = (node: TsNode): string | undefined => {
    const nameNode = node.name;
    if (!nameNode) return undefined;
    if (typeof nameNode.text === 'string' && nameNode.text.trim()) {
      return nameNode.text.trim();
    }
    try {
      const txt = nameNode.getText(sf).trim();
      return txt || undefined;
    } catch {
      return undefined;
    }
  };

  const pushNode = (
    node: TsNode,
    name: string,
    kind: SymbolKind,
    exported: boolean,
    container?: string,
  ): void => {
    const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const endPos = Math.max(node.getStart(sf), node.getEnd() - 1);
    const endLine = sf.getLineAndCharacterOfPosition(endPos).line + 1;
    symbols.push({
      name,
      qualifiedName: container ? `${container}.${name}` : name,
      kind,
      exported,
      startLine,
      endLine: Math.max(startLine, endLine),
      signature: makeSignatureFromLines(lines, startLine),
    });
  };

  const visitStatements = (stmts: readonly TsNode[], container?: string): void => {
    for (const stmt of stmts) {
      const exported = hasExport(stmt);
      if (ts.isFunctionDeclaration(stmt)) {
        const name = getNodeName(stmt);
        if (name) pushNode(stmt, name, 'function', exported, container);
      } else if (ts.isClassDeclaration(stmt)) {
        const className = getNodeName(stmt);
        if (className) {
          pushNode(stmt, className, 'class', exported, container);
          const classQual = container ? `${container}.${className}` : className;
          for (const member of stmt.members ?? []) {
            if (ts.isMethodDeclaration(member)) {
              const mName = getNodeName(member);
              if (mName) pushNode(member, mName, 'method', false, classQual);
            } else if (ts.isGetAccessorDeclaration(member)) {
              const mName = getNodeName(member);
              if (mName) pushNode(member, mName, 'getter', false, classQual);
            } else if (ts.isSetAccessorDeclaration(member)) {
              const mName = getNodeName(member);
              if (mName) pushNode(member, mName, 'setter', false, classQual);
            } else if (ts.isConstructorDeclaration(member)) {
              pushNode(member, 'constructor', 'constructor', false, classQual);
            } else if (
              ts.isPropertyDeclaration(member) &&
              member.initializer &&
              (ts.isArrowFunction(member.initializer) ||
                ts.isFunctionExpression(member.initializer))
            ) {
              const mName = getNodeName(member);
              if (mName) pushNode(member, mName, 'method', false, classQual);
            }
          }
        }
      } else if (ts.isInterfaceDeclaration(stmt)) {
        const name = getNodeName(stmt);
        if (name) pushNode(stmt, name, 'interface', exported, container);
      } else if (ts.isTypeAliasDeclaration(stmt)) {
        const name = getNodeName(stmt);
        if (name) pushNode(stmt, name, 'type', exported, container);
      } else if (ts.isEnumDeclaration(stmt)) {
        const name = getNodeName(stmt);
        if (name) pushNode(stmt, name, 'enum', exported, container);
      } else if (ts.isModuleDeclaration(stmt)) {
        const name = getNodeName(stmt);
        if (name) {
          pushNode(stmt, name, 'namespace', exported, container);
          const nsQual = container ? `${container}.${name}` : name;
          if (stmt.body?.statements) {
            visitStatements(stmt.body.statements, nsQual);
          }
        }
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList?.declarations ?? []) {
          const name = getNodeName(decl);
          if (!name) continue;
          const isFnInit = Boolean(
            decl.initializer &&
              (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)),
          );
          pushNode(stmt, name, isFnInit ? 'function' : 'variable', exported, container);
        }
      }
    }
  };

  visitStatements(sf.statements);
  return symbols;
}

/**
 * Computes net brace delta (`{` minus `}`) for a single line while ignoring strings,
 * template literals, and single/multi-line comments.
 */
function scanLineBraces(
  line: string,
  state: { inBlockComment: boolean; inTemplate: boolean },
): { readonly delta: number; readonly sawOpenBrace: boolean; readonly sawSemicolonAtZero: boolean } {
  let delta = 0;
  let sawOpenBrace = false;
  let sawSemicolonAtZero = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (state.inTemplate) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '`') {
        state.inTemplate = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      state.inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`') {
      state.inTemplate = true;
      continue;
    }
    if (ch === '{') {
      delta += 1;
      sawOpenBrace = true;
    } else if (ch === '}') {
      delta -= 1;
    } else if (ch === ';' && delta === 0 && !sawOpenBrace) {
      sawSemicolonAtZero = true;
    }
  }

  return { delta, sawOpenBrace, sawSemicolonAtZero };
}

/**
 * Zero-dependency TypeScript/JavaScript structural outline parser used when `typescript`
 * is unavailable at runtime.
 */
function extractSymbolsWithStructuralFallback(lines: readonly string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const state = { inBlockComment: false, inTemplate: false };
  let braceDepth = 0;

  interface OpenBlock {
    readonly index: number;
    readonly baseDepth: number;
    readonly kind: SymbolKind;
    readonly qualifiedName: string;
    sawBrace: boolean;
  }

  const openBlocks: OpenBlock[] = [];
  const activeClassStack: Array<{ readonly qualifiedName: string; readonly bodyDepth: number }> = [];

  const topLevelFnRe = /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\b/u;
  const topLevelClassRe = /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/u;
  const topLevelIfaceRe = /^(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)\b/u;
  const topLevelTypeRe = /^(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\b/u;
  const topLevelEnumRe = /^(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)\b/u;
  const topLevelNsRe = /^(export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$]*)\b/u;
  const topLevelVarRe = /^(export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/u;
  const classMethodRe =
    /^(?:(?:public|private|protected|static|readonly|override|abstract|async)\s+)*(get\s+|set\s+)?(constructor|[A-Za-z_$][\w$]*)\s*(?:<[^>{]*>)?\s*\(/u;
  const CONTROL_KEYWORDS = new Set([
    'if',
    'for',
    'while',
    'switch',
    'catch',
    'return',
    'throw',
    'new',
    'typeof',
    'await',
  ]);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    const depthBefore = braceDepth;

    let pendingBlock: OpenBlock | undefined;

    if (!state.inBlockComment && !state.inTemplate && trimmed && !trimmed.startsWith('//')) {
      const currentClass = activeClassStack[activeClassStack.length - 1];
      if (depthBefore === 0) {
        let matched: { name: string; kind: SymbolKind; exported: boolean } | undefined;
        let m: RegExpExecArray | null;
        if ((m = topLevelFnRe.exec(trimmed))) {
          matched = { name: m[2]!, kind: 'function', exported: Boolean(m[1]) };
        } else if ((m = topLevelClassRe.exec(trimmed))) {
          matched = { name: m[2]!, kind: 'class', exported: Boolean(m[1]) };
        } else if ((m = topLevelIfaceRe.exec(trimmed))) {
          matched = { name: m[2]!, kind: 'interface', exported: Boolean(m[1]) };
        } else if ((m = topLevelTypeRe.exec(trimmed))) {
          matched = { name: m[2]!, kind: 'type', exported: Boolean(m[1]) };
        } else if ((m = topLevelEnumRe.exec(trimmed))) {
          matched = { name: m[2]!, kind: 'enum', exported: Boolean(m[1]) };
        } else if ((m = topLevelNsRe.exec(trimmed))) {
          matched = { name: m[2]!, kind: 'namespace', exported: Boolean(m[1]) };
        } else if ((m = topLevelVarRe.exec(trimmed))) {
          const isFn = /=>|\bfunction\b/u.test(trimmed);
          matched = { name: m[2]!, kind: isFn ? 'function' : 'variable', exported: Boolean(m[1]) };
        }
        if (matched) {
          const idx = symbols.length;
          symbols.push({
            name: matched.name,
            qualifiedName: matched.name,
            kind: matched.kind,
            exported: matched.exported,
            startLine: lineNum,
            endLine: lineNum,
            signature: makeSignatureFromLines(lines, lineNum),
          });
          pendingBlock = {
            index: idx,
            baseDepth: depthBefore,
            kind: matched.kind,
            qualifiedName: matched.name,
            sawBrace: false,
          };
          openBlocks.push(pendingBlock);
        }
      } else if (currentClass && depthBefore === currentClass.bodyDepth) {
        const m = classMethodRe.exec(trimmed);
        if (m && !CONTROL_KEYWORDS.has(m[2]!)) {
          const accessor = m[1]?.trim();
          const name = m[2]!;
          const kind: SymbolKind =
            name === 'constructor'
              ? 'constructor'
              : accessor === 'get'
                ? 'getter'
                : accessor === 'set'
                  ? 'setter'
                  : 'method';
          const idx = symbols.length;
          symbols.push({
            name,
            qualifiedName: `${currentClass.qualifiedName}.${name}`,
            kind,
            exported: false,
            startLine: lineNum,
            endLine: lineNum,
            signature: makeSignatureFromLines(lines, lineNum),
          });
          pendingBlock = {
            index: idx,
            baseDepth: depthBefore,
            kind,
            qualifiedName: `${currentClass.qualifiedName}.${name}`,
            sawBrace: false,
          };
          openBlocks.push(pendingBlock);
        }
      }
    }

    const scan = scanLineBraces(rawLine, state);
    braceDepth = Math.max(0, braceDepth + scan.delta);

    if (pendingBlock && scan.sawOpenBrace) {
      pendingBlock.sawBrace = true;
      if (pendingBlock.kind === 'class') {
        activeClassStack.push({
          qualifiedName: pendingBlock.qualifiedName,
          bodyDepth: pendingBlock.baseDepth + 1,
        });
      }
    } else if (scan.sawOpenBrace) {
      for (let b = openBlocks.length - 1; b >= 0; b -= 1) {
        const blk = openBlocks[b]!;
        if (!blk.sawBrace && braceDepth > blk.baseDepth) {
          blk.sawBrace = true;
          if (blk.kind === 'class') {
            activeClassStack.push({
              qualifiedName: blk.qualifiedName,
              bodyDepth: blk.baseDepth + 1,
            });
          }
          break;
        }
      }
    }

    // Close completed blocks
    for (let b = openBlocks.length - 1; b >= 0; b -= 1) {
      const blk = openBlocks[b]!;
      const closedByBrace = blk.sawBrace && braceDepth <= blk.baseDepth;
      const closedBySemicolon =
        !blk.sawBrace &&
        (blk.kind === 'type' || blk.kind === 'variable') &&
        (scan.sawSemicolonAtZero || trimmed.endsWith(';'));
      if (closedByBrace || closedBySemicolon) {
        const prev = symbols[blk.index]!;
        symbols[blk.index] = { ...prev, endLine: lineNum };
        openBlocks.splice(b, 1);
      }
    }

    while (
      activeClassStack.length > 0 &&
      braceDepth < activeClassStack[activeClassStack.length - 1]!.bodyDepth
    ) {
      activeClassStack.pop();
    }
  }

  for (const blk of openBlocks) {
    const prev = symbols[blk.index]!;
    symbols[blk.index] = { ...prev, endLine: Math.max(prev.startLine, lines.length) };
  }

  return symbols;
}

function extractTextLocatorCandidates(lines: readonly string[]): SymbolEntry[] {
  const candidates: SymbolEntry[] = [];
  const patterns: readonly { readonly re: RegExp; readonly group: number }[] = [
    { re: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/u, group: 1 },
    { re: /^\s*class\s+([A-Za-z_][\w]*)\b/u, group: 1 },
    { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/u, group: 1 },
    { re: /^\s*type\s+([A-Za-z_][\w]*)\b/u, group: 1 },
    { re: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\b/u, group: 1 },
    { re: /^\s*(?:pub\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_][\w]*)\b/u, group: 1 },
    { re: /^(#{1,4})\s+(.+?)\s*$/u, group: 2 },
  ];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    for (const pat of patterns) {
      const m = pat.re.exec(line);
      if (m?.[pat.group]) {
        const name = m[pat.group]!.trim();
        candidates.push({
          name,
          qualifiedName: name,
          kind: 'candidate',
          exported: false,
          startLine: i + 1,
          endLine: i + 1,
          signature: makeSignatureFromLines(lines, i + 1),
        });
        break;
      }
    }
  }
  return candidates;
}

function parseFileSymbols(
  relativePath: string,
  content: string,
  lines: readonly string[],
  options?: { readonly disableTypeScriptAst?: boolean },
): { readonly parserEngine: SymbolParserEngine; readonly symbols: readonly SymbolEntry[] } {
  if (isTsJsFile(relativePath)) {
    if (!options?.disableTypeScriptAst) {
      const ts = probeRuntimeTypeScript();
      if (ts) {
        return {
          parserEngine: 'typescript-ast',
          symbols: extractSymbolsWithTypeScriptAst(ts, relativePath, content, lines),
        };
      }
    }
    return {
      parserEngine: 'structural-fallback',
      symbols: extractSymbolsWithStructuralFallback(lines),
    };
  }
  return {
    parserEngine: 'text-locator',
    symbols: extractTextLocatorCandidates(lines),
  };
}

export function codeOutline(options: CodeOutlineOptions): CodeOutlineResult {
  const file = resolveAndReadWorkspaceFile(
    options.workspaceRoot,
    options.filePath,
    options.maxFileBytes,
  );
  const { parserEngine, symbols: rawSymbols } = parseFileSymbols(
    file.relativePath,
    file.content,
    file.lines,
    { ...(options.disableTypeScriptAst ? { disableTypeScriptAst: true } : {}) },
  );

  const queryLower = options.query?.trim().toLowerCase();
  const kindFilter = options.kind?.trim().toLowerCase();
  const filtered = rawSymbols.filter((s) => {
    if (options.exportedOnly && !s.exported) return false;
    if (kindFilter && s.kind.toLowerCase() !== kindFilter) return false;
    if (
      queryLower &&
      !s.name.toLowerCase().includes(queryLower) &&
      !s.qualifiedName.toLowerCase().includes(queryLower)
    ) {
      return false;
    }
    return true;
  });

  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit >= 1
      ? Math.min(MAX_OUTLINE_LIMIT, Math.max(1, Math.trunc(options.limit)))
      : DEFAULT_OUTLINE_LIMIT;
  const sliced = filtered.slice(0, limit);
  const truncated = filtered.length > sliced.length;
  const requiresLocationConfirm = parserEngine === 'text-locator';

  return {
    relativePath: file.relativePath,
    contentVersion: file.contentVersion,
    fileBytes: file.fileBytes,
    totalLines: file.lines.length,
    parserEngine,
    ...(requiresLocationConfirm ? { requiresLocationConfirm: true } : {}),
    truncated,
    symbolCount: filtered.length,
    symbols: sliced,
    ...(requiresLocationConfirm
      ? {
          hint: 'No AST parser for this file type; candidates are text-located. Confirm exact startLine/endLine with read_symbol({ path, startLine, endLine, expectedVersion }).',
        }
      : {}),
  };
}

function sliceLinesWithByteCap(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  maxBytes: number,
): {
  readonly snippet: string;
  readonly effectiveEndLine: number;
  readonly truncated: boolean;
  readonly snippetBytes: number;
} {
  const clampedStart = Math.max(1, Math.min(lines.length, startLine));
  const clampedEnd = Math.max(clampedStart, Math.min(lines.length, endLine));
  const kept: string[] = [];
  let bytes = 0;
  let effectiveEndLine = clampedStart;
  let truncated = false;

  for (let ln = clampedStart; ln <= clampedEnd; ln += 1) {
    const text = lines[ln - 1] ?? '';
    const addBytes = Buffer.byteLength(kept.length > 0 ? `\n${text}` : text, 'utf8');
    if (kept.length > 0 && bytes + addBytes > maxBytes) {
      truncated = true;
      break;
    }
    kept.push(text);
    bytes += addBytes;
    effectiveEndLine = ln;
  }

  return {
    snippet: kept.join('\n'),
    effectiveEndLine,
    truncated,
    snippetBytes: bytes,
  };
}

export function readSymbol(options: ReadSymbolOptions): ReadSymbolResult {
  const file = resolveAndReadWorkspaceFile(
    options.workspaceRoot,
    options.filePath,
    options.maxFileBytes,
  );

  // Version drift check BEFORE returning any snippet (never guess on stale versions)
  if (options.expectedVersion !== undefined) {
    const expected = options.expectedVersion.trim();
    if (!expected || expected !== file.contentVersion) {
      throw new SymbolReadError(
        'STALE_VERSION',
        `File '${file.relativePath}' changed since expectedVersion '${expected}' (current '${file.contentVersion}'). Re-run code_outline to refresh version and line ranges.`,
        {
          relativePath: file.relativePath,
          expectedVersion: expected,
          currentVersion: file.contentVersion,
          refreshHint: `Call code_outline({ path: "${file.relativePath}" }) to obtain current contentVersion and line ranges.`,
        },
      );
    }
  }

  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.min(MAX_SYMBOL_SNIPPET_BYTES, Math.max(256, Math.trunc(options.maxBytes)))
      : DEFAULT_MAX_SYMBOL_SNIPPET_BYTES;

  const { parserEngine, symbols } = parseFileSymbols(
    file.relativePath,
    file.content,
    file.lines,
    { ...(options.disableTypeScriptAst ? { disableTypeScriptAst: true } : {}) },
  );

  const hasExplicitRange =
    typeof options.startLine === 'number' && typeof options.endLine === 'number';
  const symbolQuery = options.symbol?.trim();

  // Mode A: explicit confirmed line range (no symbol name, or disambiguating text-locator candidates)
  if (!symbolQuery) {
    if (!hasExplicitRange) {
      throw new SymbolReadError(
        'INVALID_RANGE',
        'Provide either "symbol" or both "startLine" and "endLine".',
      );
    }
    const startLine = Math.trunc(options.startLine!);
    const endLine = Math.trunc(options.endLine!);
    if (startLine < 1 || endLine < startLine || startLine > file.lines.length) {
      throw new SymbolReadError(
        'INVALID_RANGE',
        `Line range ${startLine}-${endLine} is out of bounds for '${file.relativePath}' (1-${file.lines.length}).`,
        { relativePath: file.relativePath, totalLines: file.lines.length },
      );
    }
    const sliced = sliceLinesWithByteCap(file.lines, startLine, endLine, maxBytes);
    return {
      relativePath: file.relativePath,
      contentVersion: file.contentVersion,
      parserEngine,
      startLine,
      endLine: sliced.effectiveEndLine,
      ...(sliced.truncated ? { fullEndLine: Math.min(file.lines.length, endLine) } : {}),
      truncated: sliced.truncated,
      snippetBytes: sliced.snippetBytes,
      snippet: sliced.snippet,
    };
  }

  // Mode B: symbol lookup (text-locator requires explicit line confirmation rather than guessing)
  if (parserEngine === 'text-locator') {
    const candidates = symbols.filter(
      (s) =>
        s.name === symbolQuery ||
        s.qualifiedName === symbolQuery ||
        s.name.toLowerCase() === symbolQuery.toLowerCase(),
    );
    throw new SymbolReadError(
      'LOCATION_CONFIRM_REQUIRED',
      `No AST parser for '${file.relativePath}'; confirm exact line range with read_symbol({ path, startLine, endLine, expectedVersion }).`,
      {
        relativePath: file.relativePath,
        contentVersion: file.contentVersion,
        parserEngine,
        requiresLocationConfirm: true,
        candidates: candidates.slice(0, 10),
      },
    );
  }

  const kindFilter = options.kind?.trim().toLowerCase();
  const exactQualified = symbols.filter(
    (s) =>
      s.qualifiedName === symbolQuery &&
      (!kindFilter || s.kind.toLowerCase() === kindFilter),
  );
  const bySimpleName =
    exactQualified.length > 0
      ? exactQualified
      : symbols.filter(
          (s) =>
            s.name === symbolQuery && (!kindFilter || s.kind.toLowerCase() === kindFilter),
        );

  const narrowed =
    typeof options.startLine === 'number' && Number.isFinite(options.startLine)
      ? bySimpleName.filter((s) => s.startLine === Math.trunc(options.startLine!))
      : bySimpleName;

  if (narrowed.length === 0) {
    throw new SymbolReadError(
      'SYMBOL_NOT_FOUND',
      `Symbol '${symbolQuery}' not found in '${file.relativePath}'.`,
      {
        relativePath: file.relativePath,
        contentVersion: file.contentVersion,
        parserEngine,
      },
    );
  }

  if (narrowed.length > 1) {
    throw new SymbolReadError(
      'AMBIGUOUS_SYMBOL',
      `Symbol '${symbolQuery}' matched ${narrowed.length} declarations in '${file.relativePath}'. Disambiguate using qualifiedName, kind, or startLine.`,
      {
        relativePath: file.relativePath,
        contentVersion: file.contentVersion,
        parserEngine,
        symbol: symbolQuery,
        candidates: narrowed.map((c) => ({
          qualifiedName: c.qualifiedName,
          kind: c.kind,
          startLine: c.startLine,
          endLine: c.endLine,
          signature: c.signature,
        })),
      },
    );
  }

  const target = narrowed[0]!;

  // Stale line-range check when caller passed expectedStartLine / expectedEndLine
  if (
    (options.expectedStartLine !== undefined &&
      target.startLine !== Math.trunc(options.expectedStartLine)) ||
    (options.expectedEndLine !== undefined &&
      target.endLine !== Math.trunc(options.expectedEndLine))
  ) {
    throw new SymbolReadError(
      'STALE_RANGE',
      `Symbol '${target.qualifiedName}' in '${file.relativePath}' moved from expected lines ${options.expectedStartLine ?? '?'}–${options.expectedEndLine ?? '?'} to ${target.startLine}–${target.endLine}. Re-run code_outline to refresh.`,
      {
        relativePath: file.relativePath,
        contentVersion: file.contentVersion,
        expectedStartLine: options.expectedStartLine,
        expectedEndLine: options.expectedEndLine,
        actualStartLine: target.startLine,
        actualEndLine: target.endLine,
        refreshHint: `Call code_outline({ path: "${file.relativePath}" }) to refresh symbol ranges.`,
      },
    );
  }

  const sliced = sliceLinesWithByteCap(file.lines, target.startLine, target.endLine, maxBytes);
  return {
    relativePath: file.relativePath,
    contentVersion: file.contentVersion,
    parserEngine,
    symbol: target,
    startLine: target.startLine,
    endLine: sliced.effectiveEndLine,
    ...(sliced.truncated ? { fullEndLine: target.endLine } : {}),
    truncated: sliced.truncated,
    snippetBytes: sliced.snippetBytes,
    snippet: sliced.snippet,
  };
}
