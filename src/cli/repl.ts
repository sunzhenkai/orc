import readline from 'node:readline/promises';
import type { PermissionRequest } from 'harnix';
import type { InteractivePermissionPrompt } from '../adapters/harnix/bridge.js';
import type { OrcApp } from '../app/orc-app.js';
import { formatBinding, parseBindingSpec, type AgentBinding, type PermissionMode } from '../domain/types.js';
import { createStreamRenderer, fmt, renderTable } from './render.js';

export interface ReplOptions {
  readonly domainSlug?: string;
  readonly sessionId?: string;
  readonly binding?: AgentBinding;
  readonly permissionMode?: PermissionMode;
  readonly cwd?: string;
  readonly showThinking?: boolean;
}

export function createTerminalPermissionPrompt(
  rl: readline.Interface,
): InteractivePermissionPrompt {
  return async (request: PermissionRequest, inferredKind: string) => {
    const preview =
      request.input !== undefined
        ? JSON.stringify(request.input).slice(0, 180)
        : '';
    process.stdout.write(
      `\n${fmt.yellow('[Approval Required]')} tool=${fmt.bold(request.toolName)} kind=${inferredKind}` +
        `${request.title ? ` (${request.title})` : ''}` +
        `${preview ? `\n  input: ${fmt.dim(preview)}` : ''}\n`,
    );
    const answer = (
      await rl.question(fmt.yellow('  Allow? [y] once / [a] allow kind in session / [n] deny (default n): '))
    )
      .trim()
      .toLowerCase();
    if (answer === 'y' || answer === 'yes') return 'allow_once';
    if (answer === 'a' || answer === 'always') return 'allow_kind';
    return 'deny';
  };
}

export async function startChatRepl(app: OrcApp, options: ReplOptions = {}): Promise<void> {
  let domain = app.domains.resolve(options.domainSlug);
  let session = options.sessionId
    ? app.chat.getSession(options.sessionId)
    : app.chat.getOrCreateLatestChatSession(domain, options.cwd);
  let bindingOverride = options.binding;
  const permissionMode = options.permissionMode ?? 'ask';

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  const onAskPermission = createTerminalPermissionPrompt(rl);

  const printBanner = () => {
    const resolvedPreview = (() => {
      try {
        const r = app.agents.resolveBinding({
          domain,
          ...(session.binding ? { sessionBinding: session.binding } : {}),
          ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
          permissionModeOverride: permissionMode,
        });
        return formatBinding(r.binding);
      } catch {
        return '(unconfigured — run /agents or orc provider add)';
      }
    })();

    process.stdout.write(
      `${fmt.bold('orc')} ${fmt.dim('v0.1.0')}  ` +
        `domain=${fmt.cyan(domain.slug)}  ` +
        `session=${fmt.dim(session.id)}  ` +
        `agent=${fmt.green(resolvedPreview)}\n` +
        `${fmt.dim('Type a message to chat, or /help for commands. Ctrl+D or /exit to quit.')}\n\n`,
    );
  };

  printBanner();

  const printHelp = () => {
    process.stdout.write(
      [
        fmt.bold('Commands:'),
        '  /domain [list|use <slug>|new <slug> <name>]   Manage and switch domains',
        '  /new [title]                                  Start a fresh chat session in current domain',
        '  /sessions                                     List chat sessions in current domain',
        '  /use <session-id>                             Resume a chat session',
        '  /agent <kind:id[@model]>                      Override agent+model for this REPL',
        '  /agents                                       Show configured harnesses and local ACP agents',
        '  /probe [native|pi|acp]                        Probe harness connectivity',
        '  /help                                         Show this help',
        '  /exit                                         Quit',
        '',
      ].join('\n'),
    );
  };

  try {
    while (true) {
      const promptLabel = `${fmt.cyan(domain.slug)}${fmt.dim(':chat')}${fmt.bold('>')} `;
      let line: string;
      try {
        line = await rl.question(promptLabel);
      } catch {
        break;
      }

      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed === '/exit' || trimmed === '/quit') {
        break;
      }

      if (trimmed === '/help') {
        printHelp();
        continue;
      }

      if (trimmed.startsWith('/domain')) {
        const parts = trimmed.split(/\s+/u);
        const sub = parts[1] ?? 'list';
        try {
          if (sub === 'list') {
            const list = app.domains.list();
            process.stdout.write(
              `${renderTable(
                ['Active', 'Slug', 'Name', 'Default Agent', 'Default CWD'],
                list.map((d) => [
                  d.isActive ? '*' : '',
                  d.slug,
                  d.name,
                  formatBinding(d.defaultBinding),
                  d.defaultCwd ?? '-',
                ]),
              )}\n\n`,
            );
          } else if (sub === 'use' && parts[2]) {
            domain = app.domains.use(parts[2]);
            session = app.chat.getOrCreateLatestChatSession(domain, options.cwd);
            process.stdout.write(`${fmt.green(`Switched to domain '${domain.slug}'`)} (session ${session.id})\n\n`);
          } else if (sub === 'new' && parts[2]) {
            const slug = parts[2];
            const name = parts.slice(3).join(' ') || slug;
            const created = app.domains.create({ slug, name });
            process.stdout.write(`${fmt.green(`Created domain '${created.slug}'`)} (${created.name})\n\n`);
          } else {
            process.stdout.write(`${fmt.yellow('Usage: /domain [list | use <slug> | new <slug> <name>]')}\n\n`);
          }
        } catch (err) {
          process.stdout.write(`${fmt.red(err instanceof Error ? err.message : String(err))}\n\n`);
        }
        continue;
      }

      if (trimmed.startsWith('/new')) {
        const title = trimmed.slice(4).trim() || undefined;
        session = app.chat.createChatSession({
          domainSlug: domain.slug,
          ...(title ? { title } : {}),
          ...(bindingOverride ? { binding: bindingOverride } : {}),
          ...(options.cwd ? { cwd: options.cwd } : {}),
        });
        process.stdout.write(`${fmt.green(`Started new chat session ${session.id}`)}\n\n`);
        continue;
      }

      if (trimmed === '/sessions') {
        const sessions = app.chat.listChatSessions(domain.slug);
        process.stdout.write(
          `${renderTable(
            ['Current', 'ID', 'Title', 'Agent', 'Updated'],
            sessions.map((s) => [
              s.id === session.id ? '*' : '',
              s.id,
              s.title.slice(0, 42),
              formatBinding(s.binding),
              s.updatedAt.slice(0, 19),
            ]),
          )}\n\n`,
        );
        continue;
      }

      if (trimmed.startsWith('/use ')) {
        const targetId = trimmed.slice(5).trim();
        try {
          session = app.chat.getSession(targetId);
          process.stdout.write(`${fmt.green(`Resumed session ${session.id}`)} (${session.title})\n\n`);
        } catch (err) {
          process.stdout.write(`${fmt.red(err instanceof Error ? err.message : String(err))}\n\n`);
        }
        continue;
      }

      if (trimmed.startsWith('/agent ')) {
        const spec = trimmed.slice(7).trim();
        try {
          bindingOverride = parseBindingSpec(spec, { permissionMode });
          process.stdout.write(`${fmt.green(`Agent override set to ${formatBinding(bindingOverride)}`)}\n\n`);
        } catch (err) {
          process.stdout.write(`${fmt.red(err instanceof Error ? err.message : String(err))}\n\n`);
        }
        continue;
      }

      if (trimmed === '/agents') {
        const settings = app.agents.getHarnixSettings();
        const providers = app.agents.listProviders();
        const acpEntries = Object.values(settings.acp.agents);
        process.stdout.write(`${fmt.bold('Default Harness:')} ${settings.defaultKind}\n`);
        process.stdout.write(
          `${fmt.bold('Providers (native/pi):')} ${providers.map((p) => `${p.id}(${p.defaultModel})`).join(', ') || '(none)'}\n`,
        );
        process.stdout.write(
          `${fmt.bold('ACP Agents:')} ${acpEntries.map((a) => `${a.id}${a.id === settings.acp.defaultAgentId ? '*' : ''}`).join(', ') || '(none — run orc agent discover --sync)'}\n\n`,
        );
        continue;
      }

      if (trimmed.startsWith('/probe')) {
        const kindArg = trimmed.split(/\s+/u)[1] as 'native' | 'pi' | 'acp' | undefined;
        try {
          const res = await app.agents.probe({
            ...(kindArg ? { kind: kindArg } : {}),
            cwd: session.cwd,
          });
          process.stdout.write(
            `${res.ok ? fmt.green('OK') : fmt.red('FAIL')} [${res.kind}] ${res.message}\n\n`,
          );
        } catch (err) {
          process.stdout.write(`${fmt.red(err instanceof Error ? err.message : String(err))}\n\n`);
        }
        continue;
      }

      // Send chat message
      const renderer = createStreamRenderer({
        ...(options.showThinking ? { showThinking: true } : {}),
      });
      try {
        const result = await app.chat.sendMessage({
          sessionId: session.id,
          input: trimmed,
          ...(bindingOverride ? { overrideBinding: bindingOverride } : {}),
          permissionMode,
          onEvent: renderer.onEvent,
          onAskPermission,
        });
        renderer.flush();
        session = result.session;
        for (const w of result.warnings) {
          process.stdout.write(`${fmt.yellow(`Warning: ${w}`)}\n`);
        }
        process.stdout.write(
          `${fmt.dim(`[${result.agentRef}${result.model ? `@${result.model}` : ''} | run ${result.runId}]`)}\n\n`,
        );
      } catch (err) {
        renderer.flush();
        process.stdout.write(`${fmt.red(err instanceof Error ? err.message : String(err))}\n\n`);
      }
    }
  } finally {
    rl.close();
  }
}
