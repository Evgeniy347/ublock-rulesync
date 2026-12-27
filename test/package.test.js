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

test('build, затем повторная сборка: снимок и dist сходятся по версии', async () => {
  const build = () => spawnSync(process.execPath, [join(ROOT, 'bin', 'ublk.js'), 'build'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const first = build();
  assert.equal(first.status, 0, first.stderr);
  const [bundleVersion, seedVersion] = [...first.stdout.matchAll(/(?:bundle|seed) ([0-9a-f]{12})/g)].map((m) => m[1]);
  assert.ok(bundleVersion && bundleVersion === seedVersion, `в выводе нет версии снимка: ${first.stdout}`);

  const read = async (file) => JSON.parse(await readFile(join(ROOT, file), 'utf8'));
  const [seed, built] = await Promise.all([read('extension/bundle.json'), read('dist/bundle.json')]);
  assert.equal(seed.version, bundleVersion);
  assert.equal(built.version, bundleVersion);
  assert.equal(seed.dnrRules.length, built.dnrRules.length);
  assert.notEqual(seed.generatedAt, undefined, 'в снимке нет generatedAt');

  // вторая сборка тех же правил меняет только штамп времени, а не версию бандла
  build();
  const again = await read('extension/bundle.json');
  assert.equal(again.version, seed.version);
});
