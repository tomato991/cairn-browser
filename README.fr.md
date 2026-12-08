<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v2.0.0 Architecture" width="100%" />

# Cairn

**Un navigateur natif Linux pour agents IA et hôte Chrome/CDP multi-noyaux, compatible avec le harnais `ego-browser`.**

Cairn associe des noyaux sans Chrome (`FastHttpDomEngine`) et des environnements SPA isolés (`WorkerSpaEngine`) à Chrome/CDP persistant, `RemoteCdp`, `FirefoxBiDi` et l'exécution hors processus `ExternalProc` — avec espaces de tâches (`TaskSpace`), snapshots différentiels, fork spéculatif CoW (`fork()`) protégé par `HostWriteBarrier`, playbooks causaux auto-réparants (`CausalPlaybookStoreV2`) et serveur MCP à 17 outils.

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
  <a href="README.es.md">Español</a> |
  <b>Français</b> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[Pourquoi Cairn](#pourquoi-cdpdom-natif--agent-os-surpasse-computer-use) · [Architecture et `v2.0.0`](#architecture-hybride-à-4-niveaux-et-nouveautés-v200) · [Benchmarks et Tableau 5](#benchmarks-vérifiés-et-audits-e2e) · [Installation et Usage](#installation-réelle-et-utilisation-sous-linux) · [Sécurité](#sécurité-zéro-télémétrie-et-compatibilité)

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

## Architecture Hybride à 4 Niveaux et Nouveautés `v2.0.0`

`HybridEngineRouter` achemine chaque navigation vers le noyau le plus léger et bascule avec état via `PortableSessionBundle` (cookies `HttpOnly`, `localStorage`/`sessionStorage`, brouillon DOM et manifeste `TaintBit`) dès qu'une page l'exige :

| Niveau / Moteur | ID | Mécanisme et Durcissement | Cas d'usage |
| :--- | :--- | :--- | :--- |
| **Niveau 0** (`FastHttpDomEngine`) | `fast-http` | Parseur HTTP/DOM sans Chrome (`1,17–3,62 ms`). Détection générique des **interstitiels HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), classant `codeberg-explore` et `kernel-git` en `waf_or_challenge` sans contournement. | Pages statiques, SSR, JSON-LD et documentation. |
| **Niveau 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4,00 ms`) + `Quiescence` (`p50=82,07 ms`) + CoW `fork()` et `HostWriteBarrier`. Détecte le **DOM vide après quiescence** et escalade automatiquement vers le Niveau 2 (`0` faux positifs `empty_dom`). | SPAs hydratées, formulaires, listes virtuelles et branches spéculatives. |
| **Niveau 2 Natif** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistant via `--remote-debugging-pipe` (sans port TCP), client WebSocket RFC 6455 sans dépendance (`remote-cdp`) et `FirefoxBiDiEngine` (Firefox `136+`) avec isolation `storageKey` (`userContext` + `sourceOrigin`). | WebGL, éditeurs riches, OOPIFs, captures, authentification ou escalade après `empty_dom` (ex. `crates-serde`). |
| **Niveau 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocole NDJSON `cairn-ext-v1` hors processus sur `stdio` ou socket Unix avec environnement assaini et watchdog. | Isolation de moteurs tiers et pare-feu de licence. |

### Nouveautés majeures de `v2.0.0`

- **Barre latérale AI Cockpit (`Ctrl+Shift+A`)** : pont LLM loopback *zero-trust*, thèmes `Obsidian`/`Paper`, filtrage monotone des requêtes (*monotonic request gating*) et tampon circulaire de `200` messages.
- **Icône de zone de notification optionnelle (`--tray` / `CAIRN_TRAY=1`)** : intégration opt-in dans la barre système avec surcoût nul lorsqu'elle est désactivée.
- **Plugin autonome sans dépendance `@cairn/3d-studio` (`plugins/cairn-3d-studio`)** : moteur CSG en JS pur, export `GLB`/`STL`/`OBJ`, aperçu WebGL2 hors ligne et serveur MCP dédié, exclu du paquet `.deb`.
- **Performances sur chemin critique et durcissement vérifiés en `v2.0.0`** (comparaison appariée `old vs new`, Node `v22.23.5 linux-x64`) :
  - Cache de révision 3D Studio (`inspect` / `GLB` / `STL` / `OBJ`) : **1,805x–69,001x** plus rapide et **18,766x–49,429x** moins d'allocation heap par opération.
  - CSG non mis en cache dans 3D Studio (`loadDemoScene`) : `509.7 ms -> 19.4 ms` (**26.2x**) ; `OBJ` non mis en cache : `179.5 ms -> 26.8 ms` (**6.7x**) ; *draws* WebGL2 au repos : `60fps -> 0 draws/sec`.
  - Omnibox du shell (`2,500` éléments x `300` frappes) : `499.0 ms -> 0.40 ms` (**1,244x** plus rapide, `32.2x` moins de heap ; requêtes sélectives à froid `~335x`).
  - Noyau `buildSnapshotResult` : `55.1 ms -> 10.9 ms` (**5.1x**) ; `matchPromptInjections` : `2.7x` plus rapide et **47.5x** moins de heap ; `computeLayout2d` : `2.3x` plus rapide.
  - **Note transparente sur la mémoire** : le RSS système de base Electron/Node (~120–180 MB) reste physiquement borné ; les réductions >1,000x portent sur l'allocation heap par opération et la pression GC sur les chemins critiques.
  - **Sécurité et fiabilité** : durcissement issu de l'audit en aveugle, correction du flakiness CI `ENOTEMPTY` (`20/20`) et tests génératifs basés sur les propriétés (*property-based tests*).

<details>
<summary><strong>Socle consolidé de <code>v1.3.0</code>–<code>v1.9.0</code></strong></summary>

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

### 1. Installer via Release `v2.0.0` (`.deb` / `.zip` sur `tomato991/cairn-browser`) ou depuis le dépôt

Téléchargez `cairn_2.0.0_amd64.deb` (incluant `cairn-shell` natif sous Castlabs Electron), l'archive `cairn-v2.0.0.zip` ou en option `cairn-ego-compat_2.0.0_amd64.deb` depuis le tag `v2.0.0` des Releases de `tomato991/cairn-browser`, vérifiez `SHA256SUMS` et installez :

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/cairn_2.0.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
sudo dpkg -i cairn_2.0.0_amd64.deb
sudo dpkg -i cairn-ego-compat_2.0.0_amd64.deb   # shim optionnel ego-browser
# Ou téléchargez l'archive autonome :
# curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/cairn-v2.0.0.zip
cairn doctor
```

Ou compilez et installez depuis un clone local :

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=2.0.0 sh skills/ego-browser/scripts/build-deb.sh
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

Ouvrez une fenêtre gérée (`cairn open https://example.com`) ou connectez votre client MCP (Claude Code, Cursor, Codex) via `stdio` avec **17 outils** (**8 en lecture seule** ; filtrable via `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network` ou `CAIRN_MCP_DISABLE=1`) :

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
