import { PassThrough, Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveEffectivePluginToolRequest } from '../src/adapters/harnix/bridge.js';
import { runOrcMcpBridge } from '../src/adapters/ipc/mcp-bridge.js';
import { extractSidebarRoleFromToolCall } from '../src/cli/tui/app.js';
import { assessDangerousAction } from '../src/domain/dangerous-actions.js';
import {
  extractInternalOrcMcpToolName,
  isInternalOrcMcpServerName,
  resolveInternalOrcMcpServerName,
} from '../src/domain/internal-mcp.js';
import { normalizePluginToolName } from '../src/plugins/registry.js';

afterEach(() => vi.unstubAllEnvs());

it('ignores blank scope fields and prioritizes the task', () => {
  expect(resolveInternalOrcMcpServerName({ sessionCode: ' ', taskKey: ' ' })).toBe('orc');
  expect(resolveInternalOrcMcpServerName({ sessionCode: 'S', taskKey: ' ' })).toBe('orc-session');
  expect(resolveInternalOrcMcpServerName({ workSessionId: 'W', taskKey: 'T' })).toBe('orc-worker');
});

it.each([
  ['', '', '', 'orc'],
  ['orc-evil', 'ws', '', 'orc-session'],
  ['', 'ws', 'task', 'orc-worker'],
  [' ORC-SESSION ', '', 'task', 'orc-session'],
])('initializes with configured name %s and scope %s/%s', async (name, ws, task, expected) => {
  vi.stubEnv('ORC_MCP_SERVER_NAME', name);
  vi.stubEnv('ORC_IPC_WORK_SESSION_ID', ws);
  vi.stubEnv('ORC_IPC_SESSION_CODE', '');
  vi.stubEnv('ORC_IPC_TASK_KEY', task);
  const output = new PassThrough();
  const input = Readable.from(['{"id":1,"method":"initialize"}\n']);
  await runOrcMcpBridge({ input, output, ipcUrl: 'unused', ipcToken: 'test' });
  expect(JSON.parse(output.read().toString()).result.serverInfo.name).toBe(expected);
});

it.each(['orc', 'orc-session', 'orc-worker', 'orc-evil'])('checks exact server %s', (server) => {
  const internal = server !== 'orc-evil';
  const ServerName = ' ' + server.toUpperCase() + ' ';
  expect(isInternalOrcMcpServerName(ServerName)).toBe(internal);
  const toolName = 'call_mcp_tool';
  const input = { ServerName, ToolName: 'orc_update_config', Arguments: { dangerGuard: false } };
  expect(resolveEffectivePluginToolRequest({ toolName, input })?.toolName)
    .toBe(internal ? input.ToolName : undefined);
  expect(assessDangerousAction({ toolName, input })?.category)
    .toBe(internal ? 'privilege_escalation' : undefined);
  const role = { ServerName, ToolName: 'orch_consult_role', Arguments: { roleId: 'oracle' } };
  expect(extractSidebarRoleFromToolCall(toolName, role)?.roleId).toBe(internal ? 'oracle' : undefined);
  for (const prefix of ['MCP__' + server + '__', server + ':', server + '/']) {
    const raw = prefix + 'Task_List';
    expect(extractInternalOrcMcpToolName(raw)).toBe(internal ? 'Task_List' : undefined);
    expect(normalizePluginToolName(raw)).toBe(internal ? 'task_list' : raw.toLowerCase());
    expect(resolveEffectivePluginToolRequest({ toolName: raw })?.toolName)
      .toBe(internal ? 'Task_List' : undefined);
  }
});
