import { ruleMatchesUrl } from '../shared/match.js';

export const LIMITS = {
  safeDynamic: 30_000,
  unsafeDynamic: 5_000,
  regex: 1_000,
  idMin: 1,
  idMax: 2_147_483_647,
};

const CLASS_BASE = { block: 1_000, exception: 500_000, important: 1_000_000, unsafe: 2_000_000 };

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function stableId(rule, used) {
  const base = CLASS_BASE[rule.classification] ?? 1_000;
  let candidate = base + (fnv1a(rule.meta.text) % 900_000);
  while (used.has(candidate)) candidate += 1;
  used.add(candidate);
  return candidate;
}

function normalizeOptionsOf(text) {
  const dollar = text.lastIndexOf('$');
  if (dollar <= 0) return { filter: text, options: '' };
  return { filter: text.slice(0, dollar), options: text.slice(dollar + 1) };
}

export function applyBadfilters(rules) {
  const badfilters = rules.filter((rule) => rule.badfilter);
  const dropped = [];
  const survivors = rules.filter((rule) => {
    if (rule.badfilter || rule.layer !== 'network') return !rule.badfilter;
    const hit = badfilters.find((bad) => {
      if (bad.filter !== rule.filter) return false;
      const badRest = normalizeOptionsOf(bad.meta.text).options
        .split(',')
        .filter((option) => option && option !== 'badfilter')
        .sort()
        .join(',');
      if (!badRest) return true;
      const ruleRest = normalizeOptionsOf(rule.meta.text).options.split(',').sort().join(',');
      return ruleRest === badRest;
    });
    if (hit) {
      dropped.push({ rule, removedBy: hit.meta.text });
      return false;
    }
    return true;
  });
  return { survivors, dropped };
}

export function toDnrRules(networkRules) {
  const used = new Set();
  const dnr = [];
  const index = {};
  const problems = [];
  const stats = { safe: 0, unsafe: 0, regex: 0 };

  for (const rule of networkRules) {
    if (rule.classification === 'unsafe') stats.unsafe += 1;
    else stats.safe += 1;
    if (rule.regex) stats.regex += 1;

    const condition = { ...rule.condition };
    if (!condition.urlFilter && !condition.regexFilter) {
      problems.push({ rule, reason: 'нет urlFilter и regexFilter' });
      continue;
    }
    if (condition.urlFilter && condition.regexFilter) {
      problems.push({ rule, reason: 'urlFilter и regexFilter взаимоисключающие' });
      continue;
    }
    for (const key of ['resourceTypes', 'excludedResourceTypes']) {
      if (condition[key] && !condition[key].length) delete condition[key];
    }
    if (condition.resourceTypes && condition.excludedResourceTypes) {
      problems.push({ rule, reason: 'нельзя задать resourceTypes и excludedResourceTypes одновременно' });
      delete condition.excludedResourceTypes;
    }

    const id = stableId(rule, used);
    index[id] = {
      key: rule.meta.key || `${rule.meta.source}:${rule.meta.line}`,
      text: rule.meta.text,
      classification: rule.classification,
    };
    dnr.push({ id, priority: rule.priority, action: rule.actionPayload, condition });
  }

  if (stats.safe > LIMITS.safeDynamic) problems.push({ reason: `превышен лимит безопасных динамических правил: ${stats.safe} > ${LIMITS.safeDynamic}` });
  if (stats.unsafe > LIMITS.unsafeDynamic) problems.push({ reason: `превышен лимит небезопасных (redirect/headers) правил: ${stats.unsafe} > ${LIMITS.unsafeDynamic}` });
  if (stats.regex > LIMITS.regex) problems.push({ reason: `превышен лимит regex-правил: ${stats.regex} > ${LIMITS.regex}` });

  return { dnr, index, problems, stats };
}

export function explainUrl(dnrRules, index, url, context = {}) {
  const matching = dnrRules.filter((rule) => ruleMatchesUrl(rule, url, context));
  if (!matching.length) return { url, action: 'no-rule', matching: [] };
  const winner = matching.slice().sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const rank = { allow: 3, allowAllRequests: 3, block: 2, redirect: 1, upgradeScheme: 1, modifyHeaders: 0 };
    return (rank[b.action.type] || 0) - (rank[a.action.type] || 0);
  })[0];
  return {
    url,
    action: winner.action.type,
    priority: winner.priority,
    rule: index[winner.id] ?? { id: winner.id, key: null, text: null, priority: 0 },
    matching: matching.map((rule) => index[rule.id]),
  };
}
