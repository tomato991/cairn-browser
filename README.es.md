<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v2.0.0 Architecture" width="100%" />

# Cairn

**Un navegador para agentes nativo de Linux y host Chrome/CDP multi-motor, compatible con el harness `ego-browser`.**

Cairn combina motores sin Chrome (`FastHttpDomEngine`) y kernels SPA aislados (`WorkerSpaEngine`) con Chrome/CDP persistente, `RemoteCdp`, `FirefoxBiDi` y ejecución fuera de proceso `ExternalProc` — incorporando espacios `TaskSpace`, snapshots incrementales `diff`, bifurcación especulativa CoW `fork()` con `HostWriteBarrier`, playbooks causales auto-reparables (`CausalPlaybookStoreV2`) y un servidor MCP de 17 herramientas.

[![Version v2.0.0](https://img.shields.io/badge/version-v2.0.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Live Bench 25/32 PASS](https://img.shields.io/badge/live_bench-25%2F32_PASS-34D399?style=flat-square&labelColor=0B0F19)](package/cairn/scripts/bench/README.md)
[![MCP 17 Tools](https://img.shields.io/badge/MCP-17_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Runtime Deps: 1 (acorn)](https://img.shields.io/badge/runtime_deps-1_(acorn)-2DD4BF?style=flat-square&labelColor=0B0F19)](package/cairn/package.json)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![MIT License](https://img.shields.io/badge/license-MIT-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

<p>
  <a href="README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.pt.md">Português</a> |
  <b>Español</b> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[Por qué Cairn](#por-qué-cdpdom-nativo--agent-os-supera-a-computer-use) · [Arquitectura y `v2.0.0`](#arquitectura-híbrida-de-4-niveles-y-novedades-v200) · [Benchmarks y Tabla 5](#benchmarks-verificados-y-auditorías-e2e) · [Instalación y Uso](#instalación-real-y-uso-en-linux) · [Seguridad](#seguridad-cero-telemetría-y-compatibilidad)

</div>

---

## Por qué CDP/DOM nativo + Agent-OS supera a "Computer Use"

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Los agentes basados en capturas de pantalla ("Computer Use") dedican **`2,000–8,000 ms`** por turno a renderizar píxeles, enviar imágenes al LLM y adivinar coordenadas de clic. Cairn opera directamente sobre árboles estructurados de **Accesibilidad / DOM / Red** y compila rutas repetitivas en playbooks HTTP deterministas:

- **Velocidad de ejecución en órdenes de magnitud superior**: lectura Tier-0 en **`1.17–3.62 ms`** (`276–852 páginas/s`), estabilización SPA `Quiescence` en **`82.07 ms`** (`p50`) y reproducción de playbooks en **`1.34 ms`** (`p50`, **`88.54x`** más rápido en caliente; **`32.58x`** amortizado en 100 ejecuciones).
- **Ahorro masivo de tokens y turnos**: **`87.96%`** menos tokens en 100 ejecuciones (`59,196` tokens ahorrados, bajando de `673` a `68.96` tokens/ejecución). En el benchmark Agent-OS de 6 escenarios (`bench:agent`), reduce los turnos **`3.67x`** (`33 -> 9`), los `tokens_v1` **`10.04x`** (`110,045 -> 10,965`) y logra un índice compuesto de **`36.85x`**.
- **Bifurcación especulativa CoW `fork()` + `HostWriteBarrier`**: clona ramas aisladas en VM en **`1.26 ms` `p50`** (`3.098 ms` `p95`) mientras `HostWriteBarrier` intercepta mutaciones no idempotentes (`POST`/`PUT`/`PATCH`/`DELETE`), garantizando **`0` disparos accidentales al servidor de origen** al descartar (`fork_discard`) y reproducción con cookies `HttpOnly` al confirmar (`fork_commit`).
- **Playbooks causales auto-reparables (`CausalPlaybookStoreV2`)**: detecta respuestas `401`/`403`/`410` o `schema_drift` en tiempo de ejecución y re-graba automáticamente (`125.2 ms` ante `401` en la ejecución 51; `132.3 ms` ante 3 violaciones de esquema), manteniendo persistencia atómica `0o700`/`0o600` con cero secretos en texto plano.

---

## Arquitectura Híbrida de 4 Niveles y Novedades `v2.0.0`

`HybridEngineRouter` enruta cada navegación al motor más ligero capaz de resolverla y escala con estado mediante `PortableSessionBundle` (cookies `HttpOnly`, `localStorage`/`sessionStorage`, borrador DOM y manifiesto `TaintBit`):

| Nivel / Motor | ID | Mecanismo y Endurecimiento | Cuándo se selecciona |
| :--- | :--- | :--- | :--- |
| **Nivel 0** (`FastHttpDomEngine`) | `fast-http` | Parser HTTP/DOM sin Chrome (`1.17–3.62 ms`). Incluye detección agnóstica de **intersticiales HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), clasificando `codeberg-explore` y `kernel-git` como `waf_or_challenge` sin elusión. | Páginas estáticas, SSR, JSON-LD y documentación. |
| **Nivel 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4.00 ms`) + `Quiescence` (`p50=82.07 ms`) + CoW `fork()` y `HostWriteBarrier`. Detecta **DOM vacío tras quiescencia** y escala automáticamente al Nivel 2 (`0` falsos positivos `empty_dom`). | SPAs hidratadas, formularios, listas virtuales y exploración especulativa. |
| **Nivel 2 Nativo** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistente vía `--remote-debugging-pipe` (sin puerto TCP), cliente WebSocket RFC 6455 sin dependencias (`remote-cdp`) y `FirefoxBiDiEngine` (Firefox `136+`) con particionamiento `storageKey` (`userContext` + `sourceOrigin`). | WebGL, editores complejos, OOPIFs, capturas, flujos de autenticación o escalado tras `empty_dom` (ej. `crates-serde`). |
| **Nivel 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocolo NDJSON `cairn-ext-v1` fuera de proceso por `stdio` o socket Unix con entorno saneado y watchdog. | Aislamiento de motores externos y cortafuegos de licencias. |

### Novedades destacadas de `v2.0.0`

- **Barra lateral AI Cockpit (`Ctrl+Shift+A`)**: puente LLM loopback de confianza cero (*zero-trust*), temas `Obsidian`/`Paper`, control monotónico de solicitudes (*monotonic request gating*) y búfer circular de `200` mensajes.
- **Bandeja del sistema opcional (`--tray` / `CAIRN_TRAY=1`)**: integración opcional en la bandeja del sistema con sobrecarga cero cuando está desactivada.
- **Plugin independiente sin dependencias `@cairn/3d-studio` (`plugins/cairn-3d-studio`)**: modelado CSG en JS puro, exportación `GLB`/`STL`/`OBJ`, vista previa WebGL2 offline y servidor MCP propio, excluido del paquete `.deb`.
- **Rendimiento en ruta crítica y endurecimiento verificados en `v2.0.0`** (comparativa emparejada `old vs new`, Node `v22.23.5 linux-x64`):
  - Caché de revisión en 3D Studio (`inspect` / `GLB` / `STL` / `OBJ`): **1,805x–69,001x** más rápido y **18,766x–49,429x** menos asignación de heap por operación.
  - CSG sin caché en 3D Studio (`loadDemoScene`): `509.7 ms -> 19.4 ms` (**26.2x**); `OBJ` sin caché: `179.5 ms -> 26.8 ms` (**6.7x**); *draws* en reposo WebGL2: `60fps -> 0 draws/sec`.
  - Omnibox del shell (`2,500` elementos x `300` pulsaciones): `499.0 ms -> 0.40 ms` (**1,244x** más rápido, `32.2x` menos heap; consultas selectivas en frío `~335x`).
  - Núcleo `buildSnapshotResult`: `55.1 ms -> 10.9 ms` (**5.1x**); `matchPromptInjections`: `2.7x` más rápido y **47.5x** menos heap; `computeLayout2d`: `2.3x` más rápido.
  - **Nota honesta sobre memoria**: la RSS base del sistema operativo para Electron/Node (~120–180 MB) mantiene su límite físico; las reducciones >1,000x corresponden a la asignación de heap por operación y presión de GC en rutas críticas.
  - **Seguridad y fiabilidad**: endurecimiento tras auditoría ciega, corrección del fallo intermitente `ENOTEMPTY` en CI (`20/20`) y pruebas generativas basadas en propiedades (*property-based tests*).

<details>
<summary><strong>Base consolidada de <code>v1.3.0</code>–<code>v1.9.0</code></strong></summary>

- **Shell nativo `cairn-shell` sobre Castlabs Electron + aislamiento multiventana (`v1.9.0`)**: estado, overlays, atajos y popups aislados por ventana; filtro anti-inyección AXTree Tier-2 (`opacity < 0.05`); ergonomía SDK (`task.finish()`, `waitForFunction(fn, opts)` y `doctor --json`); saneamiento de URLs OAuth al pegar; restauración diferida en `shared`/`profile`; y autocompletado en omnibox con **`0`** nuevos canales IPC y **`1`** dependencia de ejecución (`acorn`).

- **Persistencia de líneas base de diff (`DiffBaselineStore`)**: guarda los estados base de snapshots incrementales en `diff-baselines.json` (escritura atómica `0o600`, LRU de `64` entradas, TTL de `24h`, tope de `2 MiB`) para sobrevivir reinicios del host.
- **Aislamiento por `frameId` en iframes y OOPIFs**: indexa claves diff y huellas de auto-reparación (`stale-ref`) como `frameId:backendNodeId`, eliminando colisiones entre iframes del mismo proceso y OOPIFs.
- **Diagnóstico ampliado y empaquetado CI**: `cairn doctor` ejecuta **20 comprobaciones** integrales y GitHub Releases (`tomato991/cairn-browser`) publica artefactos `.deb` con `SHA256SUMS`.

</details>

---

## Benchmarks Verificados y Auditorías E2E

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| Suite / Capacidad | Resultado Medido (`v1.3.0`) | Detalles y Alcance |
| :--- | :--- | :--- |
| **Curva de Playbook Auto-Reparable (100 ejecuciones)** | **`32.58x` amortizado** (`429.1 ms` vs `13,980.0 ms`), **`88.54x` en caliente** (`1.34 ms` `p50`, `98/100` aciertos), **`87.96%` ahorro de tokens** | `R1` fría `149.1 ms` -> `R2-50` `1.49 ms` `p50` -> `R51` auto-reparación `401` (`125.2 ms`) -> `R52-100` `1.26 ms` `p50`; reparación de `schema_drift` en `132.3 ms`. |
| **Live Public-Web Bench (32 sitios reales)** | **`25/32` PASS en línea** (`78.1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` timeouts | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde`), `7` `waf_or_challenge` omitidos sin elusión; latencia media `811.67 ms` (`p50=656.22 ms`), `4,320 MB` de memoria estimada ahorrada. |
| **Agent-OS 6 Escenarios (`bench:agent`)** | **`3.67x` menos turnos** (`33 -> 9`), **`10.04x` menos `tokens_v1`** (`110,045 -> 10,965`), **`36.85x` índice compuesto** | `100.0%` de precisión en extracción/formularios y `3/3` bloqueos de seguridad adversarial. |
| **Reducción de tokens en Snapshots** | **`-84.3%`** (`list`), **`-95.4%`** (`table`), **`-98.3%`** (`long`) en modo `interactive` | Mantiene todos los controles accionables podando texto redundante. |
| **CoW `fork()` y Densidad de Contextos** | `fork()` **`p50=1.26 ms / p95=3.098 ms`**; **`300` contextos aislados** a **`73.15 KB/ctx`** | `+21.43 MB` RSS delta sobre `56.2 MB` base; `100/100` corpus multi-arquetipo y `20/20` bloqueos Red-Team. |

### Tabla 5 · Auditorías E2E de Capacidades con Agentes CLI Externos (`LIVE`, `cairn 1.8.0` `.deb` instalado, `2026-12-08`)

<sub>Agentes CLI independientes operaron el binario instalado `/usr/bin/cairn` (`1.8.0`, `cairn-shell` nativo) en `Xvfb` aislado + directorios de estado efímeros frente a fixtures HTTP locales dinámicos con *nonces* (`CLI/doctor`, cascada de `2` ventanas/`--focus`/conflicto exit `2`/`theme aurora`, JS real en Chromium + `POST /api/verify` + aritmética de tabla filtrada, handshake MCP `stdio` de `17` herramientas y cierre con `0` procesos residuales; Kimi también sondeó trampas encubiertas en `page.snapshot()` de Nivel 2 en vivo).</sub>

| Runner CLI y Modelo | Núcleo (14 checks) | Total Extendido | Pasos / Llamadas | Tokens (`In [Sin caché + Caché]` + `Out`) | Tiempo Total | Hallazgos Verificados y Brechas Observadas |
| :--- | :---: | :---: | :---: | :--- | ---: | :--- |
| **Kimi CLI `2.9.0`**<br><sub>`deepseek/deepseek-v4.1-flash-1017`</sub> | **`14/14`**<br><sub>100%</sub> | **`15/16`**<br><sub>93.8%</sub> | 20 pasos<br><sub>29 llamadas bash</sub> | `786,013` `[71,261 + 714,752]` + `7,940`<br><sub>`793,953` total · `90.9%` acierto caché</sub> | **71.2&nbsp;s** turno<br><sub>74.1&nbsp;s CLI · 54.5&nbsp;s LLM</sub> | Superó CLI/doctor (`19 ok/1 warn/0 fail`), cascada 2 ventanas, JS/form/`POST` (`BETA`), suma de catálogo (`495`), `17` herramientas MCP y `0` procesos; detectó **fuga AXTree 1/3 en vivo** (`opacity:0.001`; `font-size:0` y fuera de pantalla sí filtrados) + nota de argumentos SDK |
| **OpenCode `1.19.2`**<br><sub>`opencode/deepseek-v4.1-flash-free`</sub> | **`14/14`**<br><sub>100%</sub> | `14/14`<br><sub>100%</sub> | `--pure --auto`<br><sub>1 ejecución aislada</sub> | — *(no emitido por el runner CLI)* | **96.3&nbsp;s**<br><sub>CLI total</sub> | Superó las 14 pruebas núcleo (`Chrome/156.0.8078.109` en `/`, `/form`, `/catalog`, `POST /api/verify`, `17` herramientas MCP, `0` procesos); reportó aviso de obsolescencia `EGO_LINUX_STATE_DIR` → `CAIRN_LINUX_STATE_DIR` |

<sub>**Nota `v1.9.0`**: los hallazgos `P0-1` (fuga AXTree `opacity:0.001` en Nivel 2) y `P0-2` (ergonomía de `task.finish()`, `waitForFunction(fn, opts)` y `doctor --json`) detectados en la auditoría de `1.8.0` quedan corregidos en `v1.9.0`.</sub>

Consulta la metodología completa, las Tablas 0–4 en inglés y los scripts reproducibles en [README.md](README.md#cross-competitor-matrix--verified-benchmarks) y [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Instalación Real y Uso en Linux

### Requisitos

- **Sistema**: Linux `x86_64` (el sandbox de Chrome permanece siempre activado).
- **Node.js**: **`>= 22`** para instalación desde código fuente y pruebas (los paquetes `.deb` incluyen su propio runtime de Node 22).
- **Navegador**: Chrome o Chromium versiones **`140–170`** (`CAIRN_CHROME_BIN` opcional); Firefox `136+` opcional para `FirefoxBiDiEngine`.

### 1. Instalar desde Release `v2.0.0` (`.deb` / `.zip` en `tomato991/cairn-browser`) o código fuente

Descarga `cairn_2.0.0_amd64.deb` (con `cairn-shell` nativo sobre Castlabs Electron), el archivo portátil `cairn-v2.0.0.zip` o el paquete opcional `cairn-ego-compat_2.0.0_amd64.deb` desde la etiqueta `v2.0.0` en GitHub Releases (`tomato991/cairn-browser`), verifica `SHA256SUMS` e instala:

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/cairn_2.0.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
sudo dpkg -i cairn_2.0.0_amd64.deb
sudo dpkg -i cairn-ego-compat_2.0.0_amd64.deb   # shim opcional para comando ego-browser
# O descarga el archivo portátil:
# curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/cairn-v2.0.0.zip
cairn doctor
```

O compila e instala desde un checkout del repositorio:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=2.0.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` ejecuta **20 comprobaciones** (Node, rango de Chrome, sonda headless, display, proxy, permisos de estado, aislamiento de perfiles, disponibilidad MCP, `DiffBaselineStore`, detección de intersticiales y `shell-runtime`).

### 2. Ejecutar scripts JS (`cairn nodejs`) y servidor MCP (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Inicia una ventana gestionada o conecta tu cliente MCP (Claude Code, Cursor, Codex) por `stdio` con **17 herramientas** (**8 de solo lectura**; restringible con `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network` o `CAIRN_MCP_DISABLE=1`):

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Consulta todos los esquemas MCP en [docs/mcp.md](docs/mcp.md) y los 6 temas visuales (`obsidian`, `alabaster`, `aurora`, `amber`, `crimson`, `paper` vía `cairn theme <id>`) en [README.md](README.md).

---

## Seguridad, Cero Telemetría y Compatibilidad

- **Cero telemetría y perfiles sintéticos aislados**: Cairn **no recopila datos de uso ni telemetría**, y **nunca importa sesiones, contraseñas ni cookies de tu Chrome personal** en el primer arranque; cada perfil nace en directorios sintéticos privados (`0o700`/`0o600`).
- **Política aplicada en el host (fuera del prompt)**: descargas, cargas, diálogos y permisos denegados por defecto; inyección de credenciales `{{cred:...}}` únicamente en el host; paquetes de estado cifrados con AES-GCM (`0600`); registro de auditoría JSONL (`0600`); bloqueo SSRF y etiquetado `TaintBit` contra inyección de prompts en texto oculto.
- **Límites estrictos**: sin suplantación de huella digital JS, sin elusión de CAPTCHA ni sistemas anti-bot (solo `handoff` al operador) y sin desactivar el sandbox de Chrome.
- **Compatibilidad y procedencia**: `CAIRN_*` es el prefijo principal de entorno (con mapeo compatible para `EGO_*`), conservando `globalThis.ego`, los 16 helpers y el formato de snapshot `role "name" [ref=N]`. Cairn es un proyecto Linux independiente derivado de `ego-lite` (MIT, © CitroLabs), sin afiliación ni patrocinio de CitroLabs.

[Changelog](CHANGELOG.md) · [Documentación MCP](docs/mcp.md) · [Guía de Releases](docs/release.md) · [Benchmarks](package/cairn/scripts/bench/README.md) · [Seguridad](SECURITY.md) · [Contribuir](CONTRIBUTING.md) · [Soporte](SUPPORT.md) · [Avisos](NOTICE) · [Licencia MIT](LICENSE)
