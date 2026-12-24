import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const isolatedOrcHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-vitest-home-'));
process.env['ORC_HOME'] = isolatedOrcHome;

afterAll(() => {
  fs.rmSync(isolatedOrcHome, { recursive: true, force: true });
});
