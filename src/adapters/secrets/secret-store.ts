import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SENV_SECRET_REF_PREFIX,
  SenvProviderLoader,
} from '../senv/senv-provider-loader.js';

export type ExternalSecretResolver = (secretRef: string) => string;

export interface SecretStore {
  get(ref: string): string | undefined;
  set(ref: string, value: string): void;
  delete(ref: string): void;
  resolveProviderApiKey(options: {
    readonly apiKeyEnv?: string;
    readonly secretRef?: string;
  }): string;
}

export function resolveOrcHome(override?: string): string {
  const raw = override ?? process.env['ORC_HOME'] ?? path.join(os.homedir(), '.orc');
  return path.resolve(raw);
}

/**
 * Local file-backed secret store with 0600 permissions.
 * Environment variables always take precedence when `apiKeyEnv` is set.
 */
export class FileSecretStore implements SecretStore {
  private readonly filePath: string;
  private readonly senvResolver: ExternalSecretResolver;

  constructor(orcHome?: string, options?: { readonly senvResolver?: ExternalSecretResolver }) {
    const dir = resolveOrcHome(orcHome);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.filePath = path.join(dir, 'secrets.json');
    const loader = new SenvProviderLoader();
    this.senvResolver =
      options?.senvResolver ?? ((ref: string) => loader.resolveCredentialSync(ref));
  }

  private readAll(): Record<string, string> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const result: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string') result[k] = v;
        }
        return result;
      }
    } catch {
      // Treat corrupted/empty file as empty
    }
    return {};
  }

  private writeAll(data: Record<string, string>): void {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
  }

  get(ref: string): string | undefined {
    const data = this.readAll();
    return data[ref];
  }

  set(ref: string, value: string): void {
    const data = this.readAll();
    data[ref] = value;
    this.writeAll(data);
  }

  delete(ref: string): void {
    const data = this.readAll();
    if (ref in data) {
      delete data[ref];
      this.writeAll(data);
    }
  }

  resolveProviderApiKey(options: {
    readonly apiKeyEnv?: string;
    readonly secretRef?: string;
  }): string {
    if (options.apiKeyEnv) {
      const fromEnv = process.env[options.apiKeyEnv];
      if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
        return fromEnv.trim();
      }
    }
    if (options.secretRef) {
      if (options.secretRef.startsWith(SENV_SECRET_REF_PREFIX)) {
        const resolved = this.senvResolver(options.secretRef);
        if (resolved.trim().length > 0) {
          return resolved.trim();
        }
      }
      const stored = this.get(options.secretRef);
      if (typeof stored === 'string' && stored.trim().length > 0) {
        return stored.trim();
      }
    }
    return '';
  }
}

export class MemorySecretStore implements SecretStore {
  private readonly store = new Map<string, string>();
  private readonly senvResolver?: ExternalSecretResolver;

  constructor(options?: { readonly senvResolver?: ExternalSecretResolver }) {
    if (options?.senvResolver) {
      this.senvResolver = options.senvResolver;
    }
  }

  get(ref: string): string | undefined {
    return this.store.get(ref);
  }

  set(ref: string, value: string): void {
    this.store.set(ref, value);
  }

  delete(ref: string): void {
    this.store.delete(ref);
  }

  resolveProviderApiKey(options: {
    readonly apiKeyEnv?: string;
    readonly secretRef?: string;
  }): string {
    if (options.apiKeyEnv && process.env[options.apiKeyEnv]?.trim()) {
      return process.env[options.apiKeyEnv]!.trim();
    }
    if (options.secretRef) {
      if (options.secretRef.startsWith(SENV_SECRET_REF_PREFIX) && this.senvResolver) {
        const resolved = this.senvResolver(options.secretRef);
        if (resolved.trim().length > 0) return resolved.trim();
      }
      return this.store.get(options.secretRef)?.trim() ?? '';
    }
    return '';
  }
}
