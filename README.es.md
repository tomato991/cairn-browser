<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v3.0.0 Architecture" width="100%" />

# Cairn

**Un navegador para agentes nativo de Linux y host Chrome/CDP multi-motor, compatible con el harness `ego-browser`.**

Cairn combina motores sin Chrome (`FastHttpDomEngine`) y kernels SPA aislados (`WorkerSpaEngine`) con Chrome/CDP persistente, `RemoteCdp`, `FirefoxBiDi` y ejecución fuera de proceso `ExternalProc` — incorporando espacios `TaskSpace`, snapshots incrementales `diff`, bifurcación especulativa CoW `fork()` con `HostWriteBarrier`, playbooks causales auto-reparables (`CausalPlaybookStoreV2`), estudio offline `cairn://3d` y un servidor MCP de 18 herramientas con `threejs_devtools`.

[![Version v3.0.0](https://img.shields.io/badge/version-v3.0.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Live Bench 25/32 PASS](https://img.shields.io/badge/live_bench-25%2F32_PASS-34D399?style=flat-square&labelColor=0B0F19)](package/cairn/scripts/bench/README.md)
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
  <b>Español</b> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[Por qué Cairn](#por-qué-cdpdom-nativo--agent-os-supera-a-computer-use) · [Arquitectura y `v3.0.0`](#arquitectura-híbrida-de-4-niveles-y-novedades-v300) · [Benchmarks y Tabla 5](#benchmarks-verificados-y-auditorías-e2e) · [Instalación y Uso](#instalación-real-y-uso-en-linux) · [Seguridad](#seguridad-cero-telemetría-y-compatibilidad)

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

## Arquitectura Híbrida de 4 Niveles y Novedades `v3.0.0`

`HybridEngineRouter` enruta cada navegación al motor más ligero capaz de resolverla y escala con estado mediante `PortableSessionBundle` (cookies `HttpOnly`, `localStorage`/`sessionStorage`, borrador DOM y manifiesto `TaintBit`):

| Nivel / Motor | ID | Mecanismo y Endurecimiento | Cuándo se selecciona |
| :--- | :--- | :--- | :--- |
| **Nivel 0** (`FastHttpDomEngine`) | `fast-http` | Parser HTTP/DOM sin Chrome (`1.17–3.62 ms`). Incluye detección agnóstica de **intersticiales HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), clasificando `codeberg-explore` y `kernel-git` como `waf_or_challenge` sin elusión. | Páginas estáticas, SSR, JSON-LD y documentación. |
| **Nivel 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4.00 ms`) + `Quiescence` (`p50=82.07 ms`) + CoW `fork()` y `HostWriteBarrier`. Detecta **DOM vacío tras quiescencia** y escala automáticamente al Nivel 2 (`0` falsos positivos `empty_dom`). | SPAs hidratadas, formularios, listas virtuales y exploración especulativa. |
| **Nivel 2 Nativo** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistente vía `--remote-debugging-pipe` (sin puerto TCP), cliente WebSocket RFC 6455 sin dependencias (`remote-cdp`) y `FirefoxBiDiEngine` (Firefox `136+`) con particionamiento `storageKey` (`userContext` + `sourceOrigin`). | WebGL, editores complejos, OOPIFs, capturas, flujos de autenticación o escalado tras `empty_dom` (ej. `crates-serde`). |
| **Nivel 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocolo NDJSON `cairn-ext-v1` fuera de proceso por `stdio` o socket Unix con entorno saneado y watchdog. | Aislamiento de motores externos y cortafuegos de licencias. |

### Novedades destacadas de `v3.0.0` (`v2.2.0`–`v3.0.0`)

- **Trusted Chrome Space, puente `DevToolsActivePort` y Dual-Lock Firewall (`v3.0.0`)**: `TrustedChromeBridge` sobre `ws://127.0.0.1`, lanzamiento limpio de Chrome del sistema sin flags ni preferencias que bloqueen el inicio de sesión, barra Trusted Chrome Handoff Bar, sincronización del omnibox y enrutador Google opcional en `cairn-shell`.
- **Gobernanza Autónoma de Cadena de Suministro (`v2.4.0`) y Skill Governor de 5 Capas (`v2.3.0`)**: auditoría fail-closed (`src/supply-chain/`), bloqueo SHA-256, auto-actualizador por fases, registro declarativo `plugins/backends.json`, `src/skill-governor/`, `cairn-camera-craft` (`plugins/cairn-video-studio` `6 -> 8` herramientas) y handoff RFC 8252 sin instrumentación.
- **Cadena de Herramientas 3D Reproducible y Fight Director v2 (`v2.2.0`)**: `blender_build_assembly` (`14 -> 15` herramientas), arena dividida 50/50 en `cairn://3d` con cargador binario GLB 2.0 y grabador `studioRecorder`, acciones `qa_audit` / `studio_action` / `record_video` en `threejs_devtools`, y `cairn-fight-director` v2.0.0 (`1` dependencia de ejecución: `acorn`).

<details>
<summary><strong>Hito anterior: <code>v2.1.0</code> (<code>threejs_devtools</code>, estudio offline <code>cairn://3d</code>, skills Three.js y puente Blender)</strong></summary>

- **Herramienta MCP nativa por CDP `threejs_devtools` (17 -> 18 herramientas)**: 7 acciones estructuradas (`detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`) para inspeccionar y ajustar escenas Three.js, React Three Fiber, WebGL y WebGPU sobre CDP (límite JSON de `128 KB`, con bloqueo fail-closed `EGO_POLICY_DENIED` para mutaciones cuando `CAIRN_MCP_READONLY=1`).
- **Pestaña de estudio 3D WebGL2 PBR offline `cairn://3d` sin CDN**: pestaña aislada en `cairn-shell` sin privilegios `preload-ui.cjs` ni `UI_IPC`, con el contrato `window.__cairnThreeDevTools` v1, renderizado bajo demanda (`idleDrawDelta === 0`), exportación `GLB`/`OBJ`/`STL` y lanzador en un clic desde AI Cockpit.
- **13 skills curados de Three.js r186 + `cairn-3d-toolchain`**: cobertura completa de WebGL y WebGPU/TSL (`threejs-animation` .. `threejs-textures`) junto al flujo determinista `cairn-3d-toolchain` distribuidos en todos los hosts de plugins.
- **Puente Blender MIT de sala limpia con aislamiento de procesos (`plugins/cairn-3d-studio`, `7 -> 14` herramientas tipadas)**: añade 7 herramientas tipadas (`blender_probe`, `blender_scene_info`, `blender_create_primitive`, `blender_transform`, `blender_assign_pbr`, `blender_export_glb`, `blender_render_preview`), interruptor de seguridad fail-closed por defecto `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` y protección de cadena de suministro contra 8 IOC de StealC v2 (`CAIRN_BLENDER_IOC_BLOCKED`).

</details>

<details>
<summary><strong>Base consolidada de <code>v1.3.0</code>–<code>v2.0.0</code></strong></summary>

- **Barra lateral AI Cockpit, bandeja opcional y `@cairn/3d-studio` (`v2.0.0`)**: puente LLM loopback *zero-trust* (`Ctrl+Shift+A`, temas `Obsidian`/`Paper`, tope de `200` mensajes), `--tray` / `CAIRN_TRAY=1`, plugin independiente sin dependencias `@cairn/3d-studio` (`plugins/cairn-3d-studio`, excluido de `.deb`) y aceleraciones en ruta crítica (`1,805x–69,001x` caché 3D Studio, `1,244x` omnibox, `5.1x` `buildSnapshotResult`, `1,552+` pruebas core + `77` shell + `16` 3D Studio + `40` plugin).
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

### 1. Instalar desde Release `v3.0.0` (`.deb` / `.zip` en `tomato991/cairn-browser`) o código fuente

Descarga `cairn_3.0.0_amd64.deb` (con `cairn-shell` nativo sobre Castlabs Electron), el archivo portátil `cairn-v3.0.0.zip` o el paquete opcional `cairn-ego-compat_3.0.0_amd64.deb` desde la etiqueta `v3.0.0` en GitHub Releases (`tomato991/cairn-browser`), verifica `SHA256SUMS` e instala:

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn_3.0.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
sudo dpkg -i cairn_3.0.0_amd64.deb
sudo dpkg -i cairn-ego-compat_3.0.0_amd64.deb   # shim opcional para comando ego-browser
# O descarga el archivo portátil:
# curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn-v3.0.0.zip
cairn doctor
```

O compila e instala desde un checkout del repositorio:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=3.0.0 sh skills/ego-browser/scripts/build-deb.sh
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

Inicia una ventana gestionada (`cairn open cairn://3d` para el estudio WebGL2 offline) o conecta tu cliente MCP (Claude Code, Cursor, Codex) por `stdio` con **18 herramientas** (incluye `threejs_devtools`; **9 con `readOnlyHint: true`**, bloqueando mutaciones con `EGO_POLICY_DENIED` bajo `CAIRN_MCP_READONLY=1`; restringible con `CAIRN_MCP_TOOLS=snapshot,network` o `CAIRN_MCP_DISABLE=1`):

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
