import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuleServer } from '../server/index.js';

const quiet = { log() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withServer(run) {
  const dir = await mkdtemp(join(tmpdir(), 'ublk-rules-'));
  await writeFile(join(dir, 'network.txt'), '||ads.example^\n', 'utf8');
  const server = createRuleServer({ port: 8791, rulesDir: dir, log: quiet });
  await server.start();
  try {
    await run(`http://127.0.0.1:8791`, dir);
  } finally {
    server.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test('сервер отдаёт бандл и умеет long-poll на изменение правил', async () => {
  await withServer(async (base, dir) => {
    const first = await (await fetch(`${base}/bundle`)).json();
    assert.ok(first.dnrRules.length >= 1);
    assert.equal((await fetch(`${base}/bundle?since=${first.version}`)).status, 304);

    const waiting = fetch(`${base}/wait?since=${first.version}&timeout=8000`).then((response) => response.json());
    await sleep(150);
    await writeFile(join(dir, 'network.txt'), '||ads.example^\n||tracker.example^\n', 'utf8');
    const next = await waiting;
    assert.notEqual(next.version, first.version);
    assert.ok(next.dnrRules.length >= 2);

    const written = JSON.parse(await readFile(join(dir, 'bundle.json'), 'utf8'));
    assert.equal(written.version, next.version, 'сервер пишет бандл не рядом со своими правилами');
  });
});

test('/status помнит ack клиента и считает устаревшие версии', async () => {
  await withServer(async (base) => {
    const version = (await (await fetch(`${base}/bundle`)).json()).version;
    await fetch(`${base}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'ublk-extension', version, applied: { dnr: 1, css: 0 }, rejected: [] }),
    });
    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.acks.length, 1);
    assert.equal(status.pendingAcks, 0);

    await fetch(`${base}/rebuild`, { method: 'POST' });
    const after = await (await fetch(`${base}/status`)).json();
    assert.equal(after.version, version);
    assert.equal(after.rebuilds, 2);
  });
});

test('/explain отвечает по URL и по хосту, /report копит срабатывания', async () => {
  await withServer(async (base) => {
    const byUrl = await (await fetch(`${base}/explain?url=https://ads.example/x.js`)).json();
    assert.equal(byUrl.network.action, 'block');
    const byHost = await (await fetch(`${base}/explain?host=ads.example`)).json();
    assert.equal(byHost.host, 'ads.example');

    await fetch(`${base}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'ublk-extension', matches: [{ url: 'https://ads.example/x.js', ruleId: 1 }] }),
    });
    const reports = await (await fetch(`${base}/report?limit=10`)).json();
    assert.equal(reports.reports.length, 1);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  });
});
