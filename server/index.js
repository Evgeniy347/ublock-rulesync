import http from 'node:http';
import { watch } from 'node:fs';
import { join } from 'node:path';
import { build, ROOT } from '../engine/build.js';
import { explainUrl } from '../engine/dnr.js';
import { resolveCosmetic } from '../shared/match.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Private-Network': 'true',
  'Cache-Control': 'no-store',
};

function send(res, status, body) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

export function createRuleServer({ port = 8788, strict = true, rulesDir = join(ROOT, 'rules'), outFile, log = console } = {}) {
  const defaultRules = rulesDir === join(ROOT, 'rules');
  const bundlePath = outFile ?? (defaultRules ? join(ROOT, 'dist', 'bundle.json') : join(rulesDir, 'bundle.json'));
  let bundle = null;
  let waiters = [];
  let acks = new Map();
  let reports = [];
  let rebuilds = 0;

  async function rebuild(reason) {
    bundle = await build({ rulesDir, outFile: bundlePath, strict });
    rebuilds += 1;
    log.log(`[rules] сборка ${bundle.version} — ${reason}`);
    for (const problem of bundle.report.unsupported) {
      log.warn(`[rules] unsupported ${problem.key}: ${problem.items.map((i) => i.option).join(', ')}`);
    }
    for (const problem of bundle.report.invalid) {
      log.warn(`[rules] invalid ${problem.key ?? ''}: ${problem.reason}`);
    }
    const pending = waiters.splice(0);
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.finish(bundle);
    }
    return bundle;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (req.method === 'OPTIONS') return send(res, 204, '');

    if (url.pathname === '/bundle') {
      if (url.searchParams.get('since') === bundle?.version) return send(res, 304, '');
      return send(res, 200, bundle);
    }

    if (url.pathname === '/wait') {
      const since = url.searchParams.get('since');
      const timeout = Math.min(Number(url.searchParams.get('timeout')) || 45_000, 120_000);
      if (bundle && bundle.version !== since) return send(res, 200, bundle);
      return new Promise((resolve) => {
        const waiter = {
          timer: null,
          finish(current) {
            send(res, 200, current);
            resolve();
          },
        };
        waiter.timer = setTimeout(() => {
          waiters = waiters.filter((entry) => entry !== waiter);
          send(res, 304, '');
          resolve();
        }, timeout);
        waiters.push(waiter);
        req.on('close', () => {
          clearTimeout(waiter.timer);
          waiters = waiters.filter((entry) => entry !== waiter);
          resolve();
        });
      });
    }

    if (url.pathname === '/ack' && req.method === 'POST') {
      const body = await readBody(req);
      acks.set(body.clientId ?? 'unknown', { ...body, at: Date.now() });
      log.log(`[rules] ack ${body.version} от ${body.clientId ?? 'unknown'} (${body.applied?.dnr ?? 0} dnr, ${body.applied?.css ?? 0} css)`);
      return send(res, 200, { ok: true });
    }

    if (url.pathname === '/report' && req.method === 'POST') {
      const body = await readBody(req);
      reports.push({ ...body, at: Date.now() });
      reports = reports.slice(-500);
      return send(res, 200, { ok: true });
    }

    if (url.pathname === '/report') {
      const limit = Number(url.searchParams.get('limit')) || 100;
      const since = Number(url.searchParams.get('since')) || 0;
      return send(res, 200, { reports: reports.filter((entry) => entry.at > since).slice(-limit) });
    }

    if (url.pathname === '/status') {
      return send(res, 200, {
        version: bundle?.version ?? null,
        rebuilds,
        report: bundle?.report ?? null,
        acks: [...acks.entries()].map(([clientId, entry]) => ({ clientId, ...entry })),
        pendingAcks: [...acks.values()].filter((entry) => entry.version !== bundle?.version).length,
      });
    }

    if (url.pathname === '/explain') {
      const target = url.searchParams.get('url');
      const host = url.searchParams.get('host');
      if (!target && !host) return send(res, 400, { error: 'нужен ?url= или ?host=' });
      const network = target ? explainUrl(bundle.dnrRules, bundle.ruleMeta, target) : null;
      const cosmetic = host ? resolveCosmetic(bundle.cosmetic, host) : null;
      return send(res, 200, {
        version: bundle.version,
        url: target,
        host,
        network,
        cosmetic: cosmetic && {
          hide: cosmetic.hide.map((entry) => ({ selector: entry.selector, key: entry.key })),
          proc: cosmetic.proc.map((entry) => ({ selector: entry.selector, key: entry.key })),
          unhide: cosmetic.unhide,
        },
      });
    }

    if (url.pathname === '/rebuild' && req.method === 'POST') {
      const current = await rebuild('по запросу');
      return send(res, 200, { version: current.version, report: current.report });
    }

    return send(res, 404, { error: 'нет такого маршрута' });
  });

  let watcher = null;
  let debounce = null;

  return {
    bundle: () => bundle,
    async start() {
      await rebuild('первичная');
      await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
      watcher = watch(rulesDir, () => {
        clearTimeout(debounce);
        debounce = setTimeout(() => rebuild('изменение в rules/').catch((error) => log.error(error)), 150);
      });
      log.log(`[rules] сервер на http://127.0.0.1:${port}`);
      return this;
    },
    stop() {
      if (watcher) watcher.close();
      server.close();
    },
  };
}
