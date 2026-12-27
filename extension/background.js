import { cosmeticForHost } from './lib/payload.js';

const DEFAULT_SERVER = 'http://127.0.0.1:8788';
const RUNTIME_FILE = 'lib/cosmetic-runtime.js';
const CLIENT_ID = 'ublk-extension';

let bundle = null;
let looping = false;
let pendingMatches = [];
let flushTimer = null;
let lastError = null;

async function serverBase() {
  const { serverUrl } = await chrome.storage.local.get('serverUrl');
  return (serverUrl || DEFAULT_SERVER).replace(/\/$/, '');
}

async function post(path, body) {
  const base = await serverBase();
  try {
    await fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  } catch {
    /* сервер недоступен — состояние останется в storage */
  }
}

async function applyDnr(rules) {
  const current = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = current.map((rule) => rule.id);
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules: rules });
    return { applied: rules.length, rejected: [] };
  } catch (error) {
    const accepted = [];
    const rejected = [];
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds });
    for (const rule of rules) {
      try {
        await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [rule] });
        accepted.push(rule.id);
      } catch (single) {
        rejected.push({ id: rule.id, text: bundle?.ruleMeta?.[rule.id]?.text ?? null, error: String(single?.message ?? single) });
      }
    }
    return { applied: accepted.length, rejected };
  }
}

function cosmeticCount(current) {
  let total = (current.cosmetic?.generic?.hide.length ?? 0) + (current.cosmetic?.generic?.proc.length ?? 0);
  for (const entry of Object.values(current.cosmetic?.hosts ?? {})) {
    total += entry.hide.length + entry.proc.length + entry.style.length;
  }
  return total;
}

async function applyBundle(next) {
  bundle = next;
  const { applied, rejected } = await applyDnr(next.dnrRules);
  lastError = rejected.length ? `отклонено правил: ${rejected.length}` : null;
  await chrome.storage.local.set({ bundle: next, appliedAt: Date.now(), applied, rejected, lastError });
  await refreshBadge();
  await revalidateOpenTabs();
  await post('/ack', {
    clientId: CLIENT_ID,
    version: next.version,
    applied: { dnr: applied, css: cosmeticCount(next) },
    rejected: rejected.slice(0, 20),
  });
  return { applied, rejected };
}

async function injectFrame(tabId, frameId, url) {
  if (!bundle) return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (!/^https?:$/.test(parsed.protocol)) return;
  const payload = cosmeticForHost(bundle, parsed.hostname, `${parsed.pathname}${parsed.search}`);
  if (!payload.rules.length && !payload.jobs.length) return;
  const target = { tabId, frameIds: [frameId] };
  try {
    await chrome.scripting.executeScript({ target, files: [RUNTIME_FILE], world: 'MAIN' });
    await chrome.scripting.executeScript({
      target,
      func: (data) => self.ublkRuntime?.applyRulesync(data) ?? null,
      args: [payload],
      world: 'MAIN',
    });
  } catch {
    /* служебные страницы и страницы без прав на инъекцию */
  }
}

async function revalidateOpenTabs() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.filter((tab) => tab.id !== undefined && tab.url).map((tab) => injectFrame(tab.id, 0, tab.url)));
}

async function refreshBadge() {
  const text = bundle ? String(bundle.dnrRules?.length ?? 0) : '!!';
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color: lastError ? '#b00020' : '#2b6cb0' });
}

async function fetchBundle() {
  const base = await serverBase();
  const response = await fetch(`${base}/bundle?since=${bundle?.version ?? ''}`, { cache: 'no-store' });
  if (response.status === 304) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function waitForChange() {
  const base = await serverBase();
  const response = await fetch(`${base}/wait?since=${bundle?.version ?? ''}&timeout=45000`, { cache: 'no-store' });
  if (response.status === 304) return null;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function syncLoop() {
  if (looping) return;
  looping = true;
  try {
    while (true) {
      const next = bundle ? await waitForChange() : await fetchBundle();
      if (!next) {
        if (bundle) await new Promise((resolve) => setTimeout(resolve, 3000));
        continue;
      }
      await applyBundle(next);
    }
  } catch (error) {
    looping = false;
    lastError = String(error?.message ?? error);
    await chrome.storage.local.set({ lastError });
    await refreshBadge();
    setTimeout(() => syncLoop(), 5000);
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    if (!pendingMatches.length) return;
    const batch = pendingMatches.splice(0, 200);
    await post('/report', { clientId: CLIENT_ID, matches: batch });
  }, 2000);
}

chrome.webNavigation.onCommitted.addListener((details) => injectFrame(details.tabId, details.frameId, details.url));
chrome.webNavigation.onDOMContentLoaded.addListener((details) => injectFrame(details.tabId, details.frameId, details.url));
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) injectFrame(tabId, 0, tab.url);
});

chrome.declarativeNetRequest.onRuleMatchedDebug?.addListener((info) => {
  pendingMatches.push({
    at: Date.now(),
    url: info.request.url,
    documentType: info.request.documentType,
    ruleId: info.rule.id,
    text: bundle?.ruleMeta?.[info.rule.id]?.text ?? null,
  });
  if (pendingMatches.length > 200) pendingMatches.splice(0, pendingMatches.length - 200);
  scheduleFlush();
});

chrome.alarms.create('ublk-sync', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => syncLoop());
chrome.runtime.onStartup.addListener(() => bootstrap());
chrome.runtime.onInstalled.addListener(() => bootstrap());

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (request.what === 'status') {
    respond({
      server: DEFAULT_SERVER,
      version: bundle?.version ?? null,
      dnr: bundle?.dnrRules.length ?? 0,
      css: bundle ? cosmeticCount(bundle) : 0,
      lastError,
      pendingMatches: pendingMatches.length,
    });
    return;
  }
  if (request.what === 'rebuild') {
    (async () => {
      const base = await serverBase();
      await fetch(`${base}/rebuild`, { method: 'POST' }).catch(() => {});
      const next = await fetchBundle();
      respond(next ? await applyBundle(next) : { applied: bundle?.dnrRules.length ?? 0, rejected: [] });
    })();
    return true;
  }
  if (request.what === 'explain') {
    (async () => {
      const base = await serverBase();
      const tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
      const params = new URLSearchParams({ url: request.url ?? tab?.url ?? '', host: new URL(request.host ?? tab?.url ?? 'http://x').hostname });
      respond(await (await fetch(`${base}/explain?${params}`)).json());
    })();
    return true;
  }
  if (request.what === 'matchedForTab') {
    (async () => {
      const tabId = sender.tab?.id ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
      const { rules } = await chrome.declarativeNetRequest.getMatchedRules({ tabId });
      respond(
        rules.map((entry) => ({
          ruleId: entry.ruleId,
          text: bundle?.ruleMeta?.[entry.ruleId]?.text ?? null,
        })),
      );
    })();
    return true;
  }
});

async function seedBundle() {
  try {
    const response = await fetch(chrome.runtime.getURL('bundle.json'), { cache: 'no-store' });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function bootstrap() {
  const stored = await chrome.storage.local.get(['bundle', 'applied']);
  if (stored.bundle) {
    bundle = stored.bundle;
    await refreshBadge();
  } else {
    const seed = await seedBundle();
    if (seed) await applyBundle(seed);
  }
  await syncLoop();
}

bootstrap();
