import { coverageIndex, listSites, readFixture, requestUrls } from '../tests/harness.js';
import { explainUrl } from '../engine/dnr.js';
import { ruleMatchesUrl } from '../shared/match.js';

function allRules(bundle) {
  const out = new Map();
  for (const meta of Object.values(bundle.ruleMeta ?? {})) {
    if (meta?.key) out.set(meta.key, { key: meta.key, text: meta.text ?? '', layer: 'network' });
  }
  const buckets = [bundle.cosmetic?.generic, ...Object.values(bundle.cosmetic?.hosts ?? {})];
  for (const bucket of buckets) {
    for (const kind of ['hide', 'proc', 'style', 'unhide']) {
      for (const entry of bucket?.[kind] ?? []) {
        if (!out.has(entry.key)) out.set(entry.key, { key: entry.key, text: entry.text ?? entry.selector ?? '', layer: `cosmetic:${kind}` });
      }
    }
  }
  return out;
}

export async function lintRules(bundle) {
  const rules = allRules(bundle);
  const coverage = await coverageIndex();
  const snapshotCount = countSites(coverage);
  const fixtureUrls = await collectFixtureUrls();

  const dead = [];
  const shadowed = [];
  const redundant = [];
  const duplicates = [];

  for (const [key, info] of rules) {
    const targets = coverage.get(key) ?? new Set();
    if (targets.size) continue;
    if (info.layer === 'network') {
      const hits = matchTargets(bundle, key, fixtureUrls);
      if (hits.length) {
        shadowed.push({ ...info, hits: hits.length, by: [...new Set(hits.map((hit) => hit.key))].filter(Boolean), example: hits[0].url });
        continue;
      }
    }
    if (info.layer === 'cosmetic:unhide' && unhideWorks(bundle, info)) continue;
    dead.push({ ...info, reason: coverage.size ? 'не подтверждён ни одним снапшотом' : 'нет снапшотов — сначала npm run snap' });
  }

  const entries = [...rules.keys()].filter((key) => coverage.get(key)?.size).map((key) => ({ key, set: coverage.get(key) }));
  for (const narrow of entries) {
    for (const broad of entries) {
      if (narrow.key === broad.key || narrow.set.size > broad.set.size) continue;
      if (![...narrow.set].every((target) => broad.set.has(target))) continue;
      if (narrow.set.size === broad.set.size && narrow.key.localeCompare(broad.key) > 0) continue;
      redundant.push({ key: narrow.key, coveredBy: broad.key, targets: narrow.set.size, equal: narrow.set.size === broad.set.size });
    }
  }

  const byText = new Map();
  for (const info of rules.values()) {
    const text = normalize(info);
    if (!text) continue;
    if (!byText.has(text)) byText.set(text, []);
    byText.get(text).push(info.key);
  }
  for (const [text, keys] of byText) if (keys.length > 1) duplicates.push({ text, keys });

  return {
    sites: snapshotCount,
    total: rules.size,
    dead: dead.sort((a, b) => a.key.localeCompare(b.key)),
    shadowed: shadowed.sort((a, b) => b.hits - a.hits),
    redundant: dedupe(redundant),
    duplicates,
    unusedSources: findUnusedSources(bundle),
  };
}

function matchTargets(bundle, key, urls) {
  const rule = (bundle.dnrRules ?? []).find((dnr) => bundle.ruleMeta?.[dnr.id]?.key === key);
  if (!rule) return [];
  return urls
    .filter((url) => ruleMatchesUrl(rule, url))
    .map((url) => explainUrl(bundle.dnrRules, bundle.ruleMeta, url))
    .filter((hit) => hit.key && hit.key !== key && hit.priority > (rule.priority ?? 0));
}

function unhideWorks(bundle, info) {
  const selector = String(info.text).replace(/^.*#@#/, '').trim();
  const buckets = [bundle.cosmetic?.generic, ...Object.values(bundle.cosmetic?.hosts ?? {})];
  return buckets.some((bucket) => (bucket?.hide ?? []).some((entry) => entry.selector === selector));
}

async function collectFixtureUrls() {
  const urls = new Set();
  for (const name of await listSites('--all')) {
    try {
      const fixture = await readFixture(name);
      for (const url of requestUrls(fixture.requests)) urls.add(url);
    } catch {
      /* страница без requests.json не участвует в теневом анализе */
    }
  }
  return [...urls];
}


function normalize(info) {
  return info.text.replace(/^\|\|/, '').replace(/^\//, '').trim().toLowerCase();
}

function dedupe(list) {
  const best = new Map();
  for (const entry of list) {
    const current = best.get(entry.key);
    if (!current || current.targets < entry.targets) best.set(entry.key, entry);
  }
  return [...best.values()].sort((a, b) => b.targets - a.targets);
}

function countSites(coverage) {
  const sites = new Set();
  for (const targets of coverage.values()) for (const target of targets) sites.add(target.split('#')[0]);
  return sites.size;
}

function findUnusedSources(bundle) {
  return (bundle.sources ?? []).filter((source) => !source.lines).map((source) => source.name);
}

export function formatLint(report) {
  const lines = [`сайтов в снапшотах: ${report.sites}, правил в бандле: ${report.total}`];
  const section = (title, items, render) => {
    lines.push('', `${title}: ${items.length}`);
    for (const item of items.slice(0, 40)) lines.push(`  - ${render(item)}`);
    if (items.length > 40) lines.push(`  … ещё ${items.length - 40}`);
  };
  section('мёртвые правила', report.dead, (item) => `${item.key} [${item.layer}] ${item.text} — ${item.reason}`);
  section('перекрыты более общим сетевым правилом', report.shadowed, (item) => `${item.key} ${item.text} — совпадает с ${item.hits} запросами, но выигрывает ${item.by.join(', ') || 'более приоритетное правило'}`);
  section('покрыты более общим правилом', report.redundant, (item) => `${item.key} ⊆ ${item.coveredBy} (${item.targets} узлов${item.equal ? ', идентичное покрытие' : ''})`);
  section('дубликаты текста', report.duplicates, (item) => `${item.text} → ${item.keys.join(', ')}`);
  section('пустые источники правил', report.unusedSources, (item) => item);
  return lines.join('\n');
}
