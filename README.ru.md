<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v3.0.0 Architecture" width="100%" />

# Cairn

**Нативный для Linux мульти-ядерный браузер для ИИ-агентов и Chrome/CDP-хост, совместимый с harness `ego-browser`.**

Cairn объединяет движки без Chrome (`FastHttpDomEngine`) и изолированные SPA-ядра (`WorkerSpaEngine`: `process` / опциональный `thread`) с нативной оболочкой `cairn-shell` на базе Castlabs Electron, постоянным Chrome/CDP, `RemoteCdp`, `FirefoxBiDi` и внешними процессами `ExternalProc` — предоставляя эластичную изоляцию `Profile × Space`, инкрементальные `diff`-снимки, спекулятивный CoW `fork()` с `HostWriteBarrier`, самовосстанавливающиеся причинные плейбуки (`CausalPlaybookStoreV2`), контур автоматизации (`record`/`schedule`/`teleport`/`archive`/`export`), офлайн-студию `cairn://3d` и MCP-сервер с 18 инструментами включая `threejs_devtools` при строго **1 runtime-зависимости (`acorn`)**.

[![Version v3.0.0](https://img.shields.io/badge/version-v3.0.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Matrix 5/5 4B | 6/6 Covert](https://img.shields.io/badge/matrix_bench-5%2F5_4B_%7C_6%2F6_Covert-34D399?style=flat-square&labelColor=0B0F19)](#подтверждённые-бенчмарки-и-e2e-аудит-внешних-клиентов-cli)
[![MCP 18 Tools](https://img.shields.io/badge/MCP-18_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Runtime Deps: 1 (acorn)](https://img.shields.io/badge/runtime_deps-1_(acorn)-2DD4BF?style=flat-square&labelColor=0B0F19)](package/cairn/package.json)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![Apache-2.0 License](https://img.shields.io/badge/license-Apache--2.0-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

<p>
  <a href="README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.pt.md">Português</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <b>Русский</b>
</p>

[Почему Cairn](#почему-нативный-cdpdom--agent-os-быстрее-computer-use) · [Архитектура и новинки `v3.0.0`](#4-уровневая-гибридная-архитектура-и-ключевые-улучшения-v300) · [Бенчмарки и Table 5](#подтверждённые-бенчмарки-и-e2e-аудит-внешних-клиентов-cli) · [Установка и запуск](#установка-и-использование-в-linux) · [Безопасность](#безопасность-ноль-телеметрии-и-совместимость)

</div>

---

## Почему нативный CDP/DOM + Agent-OS быстрее «Computer Use»

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Скриншотные агенты («Computer Use») тратят **`2 000–8 000 мс`** на каждый шаг на рендеринг пикселей, передачу изображений в LLM и угадывание координат клика. Cairn работает напрямую со структурированным деревом **Accessibility / DOM / Network** и компилирует повторяющиеся сценарии в детерминированные HTTP-плейбуки:

- **На порядки выше скорость**: тёплая навигация Tier-0 за **`1,16 мс`** `p50` (**`469,75x`** быстрее Chromium; холодная **`2,50 мс`** / **`228,71x`**), тёплый Tier-1 Process **`56,34 мс`** `p50` (холодный **`59,25 мс`** / **`9,65x`**), воспроизведение плейбука **`1,34 мс`** (`p50`, ускорение **`88,54x`** на горячем кэше и **`32,58x`** амортизированное на 100 запусках).
- **Кратная экономия токенов и шагов**: **`87,96%`** экономии токенов за 100 запусков (`59 196` сохранённых токенов, снижение с `673` до `68,96` токенов/запуск). В 6-сценарном бенчмарке Agent-OS (`bench:agent`) число ходов снижается в **`3,67x`** (`33 -> 9`), `tokens_v1` — в **`10,04x`** (`110 045 -> 10 965`), а композитный индекс эффективности достигает **`36,85x`**.
- **Спекулятивный CoW `fork()` + `HostWriteBarrier`**: клонирует изолированную VM-ветку за **`1,27 мс` `p50`** (**`0,96 мс`** в режиме `thread`), пока `HostWriteBarrier` перехватывает неидемпотентные запросы (`POST`/`PUT`/`PATCH`/`DELETE`), гарантируя **`0` случайных отправок на origin** при откате (`fork_discard`) и воспроизведение с `HttpOnly`-куки при фиксации (`fork_commit`).
- **Самовосстанавливающиеся причинные плейбуки (`CausalPlaybookStoreV2`)**: автоматически распознаёт `401`/`403`/`410` или дрейф схемы (`schema_drift`) и перезаписывает план (`125,2 мс` при `401` на 51-м запуске; `132,3 мс` при 3 нарушениях схемы), соблюдая хранение `0o700`/`0o600` без открытых секретов.

---

## 4-уровневая гибридная архитектура и ключевые улучшения `v3.0.0`

`HybridEngineRouter` направляет каждый переход к самому лёгкому движку и при необходимости повышает уровень с сохранением состояния через `PortableSessionBundle` (`HttpOnly`-куки, `localStorage`/`sessionStorage`, DOM-черновик и манифест `TaintBit`):

| Уровень / Движок | ID | Механизм и усиления | Когда выбирается |
| :--- | :--- | :--- | :--- |
| **Уровень 0** (`FastHttpDomEngine`) | `fast-http` | HTTP/DOM-парсер без Chrome (тёплый `1,16 мс` `p50`). Агностическое обнаружение **HTTP-200 Bot / Cookie / Anubis-PoW заглушек** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), классифицирующее их как `waf_or_challenge` без обхода. | Статические страницы, SSR, JSON-LD, документация. |
| **Уровень 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` (по умолчанию) или опциональный `isolationMode: "thread"` + `node:vm` + пространственная сетка `Layout2D` (`0,752 мс` `p50`) + причинная стабилизация `Quiescence` без холостых пауз + CoW `fork()` и `HostWriteBarrier`. | Гидратируемые SPA, формы, виртуальные списки и спекулятивные ветки. |
| **Уровень 2 Нативный** (`cairn-shell` / `ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `cairn-shell`, `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Нативная оболочка **`cairn-shell`** на базе Castlabs Electron, постоянный Linux Chrome через `--remote-debugging-pipe` (без TCP-порта), беззависимый RFC 6455 WebSocket (`remote-cdp`) и `FirefoxBiDiEngine` (Firefox `136+`) с изоляцией `storageKey`. | WebGL, сложные редакторы, OOPIF, скриншоты, авторизация или эскалация после `empty_dom`. |
| **Уровень 2 IPC** (`ExternalProcEngine`) | `external-proc` | Внешний протокол NDJSON `cairn-ext-v1` через `stdio` или Unix-сокет с очищенным окружением и watchdog. | Изоляция сторонних движков и лицензионный барьер. |

### Ключевые новинки `v3.0.0` (`v2.2.0`–`v3.0.0`)

- **Trusted Chrome Space, мост `DevToolsActivePort` и Dual-Lock Firewall (`v3.0.0`)**: `TrustedChromeBridge` через `ws://127.0.0.1`, чистый запуск системного Chrome без флагов и настроек, блокирующих вход, Trusted Chrome Handoff Bar, исправление синхронизации омнибокса и опциональный Google-маршрутизатор в `cairn-shell`.
- **Автономный Supply-Chain Governor (`v2.4.0`) и 5-уровневый Skill Governor (`v2.3.0`)**: аудит fail-closed (`src/supply-chain/`), lockfile SHA-256, поэтапное автообновление с карантином, декларативный реестр `plugins/backends.json`, `src/skill-governor/`, `cairn-camera-craft` (`plugins/cairn-video-studio` `6 -> 8` инструментов) и неинструментированный handoff RFC 8252.
- **Воспроизводимый 3D-инструментарий и Fight Director v2 (`v2.2.0`)**: декларативный `blender_build_assembly` (`14 -> 15` инструментов), разделённая арена 50/50 в `cairn://3d` с бинарным загрузчиком GLB 2.0 и `studioRecorder`, действия `qa_audit` / `studio_action` / `record_video` в `threejs_devtools`, и `cairn-fight-director` v2.0.0 (`1` зависимость времени выполнения: `acorn`).

<details>
<summary><strong>Предыдущий релиз <code>v2.1.0</code> (<code>threejs_devtools</code>, офлайн-студия <code>cairn://3d</code>, навыки Three.js и мост Blender)</strong></summary>

- **Нативный CDP MCP-инструмент `threejs_devtools` (17 -> 18 инструментов)**: 7 структурированных действий (`detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`) для инспекции и настройки сцен Three.js, React Three Fiber, WebGL и WebGPU по CDP (лимит JSON `128 KB`, fail-closed блокировка `EGO_POLICY_DENIED` для мутаций при `CAIRN_MCP_READONLY=1`).
- **Офлайн-вкладка 3D-студии WebGL2 PBR `cairn://3d` без CDN**: изолированная вкладка в `cairn-shell` без привилегий `preload-ui.cjs` и `UI_IPC`, с контрактом `window.__cairnThreeDevTools` v1, рендерингом по требованию (`idleDrawDelta === 0`), экспортом `GLB`/`OBJ`/`STL` и кнопкой быстрого запуска в AI Cockpit.
- **13 отобранных навыков Three.js r186 + `cairn-3d-toolchain`**: полное покрытие WebGL и WebGPU/TSL (`threejs-animation` .. `threejs-textures`) и единый рабочий процесс `cairn-3d-toolchain`, поставляемые во всех хостах плагинов.
- **Clean-room MIT мост Blender с изоляцией процессов (`plugins/cairn-3d-studio`, `7 -> 14` типизированных инструментов)**: добавляет 7 типизированных инструментов (`blender_probe`, `blender_scene_info`, `blender_create_primitive`, `blender_transform`, `blender_assign_pbr`, `blender_export_glb`, `blender_render_preview`), предохранитель `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` (fail-closed по умолчанию) и защиту цепочки поставок от 8 IOC StealC v2 (`CAIRN_BLENDER_IOC_BLOCKED`).

</details>

<details>
<summary><strong>Консолидированная база <code>v1.3.0</code>–<code>v2.0.0</code></strong></summary>

- **Панель AI Cockpit, опциональный системный трей и `@cairn/3d-studio` (`v2.0.0`)**: zero-trust loopback LLM-мост (`Ctrl+Shift+A`, темы `Obsidian`/`Paper`, буфер на `200` сообщений), `--tray` / `CAIRN_TRAY=1`, автономный плагин без зависимостей `@cairn/3d-studio` (`plugins/cairn-3d-studio`, исключён из `.deb`) и ускорение критических путей (`1,805x–69,001x` кэш 3D Studio, `1,244x` омнибокс, `5.1x` `buildSnapshotResult`, `1,552+` core + `77` shell + `16` 3D Studio + `40` plugin тестов).
- **Нативный `cairn-shell` на Castlabs Electron и изоляция окон (`v1.9.0`)**: по-оконная изоляция и профиль AppArmor 4.0; фильтр AXTree `opacity < 0.05` (`P0-1`); эргономика `task.finish()`, `waitForFunction(fn, opts)` и `doctor --json` (`P0-2`); санитайзер многострочных OAuth-URL (`P0-4`); ленивое восстановление сессий строго для `shared`/`profile` (`P1-1`); и автодополнение в омнибоксе с **`0`** новых IPC-каналов и строго **`1`** runtime-зависимостью (`acorn`).

</details>

---

## Подтверждённые бенчмарки и E2E-аудит внешних клиентов CLI

<div align="center">

<img src="docs/assets/cairn-v16-competitor-matrix.svg" alt="Cairn Cross-Competitor & Cross-Paradigm Matrix" width="100%" />

</div>

### Table 5 · E2E-аудит возможностей внешними агентскими CLI (`LIVE`, установленный `.deb` `cairn 1.8.0`, `2026-12-08`)

<sub>Независимые агентские CLI управляли установленным `/usr/bin/cairn` (`1.8.0`, нативный `cairn-shell`) в изолированном `Xvfb` + эфемерных каталогах состояния против локальных динамических HTTP-фикстур с nonce (`CLI/doctor`, каскад из 2 окон/`--focus`/конфликт с кодом `2`/`theme aurora`, реальный Chromium JS + `POST /api/verify` + арифметика фильтруемой таблицы, 17-инструментный MCP stdio handshake и выход с `0` фоновых процессов; Kimi также протестировал скрытые ловушки в живом Tier-2 `page.snapshot()`).</sub>

| CLI-клиент и модель | Базовые 14 проверок | Расширенный итог | Шаги / Вызовы | Токены (`In [Uncached + Cache]` + `Out`) | Время | Подтверждённые результаты и замечания |
| :--- | :---: | :---: | :---: | :--- | ---: | :--- |
| **Kimi CLI `2.9.0`**<br><sub>`deepseek/deepseek-v4.1-flash-1017`</sub> | **`14/14`**<br><sub>100%</sub> | **`15/16`**<br><sub>93.8%</sub> | 20 steps<br><sub>29 bash calls</sub> | `786,013` `[71,261 + 714,752]` + `7,940`<br><sub>`793,953` всего · `90.9%` cache read</sub> | **71.2&nbsp;s** turn<br><sub>74.1&nbsp;s CLI · 54.5&nbsp;s LLM</sub> | Пройдены CLI/doctor (`19 ok/1 warn/0 fail`), каскад 2 окон, JS/форма/`POST` (`BETA`), сумма каталога (`495`), `17` MCP-инструментов и `0` процессов; выявлена **1/3 утечка AXTree** (`opacity:0.001`) и замечания по SDK/`doctor --json` (**исправлено в `v1.9.0`: `P0-1`, `P0-2`**). |
| **OpenCode `1.19.2`**<br><sub>`opencode/deepseek-v4.1-flash-free`</sub> | **`14/14`**<br><sub>100%</sub> | `14/14`<br><sub>100%</sub> | `--pure --auto`<br><sub>1 изолированный прогон</sub> | — *(не выводится CLI-клиентом)* | **96.3&nbsp;s**<br><sub>CLI wall</sub> | Пройдены все 14 базовых проверок (`Chrome/156.0.8078.109` на `/`, `/form`, `/catalog`, `POST /api/verify`, `17` MCP-инструментов, `0` процессов); зафиксировано предупреждение об устаревании `EGO_LINUX_STATE_DIR` → `CAIRN_LINUX_STATE_DIR`. |

### Ключевые показатели производительности (`v1.8.0` матрица и базовые ориентиры `v1.3.0`)

| Набор / Метрика | Измеренный результат | Условия и детали |
| :--- | :--- | :--- |
| **Локальный замкнутый тест `Qwen3.5-4B` (5 задач)** (`v1.8.0`) | **`5/5` PASS** (`100%`), `18` шагов, `7 296` токенов, общее время **`9 578,98 мс`** | В **`2,18x`** быстрее по общему времени и в **`6,33x`** по браузеру относительно `@playwright/mcp` (`20 928,45 мс`), при полной изоляции `c8` и **`6/6`** блокировке скрытых инъекций. |
| **Сравнение в едином harness (20 повторов)** (`v1.8.0`) | Извлечение Tier-0 **`3,24 мс`**, `773 tok` (2 шага), **`6/6` защита**, 20 итераций **`2 216,75 мс`** (лидер) | Параллельная изоляция `c8` **`41,98 ops/s`** (`167,34 мс`); режим Tier-1 `thread` снижает RSS одного процесса до `154,59 МБ` (`c8` `289,43 МБ`, в `2,45x` меньше пула процессов). |
| **Кривая самовосстанавливающегося плейбука (100 запусков)** (`v1.3.0`) | **`32,58x` амортизированно** (`429,1 мс` против `13 980,0 мс`), **`88,54x` горячий кэш** (`1,34 мс` `p50`, `98/100` попаданий), **экономия токенов `87,96%`** | `R1` холодный `149,1 мс` -> `R2-50` `1,49 мс` `p50` -> `R51` самовосстановление `401` (`125,2 мс`) -> `R52-100` `1,26 мс` `p50`; лечение `schema_drift` за `132,3 мс`. |
| **Agent-OS 6 сценариев (`bench:agent`)** (`v1.3.0`) | **В `3,67x` меньше ходов** (`33 -> 9`), **в `10,04x` меньше `tokens_v1`** (`110 045 -> 10 965`), **индекс `36,85x`** | `100,0%` точности извлечения/форм и `3/3` срабатывания защиты от атак. |
| **CoW `fork()` и плотность контекстов** | `fork()` **`p50=1,27 мс`** (`thread` **`0,96 мс`**); **`300` изолированных контекстов** по **`73,15 КБ/конт.`** | В `v1.9.0` пройдены все тесты: **`1 548/1 548`** (`cairn`) + **`42/42`** (`cairn-shell` main) + **`11/11`** (`cairn-shell` UI). |

Методика и скрипты воспроизведения описаны в [README.md](README.md) и [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Установка и использование в Linux

### Системные требования

- **ОС**: Linux `x86_64` (песочница Chrome всегда остаётся включённой).
- **Node.js**: **`>= 22`** для сборки из исходников и тестов (`.deb`-пакет включает встроенный runtime Node 22 и нативную оболочку `cairn-shell` на Castlabs Electron).
- **Браузер**: Chrome или Chromium **`140–170`** (опционально `CAIRN_CHROME_BIN`); опционально Firefox `136+` для `FirefoxBiDiEngine`.

### 1. Установка из релиза `v3.0.0` (`.deb` / `.zip` в `tomato991/cairn-browser`) или из исходников

Скачайте `cairn_3.0.0_amd64.deb`, автономный архив `cairn-v3.0.0.zip` или опциональный `cairn-ego-compat_3.0.0_amd64.deb` со страницы релиза `v3.0.0` репозитория `tomato991/cairn-browser`, проверьте `SHA256SUMS` и установите:

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn_3.0.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
sudo dpkg -i cairn_3.0.0_amd64.deb
sudo dpkg -i cairn-ego-compat_3.0.0_amd64.deb   # опциональный shim для ego-browser
# Или скачайте переносимый архив:
# curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn-v3.0.0.zip
cairn doctor --json
```

Или соберите и установите из локального клона репозитория:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=3.0.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` выполняет **20 проверок** (Node, версия Chrome, headless-проба, дисплей, прокси, права каталога состояния, изоляция профилей, MCP, `DiffBaselineStore`, детектор заглушек, `shell-runtime` и др.).

### 2. Запуск JS-скриптов (`cairn nodejs`), окон (`cairn open`) и MCP-сервера (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
await task.finish()
EOF

cairn open                              # открыть новое каскадное окно
cairn open https://example.com          # открыть вкладку в активном окне
cairn open cairn://3d                   # открыть офлайн 3D-студию WebGL2
cairn open --new-window https://example.com
cairn open --focus                      # сфокусироваться на существующем окне
cairn open --engine=chrome              # мгновенный откат на системный Chrome
```

Подключите MCP-клиент (Claude Code, Cursor, Codex) по `stdio` с **18 инструментами** (включая `threejs_devtools`; **9 с `readOnlyHint: true`**, мутации блокируются `EGO_POLICY_DENIED` при `CAIRN_MCP_READONLY=1`; настраивается через `CAIRN_MCP_TOOLS=snapshot,network`, `CAIRN_MCP_DISABLE=1`):

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Полная схема MCP описана в [docs/mcp.md](docs/mcp.md), а команды автоматизации (`record`/`schedule`/`teleport`/`archive`/`export`/`router`) и 6 визуальных тем (`cairn theme <id>`) — в [README.md](README.md).

---

## Безопасность, ноль телеметрии и совместимость

- **Ноль телеметрии и изоляция синтетических профилей**: Cairn **не собирает никаких данных об использовании или телеметрии**, и **никогда не импортирует ваши личные входы или cookie из Chrome** при первом запуске; все профили создаются в изолированных синтетических каталогах (`0o700`/`0o600`), а пространства `ephemeral` не сохраняются и при восстановлении сессий.
- **Политика на стороне хоста (вне промпта)**: загрузки, выгрузки, диалоги и разрешения запрещены по умолчанию; подстановка учётных данных `cred://` и `{{cred:...}}` только на хосте; зашифрованные AES-256-GCM бандлы (`0600`); журнал аудита JSONL (`0600`); блокировка SSRF, Layer 0 защита `cairn router` и метка `TaintBit` + фильтр `opacity < 0.05` против промпт-инъекций в скрытом тексте.
- **Жёсткие границы**: без JS-подмены отпечатка браузера, без обхода CAPTCHA и антибот-систем (только `handoff` оператору) и без отключения песочницы Chrome. Число runtime-зависимостей строго ограничено **1 пакетом (`acorn`)**.
- **Совместимость и происхождение**: основным префиксом переменных является `CAIRN_*` (с совместимым отображением `EGO_*`), сохраняются `globalThis.ego`, 16 helper-функций и формат `role "name" [ref=N]`. Cairn — независимый Linux-проект, производный от `ego-lite` (MIT, © CitroLabs), не аффилированный с CitroLabs и не спонсируемый ими.

[Changelog](CHANGELOG.md) · [Документация MCP](docs/mcp.md) · [Руководство по релизам](docs/release.md) · [Бенчмарки](package/cairn/scripts/bench/README.md) · [Безопасность](SECURITY.md) · [Участие](CONTRIBUTING.md) · [Поддержка](SUPPORT.md) · [Уведомления](NOTICE) · [Лицензия MIT](LICENSE)
