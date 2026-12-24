import { resolveCosmetic, filterToRegExp } from './match.js';

export function cosmeticForHost(bundle, hostname, pageUrl = '') {
  const resolved = resolveCosmetic(bundle?.cosmetic || {}, hostname);
  const rules = [];
  const jobs = [];

  for (const entry of resolved.hide) rules.push({ key: entry.key, kind: 'hide', selectors: [entry.selector] });
  for (const entry of resolved.style) rules.push({ key: entry.key, kind: 'style', selectors: [entry.selector], css: entry.css });

  for (const entry of resolved.proc) {
    const steps = entry.steps || [];
    const pathStep = steps.find((step) => step.op === 'matches-path');
    if (pathStep && !filterToRegExp(pathStep.arg).test(pagePath(pageUrl))) continue;
    const styleStep = steps.find((step) => step.op === 'style');
    jobs.push({
      key: entry.key,
      steps: steps.filter((step) => step.op !== 'matches-path' && step.op !== 'style'),
      style: declarations(styleStep?.arg),
    });
  }

  return { rev: bundle?.version ?? '0', rules, jobs };
}

function pagePath(value) {
  const raw = String(value || '');
  if (/^https?:/i.test(raw)) {
    try {
      const url = new URL(raw);
      return `${url.pathname}${url.search}`;
    } catch {
      return '/';
    }
  }
  return raw || '/';
}

function declarations(text) {
  if (!text) return null;
  const pairs = text
    .split(';')
    .map((part) => {
      const colon = part.indexOf(':');
      if (colon === -1) return null;
      const prop = part.slice(0, colon).trim();
      const value = part.slice(colon + 1).replace(/\s*!\s*important\s*$/i, '').trim();
      return prop && value ? [prop, value] : null;
    })
    .filter(Boolean);
  return pairs.length ? pairs : null;
}
