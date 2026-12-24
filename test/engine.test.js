import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRules, splitFilterAndOptions, classifyCosmeticPattern } from '../engine/parse.js';
import { applyBadfilters, toDnrRules, explainUrl } from '../engine/dnr.js';
import { toCosmeticBundle, parseProcedural } from '../engine/css.js';
import { filterToRegExp, hostMatches, resolveCosmetic } from '../shared/match.js';
import { compileSources } from '../engine/build.js';
import { cosmeticForHost } from '../shared/payload.js';

const network = (text) => parseRules(text).rules;

test('пропуск: без опций блокируются все типы, кроме main_frame', () => {
  const [rule] = network('||ads.example.com^');
  assert.deepEqual(rule.condition.urlFilter, '||ads.example.com^');
  assert.deepEqual(rule.condition.excludedResourceTypes, ['main_frame']);
  assert.equal(rule.classification, 'block');
});

test('опции third-party и типов ресурсов', () => {
  const [rule] = network('||x.example^$third-party,script,image');
  assert.equal(rule.condition.domainType, 'thirdParty');
  assert.deepEqual(rule.condition.resourceTypes, ['script', 'image']);
});

test('~image превращается в excludedResourceTypes', () => {
  const [rule] = network('||x.example^$~image,~script');
  assert.deepEqual(rule.condition.excludedResourceTypes.sort(), ['image', 'script']);
});

test('@@ исключение получает action allow и приоритет выше', () => {
  const [rule] = network('@@||cdn.example^$image');
  assert.equal(rule.action, 'allow');
  assert.ok(rule.priority > 100);
  assert.equal(rule.classification, 'exception');
});

test('domain= с инверсией идёт в initiator/excludedInitiator', () => {
  const [rule] = network('||t.example^$domain=shop.ru|~m.shop.ru');
  assert.deepEqual(rule.condition.initiatorDomains, ['shop.ru']);
  assert.deepEqual(rule.condition.excludedInitiatorDomains, ['m.shop.ru']);
});

test('removeparam делает unsafe redirect с transform', () => {
  const [rule] = network('||s.example/item$removeparam=utm_source|utm_medium');
  assert.equal(rule.action, 'redirect');
  assert.equal(rule.classification, 'unsafe');
  assert.deepEqual(rule.actionPayload.redirect.transform.removeParams, ['utm_source', 'utm_medium']);
});

test('redirect=noopjs указывает на ресурс расширения', () => {
  const [rule] = network('||track.example/v.gif$redirect=noopjs');
  assert.equal(rule.actionPayload.redirect.extensionPath, 'assets/noop.js');
});

test('badfilter снимает правило с тем же фильтром', () => {
  const rules = network('||dup.example^\n||dup.example^$badfilter');
  const { survivors, dropped } = applyBadfilters(rules);
  assert.equal(dropped.length, 1);
  assert.equal(survivors.length, 0);
});

test('badfilter с опциями снимает только совпадающую вариацию', () => {
  const rules = network('||k.example^$script\n||k.example^$image\n||k.example^$badfilter,script');
  const { survivors } = applyBadfilters(rules);
  assert.equal(survivors.length, 1);
  assert.deepEqual(survivors[0].condition.resourceTypes, ['image']);
});

test('regex-фильтры распознаются в обоих синтаксисах', () => {
  const [slash] = network('/ad[0-9]+\\.js$/');
  const [dollar] = network('/$$banner\\d+$$/$script');
  assert.equal(slash.condition.regexFilter, 'ad[0-9]+\\.js$');
  assert.equal(dollar.condition.regexFilter, 'banner\\d+');
  assert.equal(slash.regex, true);
});

test('неизвестная опция помечается как unsupported, а не игнорируется', () => {
  const [rule] = network('||q.example^$totally-unknown=1');
  assert.equal(rule.unsupported.length, 1);
  assert.equal(rule.unsupported[0].option, 'totally-unknown=1');
});

test('косметика: селектор и хост', () => {
  const [rule] = network('example.com##.promo:has(> img)');
  assert.equal(rule.layer, 'cosmetic');
  assert.deepEqual(rule.hostnames, ['example.com']);
  assert.equal(rule.mode, 'css');
});

test('косметика без хоста идёт в generic', () => {
  const [rule] = network('##.global-ad');
  assert.deepEqual(rule.hostnames, []);
});

test('#@# отмена recorded как unhide', () => {
  const rules = network('example.com##.ad\nexample.com#@#.ad');
  const bundle = toCosmeticBundle(rules.filter((r) => r.layer === 'cosmetic'));
  assert.deepEqual(bundle.hosts['example.com'].unhide.map((entry) => entry.selector), ['.ad']);
  assert.equal(bundle.hosts['example.com'].hide.length, 1);
});

test(':upward() собирается в procedural steps', () => {
  const rules = network('shop.example##.banner:upward(2)');
  const bundle = toCosmeticBundle(rules.filter((r) => r.layer === 'cosmetic'));
  const [proc] = bundle.hosts['shop.example'].proc;
  assert.deepEqual(proc.steps, [{ op: 'selector', arg: '.banner' }, { op: 'upward', arg: '2' }]);
});

test('неподдерживаемый процедурный селектор попадает в problems', () => {
  const rules = network('shop.example##div:has-text("Реклама")');
  const bundle = toCosmeticBundle(rules.filter((r) => r.layer === 'cosmetic'));
  assert.equal(bundle.problems.length, 1);
  assert.match(bundle.problems[0].reason, /процедурный селектор/);
});

test('parseProcedural разбирает цепочку шагов', () => {
  assert.deepEqual(parseProcedural('.a:upward(1):matches-path(/x/)'), [
    { op: 'selector', arg: '.a' },
    { op: 'upward', arg: '1' },
    { op: 'matches-path', arg: '/x/' },
  ]);
});

test('classifyCosmeticPattern различает css и procedural', () => {
  assert.equal(classifyCosmeticPattern('div > .ad').mode, 'css');
  assert.equal(classifyCosmeticPattern('.a:has(.b)').mode, 'css');
  assert.equal(classifyCosmeticPattern('.a:upward(2)').mode, 'procedural');
  assert.equal(classifyCosmeticPattern('.a:xpath(./..)').mode, 'unsupported');
});

test('splitFilterAndOptions не режет URL с долларом в пути', () => {
  assert.deepEqual(splitFilterAndOptions('||example.com/price$tag'), ['||example.com/price$tag', null]);
  assert.deepEqual(splitFilterAndOptions('||example.com^$script'), ['||example.com^', 'script']);
});

test('filterToRegExp понимает ||, ^ и *', () => {
  assert.ok(filterToRegExp('||example.com^').test('https://a.example.com/x.js'));
  assert.ok(!filterToRegExp('||example.com^').test('https://notexample.com/'));
  assert.ok(filterToRegExp('||example.com/ad*.js').test('https://example.com/ad-async.js'));
  assert.ok(filterToRegExp('||example.com^|').test('https://example.com'));
});

test('hostMatches покрывает поддомены и исключения', () => {
  assert.ok(hostMatches('a.b.example.com', ['example.com']));
  assert.ok(!hostMatches('evil.com', ['example.com']));
  assert.ok(!hostMatches('m.example.com', ['example.com'], ['m.example.com']));
});

test('toDnrRules выдаёт числовые уникальные id и чистые правила', () => {
  const rules = network('||a.example^\n||b.example^');
  const { dnr } = toDnrRules(rules);
  assert.equal(dnr.length, 2);
  assert.equal(new Set(dnr.map((r) => r.id)).size, 2);
  assert.deepEqual(Object.keys(dnr[0]).sort(), ['action', 'condition', 'id', 'priority']);
});

test('объяснение URL показывает победившее правило', () => {
  const rules = network('||d.example^\n@@||d.example/free.js');
  const { dnr, index } = toDnrRules(rules);
  const blocked = explainUrl(dnr, index, 'https://d.example/ad.js');
  const allowed = explainUrl(dnr, index, 'https://d.example/free.js');
  assert.equal(blocked.action, 'block');
  assert.equal(allowed.action, 'allow');
});

test('compileSources собирает отчёт и версию', () => {
  const bundle = compileSources([{ name: 'a.txt', text: '||one.example^\ntwo.example##.ad' }]);
  assert.equal(bundle.report.counts.networkApplied, 1);
  assert.equal(bundle.report.counts.hide, 1);
  assert.match(bundle.version, /^[0-9a-f]{12}$/);
  assert.equal(bundle.report.failed, false);
});

test('compileSources в strict-режиме валится на неподдерживаемом синтаксисе', () => {
  const bundle = compileSources([{ name: 'a.txt', text: '||x.example^$cname\nshop.example##div:has-text("ad")' }]);
  assert.equal(bundle.report.failed, true);
  assert.ok(bundle.report.unsupported.length >= 1);
  assert.ok(bundle.report.invalid.length >= 1);
});

test('комментарии и заголовки списков не становятся правилами', () => {
  const { rules, errors } = parseRules('! comment\n[easylist]\n\n||real.example^');
  assert.equal(rules.length, 1);
  assert.equal(errors.length, 0);
});

test('звёздочка в хостах косметики означает любой сайт', () => {
  const [rule] = network('*##.anywhere');
  assert.deepEqual(rule.hostnames, []);
});

test('resolveCosmetic наследует правила по поддоменам и применяет unhide', () => {
  const rules = network([
    'example.com##.promo',
    'm.example.com##.mobile-only',
    'example.com#@#.promo',
    'other.test##.keep',
  ].join('\n')).filter((rule) => rule.layer === 'cosmetic');
  const bundle = toCosmeticBundle(rules);
  const resolved = resolveCosmetic({ generic: bundle.generic, hosts: bundle.hosts }, 'shop.example.com');
  assert.deepEqual(resolved.hide, []);
  const mobile = resolveCosmetic({ generic: bundle.generic, hosts: bundle.hosts }, 'm.example.com');
  assert.deepEqual(mobile.hide.map((entry) => entry.selector), ['.mobile-only']);
  assert.deepEqual(resolveCosmetic({ generic: bundle.generic, hosts: bundle.hosts }, 'a.other.test').hide.map((e) => e.selector), ['.keep']);
});

test('исключение хоста в правиле скрывает его только на этом хосте', () => {
  const rules = network('example.com,~m.example.com##.only-desktop').filter((r) => r.layer === 'cosmetic');
  const bundle = toCosmeticBundle(rules);
  const view = { generic: bundle.generic, hosts: bundle.hosts };
  assert.deepEqual(resolveCosmetic(view, 'shop.example.com').hide.map((e) => e.selector), ['.only-desktop']);
  assert.deepEqual(resolveCosmetic(view, 'm.example.com').hide, []);
});

test('лимит небезопасных правил превышает норму и попадает в problems', () => {
  const text = Array.from({ length: 5001 }, (_, i) => `||u${i}.example^$redirect=noopjs`).join('\n');
  const { problems, stats } = toDnrRules(parseRules(text).rules);
  assert.equal(stats.unsafe, 5001);
  assert.ok(problems.some((problem) => /небезопасных/.test(problem.reason)));
});

test('лимит regex-правил попадает в problems', () => {
  const text = Array.from({ length: 1001 }, (_, i) => `/$$a${i}$$/`).join('\n');
  const { problems, stats } = toDnrRules(parseRules(text).rules);
  assert.equal(stats.regex, 1001);
  assert.ok(problems.some((problem) => /regex/.test(problem.reason)));
});

test('учёт регистра в urlFilter применяется к матчеру', () => {
  assert.ok(!filterToRegExp('||Example.COM/AD', { caseSensitive: true }).test('https://example.com/ad'));
  assert.ok(filterToRegExp('||Example.COM/AD').test('https://example.com/ad'));
});

test('redirect и removeparam не перекрывают обычный блок', () => {
  const { dnr, index } = toDnrRules(parseRules('*$removeparam=igshid\n||ads.example/ad.js\n||ads.example/tag.js$redirect=noopjs\n||ads.example/tag.js').rules);
  assert.equal(explainUrl(dnr, index, 'https://ads.example/ad.js').action, 'block');
  assert.equal(explainUrl(dnr, index, 'https://ads.example/tag.js').action, 'block');
  assert.equal(explainUrl(dnr, index, 'https://other.example/page.js?igshid=abc').action, 'redirect');
  assert.equal(explainUrl(dnr, index, 'https://other.example/page.js').action, 'no-rule');
});

test(':matches-path проверяется и на относительном пути страницы', () => {
  const bundle = compileSources([{ name: 'c.txt', text: 'shop.test##.promo:matches-path(/catalog)\nshop.test##.footer:style(color: red)' }]);
  const inCatalog = cosmeticForHost(bundle, 'shop.test', '/catalog?sort=price');
  const inCart = cosmeticForHost(bundle, 'shop.test', 'https://shop.test/cart');
  assert.deepEqual(inCatalog.jobs.map((job) => job.steps[0].arg), ['.promo', '.footer']);
  assert.deepEqual(inCart.jobs.map((job) => job.steps[0].arg), ['.footer']);
});

test(':style чистит !important и сохраняет значения с двоеточием', () => {
  const bundle = compileSources([{ name: 'c.txt', text: 'shop.test##.banner:style(background: url(http://x/i.png) !important; min-height: 0 !important)' }]);
  const [job] = cosmeticForHost(bundle, 'shop.test', '/page').jobs;
  assert.deepEqual(job.style, [['background', 'url(http://x/i.png)'], ['min-height', '0']]);
});

test('контекст запроса: тип ресурса и сторонность участвуют в матчинге', () => {
  const { dnr, index } = toDnrRules(parseRules('||cnt.example^$script\n||mc.example^$third-party').rules);
  assert.equal(explainUrl(dnr, index, 'https://cnt.example/a.js', { type: 'script' }).action, 'block');
  assert.equal(explainUrl(dnr, index, 'https://cnt.example/a.gif', { type: 'image' }).action, 'no-rule');
  assert.equal(explainUrl(dnr, index, 'https://mc.example/w', { type: 'image', documentHost: 'shop.mc.example' }).action, 'no-rule');
  assert.equal(explainUrl(dnr, index, 'https://mc.example/w', { type: 'image', documentHost: 'other.test' }).action, 'block');
});
