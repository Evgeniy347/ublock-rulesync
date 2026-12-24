import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SITES, launchChrome, defaultGuardSelectors } from '../tests/harness.js';

function slugFor(url) {
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^www\./, '').replace(/[^a-z0-9]+/gi, '-');
  const path = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/[^a-z0-9]+/gi, '-').slice(0, 40);
  return [host, path].filter(Boolean).join('__').toLowerCase();
}

export async function captureSite(url, { name, wait = 2500, scroll = false, headers } = {}) {
  const slug = name ?? slugFor(url);
  const dir = join(SITES, slug);
  const browser = await launchChrome();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ru-RU', extraHTTPHeaders: headers });
  const page = await context.newPage();

  const seen = new Map();
  page.on('request', (request) => {
    const target = request.url();
    if (!/^https?:/.test(target) || seen.has(target)) return;
    seen.set(target, { url: target, type: request.resourceType() });
  });

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(wait);
    if (scroll) {
      await page.evaluate(async () => {
        for (let y = 0; y < document.body.scrollHeight; y += 700) {
          window.scrollTo(0, y);
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      });
      await page.waitForTimeout(1200);
    }
    const html = await page.content();
    const title = await page.title();
    const finalUrl = page.url();

    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'page.html'), html, 'utf8');
    await writeFile(
      join(dir, 'meta.json'),
      `${JSON.stringify({ url: finalUrl, originUrl: url, title, capturedAt: new Date().toISOString() }, null, 1)}\n`,
      'utf8',
    );
    await writeFile(join(dir, 'requests.json'), `${JSON.stringify([...seen.values()], null, 1)}\n`, 'utf8');
    await writeFile(join(dir, 'guards.json'), `${JSON.stringify(defaultGuardSelectors(), null, 1)}\n`, 'utf8');
    return { slug, dir, title, requests: seen.size, bytes: html.length };
  } finally {
    await context.close();
    await browser.close();
  }
}
