import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const GITHUB_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

const DEFAULT_GH_TIMEOUT_MS = 15_000;
const MAX_GH_OUTPUT_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_ISSUE_TITLE_CHARS = 240;
const MAX_ISSUE_BODY_CHARS = 32_000;
const MAX_SEARCH_QUERY_CHARS = 200;
const MAX_LABELS_COUNT = 10;
const MAX_LABEL_CHARS = 50;

export interface GhCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type GhCommandRunner = (
  args: readonly string[],
  options?: { readonly timeoutMs?: number },
) => Promise<GhCommandResult>;

export interface GithubIssueClientOptions {
  readonly runner?: GhCommandRunner;
  readonly timeoutMs?: number;
}

export interface GithubCliAvailability {
  readonly available: boolean;
  readonly ghInstalled: boolean;
  readonly authenticated: boolean;
  readonly account?: string;
  readonly version?: string;
  readonly reason?: string;
}

export interface GithubIssueSummary {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly labels: readonly string[];
}

export interface SearchOpenIssuesInput {
  readonly repo: string;
  readonly query?: string;
  readonly limit?: number;
}

export interface GithubIssueDraftInput {
  readonly title: string;
  readonly body: string;
}

export interface GithubIssueDraftValidationResult {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly reason?: string;
  readonly findings: readonly string[];
  readonly redactions: readonly string[];
  readonly title: string;
  readonly body: string;
}

export interface CreateGithubIssueInput {
  readonly repo: string;
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[];
  readonly dryRun?: boolean;
}

export interface CreateGithubIssueResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly blocked?: boolean;
  readonly reason?: string;
  readonly findings?: readonly string[];
  readonly redactions: readonly string[];
  readonly repo: string;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly number?: number;
  readonly url?: string;
}

export class GithubCliError extends Error {
  readonly code?: string;
  readonly stderr?: string;

  constructor(message: string, options?: { readonly code?: string; readonly stderr?: string }) {
    super(message);
    this.name = 'GithubCliError';
    if (options?.code !== undefined) this.code = options.code;
    if (options?.stderr !== undefined) this.stderr = options.stderr;
  }
}

/**
 * Validates that a GitHub repository slug strictly matches `owner/repo`
 * and contains no path traversal segments (`.` or `..`).
 */
export function isValidGithubRepoSlug(raw: string): boolean {
  const trimmed = raw.trim();
  if (!GITHUB_REPO_SLUG_RE.test(trimmed)) return false;
  const [owner, repo] = trimmed.split('/');
  if (!owner || !repo) return false;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return false;
  return true;
}

export function assertValidGithubRepoSlug(raw: string): string {
  const trimmed = raw.trim();
  if (!isValidGithubRepoSlug(trimmed)) {
    throw new Error(
      `Invalid GitHub repository '${raw}'. Expected strict 'owner/repo' format matching ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$.`,
    );
  }
  return trimmed;
}

function isPlaceholderSecretValue(rawVal: string): boolean {
  const val = rawVal.trim();
  if (!val) return true;
  if (/^\[REDACTED(?:_[A-Z0-9_]+)?\]$/u.test(val)) return true;
  if (/^<[^>\s]{1,40}>$/u.test(val)) return true;
  if (/^\*{3,}$/u.test(val) || /^x{4,}$/iu.test(val) || /^\.{3,}$/u.test(val)) return true;
  if (
    /^(?:null|undefined|true|false|none|empty|changeme|placeholder|example|sample|dummy|test|your[_-][a-z0-9_-]+|replace[_-]?me|\$\{[A-Za-z0-9_.-]+\}|\$[A-Z][A-Z0-9_]+)$/iu.test(
      val,
    )
  ) {
    return true;
  }
  return false;
}

interface SecretDetectionRule {
  readonly id: string;
  readonly label: string;
  readonly pattern: RegExp;
  readonly valueGroupIndex?: number;
}

const BLOCKING_SECRET_RULES: readonly SecretDetectionRule[] = [
  {
    id: 'private_key',
    label: 'PEM/SSH private key block',
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/gu,
  },
  {
    id: 'openai_or_anthropic_key',
    label: 'API key (sk-*)',
    pattern: /\bsk-(?:proj-|ant-|live-|test-|svcacct-)?[A-Za-z0-9_-]{12,}\b/gu,
  },
  {
    id: 'github_token',
    label: 'GitHub token (ghp_/gho_/ghu_/ghs_/ghr_/github_pat_)',
    pattern: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu,
  },
  {
    id: 'google_api_key',
    label: 'Google API key (AIza*)',
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/gu,
  },
  {
    id: 'slack_token',
    label: 'Slack token (xox*)',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/gu,
  },
  {
    id: 'aws_access_key',
    label: 'AWS access key (AKIA/ASIA*)',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  },
  {
    id: 'gitlab_token',
    label: 'GitLab token (glpat-*)',
    pattern: /\bglpat-[A-Za-z0-9_-]{12,}\b/gu,
  },
  {
    id: 'npm_token',
    label: 'npm token (npm_*)',
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/gu,
  },
  {
    id: 'pypi_token',
    label: 'PyPI token (pypi-*)',
    pattern: /\bpypi-[A-Za-z0-9_-]{20,}\b/gu,
  },
  {
    id: 'huggingface_token',
    label: 'Hugging Face token (hf_*)',
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/gu,
  },
  {
    id: 'jwt_token',
    label: 'JWT token',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
  },
  {
    id: 'bearer_or_basic_auth',
    label: 'Authorization Bearer/Basic credential',
    pattern: /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/-]{8,}=*)/giu,
    valueGroupIndex: 1,
  },
  {
    id: 'credential_url',
    label: 'URL with embedded credentials',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:([^@\s]+)@[^\s]+/giu,
    valueGroupIndex: 1,
  },
  {
    id: 'cookie_or_session_header',
    label: 'Cookie / session credential header',
    pattern:
      /\b(?:Cookie|Set-Cookie|X-Api-Key|X-Auth-Token)\s*:\s*([^\r\n;]{8,})/giu,
    valueGroupIndex: 1,
  },
  {
    id: 'secret_assignment',
    label: 'Plaintext secret/password/token assignment',
    pattern:
      /(?:["'])?(?:[a-z0-9_]*[_-])?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|secret[_-]?access[_-]?key|app[_-]?secret|client[_-]?secret|private[_-]?key|db[_-]?pass(?:word)?|password|passwd|authorization|webhook[_-]?secret|signing[_-]?secret|secret|token)(?:["'])?\s*[:=]\s*["']?([^"'\s,;}\]]{6,})["']?/giu,
    valueGroupIndex: 1,
  },
  {
    id: 'cli_secret_flag',
    label: 'CLI secret/token/password flag argument',
    pattern:
      /--(?:[a-z0-9-]+-)?(?:api-key|apikey|token|secret|password)\s+["']?([^"'\s,;}\]]{6,})["']?/giu,
    valueGroupIndex: 1,
  },
  {
    id: 'internal_host_credential',
    label: 'Internal network credential or token',
    pattern:
      /\b(?:[A-Za-z0-9_-]+\.(?:lan|local|internal|corp|intranet)|(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3})(?::\d{1,5})?\/[^\s]*?(?:token|key|secret|password|passwd|auth)=([^&\s#]{6,})/giu,
    valueGroupIndex: 1,
  },
];

function detectBlockingSecrets(fieldName: 'title' | 'body', text: string): string[] {
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const rule of BLOCKING_SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.pattern.exec(text)) !== null) {
      const candidateVal =
        rule.valueGroupIndex !== undefined ? (match[rule.valueGroupIndex] ?? '') : match[0];
      if (rule.valueGroupIndex !== undefined && isPlaceholderSecretValue(candidateVal)) {
        continue;
      }
      const key = `${fieldName}:${rule.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push(`${fieldName}: ${rule.label} (${rule.id})`);
      }
      break;
    }
  }
  return hits;
}

function redactNonSecretPrivacyDetails(text: string): {
  readonly text: string;
  readonly redactions: string[];
} {
  let out = text;
  const redactions = new Set<string>();

  // Redact local user home directory paths (/Users/<name>/..., /home/<name>/..., C:\Users\<name>\...)
  const nextUnixHome = out.replace(
    /(?:\/(?:Users|home)\/[A-Za-z0-9._-]+)(?=\/|\b)/gu,
    '~',
  );
  if (nextUnixHome !== out) {
    out = nextUnixHome;
    redactions.add('local_home_path');
  }
  const nextWinHome = out.replace(
    /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?=\\|\b)/gu,
    '~',
  );
  if (nextWinHome !== out) {
    out = nextWinHome;
    redactions.add('local_home_path');
  }

  // Redact private intranet hostnames (*.lan, *.local, *.internal, *.corp, *.intranet)
  const nextIntranetHost = out.replace(
    /\b(?:https?:\/\/)?(?:[A-Za-z0-9-]+\.)+(?:lan|local|internal|corp|intranet)(?::\d{1,5})?\b/giu,
    '[REDACTED_INTERNAL_HOST]',
  );
  if (nextIntranetHost !== out) {
    out = nextIntranetHost;
    redactions.add('internal_hostname');
  }

  // Redact RFC1918 private IPv4 addresses (10.x.x.x, 192.168.x.x, 172.16-31.x.x)
  const nextPrivateIp = out.replace(
    /\b(?:https?:\/\/)?(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d{1,5})?\b/gu,
    '[REDACTED_PRIVATE_IP]',
  );
  if (nextPrivateIp !== out) {
    out = nextPrivateIp;
    redactions.add('private_ip');
  }

  return { text: out, redactions: [...redactions] };
}

/**
 * Validates and redacts a GitHub issue draft before submission.
 * - Rejects empty fields, NUL bytes, or plaintext secrets/credentials (`blocked: true`).
 * - Redacts local user home paths and internal hostnames/private IPs so public issues remain clean.
 */
export function validateAndRedactIssueDraft(
  input: GithubIssueDraftInput,
): GithubIssueDraftValidationResult {
  const rawTitle = (input.title ?? '').replace(/\r\n/gu, '\n').trim();
  const rawBody = (input.body ?? '').replace(/\r\n/gu, '\n').trim();

  if (!rawTitle) {
    return {
      ok: false,
      blocked: true,
      reason: 'Issue title cannot be empty.',
      findings: ['title: empty'],
      redactions: [],
      title: '',
      body: rawBody,
    };
  }
  if (!rawBody) {
    return {
      ok: false,
      blocked: true,
      reason: 'Issue body cannot be empty.',
      findings: ['body: empty'],
      redactions: [],
      title: rawTitle,
      body: '',
    };
  }
  if (rawTitle.includes('\0') || rawBody.includes('\0')) {
    return {
      ok: false,
      blocked: true,
      reason: 'Issue draft contains NUL bytes and cannot be submitted.',
      findings: ['draft: nul_byte'],
      redactions: [],
      title: '',
      body: '',
    };
  }

  const findings = [
    ...detectBlockingSecrets('title', rawTitle),
    ...detectBlockingSecrets('body', rawBody),
  ];
  if (findings.length > 0) {
    return {
      ok: false,
      blocked: true,
      reason: `Blocked GitHub issue submission: detected potential plaintext credentials (${findings.join('; ')}). Remove or replace with placeholders before submitting.`,
      findings,
      redactions: [],
      title: rawTitle.slice(0, MAX_ISSUE_TITLE_CHARS),
      body: rawBody.slice(0, MAX_ISSUE_BODY_CHARS),
    };
  }

  const cleanedTitle = redactNonSecretPrivacyDetails(
    rawTitle.replace(/\s+/gu, ' ').slice(0, MAX_ISSUE_TITLE_CHARS),
  );
  const cleanedBody = redactNonSecretPrivacyDetails(rawBody.slice(0, MAX_ISSUE_BODY_CHARS));
  const redactions = [...new Set([...cleanedTitle.redactions, ...cleanedBody.redactions])];

  return {
    ok: true,
    blocked: false,
    findings: [],
    redactions,
    title: cleanedTitle.text,
    body: cleanedBody.text,
  };
}

function sanitizeLabels(rawLabels?: readonly string[]): string[] {
  if (!rawLabels || rawLabels.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawLabels) {
    const cleaned = raw.replace(/[\r\n\0]/gu, ' ').trim().slice(0, MAX_LABEL_CHARS);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_LABELS_COUNT) break;
  }
  return out;
}

function parseIssueLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const labels: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      labels.push(item.trim());
    } else if (
      item &&
      typeof item === 'object' &&
      typeof (item as { name?: unknown }).name === 'string' &&
      (item as { name: string }).name.trim()
    ) {
      labels.push((item as { name: string }).name.trim());
    }
  }
  return labels;
}

function extractCreatedIssueUrlAndNumber(stdout: string): {
  readonly url?: string;
  readonly number?: number;
} {
  const issueUrlMatch = /https?:\/\/[^\s"'<>]+\/issues\/(\d+)\b/iu.exec(stdout);
  if (issueUrlMatch?.[0]) {
    const num = Number.parseInt(issueUrlMatch[1] ?? '', 10);
    return {
      url: issueUrlMatch[0],
      ...(Number.isFinite(num) ? { number: num } : {}),
    };
  }
  const anyUrlMatch = /https?:\/\/[^\s"'<>]+/iu.exec(stdout);
  return anyUrlMatch?.[0] ? { url: anyUrlMatch[0] } : {};
}

function extractGhErrorDetails(err: unknown): {
  readonly code?: string;
  readonly stderr: string;
  readonly message: string;
} {
  if (!err || typeof err !== 'object') {
    const msg = String(err ?? 'Unknown gh CLI error');
    return { stderr: msg, message: msg };
  }
  const rec = err as {
    code?: unknown;
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
  };
  const code = typeof rec.code === 'string' || typeof rec.code === 'number' ? String(rec.code) : undefined;
  const stderr =
    typeof rec.stderr === 'string' && rec.stderr.trim()
      ? rec.stderr.trim()
      : typeof rec.stdout === 'string' && rec.stdout.trim()
        ? rec.stdout.trim()
        : '';
  const message =
    stderr ||
    (typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : 'gh CLI failed');
  return { ...(code ? { code } : {}), stderr, message };
}

function createDefaultGhRunner(defaultTimeoutMs: number): GhCommandRunner {
  return async (args, options) => {
    const timeout = options?.timeoutMs ?? defaultTimeoutMs;
    const { stdout, stderr } = await execFileAsync('gh', [...args], {
      timeout,
      maxBuffer: MAX_GH_OUTPUT_BUFFER_BYTES,
      windowsHide: true,
    });
    return {
      stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
      stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
    };
  };
}

/**
 * Controlled GitHub CLI (`gh`) adapter for open-source issue deduplication and submission.
 * Always executes `gh` via `child_process.execFile` with `--flag=value` arguments (never shell).
 */
export class GithubIssueClient {
  private readonly runner: GhCommandRunner;
  private readonly timeoutMs: number;

  constructor(options?: GithubIssueClientOptions) {
    this.timeoutMs = Math.max(1000, options?.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS);
    this.runner = options?.runner ?? createDefaultGhRunner(this.timeoutMs);
  }

  /**
   * Checks whether `gh` is installed and authenticated. Never throws.
   */
  async checkAvailability(): Promise<GithubCliAvailability> {
    let version: string | undefined;
    try {
      const verRes = await this.runner(['--version'], { timeoutMs: Math.min(this.timeoutMs, 5000) });
      const firstLine = verRes.stdout.split(/\r?\n/u)[0]?.trim();
      if (firstLine) version = firstLine;
    } catch (err) {
      const info = extractGhErrorDetails(err);
      return {
        available: false,
        ghInstalled: false,
        authenticated: false,
        reason:
          info.code === 'ENOENT'
            ? 'GitHub CLI (`gh`) is not installed or not in PATH.'
            : `GitHub CLI (\`gh --version\`) failed: ${info.message}`,
      };
    }

    try {
      const authRes = await this.runner(['auth', 'status'], {
        timeoutMs: Math.min(this.timeoutMs, 8000),
      });
      const combined = `${authRes.stdout}\n${authRes.stderr}`;
      const accountMatch =
        /Logged in to [^\s]+ (?:account|as)\s+([A-Za-z0-9_.-]+)/iu.exec(combined);
      return {
        available: true,
        ghInstalled: true,
        authenticated: true,
        ...(version ? { version } : {}),
        ...(accountMatch?.[1] ? { account: accountMatch[1] } : {}),
      };
    } catch (err) {
      const info = extractGhErrorDetails(err);
      return {
        available: false,
        ghInstalled: true,
        authenticated: false,
        ...(version ? { version } : {}),
        reason: info.stderr
          ? `GitHub CLI is not authenticated: ${info.stderr.split(/\r?\n/u)[0]}`
          : 'GitHub CLI (`gh`) is not authenticated. Run `gh auth login`.',
      };
    }
  }

  /**
   * Read-only search across open issues in `repo` for deduplication before drafting a new issue.
   */
  async searchOpenIssues(input: SearchOpenIssuesInput): Promise<readonly GithubIssueSummary[]> {
    const repo = assertValidGithubRepoSlug(input.repo);
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)));
    const normalizedQuery = (input.query ?? '')
      .replace(/[\r\n\0]+/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, MAX_SEARCH_QUERY_CHARS);

    const args: string[] = [
      'issue',
      'list',
      `--repo=${repo}`,
      '--state=open',
      ...(normalizedQuery ? [`--search=${normalizedQuery}`] : []),
      `--limit=${limit}`,
      '--json=number,title,url,labels',
    ];

    try {
      const res = await this.runner(args, { timeoutMs: this.timeoutMs });
      const trimmed = res.stdout.trim();
      if (!trimmed) return [];
      const parsed = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) return [];
      const out: GithubIssueSummary[] = [];
      for (const row of parsed) {
        if (!row || typeof row !== 'object') continue;
        const rec = row as Record<string, unknown>;
        const num = typeof rec['number'] === 'number' ? rec['number'] : Number(rec['number']);
        const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
        const url = typeof rec['url'] === 'string' ? rec['url'].trim() : '';
        if (!Number.isFinite(num) || !title) continue;
        out.push({
          number: num,
          title,
          url,
          labels: parseIssueLabels(rec['labels']),
        });
      }
      return out;
    } catch (err) {
      const info = extractGhErrorDetails(err);
      throw new GithubCliError(`Failed to search GitHub issues in ${repo}: ${info.message}`, {
        ...(info.code ? { code: info.code } : {}),
        ...(info.stderr ? { stderr: info.stderr } : {}),
      });
    }
  }

  /**
   * Validates and redacts a draft issue without invoking `gh`.
   */
  validateAndRedactIssueDraft(input: GithubIssueDraftInput): GithubIssueDraftValidationResult {
    return validateAndRedactIssueDraft(input);
  }

  /**
   * Creates a GitHub issue via `gh issue create` after mandatory secret validation and redaction.
   * When `dryRun: true`, returns the validated/redacted preview without calling `gh`.
   */
  async createIssue(input: CreateGithubIssueInput): Promise<CreateGithubIssueResult> {
    const repo = assertValidGithubRepoSlug(input.repo);
    const labels = sanitizeLabels(input.labels);
    const dryRun = Boolean(input.dryRun);

    const validation = this.validateAndRedactIssueDraft({
      title: input.title,
      body: input.body,
    });
    if (!validation.ok) {
      return {
        ok: false,
        dryRun,
        blocked: true,
        ...(validation.reason ? { reason: validation.reason } : {}),
        findings: validation.findings,
        redactions: validation.redactions,
        repo,
        title: validation.title,
        body: validation.body,
        labels,
      };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        redactions: validation.redactions,
        repo,
        title: validation.title,
        body: validation.body,
        labels,
      };
    }

    const args: string[] = [
      'issue',
      'create',
      `--repo=${repo}`,
      `--title=${validation.title}`,
      `--body=${validation.body}`,
      ...labels.map((label) => `--label=${label}`),
    ];

    try {
      const res = await this.runner(args, { timeoutMs: this.timeoutMs });
      const parsed = extractCreatedIssueUrlAndNumber(`${res.stdout}\n${res.stderr}`);
      return {
        ok: true,
        dryRun: false,
        redactions: validation.redactions,
        repo,
        title: validation.title,
        body: validation.body,
        labels,
        ...(parsed.number !== undefined ? { number: parsed.number } : {}),
        ...(parsed.url ? { url: parsed.url } : {}),
      };
    } catch (err) {
      const info = extractGhErrorDetails(err);
      throw new GithubCliError(`Failed to create GitHub issue in ${repo}: ${info.message}`, {
        ...(info.code ? { code: info.code } : {}),
        ...(info.stderr ? { stderr: info.stderr } : {}),
      });
    }
  }
}
