#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { build, compileSources, collectSources, ROOT } from '../engine/build.js';
import { explainUrl } from '../engine/dnr.js';
import { resolveCosmetic } from '../shared/match.js';
import { syncExtensionLib, syncExtensionBundle, checkExtensionLib, checkExtensionSeed } from '../tools/sync-extension.js';
import { createRuleServer } from '../server/index.js';
import { captureSite } from '../tools/capture.js';
import { lintRules, formatLint } from '../tools/lint.js';
import { runAll, SITES } from '../tests/harness.js';

const PORT = Number(process.env.UBLOCK_PORT || 8788);
const BASE = `http://127.0.0.1:${PORT}`;

const [, , cmd = 'help', ...argv] = process.argv;
const flags = Object.fromEntries(
  argv
    .filter((arg) => arg.startsWith('--'))
    .map((arg) => {
      const [name, value] = arg.slice(2).split('=');
      return [name, value ?? true];
    }),
);
const positional = argv.filter((arg) => !arg.startsWith('--'));

async function main() {
  switch (cmd) {
    case 'build':
      return cmdBuild();
    case 'serve':
      return cmdServe();
    case 'status':
      return cmdStatus();
    case 'wait':
      return cmdWait();
    case 'explain':
      return cmdExplain();
    case 'capture':
      return cmdCapture();
    case 'fixture':
      return cmdFixture();
    case 'snap':
      return cmdSnap();
    case 'test':
      return cmdTest();
    case 'lint':
      return cmdLint();
    case 'check':
      return cmdCheck();
    case 'verify-tag':
      return cmdVerifyTag(positional[0]);
    case 'release':
      return cmdRelease();
    default:
      return help();
  }
}

async function cmdBuild() {
  const stamp = await syncExtensionLib();
  const bundle = await build({ strict: !flags.lax });
  const { counts, unsupported, invalid, errors, dropped } = bundle.report;
  console.log(`bundle ${bundle.version} → ${bundle.outFile}`);
  const seed = await syncExtensionBundle(bundle);
  console.log(`dnr ${counts.networkApplied} (unsafe ${counts.unsafe ?? 0}, regex ${counts.regex ?? 0}) · css ${counts.hide}+${counts.proc}+${counts.style} · hosts ${counts.hosts} · lib ${stamp} · seed ${seed}`);
  for (const list of [unsupported, invalid, errors, dropped]) {
    for (const item of list) console.warn(`  ! ${item.key ?? item.rule?.meta?.key ?? ''} ${item.text ?? ''} ${item.reason ?? item.items?.map((i) => i.option).join(', ') ?? item.removedBy ?? ''}`.trimEnd());
  }
  if (bundle.report.failed) {
    console.error(`strict: сборка считается проваленной (${unsupported.length} неподдерживаемых, ${invalid.length} невалидных, ${errors.length} синтаксических)`);
    process.exitCode = 1;
  }
}

async function cmdServe() {
  const server = createRuleServer({ port: PORT });
  await server.start();
  const stop = () => {
    server.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function api(path, init) {
  let response;
  try {
    response = await fetch(BASE + path, init);
  } catch {
    throw new Error(`сервер не отвечает на ${BASE} — запусти npm run serve`);
  }
  if (!response.ok && response.status !== 304) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function cmdStatus() {
  const status = await api('/status');
  const local = await buildLocal();
  console.log(`сервер ${BASE}`);
  console.log(`версия ${status.version} · сборок ${status.rebuilds} · локальная ${local.version} ${local.version === status.version ? '=' : '≠'}`);
  for (const ack of status.acks) {
    const fresh = ack.version === status.version;
    console.log(`  ${fresh ? 'ok' : '!!'} ${ack.clientId}: ${ack.version} dnr=${ack.applied?.dnr ?? '?'} css=${ack.applied?.css ?? '?'}${ack.rejected?.length ? ` отклонено=${ack.rejected.length}` : ''} ${ago(Date.now() - ack.at)}`);
  }
  if (!status.acks.length) console.log('  расширение не подключено (chrome://extensions → Load unpacked → extension/)');
}

async function cmdWait() {
  const timeout = Number(flags.timeout ?? 60_000);
  const local = await buildLocal();
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const status = await api('/status');
      lastError = null;
      const ack = status.acks.find((entry) => entry.clientId === (flags.client ?? 'ublk-extension'));
      if (ack?.version === local.version) {
        const rejected = ack.rejected?.length ?? 0;
        console.log(`применено: ${local.version} (dnr ${ack.applied?.dnr ?? '?'}, css ${ack.applied?.css ?? '?'}, отклонено ${rejected})`);
        if (rejected) console.error(JSON.stringify(ack.rejected, null, 1));
        process.exitCode = rejected ? 1 : 0;
        return;
      }
    } catch (error) {
      lastError = String(error.message ?? error);
    }
    await sleep(700);
  }
  console.error(`расширение не подтвердило версию ${local.version} за ${timeout} мс${lastError ? `: ${lastError}` : ''}`);
  process.exitCode = 1;
}

async function cmdExplain() {
  const target = positional[0] ?? flags.url;
  if (!target) throw new Error('объяснить что? ublk explain <url>');
  const bundle = await buildLocal();
  const host = flags.host ?? safeHost(target);
  const network = explainUrl(bundle.dnrRules, bundle.ruleMeta, target);
  const cosmetic = resolveCosmetic(bundle.cosmetic, host ?? '');
  console.log(JSON.stringify({
    version: bundle.version,
    url: target,
    host,
    network: { action: network.action, rule: network.rule?.text ?? null, key: network.rule?.key ?? null },
    cosmetic: {
      hide: cosmetic.hide.map((entry) => entry.text ?? entry.selector),
      proc: cosmetic.proc.map((entry) => entry.text ?? entry.selector),
      style: cosmetic.style.map((entry) => entry.text ?? entry.selector),
      unhide: cosmetic.unhide.map((entry) => entry.selector),
    },
  }, null, 1));
}

async function cmdCapture() {
  const target = positional[0];
  if (!target) throw new Error('ublk capture <url> [--name slug] [--wait=2500] [--scroll]');
  const result = await captureSite(target, {
    name: typeof flags.name === 'string' ? flags.name : undefined,
    wait: Number(flags.wait ?? 2500),
    scroll: Boolean(flags.scroll),
  });
  console.log(`sites/${result.slug} ← ${result.title} (${result.requests} запросов, ${(result.bytes / 1024).toFixed(0)} КБ)`);
  console.log(`далее: ublk snap ${result.slug} --update && ublk test --all`);
}

async function cmdFixture() {
  const name = positional[0];
  if (!name || typeof flags.url !== 'string') throw new Error('ublk fixture <slug> --url=<адрес> --html=<файл> [--requests=<json>] [--title=…]');
  const dir = join(SITES, name);
  await mkdir(dir, { recursive: true });
  const html = typeof flags.html === 'string' ? await readFile(flags.html, 'utf8') : await readFile(join(dir, 'page.html'), 'utf8');
  await writeFile(join(dir, 'page.html'), html, 'utf8');
  const requests = typeof flags.requests === 'string' ? JSON.parse(await readFile(flags.requests, 'utf8')) : fallbackRequests(html);
  await writeFile(join(dir, 'requests.json'), `${JSON.stringify(requests, null, 1)}\n`, 'utf8');
  await writeFile(
    join(dir, 'meta.json'),
    `${JSON.stringify({ url: flags.url, title: flags.title ?? '', capturedAt: new Date().toISOString(), source: 'mcp' }, null, 1)}\n`,
    'utf8',
  );
  if (!existsSync(join(dir, 'guards.json'))) {
    await writeFile(join(dir, 'guards.json'), `${JSON.stringify(['h1', 'h2', 'main', 'article'].map((sel) => `sel:${sel}`), null, 1)}\n`, 'utf8');
  }
  console.log(`sites/${name}: ${html.length} байт, ${requests.length} запросов`);
}

function fallbackRequests(html) {
  const urls = new Set();
  for (const match of html.matchAll(/(?:src|href|poster|data-src)="([^"]+)"/g)) {
    try {
      urls.add(new URL(match[1], 'https://example.invalid').href);
    } catch {
      /* относительные мусорные ссылки не нужны в снапшоте */
    }
  }
  return [...urls].map((url) => ({ url, type: 'other' }));
}

async function cmdSnap() {
  const bundle = await buildLocal();
  const results = await runAll(bundle, { filter: positional[0] ?? '--all', update: true });
  for (const site of results) {
    console.log(`${site.name}: правил ${site.current.cosmetic.rules.length}, узлов ${site.current.cosmetic.rendered}, блок ${site.current.network.blocked.length}/${site.current.network.blocked.length + site.current.network.allowed.length}`);
  }
  console.log(`снапшотов: ${results.length} → tests/snapshots/`);
}

async function cmdTest() {
  const bundle = await buildLocal();
  const results = await runAll(bundle, { filter: positional[0] ?? '--all' });
  let failed = 0;
  for (const site of results) {
    const label = site.status === 'failed' ? 'FAIL' : site.status === 'recorded' ? 'NEW ' : 'ok  ';
    console.log(`${label} ${site.name}`);
    for (const failure of site.failures ?? []) console.error(`     ✗ ${failure}`);
    for (const note of site.notes ?? []) console.log(`     · ${note}`);
    if (site.status === 'failed') failed += 1;
  }
  console.log(`${results.length - failed}/${results.length} сайтов зелёные (bundle ${bundle.version})`);
  if (failed) process.exitCode = 1;
}

async function cmdLint() {
  const bundle = await buildLocal();
  const report = await lintRules(bundle);
  if (flags.json) return console.log(JSON.stringify(report, null, 1));
  console.log(formatLint(report));
  if (report.dead.length || report.redundant.length) {
    console.log('\nмёртвые и перекрытые правила — кандидаты на удаление из rules/');
    process.exitCode = 1;
  }
}

async function cmdCheck() {
  const sync = await checkExtensionLib();
  const seed = await checkExtensionSeed();
  const version = seed.ok ? (JSON.parse(await readFile(join(ROOT, 'dist', 'bundle.json'), 'utf8')).version) : null;
  console.log(sync.ok ? `extension/lib синхронен (${sync.expected})` : `extension/lib устарел: ${sync.missing ?? 'нужен npm run build'}`);
  console.log(seed.ok ? `extension/bundle.json — бандл ${version}` : 'extension/bundle.json устарел: нужен npm run build');
  process.exitCode = sync.ok && seed.ok ? 0 : 1;
}

async function buildLocal() {
  await syncExtensionLib();
  return compileSources(await collectSources(), { strict: Boolean(flags.strict) });
}

function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function ago(ms) {
  if (ms < 5_000) return 'только что';
  if (ms < 60_000) return `${Math.round(ms / 1000)} с назад`;
  return `${Math.round(ms / 60_000)} мин назад`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function versionedFiles() {
  return [join(ROOT, 'package.json'), join(ROOT, 'extension', 'manifest.json')];
}

async function cmdVerifyTag(tag) {
  if (!tag) throw new Error('ublk verify-tag v1.2.3');
  const version = tag.replace(/^v/, '');
  const files = versionedFiles();
  const values = await Promise.all(files.map(async (file) => (await readJson(file)).version));
  const bad = files.filter((file, index) => values[index] !== version);
  if (bad.length) {
    console.error(`тег ${tag} не совпадает с версиями:`);
    for (const file of bad) console.error(`  ${file}: ${(await readJson(file)).version}`);
    process.exit(1);
  }
  console.log(`тег ${tag} = версия в ${files.length} файлах`);
}

async function cmdRelease() {
  const version = positional[0];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('ublk release 0.1.0 [--dry] [--no-push]');
  const tag = `v${version}`;
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD')[0];
  if (git('tag', '-l', tag).length) throw new Error(`тег ${tag} уже существует`);

  const files = versionedFiles();
  const current = await Promise.all(files.map(async (file) => (await readJson(file)).version));
  const diff = files.map((file, index) => `${relative(ROOT, file)}: ${current[index]} → ${version}`);
  if (flags.dry) {
    console.log(`dry-run ${tag} на ${branch}: ${diff.join(', ')}`);
    console.log(flags.noPush ? 'без push' : `будет push origin ${branch} и ${tag}`);
    return;
  }

  const status = git('status', '--porcelain');
  const touched = files.map((file) => relative(ROOT, file).replaceAll('\\', '/'));
  const foreign = status.filter((line) => !touched.some((file) => line.includes(file)));
  if (foreign.length) throw new Error(`в дереве есть незакоммиченное — сначала коммить:\n  ${foreign.join('\n  ')}`);

  for (const file of files) {
    const json = await readJson(file);
    json.version = version;
    await writeFile(file, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  }
  console.log(diff.join('\n'));

  await runVerify();
  exec('git', ['add', ...touched]);
  if (git('diff', '--cached', '--name-only').length) exec('git', ['commit', '-m', `release ${tag}`]);
  else console.log(`версия ${version} уже записана — коммит не нужен`);
  exec('git', ['tag', '-a', tag, '-m', `Ublock Rulesync ${version}`]);
  if (flags.noPush) return console.log(`${tag} создан локально, push не делался`);
  exec('git', ['push', 'origin', branch]);
  exec('git', ['push', 'origin', tag]);
  console.log(`${tag} отправлен — Actions соберёт ublk-extension-${tag}.zip в релиз`);
}

async function runVerify() {
  const steps = [['node', ['--test']], ['node', [join(ROOT, 'bin', 'ublk.js'), 'build']], ['node', [join(ROOT, 'bin', 'ublk.js'), 'test']], ['node', [join(ROOT, 'bin', 'ublk.js'), 'lint']]];
  for (const [command, args] of steps) {
    const output = exec(command, args, { capture: true });
    console.log(`$ ${command} ${args.join(' ')}\n${output.trimEnd()}`);
  }
}

function git(...args) {
  return exec('git', args, { capture: true }).split('\n').filter(Boolean);
}

function exec(command, args, { capture = false } = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} → ${result.status}: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return capture ? result.stdout : (result.stdout || '').trim();
}

function help() {
  console.log(`ublk — компилятор и хот-релоад правил

  build                 rules/ → dist/bundle.json + extension/lib (--lax не валить на unsupported)
  serve                 сервер правил на ${BASE}, следит за rules/
  status                какая версия на сервере и что подтвердили клиенты
  wait                  ждать ack расширения о текущей версии (--timeout=, --client=)
  explain <url>         какое правило NETWORK/COSMETIC бьёт по url (--host=)
  capture <url>         снять живую страницу в sites/<slug>/ (--name, --wait, --scroll)
  fixture <slug>        записать снятую через MCP страницу (--url= --html= --requests=)
  snap [slug|--all]     записать снапшоты DOM+сеть для всех страниц
  test  [slug|--all]    сравнить с снапшотами: регресс правил, переблокировка, провалившиеся сети
  lint                  мёртвые/дубликаты/перекрытые более общими правила
  check                 синхронность extension/lib с shared/
  release <версия>      версия в package.json+manifest, коммит, аннотированный тег, push (--dry, --no-push)
  verify-tag <тег>      сверка тега с версиями (используется в CI)

поток: capture → test (красный) → правка rules/ → test (зелёный) → serve + wait → браузер обновился сам`)
}

main().catch((error) => {
  console.error(flags.debug ? String(error?.stack ?? error) : `ошибка: ${error?.message ?? error}`);
  process.exit(1);
});
