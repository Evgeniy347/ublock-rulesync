import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { explainUrl } from '../engine/dnr.js';
import { cosmeticForHost } from '../shared/payload.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SITES = join(ROOT, 'sites');
export const SNAPSHOTS = join(ROOT, 'tests', 'snapshots');
export const RUNTIME = join(ROOT, 'shared', 'cosmetic-runtime.js');

const CHROME_CANDIDATES = [
  process.env.UBLOCK_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
];

export function chromeExecutable() {
  return CHROME_CANDIDATES.find((candidate) => candidate && existsSync(candidate));
}

export async function launchChrome() {
  const executablePath = chromeExecutable();
  if (!executablePath) throw new Error('не найден Chrome: задай UBLOCK_CHROME');
  return chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-first-run', '--disable-extensions', '--disable-background-networking', '--lang=ru-RU'],
  });
}

export async function listSites(filter) {
  const entries = await readdir(SITES, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  return filter && filter !== '--all' ? names.filter((name) => name === filter) : names;
}

export function defaultGuardSelectors() {
  return ['h1', 'h2', 'main', 'article', 'nav a', '[data-role=price]', 'button[type=submit]'].map((selector) => `sel:${selector}`);
}

export async function readFixture(name) {
  const dir = join(SITES, name);
  const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
  const html = await readFile(join(dir, 'page.html'), 'utf8');
  const requests = JSON.parse(await readFile(join(dir, 'requests.json'), 'utf8'));
  const guards = existsSync(join(dir, 'guards.json'))
    ? JSON.parse(await readFile(join(dir, 'guards.json'), 'utf8'))
    : defaultGuardSelectors();
  return { meta, html, requests, guards, dir };
}

export function requestUrls(requests) {
  return requests.map((entry) => (typeof entry === 'string' ? entry : entry.url));
}

const DNR_TYPES = {
  document: 'main_frame',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  xhr: 'xmlhttprequest',
  fetch: 'xmlhttprequest',
  beacon: 'ping',
  csp: 'csp_report',
  manifest: 'other',
};

export function dnrType(resourceType) {
  return DNR_TYPES[resourceType] ?? resourceType ?? 'other';
}

export function networkResult(bundle, requests, documentHost) {
  const blocked = [];
  const allowed = [];
  for (const entry of requests) {
    const url = typeof entry === 'string' ? entry : entry.url;
    const type = typeof entry === 'string' ? undefined : dnrType(entry.type);
    const explained = explainUrl(bundle.dnrRules, bundle.ruleMeta, url, { type, documentHost });
    const via = explained.rule?.key ?? null;
    if (explained.action === 'block' || explained.action === 'redirect') blocked.push({ url, via, action: explained.action });
    else allowed.push({ url, via, action: explained.action });
  }
  return { blocked, allowed };
}

export async function captureCosmetics(browser, { meta, html, guards, bundle }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ru-RU' });
  const page = await context.newPage();
  const url = meta.url;
  const target = new URL(url);

  await page.route('**/*', async (route) => {
    const request = route.request();
    if (request.resourceType() === 'document') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    }
    const decision = explainUrl(bundle.dnrRules, bundle.ruleMeta, request.url(), { type: dnrType(request.resourceType()), documentHost: target.hostname });
    if (decision.action === 'block') return route.abort('blockedbyclient');
    return route.fulfill({ status: 200, contentType: contentTypeFor(request.resourceType()), body: '' });
  });

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.addScriptTag({ content: await readFile(RUNTIME, 'utf8') });
  const payload = cosmeticForHost(bundle, target.hostname, `${target.pathname}${target.search}`);
  await page.evaluate((data) => self.ublkRuntime.applyRulesync(data), payload);
  await page.waitForTimeout(150);

  const selectors = [];
  const nodeKeys = [];
  for (const entry of guards) (entry.startsWith('sel:') ? selectors : nodeKeys).push(entry.replace(/^sel:/, ''));

  const result = await page.evaluate(
    ([keys, sels]) => {
      const runtime = self.ublkRuntime;
      const probe = runtime.probeSnapshot(keys);
      const rendered = [...document.querySelectorAll('body *')].filter((el) => runtime.isRendered(el)).length;
      const guards = {};
      for (const selector of sels) {
        const nodes = [...document.querySelectorAll(selector)];
        guards[`sel:${selector}`] = { count: nodes.length, rendered: nodes.filter((el) => runtime.isRendered(el)).length };
      }
      return { rules: probe.rules, rendered, guards };
    },
    [nodeKeys, selectors],
  );

  await context.close();
  return { host: target.hostname, payload, ...result };
}

function contentTypeFor(resourceType) {
  if (resourceType === 'script') return 'application/javascript';
  if (resourceType === 'stylesheet') return 'text/css';
  if (resourceType === 'image') return 'image/png';
  if (resourceType === 'xhr' || resourceType === 'fetch') return 'application/json';
  return 'text/plain';
}

export async function runSite(browser, bundle, name, { update = false } = {}) {
  const fixture = await readFixture(name);
  const probe = await captureCosmetics(browser, { ...fixture, bundle });
  const current = {
    site: name,
    url: fixture.meta.url,
    bundleVersion: bundle.version,
    network: networkResult(bundle, fixture.requests, new URL(fixture.meta.url).hostname),
    cosmetic: { rules: probe.rules, rendered: probe.rendered, guards: probe.guards },
  };

  const snapshotPath = join(SNAPSHOTS, `${name}.json`);
  if (update || !existsSync(snapshotPath)) {
    await mkdir(SNAPSHOTS, { recursive: true });
    await writeFile(snapshotPath, `${JSON.stringify(current, null, 1)}\n`, 'utf8');
    return { name, status: 'recorded', current };
  }

  const previous = JSON.parse(await readFile(snapshotPath, 'utf8'));
  const failures = [];
  const notes = [];

  const beforeNet = new Map([...previous.network.blocked, ...previous.network.allowed].map((entry) => [entry.url, entry]));
  const nowNet = new Map([...current.network.blocked, ...current.network.allowed].map((entry) => [entry.url, entry]));
  const stops = (entry) => (entry.action === 'block' || entry.action === 'redirect' ? entry.action : 'allow');
  for (const [url, was] of beforeNet) {
    const now = nowNet.get(url);
    if (!now) continue;
    if (stops(was) !== stops(now)) {
      failures.push(`сеть: ${url} был «${stops(was)}», стал «${stops(now)}» (правило ${was.via ?? '—'} → ${now.via ?? '—'})`);
    } else if (stops(was) !== 'allow' && now.action !== was.action) {
      notes.push(`сеть: ${url} вместо ${was.action} теперь ${now.action}`);
    } else if (stops(was) !== 'allow' && now.via !== was.via) {
      notes.push(`сеть: ${url} переприсвоено правилу ${was.via} → ${now.via}`);
    }
  }

  for (const entry of previous.cosmetic.rules) {
    const now = current.cosmetic.rules.find((rule) => rule.key === entry.key);
    if (!now || !now.nodes.length) {
      const takenBy = current.cosmetic.rules
        .filter((rule) => rule.key !== entry.key && entry.nodes.some((node) => rule.nodes.includes(node)))
        .map((rule) => rule.key);
      if (takenBy.length) notes.push(`правило ${entry.key} полностью перекрыто: ${takenBy.join(', ')}`);
      else failures.push(`правило ${entry.key} больше не скрывает ничего на ${name}`);
      continue;
    }
    const missing = entry.nodes.filter((node) => !now.nodes.includes(node));
    if (now.notHidden?.length) {
      failures.push(`правило ${entry.key} сработало, но узлы остались видимы на ${name}: ${now.notHidden.slice(0, 3).join(' ')}`);
    }
    if (missing.length) {
      const taken = current.cosmetic.rules.some((rule) => rule.key !== entry.key && missing.some((node) => rule.nodes.includes(node)));
      if (!taken) failures.push(`правило ${entry.key} потеряло ${missing.length} узлов на ${name}: ${missing.slice(0, 3).join(' ')}`);
      else notes.push(`правило ${entry.key}: ${missing.length} узлов теперь скрыты другим правилом`);
    }
  }

  for (const [key, before] of Object.entries(previous.cosmetic.guards)) {
    const now = current.cosmetic.guards[key];
    if (!now) continue;
    if (before.rendered > 0 && now.rendered === 0) failures.push(`гард «${key}» стал невидим — переблокировка`);
  }
  if (previous.cosmetic.rendered > 20 && current.cosmetic.rendered < previous.cosmetic.rendered * 0.8) {
    failures.push(`видимых узлов ${current.cosmetic.rendered} вместо ${previous.cosmetic.rendered}`);
  }

  const recorded = new Set(previous.cosmetic.rules.flatMap((rule) => rule.nodes));
  const extra = current.cosmetic.rules.flatMap((rule) => rule.nodes.filter((node) => !recorded.has(node)).map((node) => `${rule.key} ${node}`));
  if (extra.length) notes.push(`новые скрытые узлы (${extra.length}): ${extra.slice(0, 4).join(' | ')}`);

  return { name, status: failures.length ? 'failed' : 'passed', failures, notes, current };
}

export async function runAll(bundle, { filter, update = false } = {}) {
  const names = await listSites(filter);
  if (!names.length) throw new Error('нет сайтов в sites/ — сначала сделай capture');
  const browser = await launchChrome();
  try {
    const results = [];
    for (const name of names) results.push(await runSite(browser, bundle, name, { update }));
    return results;
  } finally {
    await browser.close();
  }
}

export async function coverageIndex() {
  const perRule = new Map();
  for (const name of await listSites('--all')) {
    const path = join(SNAPSHOTS, `${name}.json`);
    if (!existsSync(path)) continue;
    const snapshot = JSON.parse(await readFile(path, 'utf8'));
    for (const entry of [...snapshot.network.blocked, ...snapshot.network.allowed.filter((item) => item.via)]) push(perRule, entry.via, `${name}#url:${entry.url}`);
    for (const rule of snapshot.cosmetic.rules) for (const node of rule.nodes) push(perRule, rule.key, `${name}#dom:${node}`);
  }
  return perRule;
}

function push(map, key, target) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(target);
}
