import { describe, expect, it } from 'vitest';
import { LATEST_MIGRATION_VERSION, MIGRATIONS } from '../src/adapters/storage/sqlite-migrations.js';
import { LATEST_MIGRATION_VERSION as REEXPORTED_MIGRATION_VERSION } from '../src/adapters/storage/sqlite-store.js';
import {
  classifyTaskForDynamicBackfill,
  sessionTaskStatusIcon,
} from '../src/app/session-task-helpers.js';
import { classifyTaskForDynamicBackfill as reexportedClassify } from '../src/app/session-task-service.js';
import { classifyBusySubmission } from '../src/cli/tui/busy-submission.js';
import { classifyBusySubmission as reexportedBusyClassify } from '../src/cli/tui/app.js';

describe('S-377 Phase 4: extracted modules & backwards-compatible re-exports', () => {
  it('exposes SQLite migrations cleanly and keeps sqlite-store re-export identical', () => {
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(20);
    expect(REEXPORTED_MIGRATION_VERSION).toBe(LATEST_MIGRATION_VERSION);
  });

  it('exposes session-task helpers and tui busy-submission classifier with identical re-exports', () => {
    expect(reexportedClassify).toBe(classifyTaskForDynamicBackfill);
    expect(sessionTaskStatusIcon('done')).toBe('✓');
    expect(reexportedBusyClassify).toBe(classifyBusySubmission);
    expect(classifyBusySubmission('!ls -la')).toEqual({ kind: 'queue' });
  });
});
