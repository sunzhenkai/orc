import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnixBridge } from '../src/adapters/harnix/bridge.js';
import { LlmWikiKnowledgeAdapter } from '../src/adapters/knowledge/llmwiki-adapter.js';
import {
  FileSecretStore,
  MemorySecretStore,
  type ExecCredentialHelperRequest,
} from '../src/adapters/secrets/secret-store.js';
import {
  SenvProviderLoader,
  type SenvCommandRunner,
} from '../src/adapters/senv/senv-provider-loader.js';
import { createOrcApp } from '../src/app/orc-app.js';
import { buildCli, runCliEntrypoint } from '../src/cli/bin.js';
import {
  DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS,
  DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS,
  DEFAULT_CREDENTIAL_HELPER_TTL_MS,
  expandCredentialHelperArgs,
  formatKnowledgeKeySource,
  isExternalSecretRef,
  isValidCredentialScheme,
  normalizeCredentialHelpersConfig,
  parseSecretRefScheme,
  RESERVED_CREDENTIAL_SCHEMES,
  validateCredentialHelperInput,
  type CredentialHelperConfig,
  type KnowledgeSourceConfig,
  type ProviderConfig,
} from '../src/domain/types.js';
import { FakeBridge } from './helpers/fake-bridge.js';

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startLocalServer(
  handler: http.RequestListener,
): Promise<{ readonly url: string; readonly server: http.Server }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local test HTTP server.');
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    server,
  };
}

async function captureCliOutput(
  fn: () => Promise<void>,
): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | undefined;
}> {
  let stdout = '';
  let stderr = '';
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;

  try {
    await fn();
    const exitCode = typeof process.exitCode === 'number' ? process.exitCode : undefined;
    return { stdout, stderr, exitCode };
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
    process.exitCode = prevExitCode;
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('S167 M1: async credential helpers & SecretStore', () => {
  it('validates 1A placeholders, 2A defaults/ranges, reserved schemes, and local key fallback', async () => {
    // 1A placeholders: {ref}, {scheme}, {payload}, {group}, {key}
    expect(
      expandCredentialHelperArgs(
        ['get', '--ref={ref}', '--scheme={scheme}', '--payload={payload}', '-g', '{group}', '{key}', '{unknown}'],
        'vault:team/sub/token',
      ),
    ).toEqual([
      'get',
      '--ref=vault:team/sub/token',
      '--scheme=vault',
      '--payload=team/sub/token',
      '-g',
      'team',
      'sub/token',
      '{unknown}',
    ]);

    // Single-pass substitution: placeholder literals inside payload are never re-expanded
    expect(
      expandCredentialHelperArgs(['{payload}', '{group}', '{key}'], 'vault:{key}/{ref}'),
    ).toEqual(['{key}/{ref}', '{key}', '{ref}']);

    // {payload} without '/' works when {group}/{key} are not referenced
    expect(expandCredentialHelperArgs(['get', '{payload}'], 'vault:single-key')).toEqual([
      'get',
      'single-key',
    ]);

    // {group} or {key} without valid '<group>/<key>' must throw clearly
    expect(() => expandCredentialHelperArgs(['-g', '{group}', '{key}'], 'vault:no-slash')).toThrow(
      /Cannot expand '\{group\}'/u,
    );
    expect(() => expandCredentialHelperArgs(['{key}'], 'vault:/leading-slash')).toThrow(
      /Cannot expand '\{key\}'/u,
    );
    expect(() => expandCredentialHelperArgs(['{group}'], 'vault:trailing-slash/')).toThrow(
      /Cannot expand '\{group\}'/u,
    );

    // Reserved schemes are rejected
    for (const reserved of RESERVED_CREDENTIAL_SCHEMES) {
      expect(isValidCredentialScheme(reserved)).toBe(false);
      expect(isExternalSecretRef(`${reserved}:foo/bar`)).toBe(false);
      expect(() =>
        validateCredentialHelperInput({ scheme: reserved, command: 'echo', args: ['{payload}'] }),
      ).toThrow(/reserved/iu);
    }

    expect(parseSecretRefScheme('provider:openai:apiKey')).toBe('provider');
    expect(parseSecretRefScheme('kb:wiki:apiKey')).toBe('kb');
    expect(parseSecretRefScheme('vault:prod/api')).toBe('vault');
    expect(isValidCredentialScheme('vault')).toBe(true);
    expect(isExternalSecretRef('vault:prod/api')).toBe(true);
    expect(isExternalSecretRef('op:Personal/API/token')).toBe(true);

    // 2A defaults and bounds
    const defaults = validateCredentialHelperInput({
      scheme: 'vault',
      command: 'vault',
      args: ['kv', 'get', '{payload}'],
    });
    expect(defaults.timeoutMs).toBe(DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS);
    expect(defaults.ttlMs).toBe(DEFAULT_CREDENTIAL_HELPER_TTL_MS);
    expect(defaults.negativeTtlMs).toBe(DEFAULT_CREDENTIAL_HELPER_NEGATIVE_TTL_MS);
    expect(defaults.enabled).toBe(true);

    // Zero cache disables are allowed
    const disabledCaches = validateCredentialHelperInput({
      scheme: 'op',
      command: 'op',
      timeoutMs: 500,
      ttlMs: 0,
      negativeTtlMs: 0,
    });
    expect(disabledCaches.ttlMs).toBe(0);
    expect(disabledCaches.negativeTtlMs).toBe(0);

    // Out-of-range values rejected
    expect(() =>
      validateCredentialHelperInput({ scheme: 'vault', command: 'vault', timeoutMs: 499 }),
    ).toThrow(/timeoutMs/u);
    expect(() =>
      validateCredentialHelperInput({ scheme: 'vault', command: 'vault', timeoutMs: 30_001 }),
    ).toThrow(/timeoutMs/u);
    expect(() =>
      validateCredentialHelperInput({ scheme: 'vault', command: 'vault', ttlMs: 999 }),
    ).toThrow(/ttlMs/u);
    expect(() =>
      validateCredentialHelperInput({ scheme: 'vault', command: 'vault', negativeTtlMs: 300_001 }),
    ).toThrow(/negativeTtlMs/u);

    // normalizeCredentialHelpersConfig drops reserved/invalid entries safely
    const normalized = normalizeCredentialHelpersConfig({
      helpers: [
        { scheme: 'provider', command: 'bad' },
        { scheme: 'vault', command: 'vault', args: ['get', '{payload}'], timeoutMs: 999_999 },
      ],
    });
    expect(normalized.helpers).toHaveLength(1);
    expect(normalized.helpers[0]?.scheme).toBe('vault');
    expect(normalized.helpers[0]?.timeoutMs).toBe(30_000);

    // formatKnowledgeKeySource distinguishes external schemes from local-secret
    expect(
      formatKnowledgeKeySource({ kind: 'llmwiki', secretRef: 'vault:wiki/token' }),
    ).toBe('vault:wiki/token');
    expect(
      formatKnowledgeKeySource({ kind: 'llmwiki', secretRef: 'kb:wiki:apiKey' }),
    ).toBe('local-secret');
    expect(
      formatKnowledgeKeySource({ kind: 'llmwiki', secretRef: 'provider:p1:apiKey' }),
    ).toBe('local-secret');

    // Non-external local keys fall back to local secrets.json cleanly
    const orcHome = await makeTempDir('orc-m1-local-');
    const store = new FileSecretStore(orcHome);
    store.set('provider:openai:apiKey', 'local-openai-key');
    store.set('kb:wiki:apiKey', 'local-wiki-key');
    expect(await store.resolveProviderApiKeyAsync({ secretRef: 'provider:openai:apiKey' })).toBe(
      'local-openai-key',
    );
    expect(await store.resolveSecretAsync('kb:wiki:apiKey')).toBe('local-wiki-key');
  });

  it('invokes real subprocesses with shell: false (zero shell injection) and never leaks stdout in errors', async () => {
    const dir = await makeTempDir('orc-m1-exec-');
    const markerPath = path.join(dir, 'pwned.txt');
    const echoScript = path.join(dir, 'echo-args.mjs');
    const failScript = path.join(dir, 'fail-with-secret.mjs');

    await fs.writeFile(
      echoScript,
      'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n',
      'utf8',
    );
    await fs.writeFile(
      failScript,
      [
        'process.stdout.write("SUPER_SECRET_SHOULD_NEVER_LEAK_12345\\n");',
        'process.stderr.write("vault is locked: please unlock\\n");',
        'process.exit(2);',
      ].join('\n'),
      'utf8',
    );

    const helpers: CredentialHelperConfig[] = [
      validateCredentialHelperInput({
        scheme: 'meta',
        command: process.execPath,
        args: [echoScript, '--group', '{group}', '--key', '{key}', '--payload', '{payload}'],
      }),
      validateCredentialHelperInput({
        scheme: 'leaky',
        command: process.execPath,
        args: [failScript, '{payload}'],
      }),
    ];

    const store = new MemorySecretStore({
      getCredentialHelpers: () => helpers,
    });

    const injectionRef = `meta:grp; echo pwned/$(whoami) \`id\` 'quoted' && touch ${markerPath}`;
    const resolvedJson = await store.resolveSecretAsync(injectionRef);
    const receivedArgs = JSON.parse(resolvedJson) as string[];
    expect(receivedArgs).toEqual([
      '--group',
      'grp; echo pwned',
      '--key',
      `$(whoami) \`id\` 'quoted' && touch ${markerPath}`,
      '--payload',
      `grp; echo pwned/$(whoami) \`id\` 'quoted' && touch ${markerPath}`,
    ]);
    await expect(fs.access(markerPath)).rejects.toThrow();

    // Error must include stderr detail but NEVER leak stdout secret plaintext
    let caughtError: Error | undefined;
    try {
      await store.resolveSecretAsync('leaky:prod/api');
    } catch (err) {
      caughtError = err instanceof Error ? err : new Error(String(err));
    }
    expect(caughtError).toBeDefined();
    expect(caughtError!.message).toContain('vault is locked');
    expect(caughtError!.message).not.toContain('SUPER_SECRET_SHOULD_NEVER_LEAK_12345');
  });

  it('keeps Node.js event loop non-blocking and honors KnowledgeRetrievalService timeout guardrails on slow helpers', async () => {
    const dir = await makeTempDir('orc-m1-nonblock-');
    const slowScript = path.join(dir, 'slow-helper.mjs');
    await fs.writeFile(
      slowScript,
      [
        'const delayMs = Number(process.argv[2] || "300");',
        'setTimeout(() => { process.stdout.write("slow-secret-value\\n"); }, delayMs);',
      ].join('\n'),
      'utf8',
    );

    // 1. Verify event loop ticks freely while slow subprocess resolves
    const fastHelper = validateCredentialHelperInput({
      scheme: 'slow',
      command: process.execPath,
      args: [slowScript, '250'],
      timeoutMs: 5_000,
    });
    const store = new MemorySecretStore({ getCredentialHelpers: () => [fastHelper] });
    let timerTicks = 0;
    const interval = setInterval(() => {
      timerTicks += 1;
    }, 25);
    try {
      const value = await store.resolveSecretAsync('slow:team/token');
      expect(value).toBe('slow-secret-value');
    } finally {
      clearInterval(interval);
    }
    expect(timerTicks).toBeGreaterThanOrEqual(3);

    // 2. Verify KnowledgeRetrievalService timeout guardrail fires on schedule even when credential helper hangs
    const orcHome = await makeTempDir('orc-m1-retrieval-home-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.upsertCredentialHelper({
        scheme: 'hang',
        command: process.execPath,
        args: [slowScript, '3000'],
        timeoutMs: 5_000,
      });
      app.knowledge.addSource({
        id: 'hang-wiki',
        kind: 'llmwiki',
        baseUrl: 'http://127.0.0.1:1',
        secretRef: 'hang:wiki/token',
      });
      app.knowledgeRetrieval.updateConfig({
        enabled: true,
        timeoutMs: 500,
      });

      const domain = app.domains.resolve('default');
      const ws = app.store.createWorkSession({
        domainId: domain.id,
        title: 'Test non-blocking retrieval timeout',
        goal: 'Verify KnowledgeRetrievalService timeout fires despite slow credential helper',
        cwd: orcHome,
      });

      const started = Date.now();
      const snapshot = await app.knowledgeRetrieval.retrieveForWorkSession(ws, {
        domainSlug: domain.slug,
        cwd: orcHome,
        input: ws.goal,
      });
      const elapsed = Date.now() - started;

      expect(snapshot).toBeDefined();
      expect(elapsed).toBeLessThan(2_000);
      expect(
        snapshot!.warnings.some((w) => /timed out|timeout|超时/iu.test(w)),
      ).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('enforces positive TTL, 15s negative circuit-breaker, singleflight dedup, AbortSignal isolation, zero-TTL flags, and disabled fail-closed', async () => {
    let nowMs = 10_000;
    let callCount = 0;
    let shouldFail = false;
    let nextValue = 'secret-v1';

    let helperList: CredentialHelperConfig[] = [
      validateCredentialHelperInput({
        scheme: 'vault',
        command: 'vault',
        args: ['get', '{payload}'],
        ttlMs: 60_000,
        negativeTtlMs: 15_000,
      }),
    ];

    const store = new MemorySecretStore({
      now: () => nowMs,
      getCredentialHelpers: () => helperList,
      execRunner: async (_req: ExecCredentialHelperRequest) => {
        callCount += 1;
        if (shouldFail) {
          throw new Error('vault sealed');
        }
        return nextValue;
      },
    });

    // Positive TTL cache hit and expiry
    expect(await store.resolveSecretAsync('vault:app/key')).toBe('secret-v1');
    expect(await store.resolveSecretAsync('vault:app/key')).toBe('secret-v1');
    expect(callCount).toBe(1);

    nowMs += 60_001;
    nextValue = 'secret-v2';
    expect(await store.resolveSecretAsync('vault:app/key')).toBe('secret-v2');
    expect(callCount).toBe(2);

    // 15s negative circuit-breaker cache
    nowMs += 60_001;
    shouldFail = true;
    await expect(store.resolveSecretAsync('vault:app/key')).rejects.toThrow(/vault sealed/u);
    expect(callCount).toBe(3);

    // Within 15s window: fails fast without invoking runner again
    nowMs += 10_000;
    await expect(store.resolveSecretAsync('vault:app/key')).rejects.toThrow(/vault sealed/u);
    expect(callCount).toBe(3);

    // bypassCache: true bypasses negative circuit-breaker and refreshes positive cache
    shouldFail = false;
    nextValue = 'secret-recovered';
    expect(await store.resolveSecretAsync('vault:app/key', { bypassCache: true })).toBe(
      'secret-recovered',
    );
    expect(callCount).toBe(4);
    expect(await store.resolveSecretAsync('vault:app/key')).toBe('secret-recovered');
    expect(callCount).toBe(4);

    // Negative circuit-breaker also expires naturally after 15s
    nowMs += 60_001;
    shouldFail = true;
    await expect(store.resolveSecretAsync('vault:app/key')).rejects.toThrow(/vault sealed/u);
    expect(callCount).toBe(5);
    nowMs += 15_001;
    shouldFail = false;
    nextValue = 'secret-after-window';
    expect(await store.resolveSecretAsync('vault:app/key')).toBe('secret-after-window');
    expect(callCount).toBe(6);

    // Singleflight deduplication + per-caller AbortSignal isolation
    let sfCalls = 0;
    let releaseRunner!: (val: string) => void;
    let underlyingAborted = false;
    const sfStore = new MemorySecretStore({
      now: () => nowMs,
      getCredentialHelpers: () => helperList,
      execRunner: (req) => {
        sfCalls += 1;
        return new Promise<string>((resolve, reject) => {
          releaseRunner = resolve;
          req.signal?.addEventListener('abort', () => {
            underlyingAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      },
    });

    const c1 = new AbortController();
    const p1 = sfStore.resolveSecretAsync('vault:shared/key', { signal: c1.signal });
    const p2 = sfStore.resolveSecretAsync('vault:shared/key');
    const p3 = sfStore.resolveSecretAsync('vault:shared/key');
    expect(sfCalls).toBe(1);

    // Aborting caller 1 rejects p1 immediately without aborting underlying exec or breaking p2/p3
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(underlyingAborted).toBe(false);

    releaseRunner('shared-secret');
    expect(await Promise.all([p2, p3])).toEqual(['shared-secret', 'shared-secret']);
    expect(sfCalls).toBe(1);

    // Aborting the ONLY waiter aborts underlying exec and does NOT poison negative cache
    const cOnly = new AbortController();
    const pOnly = sfStore.resolveSecretAsync('vault:solo/key', { signal: cOnly.signal });
    expect(sfCalls).toBe(2);
    cOnly.abort();
    await expect(pOnly).rejects.toMatchObject({ name: 'AbortError' });
    expect(underlyingAborted).toBe(true);

    // Subsequent call immediately runs cleanly (not negatively cached)
    const pRetry = sfStore.resolveSecretAsync('vault:solo/key');
    expect(sfCalls).toBe(3);
    releaseRunner('solo-ok');
    expect(await pRetry).toBe('solo-ok');

    // ttlMs: 0 and negativeTtlMs: 0 disable respective caches
    let zeroCalls = 0;
    let zeroFail = false;
    const zeroHelpers = [
      validateCredentialHelperInput({
        scheme: 'nocache',
        command: 'nocache',
        args: ['{payload}'],
        ttlMs: 0,
        negativeTtlMs: 0,
      }),
    ];
    const zeroStore = new MemorySecretStore({
      now: () => nowMs,
      getCredentialHelpers: () => zeroHelpers,
      execRunner: async () => {
        zeroCalls += 1;
        if (zeroFail) throw new Error('transient');
        return `val-${zeroCalls}`;
      },
    });
    expect(await zeroStore.resolveSecretAsync('nocache:a/b')).toBe('val-1');
    expect(await zeroStore.resolveSecretAsync('nocache:a/b')).toBe('val-2');
    zeroFail = true;
    await expect(zeroStore.resolveSecretAsync('nocache:a/b')).rejects.toThrow(/transient/u);
    await expect(zeroStore.resolveSecretAsync('nocache:a/b')).rejects.toThrow(/transient/u);
    expect(zeroCalls).toBe(4);

    // enabled: false helper throws and NEVER falls back to local store
    store.set('disabled:a/b', 'should-not-fallback');
    helperList = [
      validateCredentialHelperInput({
        scheme: 'disabled',
        command: 'disabled',
        args: ['{payload}'],
        enabled: false,
      }),
    ];
    await expect(
      store.resolveProviderApiKeyAsync({ secretRef: 'disabled:a/b' }),
    ).rejects.toThrow(/disabled/iu);
    expect(() => store.resolveProviderApiKey({ secretRef: 'disabled:a/b' })).toThrow(/disabled/iu);
  });

  it('preserves senv: async compatibility (with custom override) and powers HarnixBridge, LlmWikiKnowledgeAdapter & DiagnosticsService', async () => {
    const asyncCalls: string[][] = [];
    const syncCalls: string[][] = [];
    const fakeSenvRunner: SenvCommandRunner = {
      async runAsync(args) {
        asyncCalls.push([...args]);
        if (args.join(' ') === 'text get -g llm-keys gw') return 'senv-async-text-key\n';
        if (args.join(' ') === 'env get -g prod WIKI_KEY') return 'senv-async-env-key\n';
        throw new Error(`Unexpected async senv args: ${args.join(' ')}`);
      },
      runSync(args) {
        syncCalls.push([...args]);
        return 'sync-should-not-be-called\n';
      },
    };

    const senvLoader = new SenvProviderLoader(fakeSenvRunner);
    expect(await senvLoader.resolveCredentialAsync('senv:text:llm-keys/gw')).toBe(
      'senv-async-text-key',
    );
    expect(await senvLoader.resolveCredentialAsync('senv:env:prod/WIKI_KEY')).toBe(
      'senv-async-env-key',
    );
    expect(syncCalls).toEqual([]);
    expect(asyncCalls).toEqual([
      ['text', 'get', '-g', 'llm-keys', 'gw'],
      ['env', 'get', '-g', 'prod', 'WIKI_KEY'],
    ]);

    // Custom 'senv' helper overrides built-in senv resolver
    const overrideHelper = validateCredentialHelperInput({
      scheme: 'senv',
      command: 'custom-senv',
      args: ['fetch', '{payload}'],
    });
    const overrideStore = new MemorySecretStore({
      senvAsyncResolver: (ref) => senvLoader.resolveCredentialAsync(ref),
      getCredentialHelpers: () => [overrideHelper],
      execRunner: async (req) => `overridden:${req.args.join('|')}`,
    });
    expect(await overrideStore.resolveSecretAsync('senv:text:llm-keys/gw')).toBe(
      'overridden:fetch|text:llm-keys/gw',
    );

    // Local HTTP server verifying Authorization header from async helper for both LLMWiki and HarnixBridge
    const seenAuthHeaders: string[] = [];
    const { url } = await startLocalServer((req, res) => {
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      if (auth) seenAuthHeaders.push(auth);
      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/api/v1/health') {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/v1/auth/me') {
        res.end(JSON.stringify({ id: 'u1', username: 'tester' }));
        return;
      }
      if (req.url?.startsWith('/api/v1/spaces')) {
        res.end(JSON.stringify({ spaces: [{ id: 'default', name: 'Default', role: 'rw' }] }));
        return;
      }
      if (req.url?.startsWith('/api/v1/search')) {
        res.end(JSON.stringify({ hits: [] }));
        return;
      }
      if (req.url === '/v1/models') {
        res.end(JSON.stringify({ data: [{ id: 'gpt-test' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-m1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'gpt-test',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'ok-m1' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-m1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'gpt-test',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });

    const vaultHelper = validateCredentialHelperInput({
      scheme: 'vault',
      command: 'vault',
      args: ['kv', 'get', '{payload}'],
    });
    const asyncSecrets = new MemorySecretStore({
      getCredentialHelpers: () => [vaultHelper],
      execRunner: async (req) => `bearer-for-${req.args[2]}`,
    });

    // LlmWikiKnowledgeAdapter async resolveSecret
    const wikiAdapter = new LlmWikiKnowledgeAdapter();
    const wikiSource: KnowledgeSourceConfig = {
      id: 'test-wiki',
      name: 'Test Wiki',
      kind: 'llmwiki',
      enabled: true,
      visibility: 'private',
      baseUrl: url,
      secretRef: 'vault:wiki/token',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const health = await wikiAdapter.healthCheck(wikiSource, {
      cwd: process.cwd(),
      resolveSecret: (src) =>
        asyncSecrets.resolveProviderApiKeyAsync({
          ...(src.secretRef ? { secretRef: src.secretRef } : {}),
        }),
    });
    expect(health.ok).toBe(true);
    expect(seenAuthHeaders).toContain('Bearer bearer-for-wiki/token');

    // HarnixBridge.probe() & execute() async credential resolution
    const bridge = new HarnixBridge(asyncSecrets);
    const provider: ProviderConfig = {
      id: 'vault-gw',
      name: 'Vault Gateway',
      kind: 'openai-compatible',
      baseUrl: `${url}/v1`,
      secretRef: 'vault:llm/gw',
      defaultModel: 'gpt-test',
      models: ['gpt-test'],
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const harnixSettings = {
      native: { defaultTimeoutMs: 5000 },
      pi: { defaultTimeoutMs: 5000 },
      acp: { agents: {} },
    };
    const probeRes = await bridge.probe({
      kind: 'native',
      settings: harnixSettings,
      provider,
    });
    expect(probeRes.ok).toBe(true);

    const execRes = await bridge.execute({
      sessionId: 'ses_m1_bridge',
      cwd: process.cwd(),
      input: 'hello',
      binding: { harnessKind: 'native', providerId: 'vault-gw', model: 'gpt-test' },
      settings: harnixSettings,
      provider,
    });
    expect(execRes.result.text).toContain('ok-m1');
    expect(seenAuthHeaders).toContain('Bearer bearer-for-llm/gw');

    // DiagnosticsService.inspect() handles async custom helper gracefully without false missing-local-secret warn
    const orcHome = await makeTempDir('orc-m1-diag-');
    const app = createOrcApp({ orcHome, bridge: new FakeBridge() });
    try {
      app.upsertCredentialHelper({
        scheme: 'vault',
        command: process.execPath,
        args: ['-e', 'process.stdout.write("k")'],
      });
      app.store.upsertProvider({
        id: 'p-vault',
        name: 'Vault Provider',
        kind: 'openai-compatible',
        baseUrl: `${url}/v1`,
        secretRef: 'vault:llm/key',
        defaultModel: 'gpt-test',
        models: ['gpt-test'],
        enabled: true,
      });

      const domain = app.domains.resolve('default');
      const report = app.diagnostics.inspect({ domain });
      const infoItem = report.items.find((i) => i.title.includes('p-vault'));
      expect(infoItem?.severity).toBe('info');
      expect(infoItem?.fixHint).toContain('orc secret helper test vault:llm/key');
    } finally {
      await app.close();
    }
  });

  it('supports 3A CLI commands end-to-end (add/list/test/remove) with strict secret redaction and no enable/disable subcommands', async () => {
    const orcHome = await makeTempDir('orc-m1-cli-');
    const helperScript = path.join(orcHome, 'emit-secret.mjs');
    const SECRET_PLAINTEXT = 'SUPER_SECRET_TOKEN_XYZ_987654321';

    await fs.writeFile(
      helperScript,
      [
        'const args = process.argv.slice(2);',
        'if (args.includes("FAIL_ME")) {',
        `  process.stdout.write(${JSON.stringify(SECRET_PLAINTEXT)} + "\\n");`,
        '  process.stderr.write("helper auth rejected\\n");',
        '  process.exit(1);',
        '}',
        `process.stdout.write(${JSON.stringify(SECRET_PLAINTEXT)} + "\\n");`,
      ].join('\n'),
      'utf8',
    );

    const makeApp = () => createOrcApp({ orcHome, bridge: new FakeBridge() });

    // Confirm no enable/disable subcommands under `orc secret helper`
    const cli = buildCli(makeApp);
    const secretCmd = cli.commands.find((c) => c.name() === 'secret');
    const helperCmd = secretCmd?.commands.find((c) => c.name() === 'helper');
    const subNames = (helperCmd?.commands ?? []).map((c) => c.name()).sort();
    expect(subNames).toEqual(['add', 'list', 'remove', 'test']);

    // 1. Add via `-- <args...>` including `-g` flag passthrough
    const addPassthrough = await captureCliOutput(() =>
      runCliEntrypoint(
        [
          'node',
          'orc',
          'secret',
          'helper',
          'add',
          'vault',
          '--command',
          process.execPath,
          '--timeout-ms',
          '4000',
          '--ttl-ms',
          '60000',
          '--negative-ttl-ms',
          '15000',
          '-y',
          '--json',
          '--',
          helperScript,
          '-g',
          '{group}',
          '{key}',
        ],
        makeApp,
      ),
    );
    expect(addPassthrough.exitCode).toBeUndefined();
    expect(JSON.parse(addPassthrough.stdout)).toEqual({
      scheme: 'vault',
      command: process.execPath,
      args: [helperScript, '-g', '{group}', '{key}'],
      timeoutMs: 4000,
      ttlMs: 60000,
      negativeTtlMs: 15000,
      enabled: true,
    });

    // 2. Add via repeatable `--arg` and `--disabled`
    const addRepeatable = await captureCliOutput(() =>
      runCliEntrypoint(
        [
          'node',
          'orc',
          'secret',
          'helper',
          'add',
          'op',
          '--command',
          process.execPath,
          '--arg',
          helperScript,
          '--arg',
          '{payload}',
          '--disabled',
          '-y',
          '--json',
        ],
        makeApp,
      ),
    );
    expect(addRepeatable.exitCode).toBeUndefined();
    expect(JSON.parse(addRepeatable.stdout)).toMatchObject({
      scheme: 'op',
      args: [helperScript, '{payload}'],
      enabled: false,
    });

    // 3. Add via `--args-json`
    const addJsonArgs = await captureCliOutput(() =>
      runCliEntrypoint(
        [
          'node',
          'orc',
          'secret',
          'helper',
          'add',
          'kms',
          '--command',
          process.execPath,
          '--args-json',
          JSON.stringify([helperScript, '--raw', '{payload}']),
          '-y',
          '--json',
        ],
        makeApp,
      ),
    );
    expect(addJsonArgs.exitCode).toBeUndefined();
    expect(JSON.parse(addJsonArgs.stdout)).toMatchObject({
      scheme: 'kms',
      args: [helperScript, '--raw', '{payload}'],
    });

    // 4. Rejects mutually exclusive `--args-json` + `--arg`
    const conflictErr = await captureCliOutput(() =>
      runCliEntrypoint(
        [
          'node',
          'orc',
          'secret',
          'helper',
          'add',
          'badmix',
          '--command',
          'echo',
          '--args-json',
          '["a"]',
          '--arg',
          'b',
          '--json',
        ],
        makeApp,
      ),
    );
    expect(conflictErr.exitCode).toBe(1);
    expect(JSON.parse(conflictErr.stdout)).toMatchObject({ ok: false });

    // 5. Rejects invalid timeout range
    const rangeErr = await captureCliOutput(() =>
      runCliEntrypoint(
        [
          'node',
          'orc',
          'secret',
          'helper',
          'add',
          'badrange',
          '--command',
          'echo',
          '--timeout-ms',
          '100',
          '-y',
          '--json',
        ],
        makeApp,
      ),
    );
    expect(rangeErr.exitCode).toBe(1);
    expect(JSON.parse(rangeErr.stdout).error.message).toMatch(/timeoutMs/u);

    // 6. List helpers (`--json` and text)
    const listJson = await captureCliOutput(() =>
      runCliEntrypoint(['node', 'orc', 'secret', 'helper', 'list', '--json'], makeApp),
    );
    expect(listJson.exitCode).toBeUndefined();
    const listPayload = JSON.parse(listJson.stdout) as {
      helpers: CredentialHelperConfig[];
      builtInDefaults: { scheme: string; active: boolean; status: string }[];
    };
    expect(listPayload.helpers.map((h) => h.scheme)).toEqual(['kms', 'op', 'vault']);
    expect(listPayload.builtInDefaults).toEqual([
      { scheme: 'senv', active: true, status: 'built-in' },
    ]);

    // 7. Test success (JSON + text): NEVER outputs plaintext secret!
    const testJsonOk = await captureCliOutput(() =>
      runCliEntrypoint(['node', 'orc', 'secret', 'helper', 'test', 'vault:prod/api', '--json'], makeApp),
    );
    expect(testJsonOk.exitCode).toBeUndefined();
    expect(testJsonOk.stdout).not.toContain(SECRET_PLAINTEXT);
    expect(testJsonOk.stderr).not.toContain(SECRET_PLAINTEXT);
    const parsedTestOk = JSON.parse(testJsonOk.stdout) as {
      ok: boolean;
      scheme: string;
      secretRef: string;
      length: number;
      latencyMs: number;
    };
    expect(parsedTestOk.ok).toBe(true);
    expect(parsedTestOk.scheme).toBe('vault');
    expect(parsedTestOk.length).toBe(SECRET_PLAINTEXT.length);
    expect(typeof parsedTestOk.latencyMs).toBe('number');

    const testTextOk = await captureCliOutput(() =>
      runCliEntrypoint(['node', 'orc', 'secret', 'helper', 'test', 'vault:prod/api'], makeApp),
    );
    expect(testTextOk.exitCode).toBeUndefined();
    expect(testTextOk.stdout).toContain('OK');
    expect(testTextOk.stdout).toContain(`length=${SECRET_PLAINTEXT.length}`);
    expect(testTextOk.stdout).not.toContain(SECRET_PLAINTEXT);
    expect(testTextOk.stderr).not.toContain(SECRET_PLAINTEXT);

    // 8. Test failure (non-zero exit with stdout plaintext + disabled helper): exitCode=1, zero plaintext leak
    const testFail = await captureCliOutput(() =>
      runCliEntrypoint(['node', 'orc', 'secret', 'helper', 'test', 'vault:prod/FAIL_ME', '--json'], makeApp),
    );
    expect(testFail.exitCode).toBe(1);
    expect(testFail.stdout).not.toContain(SECRET_PLAINTEXT);
    expect(testFail.stderr).not.toContain(SECRET_PLAINTEXT);
    expect(JSON.parse(testFail.stdout)).toMatchObject({
      ok: false,
      scheme: 'vault',
    });

    const testDisabled = await captureCliOutput(() =>
      runCliEntrypoint(['node', 'orc', 'secret', 'helper', 'test', 'op:item/key', '--json'], makeApp),
    );
    expect(testDisabled.exitCode).toBe(1);
    expect(JSON.parse(testDisabled.stdout).error).toMatch(/disabled/iu);

    // 9. Remove helper
    const rmRes = await captureCliOutput(() =>
      runCliEntrypoint(['node', 'orc', 'secret', 'helper', 'remove', 'kms', '-y', '--json'], makeApp),
    );
    expect(rmRes.exitCode).toBeUndefined();
    expect(JSON.parse(rmRes.stdout)).toEqual({ scheme: 'kms', removed: true });
  });

  it('handles P1/P2 review regressions: stderr containing "aborted", synchronous throwing execRunner in singleflight, and senv AbortSignal + sync negative cache', async () => {
    const dir = await makeTempDir('orc-m1-regressions-');

    // 1. [P1] Subprocess stderr containing "aborted" without AbortSignal preserves real stderr & populates 15s negative cache
    const countFile = path.join(dir, 'aborted-count.txt');
    const abortedStderrScript = path.join(dir, 'aborted-stderr.mjs');
    await fs.writeFile(
      abortedStderrScript,
      [
        'import fs from "node:fs";',
        `const p = ${JSON.stringify(countFile)};`,
        'const prev = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;',
        'fs.writeFileSync(p, String(prev + 1), "utf8");',
        'process.stderr.write("Authentication aborted: vault locked\\n");',
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );

    let nowMs = 50_000;
    const abortedHelper = validateCredentialHelperInput({
      scheme: 'authmsg',
      command: process.execPath,
      args: [abortedStderrScript, '{payload}'],
      negativeTtlMs: 15_000,
    });
    const p1Store = new MemorySecretStore({
      now: () => nowMs,
      getCredentialHelpers: () => [abortedHelper],
    });

    let firstErr: Error | undefined;
    try {
      await p1Store.resolveSecretAsync('authmsg:team/token');
    } catch (err) {
      firstErr = err instanceof Error ? err : new Error(String(err));
    }
    expect(firstErr).toBeDefined();
    expect(firstErr!.name).not.toBe('AbortError');
    expect(firstErr!.message).toContain('Authentication aborted: vault locked');

    // Second call within 15s hits negative cache without re-spawning the subprocess
    nowMs += 5_000;
    let secondErr: Error | undefined;
    try {
      await p1Store.resolveSecretAsync('authmsg:team/token');
    } catch (err) {
      secondErr = err instanceof Error ? err : new Error(String(err));
    }
    expect(secondErr?.name).not.toBe('AbortError');
    expect(secondErr?.message).toContain('Authentication aborted: vault locked');
    expect(Number(await fs.readFile(countFile, 'utf8'))).toBe(1);

    // 2. [P2-b] Synchronously throwing execRunner in singleflight cleans up inFlight and recovers via bypassCache / window expiry
    let syncThrowAttempts = 0;
    let shouldThrowSync = true;
    const syncThrowHelper = validateCredentialHelperInput({
      scheme: 'syncthrow',
      command: 'syncthrow',
      args: ['{payload}'],
      negativeTtlMs: 15_000,
    });
    const p2bStore = new MemorySecretStore({
      now: () => nowMs,
      getCredentialHelpers: () => [syncThrowHelper],
      execRunner: () => {
        syncThrowAttempts += 1;
        if (shouldThrowSync) {
          throw new Error('sync runner boom');
        }
        return Promise.resolve('recovered-after-sync-throw');
      },
    });

    await expect(p2bStore.resolveSecretAsync('syncthrow:g/k')).rejects.toThrow(/sync runner boom/u);
    expect(syncThrowAttempts).toBe(1);

    // bypassCache recovers immediately (no stuck inFlight entry)
    shouldThrowSync = false;
    expect(await p2bStore.resolveSecretAsync('syncthrow:g/k', { bypassCache: true })).toBe(
      'recovered-after-sync-throw',
    );
    expect(syncThrowAttempts).toBe(2);

    // Also verify recovery after 15s negative cache window without bypassCache
    p2bStore.clearSecretCache();
    shouldThrowSync = true;
    await expect(p2bStore.resolveSecretAsync('syncthrow:g/k')).rejects.toThrow(/sync runner boom/u);
    expect(syncThrowAttempts).toBe(3);
    nowMs += 15_001;
    shouldThrowSync = false;
    expect(await p2bStore.resolveSecretAsync('syncthrow:g/k')).toBe('recovered-after-sync-throw');
    expect(syncThrowAttempts).toBe(4);

    // 3. [P2-a] Built-in senv async forwards AbortSignal & timeout, and sync resolveProviderApiKey writes 15s negative cache
    let receivedSignal: AbortSignal | undefined;
    let receivedTimeout: number | undefined;
    let syncSenvCalls = 0;
    const senvRunner: SenvCommandRunner = {
      async runAsync(_args, timeoutMs, signal) {
        receivedTimeout = timeoutMs;
        receivedSignal = signal;
        return 'senv-async-ok\n';
      },
      runSync() {
        syncSenvCalls += 1;
        throw new Error('senv vault is locked');
      },
    };
    const loader = new SenvProviderLoader(senvRunner);
    const senvStore = new MemorySecretStore({
      now: () => nowMs,
      senvResolver: (ref) => loader.resolveCredentialSync(ref),
      senvAsyncResolver: (ref, opts) =>
        loader.resolveCredentialAsync(ref, DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS, opts?.signal),
    });

    const callerAbort = new AbortController();
    expect(
      await senvStore.resolveSecretAsync('senv:text:llm-keys/gw', { signal: callerAbort.signal }),
    ).toBe('senv-async-ok');
    expect(receivedTimeout).toBe(DEFAULT_CREDENTIAL_HELPER_TIMEOUT_MS);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);

    // Sync senv failure populates 15s negative cache so repeated sync calls don't re-spawn
    expect(() => senvStore.resolveProviderApiKey({ secretRef: 'senv:env:prod/LOCKED' })).toThrow(
      /senv vault is locked/u,
    );
    expect(() => senvStore.resolveProviderApiKey({ secretRef: 'senv:env:prod/LOCKED' })).toThrow(
      /senv vault is locked/u,
    );
    expect(syncSenvCalls).toBe(1);

    // After 15s window expires, sync call retries once
    nowMs += 15_001;
    expect(() => senvStore.resolveProviderApiKey({ secretRef: 'senv:env:prod/LOCKED' })).toThrow(
      /senv vault is locked/u,
    );
    expect(syncSenvCalls).toBe(2);
  });
});
