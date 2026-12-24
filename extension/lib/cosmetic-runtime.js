(() => {
  const runtime = {
    applyRulesync,
    probeSnapshot,
    nodeKey,
    isRendered,
  };

  if (typeof globalThis !== 'undefined') globalThis.ublkRuntime = runtime;

  function cssKey(key) {
    return String(key).replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  function ruleCss(rule) {
    if (rule.kind === 'style') return `${rule.selectors.join(',')}{${rule.css}}`;
    return rule.selectors.map((selector) => `${selector}{display:none!important}`).join('\n');
  }

  function resolveSteps(steps) {
    if (!steps?.length || steps[0].op !== 'selector') return [];
    let nodes = [...document.querySelectorAll(steps[0].arg)];
    for (const step of steps.slice(1)) {
      if (step.op === 'upward') {
        const levels = Math.max(1, Number(step.arg) || 1);
        nodes = nodes.map((node) => climb(node, levels)).filter(Boolean);
      } else if (step.op === 'remove') {
        nodes.forEach((node) => node.remove());
        nodes = [];
      }
    }
    return nodes;
  }

  function climb(node, levels) {
    let current = node;
    for (let i = 0; i < levels && current; i += 1) current = current.parentElement;
    return current;
  }

  function applyJob(job) {
    const attr = cssKey(job.key);
    for (const el of resolveSteps(job.steps)) {
      if (job.style) {
        for (const [prop, value] of job.style) el.style.setProperty(prop, value, 'important');
      } else {
        el.style.setProperty('display', 'none', 'important');
      }
      el.setAttribute('data-ublk', attr);
    }
  }

  function applyRulesync(payload) {
    const state = window.__ublkState || (window.__ublkState = { keys: new Set(), rules: new Map(), jobs: new Map(), rev: '' });

    for (const key of [...state.keys]) {
      if (!payload.rules.some((rule) => rule.key === key)) {
        document.getElementById(`ublk-${cssKey(key)}`)?.remove();
        state.keys.delete(key);
        state.rules.delete(key);
      }
    }
    for (const key of [...state.jobs.keys()]) {
      if (!payload.jobs.some((job) => job.key === key)) {
        for (const el of document.querySelectorAll(`[data-ublk="${cssKey(key)}"]`)) {
          el.style.removeProperty('display');
          el.removeAttribute('data-ublk');
        }
        state.jobs.delete(key);
      }
    }

    for (const rule of payload.rules) {
      const attr = cssKey(rule.key);
      state.rules.set(rule.key, rule.selectors);
      const existing = document.getElementById(`ublk-${attr}`);
      const css = ruleCss(rule);
      if (existing) {
        if (existing.textContent !== css) existing.textContent = css;
        state.keys.add(rule.key);
        continue;
      }
      const node = document.createElement('style');
      node.id = `ublk-${attr}`;
      node.setAttribute('data-ublk-rule', rule.key);
      node.textContent = css;
      (document.head || document.documentElement).appendChild(node);
      state.keys.add(rule.key);
    }

    for (const job of payload.jobs) {
      state.jobs.set(job.key, job);
      applyJob(job);
    }

    state.rev = payload.rev;

    if (!state.observer && payload.jobs.length) {
      const deadline = Date.now() + 20_000;
      let queued = 0;
      state.observer = new MutationObserver(() => {
        if (Date.now() > deadline) {
          state.observer.disconnect();
          state.observer = null;
          return;
        }
        if (queued) return;
        queued = setTimeout(() => {
          queued = 0;
          for (const job of state.jobs.values()) applyJob(job);
        }, 250);
      });
      state.observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    return { rev: payload.rev, sheets: payload.rules.length, jobs: payload.jobs.length };
  }

  function nodeKey(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node.tagName.toLowerCase() !== 'html') {
      const parent = node.parentElement;
      const index = parent ? [...parent.children].indexOf(node) : 0;
      parts.unshift(`${node.tagName.toLowerCase()}[${index}]`);
      node = parent;
    }
    return parts.join('>');
  }

  function toCssPath(key) {
    return key
      .split('>')
      .map((step) => step.replace(/^(\w+)\[(\d+)\]$/, (_, tag, index) => `${tag}:nth-child(${Number(index) + 1})`))
      .join(' > ');
  }

  function isRendered(el) {
    if (!el || el.hidden) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function probeSnapshot(guardKeys = []) {
    const byRule = new Map();
    for (const [key, selectors] of state().rules) {
      const nodes = [];
      const notHidden = [];
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          nodes.push(nodeKey(el));
          if (isRendered(el)) notHidden.push(nodeKey(el));
        }
      }
      byRule.set(key, { nodes: new Set(nodes), notHidden: new Set(notHidden) });
    }
    for (const [key, job] of state().jobs) {
      if (!byRule.has(key)) byRule.set(key, { nodes: new Set(), notHidden: new Set() });
      const entry = byRule.get(key);
      for (const el of document.querySelectorAll(`[data-ublk="${cssKey(key)}"]`)) {
        entry.nodes.add(nodeKey(el));
        if (isRendered(el)) entry.notHidden.add(nodeKey(el));
      }
    }

    const rules = [...byRule.entries()]
      .map(([key, entry]) => ({ key, nodes: [...entry.nodes], notHidden: [...entry.notHidden] }))
      .filter((entry) => entry.nodes.length);
    const guards = {};
    for (const key of guardKeys) {
      const el = document.querySelector(toCssPath(key));
      guards[key] = el ? { present: true, rendered: isRendered(el) } : { present: false, rendered: null };
    }

    return { rev: state().rev, rules, guards, title: document.title, url: location.href };

    function state() {
      return window.__ublkState || { rules: new Map(), jobs: new Map(), rev: '' };
    }
  }
})();
