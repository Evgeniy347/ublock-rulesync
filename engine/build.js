import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRules } from './parse.js';
import { applyBadfilters, toDnrRules, LIMITS } from './dnr.js';
import { toCosmeticBundle } from './css.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function collectSources(rulesDir = join(ROOT, 'rules')) {
  const entries = await readdir(rulesDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && /\.txt$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const sources = [];
  for (const name of files) {
    const text = await readFile(join(rulesDir, name), 'utf8');
    sources.push({ name, text });
  }
  return sources;
}

export function compileSources(sources, { strict = true } = {}) {
  const all = [];
  const errors = [];

  for (const { name, text } of sources) {
    const { rules, errors: parseErrors } = parseRules(text, name);
    for (const rule of rules) rule.meta.key = `${name}:${rule.meta.line}`;
    all.push(...rules);
    errors.push(...parseErrors);
  }

  const network = all.filter((rule) => rule.layer === 'network');
  const cosmetic = all.filter((rule) => rule.layer === 'cosmetic');
  const { survivors, dropped } = applyBadfilters(network);
  const { dnr, index, problems, stats } = toDnrRules(survivors);
  const cosmeticBundle = toCosmeticBundle(cosmetic);

  const unsupported = [
    ...survivors.filter((rule) => rule.unsupported.length).map((rule) => ({
      key: rule.meta.key,
      text: rule.meta.text,
      items: rule.unsupported,
    })),
    ...cosmetic.filter((rule) => rule.unsupported.length).map((rule) => ({
      key: rule.meta.key,
      text: rule.meta.text,
      items: rule.unsupported,
    })),
  ];

  const invalid = [...cosmeticBundle.problems, ...problems.map((problem) => ({
    rule: problem.rule ?? {},
    reason: problem.reason,
  }))].map((problem) => ({
    key: problem.rule?.meta?.key,
    text: problem.rule?.meta?.text,
    reason: problem.reason,
  }));

  const version = createHash('sha256')
    .update(sources.map((source) => `${source.name}\n${source.text}`).join('\n\u0000\n'))
    .digest('hex')
    .slice(0, 12);

  const bundle = {
    version,
    generatedAt: new Date().toISOString(),
    sources: sources.map((source) => ({
      name: source.name,
      lines: source.text.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith('!')).length,
    })),
    dnrRules: dnr,
    ruleMeta: index,
    cosmetic: { generic: cosmeticBundle.generic, hosts: cosmeticBundle.hosts },
    report: {
      counts: {
        networkInput: network.length,
        networkApplied: dnr.length,
        droppedByBadfilter: dropped.length,
        cosmetic: cosmetic.length,
        ...stats,
        ...cosmeticBundle.stats,
      },
      limits: LIMITS,
      dropped: dropped.map((entry) => ({ key: entry.rule.meta.key, text: entry.rule.meta.text, removedBy: entry.removedBy })),
      unsupported,
      invalid,
      errors,
    },
  };

  bundle.report.failed = strict && (unsupported.length > 0 || invalid.length > 0 || errors.length > 0);
  return bundle;
}

export async function build({ rulesDir, outFile, strict = true } = {}) {
  const sources = await collectSources(rulesDir);
  const bundle = compileSources(sources, { strict });
  const target = outFile ?? join(ROOT, 'dist', 'bundle.json');
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  bundle.outFile = target;
  return bundle;
}
