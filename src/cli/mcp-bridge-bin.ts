#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runOrcMcpBridge } from '../adapters/ipc/mcp-bridge.js';

export function isDirectMcpBridgeEntrypoint(argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return (
      argv1.endsWith('/mcp-bridge-bin.js') ||
      argv1.endsWith('\\mcp-bridge-bin.js') ||
      argv1.endsWith('/mcp-bridge-bin.ts') ||
      argv1.endsWith('\\mcp-bridge-bin.ts')
    );
  }
}

export async function runMcpBridgeEntrypoint(): Promise<void> {
  try {
    await runOrcMcpBridge();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

if (isDirectMcpBridgeEntrypoint(process.argv[1])) {
  void runMcpBridgeEntrypoint();
}
