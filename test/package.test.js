import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncExtensionBundle } from '../tools/sync-extension.js';
import { ROOT } from '../engine/build.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('syncExtensionBundle кладёт байты бандла в папку расширения', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ublk-seed-'));
  const outFile = join(dir, 'bundle.json');
  const payload = JSON.stringify({ version: 'deadbeef', dnrRules: [], ruleMeta: {} });
  await writeFile(outFile, payload, 'utf8');
  const target = join(dir, 'extension', 'bundle.json');

  const version = await syncExtensionBundle({ outFile, version: 'deadbeef' }, target);

  assert.equal(version, 'deadbeef');
  assert.equal(sha(await readFile(target)), sha(Buffer.from(payload, 'utf8')));
});

test('npm run build обновляет extension/bundle.json до dist/bundle.json', async () => {
  const result = spawnSync(process.execPath, [join(ROOT, 'bin', 'ublk.js'), 'build'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /seed [0-9a-f]{12}/);

  const [seed, built] = await Promise.all([
    readFile(join(ROOT, 'extension', 'bundle.json')),
    readFile(join(ROOT, 'dist', 'bundle.json')),
  ]);
  assert.equal(sha(seed), sha(built));
});
