import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import loadEnvFile from '@/loadEnv';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe('.env loading', () => {
  it('.env beats a value already set in the system, and names what it replaced', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'env-')), '.env');
    writeFileSync(
      file,
      'LT_TEST_KEY=from-dotenv\nLT_TEST_SAME=same\nLT_TEST_NEW=new\n',
    );
    process.env.LT_TEST_KEY = 'from-system';
    process.env.LT_TEST_SAME = 'same';

    const replaced = loadEnvFile(file);

    expect(process.env.LT_TEST_KEY).toBe('from-dotenv');
    expect(process.env.LT_TEST_NEW).toBe('new');
    expect(replaced).toEqual(['LT_TEST_KEY']);
  });

  it('does nothing without a .env file', () => {
    expect(loadEnvFile('/no/such/dir/.env')).toEqual([]);
  });
});
