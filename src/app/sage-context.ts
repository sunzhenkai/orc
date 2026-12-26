import fs from 'node:fs';
import path from 'node:path';
import type { OrcApp } from './orc-app.js';
import type { AgentPluginContext } from '../plugins/types.js';

const MAX_SAGE_CONTEXT_CHARS = 2600;
const MAX_ANCESTOR_PROBE = 4;

const KNOWLEDGE_ANCHOR_CANDIDATES: readonly string[] = [
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'GLOSSARY.md',
  'docs',
  'docs/adr',
  'docs/atlas',
  'openspec',
  '.orc/context.md',
  'package.json',
  'go.mod',
  'pyproject.toml',
  'Cargo.toml',
  'Makefile',
];

function findEnclosingGitRootSync(cwd: string): string | undefined {
  let cursor = path.resolve(cwd);
  for (let i = 0; i < MAX_ANCESTOR_PROBE; i += 1) {
    try {
      if (fs.existsSync(path.join(cursor, '.git'))) return cursor;
    } catch {
      return undefined;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

function probeWorkspaceKnowledgeAnchors(cwd: string): readonly string[] {
  const resolvedCwd = path.resolve(cwd);
  const gitRoot = findEnclosingGitRootSync(resolvedCwd);
  const roots = gitRoot && gitRoot !== resolvedCwd ? [resolvedCwd, gitRoot] : [resolvedCwd];
  const found: string[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    const prefix = root === resolvedCwd ? '' : '../';
    for (const rel of KNOWLEDGE_ANCHOR_CANDIDATES) {
      const full = path.join(root, rel);
      try {
        const stat = fs.statSync(full);
        const display = `${prefix}${rel}${stat.isDirectory() ? '/' : ''}`;
        if (seen.has(display)) continue;
        seen.add(display);
        found.push(display);
      } catch {
        // Ignore missing or unreadable entries
      }
    }
  }
  return found.slice(0, 14);
}

function clipText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Builds a bounded, zero-coupling context brief for Sage mode combining:
 * 1. Workspace knowledge/project anchor paths (for Stage 1 thorough reconnaissance)
 * 2. Recent domain wrap-up memory (knowledge additions, corrections, lessons & open gaps)
 * 3. Specialist Council readiness
 * 4. Persisted user Code Review preferences
 */
export function buildSageContextBrief(app: OrcApp, ctx: AgentPluginContext): string {
  const sections: string[] = ['### Sage Context Snapshot (Auto-Aggregated)'];

  // 1. Workspace knowledge & project anchors
  const anchors = probeWorkspaceKnowledgeAnchors(ctx.cwd);
  if (anchors.length > 0) {
    sections.push(`- **Workspace Anchors**: ${anchors.map((a) => `\`${a}\``).join(', ')}`);
  }

  // 2. Specialist Council readiness
  try {
    const roleCfg = app.roles.getConfig();
    const activePreset = roleCfg.council.activePreset;
    const seats = (roleCfg.council.presets[activePreset] ?? []).filter((s) => s.enabled !== false);
    if (seats.length > 0) {
      sections.push(
        `- **Council Ready**: preset \`${activePreset}\` (${seats.length} seat(s): ${seats.map((s) => s.name).join(', ')})`,
      );
    } else {
      sections.push('- **Council**: no seats configured (use `oracle` for architecture/review consultation)');
    }
  } catch {
    // Non-fatal
  }

  // 3. User Code Review preferences
  try {
    const reviewPrefs = app.review.getPreferences();
    const engineLabel = reviewPrefs.defaultEngine ?? 'builtin (default)';
    const saveLabel = reviewPrefs.saveByDefault ? 'save=on' : 'save=off';
    sections.push(
      `- **User Review Preferences**: engine=\`${engineLabel}\`, ${saveLabel} (inspect live diff scope via \`orch_get_review_prefs\`, execute via \`orch_run_review\`)`,
    );
  } catch {
    // Non-fatal
  }

  // 4. Recent domain wrap-ups (knowledge, corrections, lessons & open gaps)
  try {
    const recentWrapups = app.store.listDomainTaskWrapups(ctx.domainId, { limit: 5 });
    const corrections: string[] = [];
    const knowledgeAndLessons: string[] = [];
    const openFollowUps: string[] = [];

    for (const w of recentWrapups) {
      const code = w.taskCode ?? w.taskId;
      for (const item of w.knowledgeCorrected) {
        if (corrections.length < 4) corrections.push(`[${code}] ${clipText(item, 140)}`);
      }
      for (const item of w.knowledgeAdded) {
        if (knowledgeAndLessons.length < 4) {
          knowledgeAndLessons.push(`[${code}] ${clipText(item, 140)}`);
        }
      }
      for (const item of w.lessonsLearned) {
        if (knowledgeAndLessons.length < 6) {
          knowledgeAndLessons.push(`[${code} · lesson] ${clipText(item, 140)}`);
        }
      }
      for (const fu of w.followUps) {
        if (fu.status === 'open' && openFollowUps.length < 6) {
          const prio = fu.priority ? `/${fu.priority}` : '';
          openFollowUps.push(
            `[${code} ${fu.id} · ${fu.category}${prio}] ${clipText(fu.title, 120)}`,
          );
        }
      }
    }

    if (corrections.length > 0) {
      sections.push(
        '- **Prior Knowledge Corrections (do not repeat disproved assumptions)**:',
        ...corrections.map((c) => `  - ${c}`),
      );
    }
    if (knowledgeAndLessons.length > 0) {
      sections.push(
        '- **Recent Domain Knowledge & Lessons**:',
        ...knowledgeAndLessons.map((k) => `  - ${k}`),
      );
    }
    if (openFollowUps.length > 0) {
      sections.push(
        '- **Open Gaps / Follow-ups in Domain** (query full list via `orch_list_wrapups`):',
        ...openFollowUps.map((f) => `  - ${f}`),
      );
    }
  } catch {
    // Non-fatal
  }

  const joined = sections.join('\n');
  if (joined.length <= MAX_SAGE_CONTEXT_CHARS) return joined;
  return `${joined.slice(0, MAX_SAGE_CONTEXT_CHARS - 20).trimEnd()}\n…[context truncated]`;
}
