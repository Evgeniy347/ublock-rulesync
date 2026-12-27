import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';
import { ROOT } from '../engine/build.js';

const SHARED = ['match.js', 'payload.js', 'cosmetic-runtime.js'];

export async function syncExtensionLib() {
  const target = join(ROOT, 'extension', 'lib');
  await mkdir(target, { recursive: true });
  const hash = createHash('sha256');
  for (const name of SHARED) {
    const source = join(ROOT, 'shared', name);
    hash.update(name);
    hash.update(await readFile(source));
    await cp(source, join(target, name));
  }
  const stamp = hash.digest('hex').slice(0, 12);
  await writeFile(join(target, '.stamp'), stamp, 'utf8');
  return stamp;
}

// Свежесобранный бандл кладётся рядом с расширением, чтобы Load unpacked / zip из релиза
// показывали правила до первого ответа сервера.
export async function syncExtensionBundle(bundle, target = join(ROOT, 'extension', 'bundle.json')) {
  await mkdir(join(target, '..'), { recursive: true });
  await cp(bundle.outFile, target);
  return bundle.version;
}

export async function checkExtensionSeed() {
  try {
    const [seed, built] = await Promise.all([
      readFile(join(ROOT, 'extension', 'bundle.json'), 'utf8'),
      readFile(join(ROOT, 'dist', 'bundle.json'), 'utf8'),
    ]);
    return { ok: JSON.parse(seed).version === JSON.parse(built).version };
  } catch {
    return { ok: false };
  }
}

export async function checkExtensionLib() {
  const stampPath = join(ROOT, 'extension', 'lib', '.stamp');
  const hash = createHash('sha256');
  for (const name of SHARED) {
    let content;
    try {
      content = await readFile(join(ROOT, 'shared', name));
    } catch {
      return { ok: false, missing: basename(name) };
    }
    hash.update(name);
    hash.update(content);
  }
  const expected = hash.digest('hex').slice(0, 12);
  try {
    return { ok: (await readFile(stampPath, 'utf8')).trim() === expected, expected };
  } catch {
    return { ok: false, expected };
  }
}
