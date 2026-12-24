export function hostMatches(hostname, include, exclude = []) {
  const host = String(hostname || '').toLowerCase();
  for (const entry of exclude) if (isSuffix(host, entry)) return false;
  if (!include || !include.length) return true;
  for (const entry of include) if (isSuffix(host, entry)) return true;
  return false;
}

function isSuffix(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

const ESCAPE = /[.*+?^${}()|[\]\\/]/g;

export function filterToRegExp(urlFilter, { caseSensitive = false } = {}) {
  let source = '';
  let i = 0;
  const text = String(urlFilter);
  while (i < text.length) {
    if (text.startsWith('||', i)) {
      source += '^(?:[a-z][a-z\\d+.-]*://(?:[^/?#]*\\.)?)';
      i += 2;
      continue;
    }
    if (text[i] === '|') {
      source += i === 0 ? '^' : i === text.length - 1 ? '$' : '|';
      i += 1;
      continue;
    }
    if (text[i] === '^') {
      source += '(?:[^a-zA-Z0-9_.%-]|$)';
      i += 1;
      continue;
    }
    if (text[i] === '*') {
      source += '.*';
      i += 1;
      continue;
    }
    source += text[i].replace(ESCAPE, '\\$&');
    i += 1;
  }
  return new RegExp(source, caseSensitive ? '' : 'i');
}

export function urlFilterMatches(urlFilter, url, options = {}) {
  return filterToRegExp(urlFilter, options).test(url);
}

export function regexFilterMatches(regexFilter, url, options = {}) {
  try {
    return new RegExp(regexFilter, options.caseSensitive ? '' : 'i').test(url);
  } catch {
    return false;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function queryParamNames(url) {
  try {
    const query = new URL(url).search.slice(1);
    return query.split('&').filter(Boolean).map((pair) => pair.split('=')[0].toLowerCase());
  } catch {
    return [];
  }
}

function siteOf(host) {
  const parts = String(host || '').toLowerCase().split('.');
  return parts.length <= 2 ? parts.join('.') : parts.slice(-2).join('.');
}

export function ruleMatchesUrl(rule, url, context = {}) {
  const condition = rule.condition || {};
  if (condition.urlFilter && !urlFilterMatches(condition.urlFilter, url, { caseSensitive: condition.isUrlFilterCaseSensitive })) return false;
  if (condition.regexFilter && !regexFilterMatches(condition.regexFilter, url, { caseSensitive: condition.isUrlFilterCaseSensitive })) return false;

  const type = context.type;
  if (type) {
    if (condition.resourceTypes && !condition.resourceTypes.includes(type)) return false;
    if (condition.excludedResourceTypes && condition.excludedResourceTypes.includes(type)) return false;
  }

  const documentHost = context.documentHost;
  if (documentHost) {
    if (condition.initiatorDomains && !condition.initiatorDomains.some((domain) => isSuffix(documentHost, domain))) return false;
    if (condition.excludedInitiatorDomains?.some((domain) => isSuffix(documentHost, domain))) return false;
    if (condition.domainType === 'thirdParty' && siteOf(hostOf(url)) === siteOf(documentHost)) return false;
    if (condition.domainType === 'firstParty' && siteOf(hostOf(url)) !== siteOf(documentHost)) return false;
  }

  const removeParams = rule.action?.redirect?.transform?.removeParams;
  if (removeParams?.length && !removeParams.some((name) => queryParamNames(url).includes(name.replace(/^!/, '').toLowerCase()))) return false;

  return true;
}

export function resolveCosmetic(bundle, hostname) {
  const host = String(hostname || '').toLowerCase();
  const buckets = [bundle.generic];
  const parts = host.split('.');
  for (let start = 0; start < parts.length - 1; start += 1) {
    const entry = bundle.hosts?.[parts.slice(start).join('.')];
    if (entry) buckets.push(entry);
  }

  const allowed = (entry) => !(entry.excludeHostnames || []).some((domain) => isSuffix(host, domain));
  const unhide = new Set();
  for (const bucket of buckets) {
    for (const entry of bucket.unhide || []) if (allowed(entry)) unhide.add(entry.selector);
  }

  const keep = (kind) => (bucket) =>
    (bucket[kind] || []).filter((entry) => allowed(entry) && !unhide.has(entry.selector));

  return {
    hide: buckets.flatMap(keep('hide')),
    proc: buckets.flatMap(keep('proc')),
    style: buckets.flatMap((bucket) => (bucket.style || []).filter(allowed)),
    unhide: [...unhide],
  };
}
