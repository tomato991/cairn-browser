<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v3.1.0 Architecture" width="100%" />

# Cairn

**Un navigateur natif Linux pour agents IA et hôte Chrome/CDP multi-noyaux, compatible avec le harnais `ego-browser`.**

Cairn associe des noyaux sans Chrome (`FastHttpDomEngine`) et des environnements SPA isolés (`WorkerSpaEngine`) à Chrome/CDP persistant, `RemoteCdp`, `FirefoxBiDi` et l'exécution hors processus `ExternalProc` — avec espaces de tâches (`TaskSpace`), snapshots différentiels, fork spéculatif CoW (`fork()`) protégé par `HostWriteBarrier`, playbooks causaux auto-réparants (`CausalPlaybookStoreV2`), studio hors ligne `cairn://3d` et serveur MCP à 18 outils incluant `threejs_devtools`.

[![Version v3.1.0](https://img.shields.io/badge/version-v3.1.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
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
  <a href="README.es.md">Español</a> |
  <b>Français</b> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[Pourquoi Cairn](#pourquoi-cdpdom-natif--agent-os-surpasse-computer-use) · [Architecture et `v3.1.0`](#architecture-hybride-à-4-niveaux-et-nouveautés-v300) · [Benchmarks et Tableau 5](#benchmarks-vérifiés-et-audits-e2e) · [Installation et Usage](#installation-réelle-et-utilisation-sous-linux) · [Sécurité](#sécurité-zéro-télémétrie-et-compatibilité)

</div>

---

## Pourquoi CDP/DOM natif + Agent-OS surpasse «Computer Use»

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Les agents basés sur la capture d'écran (« Computer Use ») consacrent **`2 000 à 8 000 ms`** par tour à capturer des pixels, transmettre des images au LLM et deviner des coordonnées. Cairn travaille directement sur l'arbre **Accessibilité / DOM / Réseau** structuré et distille les flux récurrents en playbooks HTTP déterministes :

- **Réactivité d'un autre ordre de grandeur** : extraction Tier-0 en **`1,17–3,62 ms`** (`276–852 pages/s`), stabilisation SPA `Quiescence` en **`82,07 ms`** (`p50`) et rejeu de playbook en **`1,34 ms`** (`p50`, accélération **`88,54x`** à chaud et **`32,58x`** amortie sur 100 exécutions).
- **Réduction drastique des tokens et des tours** : **`87,96%`** de tokens économisés sur 100 exécutions (`59 196` tokens épargnés, passant de `673` à `68,96` tokens/exécution). Sur les 6 scénarios `bench:agent`, Cairn réduit les tours de **`3,67x`** (`33 -> 9`) et les `tokens_v1` de **`10,04x`** (`110 045 -> 10 965`), pour un indice composite de **`36,85x`**.
- **Fork spéculatif CoW `fork()` + `HostWriteBarrier`** : clone une branche VM isolée en **`1,26 ms` `p50`** (`3,098 ms` `p95`) tandis que `HostWriteBarrier` intercepte les mutations non idempotentes (`POST`/`PUT`/`PATCH`/`DELETE`), garantissant **`0` requête parasite vers l'origine** lors d'un abandon (`fork_discard`) et un rejeu avec cookies `HttpOnly` lors de la validation (`fork_commit`).
- **Playbooks causaux auto-réparants (`CausalPlaybookStoreV2`)** : détecte automatiquement les erreurs `401`/`403`/`410` ou une dérive de schéma (`schema_drift`) et ré-enregistre le flux (`125,2 ms` sur `401` au tour 51 ; `132,3 ms` sur 3 violations de schéma), avec stockage atomique `0o700`/`0o600` sans aucun secret en clair.

---

## Architecture Hybride à 4 Niveaux et Nouveautés `v3.1.0`

`HybridEngineRouter` achemine chaque navigation vers le noyau le plus léger et bascule avec état via `PortableSessionBundle` (cookies `HttpOnly`, `localStorage`/`sessionStorage`, brouillon DOM et manifeste `TaintBit`) dès qu'une page l'exige :

| Niveau / Moteur | ID | Mécanisme et Durcissement | Cas d'usage |
| :--- | :--- | :--- | :--- |
| **Niveau 0** (`FastHttpDomEngine`) | `fast-http` | Parseur HTTP/DOM sans Chrome (`1,17–3,62 ms`). Détection générique des **interstitiels HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), classant `codeberg-explore` et `kernel-git` en `waf_or_challenge` sans contournement. | Pages statiques, SSR, JSON-LD et documentation. |
| **Niveau 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4,00 ms`) + `Quiescence` (`p50=82,07 ms`) + CoW `fork()` et `HostWriteBarrier`. Détecte le **DOM vide après quiescence** et escalade automatiquement vers le Niveau 2 (`0` faux positifs `empty_dom`). | SPAs hydratées, formulaires, listes virtuelles et branches spéculatives. |
| **Niveau 2 Natif** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistant via `--remote-debugging-pipe` (sans port TCP), client WebSocket RFC 6455 sans dépendance (`remote-cdp`) et `FirefoxBiDiEngine` (Firefox `136+`) avec isolation `storageKey` (`userContext` + `sourceOrigin`). | WebGL, éditeurs riches, OOPIFs, captures, authentification ou escalade après `empty_dom` (ex. `crates-serde`). |
| **Niveau 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocole NDJSON `cairn-ext-v1` hors processus sur `stdio` ou socket Unix avec environnement assaini et watchdog. | Isolation de moteurs tiers et pare-feu de licence. |

### Nouveautés majeures de `v3.1.0` (`v2.2.0`–`v3.1.0`)

- **Trusted Chrome Space, pont `DevToolsActivePort` et Dual-Lock Firewall (`v3.1.0`)** : `TrustedChromeBridge` sur `ws://127.0.0.1`, lancement propre du Chrome système sans drapeaux ni préférences bloquant la connexion, barre Trusted Chrome Handoff Bar, synchronisation de l'omnibox et routeur Google optionnel dans `cairn-shell`.
- **Gouvernance Autonome de la Chaîne Logistique (`v2.4.0`) et Skill Governor à 5 Couches (`v2.3.0`)** : audit fail-closed (`src/supply-chain/`), fichier de verrouillage SHA-256, mise à jour progressive avec quarantaine, registre déclaratif `plugins/backends.json`, `src/skill-governor/`, `cairn-camera-craft` (`plugins/cairn-video-studio` `6 -> 8` outils) et relais d'authentification RFC 8252 sans instrumentation.
- **Chaîne 3D Reproductible et Fight Director v2 (`v2.2.0`)** : `blender_build_assembly` (`14 -> 15` outils), arène scindée 50/50 dans `cairn://3d` avec chargeur binaire GLB 2.0 et enregistreur `studioRecorder`, actions `qa_audit` / `studio_action` / `record_video` dans `threejs_devtools`, et `cairn-fight-director` v2.0.0 (`1` dépendance d'exécution : `acorn`).

<details>
<summary><strong>Jalon précédent : <code>v2.1.0</code> (<code>threejs_devtools</code>, studio hors ligne <code>cairn://3d</code>, skills Three.js et pont Blender)</strong></summary>

- **Outil MCP natif sur CDP `threejs_devtools` (17 -> 18 outils)** : 7 actions structurées (`detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`) pour inspecter et ajuster les scènes Three.js, React Three Fiber, WebGL et WebGPU via CDP (plafond JSON `128 KB`, blocage fail-closed `EGO_POLICY_DENIED` sur les mutations lorsque `CAIRN_MCP_READONLY=1`).
- **Onglet studio 3D WebGL2 PBR hors ligne `cairn://3d` sans CDN** : onglet isolé dans `cairn-shell` sans privilèges `preload-ui.cjs` ni `UI_IPC`, exposant le contrat `window.__cairnThreeDevTools` v1, un rendu à la demande (`idleDrawDelta === 0`), l'export `GLB`/`OBJ`/`STL` et un lanceur en un clic depuis AI Cockpit.
- **13 skills Three.js r186 sélectionnés + `cairn-3d-toolchain`** : couverture WebGL et WebGPU/TSL (`threejs-animation` .. `threejs-textures`) avec le guide unifié `cairn-3d-toolchain` déployés sur tous les hôtes de plugins.
- **Pont Blender MIT en salle blanche isolé par processus (`plugins/cairn-3d-studio`, `7 -> 14` outils typés)** : ajoute 7 outils typés (`blender_probe`, `blender_scene_info`, `blender_create_primitive`, `blender_transform`, `blender_assign_pbr`, `blender_export_glb`, `blender_render_preview`), l'interrupteur fail-closed par défaut `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` et une protection chaîne logistique à 8 IOC contre StealC v2 (`CAIRN_BLENDER_IOC_BLOCKED`).

</details>

<details>
<summary><strong>Socle consolidé de <code>v1.3.0</code>–<code>v2.0.0</code></strong></summary>

- **Barre latérale AI Cockpit, icône de barre système et `@cairn/3d-studio` (`v2.0.0`)** : pont LLM loopback *zero-trust* (`Ctrl+Shift+A`, thèmes `Obsidian`/`Paper`, tampon de `200` messages), `--tray` / `CAIRN_TRAY=1`, plugin autonome sans dépendance `@cairn/3d-studio` (`plugins/cairn-3d-studio`, exclu du `.deb`) et accélérations critiques (`1,805x–69,001x` cache 3D Studio, `1,244x` omnibox, `5.1x` `buildSnapshotResult`, `1,552+` tests core + `77` shell + `16` 3D Studio + `40` plugin).
- **Shell natif `cairn-shell` sous Castlabs Electron + isolation multi-fenêtres (`v1.9.0`)** : isolation complète des états, overlays, raccourcis et popups par fenêtre ; filtre anti-injection AXTree Tier-2 (`opacity < 0.05`) ; ergonomie SDK (`task.finish()`, `waitForFunction(fn, opts)` et `doctor --json`) ; assainissement des URL OAuth au collage ; restauration différée pour `shared`/`profile` ; et autocomplétion de l'omnibox avec **`0`** nouvel IPC et **`1`** dépendance d'exécution (`acorn`).

- **Persistance des bases de diff (`DiffBaselineStore`)** : stocke les références différentielles dans `diff-baselines.json` (écriture atomique `0o600`, LRU `64` entrées, TTL `24h`, plafond `2 Mio`) pour survivre aux redémarrages de l'hôte.
- **Isolation par `frameId` pour iframes et OOPIFs** : indexe les clés diff et empreintes d'auto-réparation par `frameId:backendNodeId`, supprimant les collisions entre iframes du même processus et OOPIFs.
- **CI de publication `.deb` et `cairn doctor` à 20 contrôles** : génération automatisée des paquets `.deb` et `SHA256SUMS` sur GitHub Releases (`tomato991/cairn-browser`) et extension de `cairn doctor` à **20 vérifications**.

</details>

---

## Benchmarks Vérifiés et Audits E2E

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| Suite / Capacité | Résultat Mesuré (`v1.3.0`) | Périmètre et Détails |
| :--- | :--- | :--- |
| **Courbe Playbook Auto-Réparant (100 exécutions)** | **`32,58x` amorti** (`429,1 ms` vs `13 980,0 ms`), **`88,54x` à chaud** (`1,34 ms` `p50`, `98/100` hits), **`87,96%` de tokens économisés** | `R1` à froid `149,1 ms` -> `R2-50` `1,49 ms` `p50` -> `R51` auto-réparation `401` (`125,2 ms`) -> `R52-100` `1,26 ms` `p50` ; réparation `schema_drift` en `132,3 ms`. |
| **Live Public-Web Bench (32 sites publics)** | **`25/32` PASS en ligne** (`78,1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` timeout | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde`), `7` `waf_or_challenge` ignorés sans contournement ; latence moyenne `811,67 ms` (`p50=656,22 ms`), `4 320 Mo` de RAM estimée économisée. |
| **Agent-OS 6 Scénarios (`bench:agent`)** | **`3,67x` moins de tours** (`33 -> 9`), **`10,04x` moins de `tokens_v1`** (`110 045 -> 10 965`), **`36,85x` indice composite** | `100,0%` d'exactitude d'extraction/formulaire et `3/3` blocages de sécurité adversariaux. |
| **Réduction de tokens des Snapshots** | **`-84,3%`** (`list`), **`-95,4%`** (`table`), **`-98,3%`** (`long`) en mode `interactive` | Conserve les cibles interactives tout en élaguant le texte superflu. |
| **CoW `fork()` et Densité de Contextes** | `fork()` **`p50=1,26 ms / p95=3,098 ms`** ; **`300` contextes isolés** à **`73,15 Ko/ctx`** | `+21,43 Mo` RSS au-delà des `56,2 Mo` de base ; corpus `100/100` et `20/20` blocages Red-Team. |

### Tableau 5 · Audits E2E de Capacités avec Agents CLI Externes (`LIVE`, `cairn 1.8.0` `.deb` installé, `2026-12-08`)

<sub>Des agents CLI indépendants ont piloté le binaire installé `/usr/bin/cairn` (`1.8.0`, `cairn-shell` natif) dans `Xvfb` isolé + répertoires d'état éphémères face à des fixtures HTTP locales dynamiques à *nonces* (`CLI/doctor`, cascade à `2` fenêtres/`--focus`/conflit exit `2`/`theme aurora`, JS réel sous Chromium + `POST /api/verify` + arithmétique sur tableau filtré, handshake MCP `stdio` à `17` outils et arrêt à `0` processus résiduel ; Kimi a également sondé des pièges dissimulés via `page.snapshot()` Tier-2 en direct).</sub>

| Runner CLI & Modèle | Noyau (14 contrôles) | Total Étendu | Étapes / Appels | Tokens (`In [Hors cache + Cache]` + `Out`) | Temps Total | Constats Vérifiés et Écarts Observés |
| :--- | :---: | :---: | :---: | :--- | ---: | :--- |
| **Kimi CLI `2.9.0`**<br><sub>`deepseek/deepseek-v4.1-flash-1017`</sub> | **`14/14`**<br><sub>100%</sub> | **`15/16`**<br><sub>93.8%</sub> | 20 étapes<br><sub>29 appels bash</sub> | `786,013` `[71,261 + 714,752]` + `7,940`<br><sub>`793,953` total · `90.9%` succès cache</sub> | **71.2&nbsp;s** tour<br><sub>74.1&nbsp;s CLI · 54.5&nbsp;s LLM</sub> | Validé CLI/doctor (`19 ok/1 warn/0 fail`), cascade 2 fenêtres, JS/form/`POST` (`BETA`), somme catalogue (`495`), `17` outils MCP et `0` proc ; a relevé **1/3 fuite AXTree en direct** (`opacity:0.001` ; `font-size:0` et hors écran filtrés) + note d'ergonomie SDK |
| **OpenCode `1.19.2`**<br><sub>`opencode/deepseek-v4.1-flash-free`</sub> | **`14/14`**<br><sub>100%</sub> | `14/14`<br><sub>100%</sub> | `--pure --auto`<br><sub>1 exécution isolée</sub> | — *(non émis par le runner CLI)* | **96.3&nbsp;s**<br><sub>CLI total</sub> | Validé les 14 contrôles noyau (`Chrome/156.0.8078.109` sur `/`, `/form`, `/catalog`, `POST /api/verify`, `17` outils MCP, `0` proc) ; a signalé l'avertissement de dépréciation `EGO_LINUX_STATE_DIR` → `CAIRN_LINUX_STATE_DIR` |

<sub>**Note `v1.9.0`** : les constats `P0-1` (fuite AXTree `opacity:0.001` en Tier-2) et `P0-2` (ergonomie de `task.finish()`, `waitForFunction(fn, opts)` et `doctor --json`) mis en évidence lors de l'audit `1.8.0` sont corrigés dans la `v1.9.0`.</sub>

Méthodologie complète, Tableaux 0–4 en anglais et scripts reproductibles dans [README.md](README.md#cross-competitor-matrix--verified-benchmarks) et [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Installation Réelle et Utilisation sous Linux

### Prérequis

- **Système** : Linux `x86_64` (le sandbox Chrome reste toujours actif).
- **Node.js** : **`>= 22`** pour l'installation depuis les sources et les tests (les paquets `.deb` embarquent leur propre runtime Node 22).
- **Navigateur** : Chrome ou Chromium **`140–170`** (`CAIRN_CHROME_BIN` optionnel) ; Firefox `136+` optionnel pour `FirefoxBiDiEngine`.

### 1. Installer via Release `v3.1.0` (`.deb` / `.zip` sur `tomato991/cairn-browser`) ou depuis le dépôt

Téléchargez `cairn_3.1.0_amd64.deb` (incluant `cairn-shell` natif sous Castlabs Electron), l'archive `cairn-v3.1.0.zip` ou en option `cairn-ego-compat_3.1.0_amd64.deb` depuis le tag `v3.1.0` des Releases de `tomato991/cairn-browser`, vérifiez `SHA256SUMS` et installez :

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.1.0/cairn_3.1.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.1.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
sudo dpkg -i cairn_3.1.0_amd64.deb
sudo dpkg -i cairn-ego-compat_3.1.0_amd64.deb   # shim optionnel ego-browser
# Ou téléchargez l'archive autonome :
# curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.1.0/cairn-v3.1.0.zip
cairn doctor
```

Ou compilez et installez depuis un clone local :

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=3.1.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` exécute **20 vérifications** (Node, plage de version Chrome, sonde headless, affichage, proxy, permissions du répertoire d'état, isolation des profils, MCP, `DiffBaselineStore`, détection d'interstitiels et `shell-runtime`).

### 2. Exécuter des scripts JS (`cairn nodejs`) et le serveur MCP (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Ouvrez une fenêtre gérée (`cairn open https://example.com` ou `cairn open cairn://3d`) ou connectez votre client MCP (Claude Code, Cursor, Codex) via `stdio` avec **18 outils** (incluant `threejs_devtools` ; **9 avec `readOnlyHint: true`**, bloquant les mutations via `EGO_POLICY_DENIED` sous `CAIRN_MCP_READONLY=1` ; filtrable via `CAIRN_MCP_TOOLS=snapshot,network` ou `CAIRN_MCP_DISABLE=1`) :

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Voir tous les schémas MCP dans [docs/mcp.md](docs/mcp.md) et les 6 thèmes visuels (`cairn theme <id>`) dans [README.md](README.md).

---

## Sécurité, Zéro Télémétrie et Compatibilité

- **Zéro télémétrie et profils synthétiques isolés** : Cairn **ne collecte aucune donnée d'utilisation ni télémétrie**, et **n'importe jamais vos connexions ou cookies Chrome personnels** au premier lancement ; chaque profil utilise un répertoire synthétique isolé (`0o700`/`0o600`).
- **Politique appliquée par l'hôte (hors du prompt)** : refus par défaut des téléchargements, uploads, boîtes de dialogue et permissions ; injection de secrets `{{cred:...}}` côté hôte uniquement ; stockage chiffré AES-GCM (`0600`) ; journal d'audit JSONL (`0600`) ; protection SSRF et marquage `TaintBit` contre les injections de prompt cachées.
- **Limites strictes** : aucune falsification d'empreinte JS, aucun contournement de CAPTCHA ou protection anti-bot (`handoff` uniquement) et aucune désactivation du sandbox Chrome.
- **Compatibilité et origine** : `CAIRN_*` est le préfixe principal (avec compatibilité `EGO_*`), préservant `globalThis.ego`, les 16 helpers et le format `role "name" [ref=N]`. Cairn est un projet Linux indépendant dérivé de `ego-lite` (MIT, © CitroLabs), sans affiliation ni parrainage de CitroLabs.

[Changelog](CHANGELOG.md) · [Documentation MCP](docs/mcp.md) · [Guide des Releases](docs/release.md) · [Benchmarks](package/cairn/scripts/bench/README.md) · [Sécurité](SECURITY.md) · [Contribuer](CONTRIBUTING.md) · [Support](SUPPORT.md) · [Mentions](NOTICE) · [Licence MIT](LICENSE)
