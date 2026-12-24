const RESOURCE_TYPES = {
  script: 'script',
  img: 'image',
  image: 'image',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  style: 'stylesheet',
  font: 'font',
  media: 'media',
  object: 'object',
  'object-subrequest': 'object',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  main_frame: 'main_frame',
  document: 'main_frame',
  doc: 'main_frame',
  popup: 'main_frame',
  xhr: 'xmlhttprequest',
  xmlhttprequest: 'xmlhttprequest',
  eventsource: 'xmlhttprequest',
  websocket: 'websocket',
  ping: 'ping',
  beacon: 'ping',
  csp: 'csp_report',
  csp_report: 'csp_report',
  other: 'other',
  webtransport: 'webtransport',
  webbundle: 'webbundle',
};

export const ALL_RESOURCE_TYPES = [...new Set(Object.values(RESOURCE_TYPES))];

const COSMETIC_SCOPE_OPTIONS = new Set([
  'elemhide', 'ehide', 'generichide', 'ghide', 'specifichide', 'shide',
]);

const OPTION_VOCABULARY = new Set([
  'important', 'badfilter', 'third-party', 'first-party', '1p', '3p', 'match-case',
  'case_sensitive', 'all', 'domain', 'from', 'to', 'to_domain', 'denyallow',
  'removeparam', 'queryprune', 'redirect', 'redirect-rule', 'empty', 'method',
  'cname', 'inline-script', 'csp', 'permissions', 'mp4', 'header', 'replace',
  'docdomain', 'strict1p', 'strict3p', 'strict-parsing', 'rewrite', 'qq',
  'elemhide', 'ehide', 'generichide', 'ghide', 'specifichide', 'shide', 'sound',
  ...Object.keys(RESOURCE_TYPES),
]);

const UNSUPPORTED_OPTIONS = {
  docdomain: 'нужен разбор document-url, нет в DNR',
  header: 'модификация произвольных заголовков запрещена политикой DNR',
  replace: 'нужен перехват тела ответа',
  cname: 'нужен резолвинг CNAME на лету',
  'inline-script': 'нужен перехват inline-скриптов',
  csp: 'нужна правка CSP заголовка',
  permissions: 'нужна правка Permissions-Policy',
  mp4: 'нужен перехват media-потока',
  qq: 'специфично для uBO-внутренностей',
  strict1p: 'уточнение eTLD+1 не переносится в DNR буквально',
  strict3p: 'уточнение eTLD+1 не переносится в DNR буквально',
  method: 'DNR поддерживает requestMethods только целым списком, оставляем как есть',
};

export const REDIRECTS = {
  noop: '/assets/noop.txt',
  empty: '/assets/noop.txt',
  nowrite: '/assets/noop.txt',
  blob: '/assets/noop.txt',
  noopmp3: '/assets/noop.txt',
  noopjs: '/assets/noop.js',
  abort: '/assets/noop.js',
  nooptxt: '/assets/noop.txt',
  noopcss: '/assets/noop.css',
  nooppng: '/assets/noop.png',
  'noop-140.png': '/assets/noop.png',
};

const PROCEDURAL_TOKENS = [
  ':upward(', ':matches-path(', ':style(', ':has-text(', ':if-text(', ':if-class(',
  ':if-attr(', ':if-args(', ':matches-css(', ':matches-css-before(',
  ':matches-css-after(', ':xpath(', ':remove(', ':not-selector(',
];

const PROCEDURAL_SUPPORTED = new Set([':upward(', ':matches-path(', ':style(']);

function normalizeHost(value) {
  const raw = String(value).trim().toLowerCase().replace(/^\.\*?\./, '').replace(/^\./, '').replace(/\.$/, '');
  if (!raw) return null;
  try {
    return new URL(`http://${raw}`).hostname;
  } catch {
    return raw;
  }
}

export function splitFilterAndOptions(text) {
  const dollar = text.lastIndexOf('$');
  if (dollar <= 0 || dollar === text.length - 1) return [text, null];
  const tail = text.slice(dollar + 1);
  if (!tail || tail.includes('//') || /\s/.test(tail)) return [text, null];
  if (!/^[a-z0-9~*=|:.,_%^+()/[\]-]+$/i.test(tail)) return [text, null];

  const segments = tail.split(',').filter(Boolean);
  if (!segments.length) return [text, null];
  const names = segments.map((segment) => segment.replace(/^~/, '').split('=')[0].toLowerCase());
  if (!names.every((name) => /^[a-z][a-z0-9_-]*$/.test(name))) return [text, null];

  const unknown = names.filter((name) => !OPTION_VOCABULARY.has(name));
  if (!unknown.length) return [text.slice(0, dollar), tail];
  const hasAssignment = segments.some((segment) => segment.includes('='));
  return hasAssignment ? [text.slice(0, dollar), tail] : [text, null];
}

export function parseOptions(text) {
  return String(text || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const negated = part.startsWith('~');
      const body = negated ? part.slice(1) : part;
      const eq = body.indexOf('=');
      return eq === -1
        ? { name: body.toLowerCase(), negated, value: null }
        : { name: body.slice(0, eq).toLowerCase(), negated, value: body.slice(eq + 1) };
    });
}

function pushDomains(target, value) {
  for (const entry of String(value).split('|').map((h) => h.trim()).filter(Boolean)) {
    const excluded = entry.startsWith('~');
    const host = normalizeHost(excluded ? entry.slice(1) : entry);
    if (!host) continue;
    (excluded ? target.exclude : target.include).push(host);
  }
}

function compileNetwork(pattern, optionText, base) {
  const condition = {};
  const unsupported = [];
  let action = base.exception ? 'allow' : 'block';
  let priority = base.exception ? 10_000 : 100;
  let classification = base.exception ? 'exception' : 'block';
  let redirect = null;
  const removeParams = [];

  if (pattern.startsWith('/$$') && pattern.endsWith('$$/')) {
    condition.regexFilter = pattern.slice(3, -3);
  } else if (pattern.startsWith('$$') && pattern.endsWith('$$')) {
    condition.regexFilter = pattern.slice(2, -2);
  } else if (/^\/.{2,}\/$/.test(pattern)) {
    condition.regexFilter = pattern.slice(1, -1);
  } else {
    condition.urlFilter = pattern;
  }

  const includedTypes = [];
  const excludedTypes = new Set();
  let sawTypeOption = false;

  for (const option of parseOptions(optionText)) {
    const { name, negated, value } = option;

    if (name === 'important' && !negated) {
      priority = base.exception ? 20_000 : 1_000_000;
      continue;
    }
    if (name === 'badfilter') continue;
    if (name === 'third-party') { condition.domainType = negated ? 'firstParty' : 'thirdParty'; continue; }
    if (name === '1p' || name === 'first-party') { condition.domainType = negated ? 'thirdParty' : 'firstParty'; continue; }
    if (name === '3p') { condition.domainType = negated ? 'firstParty' : 'thirdParty'; continue; }
    if (name === 'match-case' || name === 'case_sensitive') {
      if (!negated) condition.isUrlFilterCaseSensitive = true;
      continue;
    }
    if (name === 'all' && !negated) {
      sawTypeOption = true;
      includedTypes.length = 0;
      includedTypes.push(...ALL_RESOURCE_TYPES);
      continue;
    }
    if (Object.hasOwn(RESOURCE_TYPES, name)) {
      sawTypeOption = true;
      const mapped = RESOURCE_TYPES[name];
      if (negated) excludedTypes.add(mapped);
      else if (!includedTypes.includes(mapped)) includedTypes.push(mapped);
      continue;
    }
    if (name === 'domain' || name === 'from') {
      const target = { include: [], exclude: [] };
      pushDomains(target, value);
      if (target.include.length) condition.initiatorDomains = [...(condition.initiatorDomains || []), ...target.include];
      if (target.exclude.length) condition.excludedInitiatorDomains = [...(condition.excludedInitiatorDomains || []), ...target.exclude];
      continue;
    }
    if (name === 'to_domain' || name === 'to') {
      const target = { include: [], exclude: [] };
      pushDomains(target, value);
      if (target.include.length) condition.requestDomains = [...(condition.requestDomains || []), ...target.include];
      if (target.exclude.length) condition.excludedRequestDomains = [...(condition.excludedRequestDomains || []), ...target.exclude];
      continue;
    }
    if (name === 'denyallow') {
      const target = { include: [], exclude: [] };
      pushDomains(target, value);
      if (target.include.length) condition.excludedRequestDomains = [...(condition.excludedRequestDomains || []), ...target.include];
      continue;
    }
    if (name === 'removeparam' || name === 'queryprune') {
      if (value) removeParams.push(...value.split('|').filter(Boolean));
      else unsupported.push({ option: name, reason: 'removeparam без значения' });
      continue;
    }
    if (name === 'redirect' || name === 'redirect-rule' || name === 'empty') {
      const key = name === 'empty' ? 'empty' : value;
      if (REDIRECTS[key]) redirect = REDIRECTS[key];
      else unsupported.push({ option: `${name}=${key}`, reason: 'нет такого ресурса перенаправления' });
      continue;
    }
    if (COSMETIC_SCOPE_OPTIONS.has(name)) {
      unsupported.push({ option: name, reason: 'область косметики — отдельный слой правил' });
      continue;
    }
    if (UNSUPPORTED_OPTIONS[name]) {
      unsupported.push({ option: value ? `${name}=${value}` : name, reason: UNSUPPORTED_OPTIONS[name] });
      continue;
    }
    unsupported.push({ option: value ? `${name}=${value}` : name, reason: 'неизвестная опция' });
  }

  if (excludedTypes.size && !includedTypes.length) condition.excludedResourceTypes = [...excludedTypes];
  else if (includedTypes.length) condition.resourceTypes = includedTypes;
  else if (action === 'block') condition.excludedResourceTypes = ['main_frame'];

  let actionPayload = { type: action };
  if (removeParams.length) {
    action = 'redirect';
    classification = 'unsafe';
    priority = 500;
    actionPayload = { type: 'redirect', redirect: { transform: { removeParams } } };
  } else if (redirect) {
    action = 'redirect';
    classification = 'unsafe';
    priority = 500;
    actionPayload = { type: 'redirect', redirect: { extensionPath: redirect } };
  } else if (classification === 'block' && base.exception) classification = 'exception';

  return {
    layer: 'network',
    action,
    actionPayload,
    priority,
    classification,
    condition,
    filter: pattern,
    regex: Boolean(condition.regexFilter),
    unsupported,
    meta: base,
    sawTypeOption,
  };
}

export function classifyCosmeticPattern(selector) {
  const found = [];
  for (const token of PROCEDURAL_TOKENS) {
    let at = -1;
    let depth = 0;
    for (let i = 0; i < selector.length; i += 1) {
      const ch = selector[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ':' && depth === 0 && selector.startsWith(token, i)) {
        found.push(token);
        i += token.length - 1;
      }
    }
  }
  const unique = [...new Set(found)];
  const unsupported = unique.filter((token) => !PROCEDURAL_SUPPORTED.has(token));
  const supported = unique.filter((token) => PROCEDURAL_SUPPORTED.has(token));
  if (!unique.length) return { mode: 'css', procedural: [], unsupported: [] };
  return {
    mode: unsupported.length ? 'unsupported' : 'procedural',
    procedural: supported,
    unsupported,
  };
}

function compileCosmetic(hostnamesRaw, patternRaw, kind, base) {
  const [bodyRaw, optionText] = splitFilterAndOptions(patternRaw.trim());
  const selector = bodyRaw.trim();
  const include = [];
  const exclude = [];

  for (const entry of hostnamesRaw.split(',').map((h) => h.trim()).filter(Boolean)) {
    if (entry.startsWith('^') || entry === '*' || entry === '||') continue;
    const negated = entry.startsWith('~');
    const host = normalizeHost(negated ? entry.slice(1) : entry);
    if (!host) continue;
    (negated ? exclude : include).push(host);
  }

  const classification = classifyCosmeticPattern(selector);
  const unsupported = classification.mode === 'unsupported'
    ? [{ option: classification.unsupported.join(' '), reason: 'процедурный селектор вне поддерживаемого набора' }]
    : [];

  for (const option of parseOptions(optionText)) {
    if (option.name === 'domain') {
      const target = { include, exclude };
      pushDomains(target, option.value);
      continue;
    }
    if (option.name === 'important') continue;
    unsupported.push({ option: option.name, reason: 'опция косметики не поддерживается' });
  }

  return {
    layer: 'cosmetic',
    kind,
    hostnames: include,
    excludeHostnames: exclude,
    selector,
    mode: kind === 'unhide' ? 'unhide' : classification.mode,
    procedural: classification.procedural,
    unsupported,
    meta: base,
  };
}

export function parseRules(text, source = '<inline>') {
  const rules = [];
  const errors = [];

  String(text).split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line || line.startsWith('!') || line.startsWith('[')) return;

    const base = { source, line: index + 1, text: line };
    const separators = ['#@#', '##', '#$#']
      .map((token) => ({ token, at: line.indexOf(token) }))
      .filter((entry) => entry.at >= 0)
      .sort((a, b) => a.at - b.at);

    if (separators.length) {
      const { token, at } = separators[0];
      const pattern = line.slice(at + token.length);
      const kind = token === '#@#' ? 'unhide' : token === '#$#' ? 'style' : 'hide';
      if (!pattern.trim()) {
        errors.push({ ...base, reason: 'пустой косметический селектор' });
        return;
      }
      const compiled = compileCosmetic(line.slice(0, at) || '*', pattern, kind, base);
      rules.push(compiled);
      return;
    }

    const exception = line.startsWith('@@');
    const [patternRaw, optionText] = splitFilterAndOptions(exception ? line.slice(2) : line);
    const pattern = patternRaw.trim();
    if (!pattern) {
      errors.push({ ...base, reason: 'пустой сетевой фильтр' });
      return;
    }
    const badfilter = parseOptions(optionText).some((option) => option.name === 'badfilter' && !option.negated);
    const compiled = compileNetwork(pattern, optionText, { ...base, exception });
    if (badfilter) compiled.badfilter = true;
    rules.push(compiled);
  });

  return { rules, errors };
}
