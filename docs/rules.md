# Поддерживаемый синтаксис

Правила пишутся в синтаксисе uBlock/adblock plus. Сборка строгая: всё, что не перечислено ниже,
останавливает `npm run build` с указанием строки и причины — молча не игнорируется ничего.

## Сетевой слой → declarativeNetRequest

| Конструкция | Компилируется в | Примечание |
| --- | --- | --- |
| `\|\|domain^` | `condition.urlFilter` | `\|\|` = начало адреса после схемы |
| `/path`, `path^segment`, `*`, `\|` в начале/конце | `condition.urlFilter` | якоря и маски переносятся как есть |
| `/regex/`, `/$$regex$$` | `condition.regexFilter` | RE2; ≤1000 правил, <2 КБ после компиляции |
| `@@\|\|domain^` | правило `allow`, приоритет 10 000 | исключение всегда бьёт блок |
| `$important` | приоритет 1 000 000 | блок важнее исключения |
| `$badfilter` | удаляет равное ему правило | сверяется фильтр и набор опций |
| `$script, $image, $stylesheet, $font, $subdocument, $xmlhttprequest, $websocket, $ping, $other …` | `resourceTypes` / `excludedResourceTypes` | без опций блокируется всё, кроме `main_frame` |
| `$third-party`, `$1p`, `$3p` | `condition.domainType` | сравнение по домену верхнего уровня |
| `$domain=shop.test,~m.shop.test` | `initiatorDomains` / `excludedInitiatorDomains` | `|`-список тоже принимается |
| `$to=`, `$denyallow=` | `requestDomains` / `excludedRequestDomains` | |
| `$redirect=noopjs\|noopcss\|nooppng\|noop\|abort` | `redirect.extensionPath` | ресурсы в `extension/assets/` |
| `$removeparam=имя` | `redirect.transform.removeParams` | срабатывает только если параметр в URL есть |
| `$match-case` | `isUrlFilterCaseSensitive` | |

Приоритеты: `important-блок 1 000 000` > `important-исключение 20 000` > `исключение 10 000` >
`блок 100` > `redirect/removeparam 50`. То есть сначала «разрешить/заблокировать», и только потом
подмена ресурса — `$redirect` не перекрывает обычный блок.

Не поддерживается и валит сборку: `$replace`, `$header`, `$csp`, `$permissions`, `$inline-script`,
`$cname`, `$docdomain`, `$method`, `$mp4`, `$qq`, `$strict1p/$strict3p`, а также `scriptlet`-синтаксис
`domain,path.js##window,1+abort`. Исключение — косметические опции области (`$elemhide`,
`$generichide`, `$specifichide`): они относятся к другому слою и тоже считаются ошибкой, чтобы не
тихонько потерять смысл правила.

## Косметический слой → CSS + инъекция

| Конструкция | Куда попадает | Как исполняется |
| --- | --- | --- |
| `##.selector` | `cosmetic.generic.hide` | `<style id="ublk-<ключ>">selector{display:none!important}` |
| `host.test##.selector` | `cosmetic.hosts['host.test'].hide` | то же, только для хоста и его поддоменов |
| `host,other##.selector` | в обе корзины | |
| `~excluded.test##.selector`, `host##.x,domain=~y` | поле `excludeHostnames` | правило снимается с исключённого хоста |
| `#@#.selector` | `unhide` | селектор убирается из hide/proc того же хоста |
| `##sel:upward(2)` | `proc` | шаги выполняются рантаймом, узел помечается `data-ublk` |
| `##sel:matches-path(/catalog)` | `proc` | условие пути проверяется до инъекции (`shared/payload.js`) |
| `##sel:style(min-height: 0 !important)` | `proc` + стиль | `setProperty(..., 'important')`, inline-стили страницы перебиваются |
| `host#$#.sel:style(...)` | `style` | отдельный `<style>`-лист с декларациями |

Атрибуция: у каждого правила свой `<style data-ublk-rule="<ключ>">` или `data-ublk="<ключ>"` на узле,
поэтому снапшот знает, какое правило какой узел скрыло. Один узел может быть скрыт несколькими
правилами — тогда lint предложит убрать лишнее.

Не поддерживается: `:has-text()`, `:if-class()`, `:if-attr()`, `:if-text()`, `:matches-css()`,
`:xpath()`, `:remove()`, `:not-selector()` и косметика внутри сетевой строки (`||x^$elemhide`).
`:has()` отсутствует намеренно: переписанный селектор ломает атрибуцию узла в снапшоте
и требует полноценного парсера CSS.

## Проверка правила

    node bin/ublk.js explain https://ad.example/x.js --host=shop.test   # кто победил и почему
    node bin/ublk.js snap news-site --update && node bin/ublk.js test   # эффект на всех страницах
    node bin/ublk.js lint                                               # мёртвые/перекрытые/лишние

`explain` берёт собранный бандл и показывает действие для URL и полный набор косметики для хоста —
это тот же код, что исполняется в расширении (`shared/match.js`), а не отдельная реализация.

## Формат тестовой страницы

    sites/<slug>/page.html      сериализованный DOM (capture или MCP)
    sites/<slug>/meta.json      { url, title, capturedAt, source }
    sites/<slug>/requests.json  [{ url, type }] — тип из Playwright, маппится на DNR resourceTypes
    sites/<slug>/guards.json    ["sel:h1", "sel:.price", "<ключ узла>"] — что обязано остаться видимым

Гарды — единственное место, где смысл задаёт человек: правило может скрывать всё, что угодно,
но перечисленные селекторы должны выжить. Если гард стал невидим, тест красный, даже если
«реклама исчезла».
