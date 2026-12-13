<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v3.0.0 Architecture" width="100%" />

# Cairn

**Um navegador nativo Linux para agentes de IA e host Chrome/CDP multi-kernel, compatível com o harness `ego-browser`.**

O Cairn une kernels sem Chrome (`FastHttpDomEngine`) e ambientes SPA isolados (`WorkerSpaEngine`) com Chrome/CDP persistente, `RemoteCdp`, `FirefoxBiDi` e execução fora de processo `ExternalProc` — oferecendo `TaskSpace`, snapshots incrementais `diff`, `fork()` especulativo CoW com `HostWriteBarrier`, playbooks causais autorreparáveis (`CausalPlaybookStoreV2`), estúdio offline `cairn://3d` e um servidor MCP com 18 ferramentas incluindo `threejs_devtools`.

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
  <b>Português</b> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[Por que Cairn](#por-que-cdpdom-nativo--agent-os-supera-computer-use) · [Arquitetura e `v3.0.0`](#arquitetura-híbrida-em-4-níveis-e-novidades-v300) · [Benchmarks e Tabela 5](#benchmarks-verificados-e-auditorias-e2e) · [Instalação e Uso](#instalação-real-e-uso-no-linux) · [Segurança](#segurança-zero-telemetria-e-compatibilidade)

</div>

---

## Por que CDP/DOM nativo + Agent-OS supera "Computer Use"

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Agentes baseados em capturas de tela ("Computer Use") gastam **`2.000–8.000 ms`** por turno renderizando pixels, enviando imagens ao LLM e chutando coordenadas de clique. O Cairn atua diretamente sobre árvores estruturadas de **Acessibilidade / DOM / Rede** e compila fluxos repetitivos em playbooks HTTP determinísticos:

- **Velocidade em ordens de grandeza superior**: leitura Tier-0 em **`1,17–3,62 ms`** (`276–852 páginas/s`), estabilização SPA `Quiescence` em **`82,07 ms`** (`p50`) e replay de playbooks em **`1,34 ms`** (`p50`, ganho **`88,54x`** a quente; **`32,58x`** amortizado em 100 execuções).
- **Economia massiva de tokens e turnos**: **`87,96%`** menos tokens em 100 execuções (`59.196` tokens economizados, caindo de `673` para `68,96` tokens/execução). No benchmark Agent-OS de 6 cenários (`bench:agent`), reduz turnos em **`3,67x`** (`33 -> 9`) e `tokens_v1` em **`10,04x`** (`110.045 -> 10.965`), alcançando índice composto de **`36,85x`**.
- **Fork especulativo CoW `fork()` + `HostWriteBarrier`**: clona ramos isolados em VM em **`1,26 ms` `p50`** (`3,098 ms` `p95`) enquanto o `HostWriteBarrier` intercepta mutações não idempotentes (`POST`/`PUT`/`PATCH`/`DELETE`), garantindo **`0` disparos acidentais ao servidor de origem** no descarte (`fork_discard`) e replay com cookies `HttpOnly` no commit (`fork_commit`).
- **Playbooks causais autorreparáveis (`CausalPlaybookStoreV2`)**: detecta respostas `401`/`403`/`410` ou `schema_drift` e regrava automaticamente (`125,2 ms` no `401` da execução 51; `132,3 ms` em 3 violações de esquema), com persistência atômica `0o700`/`0o600` e zero segredos em texto claro.

---

## Arquitetura Híbrida em 4 Níveis e Novidades `v3.0.0`

O `HybridEngineRouter` encaminha cada navegação ao kernel mais leve capaz de processá-la e escala com estado via `PortableSessionBundle` (cookies `HttpOnly`, `localStorage`/`sessionStorage`, rascunho DOM e manifesto `TaintBit`):

| Nível / Motor | ID | Mecanismo e Endurecimento | Quando é selecionado |
| :--- | :--- | :--- | :--- |
| **Nível 0** (`FastHttpDomEngine`) | `fast-http` | Parser HTTP/DOM sem Chrome (`1,17–3,62 ms`). Inclui detecção agnóstica de **intersticiais HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), classificando `codeberg-explore` e `kernel-git` como `waf_or_challenge` sem contorno. | Páginas estáticas, SSR, JSON-LD e documentação. |
| **Nível 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4,00 ms`) + `Quiescence` (`p50=82,07 ms`) + CoW `fork()` e `HostWriteBarrier`. Detecta **DOM vazio pós-quiescência** e escala automaticamente para o Nível 2 (`0` falsos positivos `empty_dom`). | SPAs hidratadas, formulários, listas virtuais e ramificações especulativas. |
| **Nível 2 Nativo** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistente via `--remote-debugging-pipe` (sem porta TCP), cliente WebSocket RFC 6455 sem dependências (`remote-cdp`) e `FirefoxBiDiEngine` (Firefox `136+`) com particionamento `storageKey` (`userContext` + `sourceOrigin`). | WebGL, editores ricos, OOPIFs, capturas, fluxos de login ou escalonamento após `empty_dom` (ex.: `crates-serde`). |
| **Nível 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocolo NDJSON `cairn-ext-v1` fora de processo sobre `stdio` ou socket Unix com ambiente sanitizado e watchdog. | Isolamento de motores externos e firewall de licença. |

### Destaques da `v3.0.0` (`v2.2.0`–`v3.0.0`)

- **Trusted Chrome Space, ponte `DevToolsActivePort` e Dual-Lock Firewall (`v3.0.0`)**: `TrustedChromeBridge` em `ws://127.0.0.1`, inicialização limpa do Chrome do sistema sem flags ou preferências que bloqueiem o login, Trusted Chrome Handoff Bar, sincronização do omnibox e roteador Google opcional no `cairn-shell`.
- **Governança Autônoma de Cadeia de Suprimentos (`v2.4.0`) e Skill Governor de 5 Camadas (`v2.3.0`)**: auditoria fail-closed (`src/supply-chain/`), lockfile SHA-256, atualizador automático em etapas com quarentena, registro declarativo `plugins/backends.json`, `src/skill-governor/`, `cairn-camera-craft` (`plugins/cairn-video-studio` `6 -> 8` ferramentas) e handoff RFC 8252 sem instrumentação.
- **Toolchain 3D Reproduzível e Fight Director v2 (`v2.2.0`)**: `blender_build_assembly` (`14 -> 15` ferramentas), arena dividida 50/50 no `cairn://3d` com carregador binário GLB 2.0 e `studioRecorder`, ações `qa_audit` / `studio_action` / `record_video` no `threejs_devtools`, e `cairn-fight-director` v2.0.0 (`1` dependência de runtime: `acorn`).

<details>
<summary><strong>Marco anterior: <code>v2.1.0</code> (<code>threejs_devtools</code>, estúdio offline <code>cairn://3d</code>, skills Three.js e ponte Blender)</strong></summary>

- **Ferramenta MCP nativa via CDP `threejs_devtools` (17 -> 18 ferramentas)**: 7 ações estruturadas (`detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`) para inspecionar e ajustar cenas Three.js, React Three Fiber, WebGL e WebGPU via CDP (limite JSON de `128 KB`, bloqueio fail-closed `EGO_POLICY_DENIED` em mutações quando `CAIRN_MCP_READONLY=1`).
- **Aba de estúdio 3D WebGL2 PBR offline `cairn://3d` sem CDN**: aba isolada no `cairn-shell` sem privilégios `preload-ui.cjs` ou `UI_IPC`, com contrato `window.__cairnThreeDevTools` v1, renderização sob demanda (`idleDrawDelta === 0`), exportação `GLB`/`OBJ`/`STL` e botão de acesso rápido no AI Cockpit.
- **13 skills curadas de Three.js r186 + `cairn-3d-toolchain`**: cobertura completa de WebGL e WebGPU/TSL (`threejs-animation` .. `threejs-textures`) junto ao fluxo determinístico `cairn-3d-toolchain` empacotados em todos os hosts de plugins.
- **Ponte Blender MIT clean-room com isolamento de processos (`plugins/cairn-3d-studio`, `7 -> 14` ferramentas tipadas)**: adiciona 7 ferramentas tipadas (`blender_probe`, `blender_scene_info`, `blender_create_primitive`, `blender_transform`, `blender_assign_pbr`, `blender_export_glb`, `blender_render_preview`), chave fail-closed padrão `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` e proteção de cadeia de suprimentos contra 8 IOCs do StealC v2 (`CAIRN_BLENDER_IOC_BLOCKED`).

</details>

<details>
<summary><strong>Base consolidada de <code>v1.3.0</code>–<code>v2.0.0</code></strong></summary>

- **Barra lateral AI Cockpit, bandeja opcional e `@cairn/3d-studio` (`v2.0.0`)**: bridge LLM loopback *zero-trust* (`Ctrl+Shift+A`, temas `Obsidian`/`Paper`, buffer de `200` mensagens), `--tray` / `CAIRN_TRAY=1`, plugin autônomo zero-dependências `@cairn/3d-studio` (`plugins/cairn-3d-studio`, excluído do `.deb`) e ganhos em caminho crítico (`1,805x–69,001x` cache 3D Studio, `1,244x` omnibox, `5.1x` `buildSnapshotResult`, `1,552+` testes core + `77` shell + `16` 3D Studio + `40` plugin).
- **Shell nativo `cairn-shell` em Castlabs Electron + isolamento multijanela (`v1.9.0`)**: isolamento por janela para estado, overlays, atalhos e popups; filtro anti-injeção AXTree Tier-2 (`opacity < 0.05`); ergonomia de SDK (`task.finish()`, `waitForFunction(fn, opts)` e `doctor --json`); sanitização de URLs OAuth ao colar; restauração preguiçosa em `shared`/`profile`; e autocompletar da omnibox com **`0`** novos IPCs e **`1`** dependência de runtime (`acorn`).

- **Persistência de baselines de diff (`DiffBaselineStore`)**: grava referências incrementais em `diff-baselines.json` (escrita atômica `0o600`, LRU de `64` entradas, TTL de `24h`, limite de `2 MiB`) entre reinícios do host.
- **Isolamento por `frameId` em iframes e OOPIFs**: escopa chaves de diff e impressões digitais de autorreparo (`stale-ref`) por `frameId:backendNodeId`, eliminando colisões entre iframes no mesmo processo e OOPIFs.
- **CI automatizado de `.deb` e `cairn doctor` com 20 verificações**: geração de pacotes `.deb` e `SHA256SUMS` no GitHub Releases (`tomato991/cairn-browser`) e `cairn doctor` ampliado para **20 checagens**.

</details>

---

## Benchmarks Verificados e Auditorias E2E

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| Suíte / Capacidade | Resultado Medido (`v1.3.0`) | Escopo e Detalhes |
| :--- | :--- | :--- |
| **Curva Playbook Autorreparável (100 execuções)** | **`32,58x` amortizado** (`429,1 ms` vs `13.980,0 ms`), **`88,54x` a quente** (`1,34 ms` `p50`, `98/100` acertos), **`87,96%` tokens economizados** | `R1` fria `149,1 ms` -> `R2-50` `1,49 ms` `p50` -> `R51` autorreparo `401` (`125,2 ms`) -> `R52-100` `1,26 ms` `p50`; reparo de `schema_drift` em `132,3 ms`. |
| **Live Public-Web Bench (32 sites reais)** | **`25/32` PASS online** (`78,1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` timeouts | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde`), `7` `waf_or_challenge` ignorados sem contorno; latência média `811,67 ms` (`p50=656,22 ms`), `4.320 MB` de RAM estimada economizada. |
| **Agent-OS 6 Cenários (`bench:agent`)** | **`3,67x` menos turnos** (`33 -> 9`), **`10,04x` menos `tokens_v1`** (`110.045 -> 10.965`), **`36,85x` índice composto** | `100,0%` de precisão de extração/formulário e `3/3` bloqueios de segurança adversarial. |
| **Redução de tokens em Snapshots** | **`-84,3%`** (`list`), **`-95,4%`** (`table`), **`-98,3%`** (`long`) no modo `interactive` | Mantém elementos interativos podando texto redundante. |
| **CoW `fork()` e Densidade de Contextos** | `fork()` **`p50=1,26 ms / p95=3,098 ms`**; **`300` contextos isolados** a **`73,15 KB/ctx`** | `+21,43 MB` RSS delta sobre `56,2 MB` base; corpus `100/100` e `20/20` bloqueios Red-Team. |

### Tabela 5 · Auditorias E2E de Capacidades com Agentes CLI Externos (`LIVE`, `cairn 1.8.0` `.deb` instalado, `2026-12-08`)

<sub>Agentes CLI independentes operaram o binário instalado `/usr/bin/cairn` (`1.8.0`, `cairn-shell` nativo) em `Xvfb` isolado + diretórios de estado efêmeros contra fixtures HTTP locais dinâmicos com *nonces* (`CLI/doctor`, cascata de `2` janelas/`--focus`/conflito exit `2`/`theme aurora`, JS real no Chromium + `POST /api/verify` + aritmética de tabela filtrada, handshake MCP `stdio` de `17` ferramentas e encerramento com `0` processos residuais; o Kimi também sondou armadilhas ocultas em `page.snapshot()` Tier-2 ao vivo).</sub>

| Runner CLI e Modelo | Núcleo (14 checks) | Total Estendido | Passos / Chamadas | Tokens (`In [Sem cache + Cache]` + `Out`) | Tempo Total | Descobertas Verificadas e Lacunas Observadas |
| :--- | :---: | :---: | :---: | :--- | ---: | :--- |
| **Kimi CLI `2.9.0`**<br><sub>`deepseek/deepseek-v4.1-flash-1017`</sub> | **`14/14`**<br><sub>100%</sub> | **`15/16`**<br><sub>93.8%</sub> | 20 passos<br><sub>29 chamadas bash</sub> | `786,013` `[71,261 + 714,752]` + `7,940`<br><sub>`793,953` total · `90.9%` acerto em cache</sub> | **71.2&nbsp;s** turno<br><sub>74.1&nbsp;s CLI · 54.5&nbsp;s LLM</sub> | Aprovado em CLI/doctor (`19 ok/1 warn/0 fail`), cascata 2 janelas, JS/form/`POST` (`BETA`), soma do catálogo (`495`), `17` ferramentas MCP e `0` processos; detectou **vazamento AXTree 1/3 ao vivo** (`opacity:0.001`; `font-size:0` e fora da tela filtrados) + nota de argumentos SDK |
| **OpenCode `1.19.2`**<br><sub>`opencode/deepseek-v4.1-flash-free`</sub> | **`14/14`**<br><sub>100%</sub> | `14/14`<br><sub>100%</sub> | `--pure --auto`<br><sub>1 execução isolada</sub> | — *(não emitido pelo runner CLI)* | **96.3&nbsp;s**<br><sub>CLI total</sub> | Aprovado nos 14 checks núcleo (`Chrome/156.0.8078.109` em `/`, `/form`, `/catalog`, `POST /api/verify`, `17` ferramentas MCP, `0` processos); reportou aviso de depreciação `EGO_LINUX_STATE_DIR` → `CAIRN_LINUX_STATE_DIR` |

<sub>**Nota `v1.9.0`**: as descobertas `P0-1` (vazamento AXTree `opacity:0.001` no Tier-2) e `P0-2` (ergonomia de `task.finish()`, `waitForFunction(fn, opts)` e `doctor --json`) levantadas na auditoria da `1.8.0` estão corrigidas na `v1.9.0`.</sub>

Metodologia completa, Tabelas 0–4 em inglês e scripts reproduzíveis em [README.md](README.md#cross-competitor-matrix--verified-benchmarks) e [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Instalação Real e Uso no Linux

### Requisitos

- **Sistema**: Linux `x86_64` (a sandbox do Chrome permanece sempre ativa).
- **Node.js**: **`>= 22`** para compilação via código-fonte e testes (os pacotes `.deb` trazem runtime Node 22 embutido).
- **Navegador**: Chrome ou Chromium **`140–170`** (`CAIRN_CHROME_BIN` opcional); Firefox `136+` opcional para `FirefoxBiDiEngine`.

### 1. Instalar via Release `v3.0.0` (`.deb` / `.zip` em `tomato991/cairn-browser`) ou checkout do repositório

Baixe `cairn_3.0.0_amd64.deb` (com `cairn-shell` nativo em Castlabs Electron), o pacote portátil `cairn-v3.0.0.zip` ou opcionalmente `cairn-ego-compat_3.0.0_amd64.deb` na tag `v3.0.0` das Releases de `tomato991/cairn-browser`, confira `SHA256SUMS` e instale:

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn_3.0.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
sudo dpkg -i cairn_3.0.0_amd64.deb
sudo dpkg -i cairn-ego-compat_3.0.0_amd64.deb   # shim opcional para ego-browser
# Ou baixe o arquivo portátil:
# curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn-v3.0.0.zip
cairn doctor
```

Ou compile e instale a partir de um checkout local:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=3.0.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` executa **20 verificações** (Node, faixa de versão do Chrome, sonda headless, display, proxy, permissões de estado, isolamento de perfis, MCP, `DiffBaselineStore`, detecção de intersticiais e `shell-runtime`).

### 2. Executar scripts JS (`cairn nodejs`) e servidor MCP (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Abra uma janela gerenciada (`cairn open https://example.com` ou `cairn open cairn://3d`) ou conecte seu cliente MCP (Claude Code, Cursor, Codex) por `stdio` com **18 ferramentas** (inclui `threejs_devtools`; **9 com `readOnlyHint: true`**, bloqueando mutações com `EGO_POLICY_DENIED` sob `CAIRN_MCP_READONLY=1`; restringível com `CAIRN_MCP_TOOLS=snapshot,network` ou `CAIRN_MCP_DISABLE=1`):

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Veja todos os schemas MCP em [docs/mcp.md](docs/mcp.md) e os 6 temas visuais (`cairn theme <id>`) em [README.md](README.md).

---

## Segurança, Zero Telemetria e Compatibilidade

- **Zero telemetria e perfis sintéticos isolados**: o Cairn **não coleta telemetria nem métricas de uso**, e **nunca importa logins ou cookies do seu Chrome pessoal** na primeira inicialização; cada perfil utiliza diretórios sintéticos privados (`0o700`/`0o600`).
- **Política imposta no host (fora do prompt)**: downloads, uploads, diálogos e permissões negados por padrão; injeção de credenciais `{{cred:...}}` apenas no host; pacotes cifrados com AES-GCM (`0600`); logs de auditoria JSONL (`0600`); bloqueio SSRF e marcação `TaintBit` contra prompt injection em texto oculto.
- **Limites rígidos**: sem spoofing JS de fingerprint, sem contorno de CAPTCHA ou anti-bot (apenas `handoff` para o operador) e sem desativar a sandbox do Chrome.
- **Compatibilidade e procedência**: `CAIRN_*` é o prefixo principal (com mapeamento compatível `EGO_*`), preservando `globalThis.ego`, os 16 helpers e o formato `role "name" [ref=N]`. O Cairn é um projeto Linux independente derivado de `ego-lite` (MIT, © CitroLabs), sem afiliação ou patrocínio da CitroLabs.

[Changelog](CHANGELOG.md) · [Documentação MCP](docs/mcp.md) · [Guia de Releases](docs/release.md) · [Benchmarks](package/cairn/scripts/bench/README.md) · [Segurança](SECURITY.md) · [Contribuir](CONTRIBUTING.md) · [Suporte](SUPPORT.md) · [Avisos](NOTICE) · [Licença MIT](LICENSE)
