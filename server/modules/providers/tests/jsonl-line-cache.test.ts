import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createJsonlLineCache } from '@/modules/providers/services/jsonl-line-cache.service.js';

async function withTempFile(runTest: (filePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jsonl-line-cache-'));
  try {
    await runTest(path.join(directory, 'transcript.jsonl'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('appended lines are added to the ones already read', async () => {
  await withTempFile(async (filePath) => {
    const cache = createJsonlLineCache();
    await writeFile(filePath, '{"a":1}\r\n\n{"b":"é"}\n');
    assert.deepEqual(await cache.readLines(filePath), ['{"a":1}', '{"b":"é"}']);
    await appendFile(filePath, '{"c":3}\n');
    assert.deepEqual(await cache.readLines(filePath), ['{"a":1}', '{"b":"é"}', '{"c":3}']);
  });
});

test('a last line without a newline is returned but read again once it is finished', async () => {
  await withTempFile(async (filePath) => {
    const cache = createJsonlLineCache();
    await writeFile(filePath, '{"a":1}\n{"b":');
    assert.deepEqual(await cache.readLines(filePath), ['{"a":1}', '{"b":']);
    await appendFile(filePath, '2}\n');
    assert.deepEqual(await cache.readLines(filePath), ['{"a":1}', '{"b":2}']);
  });
});

test('a rewritten file is read whole again, whether it shrank or grew', async () => {
  await withTempFile(async (filePath) => {
    const cache = createJsonlLineCache();
    await writeFile(filePath, '{"a":1}\n{"b":2}\n');
    await cache.readLines(filePath);
    await writeFile(filePath, '{"x":1}\n');
    assert.deepEqual(await cache.readLines(filePath), ['{"x":1}']);
    await writeFile(filePath, '{"y":1}\n{"z":2}\n');
    assert.deepEqual(await cache.readLines(filePath), ['{"y":1}', '{"z":2}']);
  });
});

test('lines and characters that span read blocks come back whole', async () => {
  await withTempFile(async (filePath) => {
    for (const blockBytes of [1, 2, 3, 7, 16]) {
      const cache = createJsonlLineCache(undefined, blockBytes);
      await writeFile(filePath, '{"a":"éé€"}\r\n{"b":"a line longer than a block"}\n{"c":');
      assert.deepEqual(await cache.readLines(filePath), ['{"a":"éé€"}', '{"b":"a line longer than a block"}', '{"c":']);
      await appendFile(filePath, '3}\n');
      assert.deepEqual(await cache.readLines(filePath), ['{"a":"éé€"}', '{"b":"a line longer than a block"}', '{"c":3}']);
    }
  });
});
