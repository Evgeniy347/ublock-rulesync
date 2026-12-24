export function toCosmeticBundle(cosmeticRules) {
  const hosts = new Map();
  const generic = { hide: [], proc: [], style: [], unhide: [] };
  const problems = [];

  const target = (host) => {
    if (!hosts.has(host)) hosts.set(host, { hide: [], proc: [], style: [], unhide: [] });
    return hosts.get(host);
  };

  for (const rule of cosmeticRules) {
    if (rule.mode === 'unsupported') {
      problems.push({ rule, reason: rule.unsupported.map((entry) => `${entry.option}: ${entry.reason}`).join('; ') });
      continue;
    }
    const entries = rule.hostnames.length ? rule.hostnames.map(target) : [generic];

    if (rule.kind === 'unhide') {
      for (const entry of entries) {
        entry.unhide.push({ selector: rule.selector, excludeHostnames: rule.excludeHostnames, key: rule.meta.key });
      }
      continue;
    }

    const compiled = {
      key: rule.meta.key || `${rule.meta.source}:${rule.meta.line}`,
      selector: rule.selector,
      excludeHostnames: rule.excludeHostnames,
      text: rule.meta.text,
    };

    if (rule.kind === 'style') {
      const steps = parseProcedural(rule.selector);
      const selector = steps.find((step) => step.op === 'selector')?.arg;
      const css = steps.find((step) => step.op === 'style')?.arg;
      if (!selector || !css) {
        problems.push({ rule, reason: 'правило #$# должно выглядеть как селектор:style(декларации)' });
        continue;
      }
      for (const entry of entries) entry.style.push({ ...compiled, selector, css });
      continue;
    }

    if (rule.mode === 'procedural') {
      for (const entry of entries) entry.proc.push({ ...compiled, steps: parseProcedural(rule.selector) });
      continue;
    }

    if (!isSafeSelector(rule.selector)) {
      problems.push({ rule, reason: 'селектор содержит недопустимые символы CSS' });
      continue;
    }
    for (const entry of entries) entry.hide.push(compiled);
  }

  return {
    generic,
    hosts: Object.fromEntries(hosts),
    problems,
    stats: {
      hosts: hosts.size,
      hide: countAll(hosts, generic, 'hide'),
      proc: countAll(hosts, generic, 'proc'),
      style: countAll(hosts, generic, 'style'),
      unhide: countAll(hosts, generic, 'unhide'),
    },
  };
}

function countAll(hosts, generic, kind) {
  let total = generic[kind].length;
  for (const entry of hosts.values()) total += entry[kind].length;
  return total;
}

export function parseProcedural(selector) {
  const steps = [];
  let buffer = '';
  let depth = 0;
  const pushBase = () => {
    const base = buffer.trim();
    if (base) steps.push({ op: 'selector', arg: base });
    buffer = '';
  };

  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    const token = depth === 0 && ch === ':' ? /^:([a-z-]+)\(/.exec(selector.slice(i)) : null;
    if (token && ['upward', 'matches-path', 'style'].includes(token[1])) {
      pushBase();
      const open = i + token[0].length;
      let level = 1;
      let end = open;
      while (end < selector.length && level > 0) {
        if (selector[end] === '(') level += 1;
        if (selector[end] === ')') level -= 1;
        end += 1;
      }
      steps.push({ op: token[1], arg: selector.slice(open, end - 1) });
      i = end - 1;
      continue;
    }
    buffer += ch;
  }
  pushBase();
  return steps;
}

function isSafeSelector(selector) {
  return !/[{}<>]/.test(selector) && selector.trim().length > 0;
}
