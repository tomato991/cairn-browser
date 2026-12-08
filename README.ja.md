<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v2.0.0 Architecture" width="100%" />

# Cairn

**`ego-browser` ハーネス互換の Linux ネイティブ多層エージェントブラウザ ＆ Chrome/CDP ホスト。**

Cairn は、Chrome 不要の HTTP/DOM カーネル（`FastHttpDomEngine`）と隔離された Worker-SPA カーネル（`WorkerSpaEngine`: `process` / オプトイン `thread`）を、Castlabs Electron ベースのネイティブ `cairn-shell`、永続 Chrome/CDP、`RemoteCdp`、`FirefoxBiDi`、外部プロセス `ExternalProc` と統合します。`Profile × Space` 弾性分離、増分 `diff` スナップショット、`HostWriteBarrier` 付き CoW `fork()` 投機実行、自己修復型因果プレイブック（`CausalPlaybookStoreV2`）、ワークフロー基盤（`record`/`schedule`/`teleport`/`archive`/`export`）、および 17 ツールの MCP サーバーを、厳密に **1 つの実行時依存関係（`acorn`）** で提供します。

[![Version v2.0.0](https://img.shields.io/badge/version-v2.0.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Matrix 5/5 4B | 6/6 Covert](https://img.shields.io/badge/matrix_bench-5%2F5_4B_%7C_6%2F6_Covert-34D399?style=flat-square&labelColor=0B0F19)](#検証済みベンチマークと外部エージェント-cli-e2e-監査)
[![MCP 17 Tools](https://img.shields.io/badge/MCP-17_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Runtime Deps: 1 (acorn)](https://img.shields.io/badge/runtime_deps-1_(acorn)-2DD4BF?style=flat-square&labelColor=0B0F19)](package/cairn/package.json)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![MIT License](https://img.shields.io/badge/license-MIT-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

<p>
  <a href="README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <b>日本語</b> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.pt.md">Português</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[なぜ Cairn か](#なぜネイティブ-cdpdom--agent-os-がスクリーンショット型-computer-use-に勝るのか) · [ハイブリッド構造と v2.0.0 新機能](#4-層ハイブリッドアーキテクチャと-v200-の主な新機能) · [ベンチマーク ＆ Table 5](#検証済みベンチマークと外部エージェント-cli-e2e-監査) · [導入と使い方](#linux-へのインストールと使い方) · [セキュリティ](#セキュリティゼロテレメトリと互換性)

</div>

---

## なぜネイティブ CDP/DOM + Agent-OS がスクリーンショット型 "Computer Use" に勝るのか

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

スクリーンショットに基づく「Computer Use」方式は、1 ターンごとに画面描画・画像転送・ピクセル座標推定で **`2,000–8,000 ms`** を消費します。Cairn は構造化された **Accessibility / DOM / Network** 上で直接動作し、反復手順を再現可能な HTTP プレイブックへ蒸留します。

- **桁違いの実行速度**: Tier-0 ウォームナビゲーション **`1.16 ms`** `p50`（Chromium 比 **`469.75x`**、コールド **`2.50 ms`** / **`228.71x`**）、Tier-1 Process ウォーム **`56.34 ms`** `p50`（コールド **`59.25 ms`** / **`9.65x`**）、プレイブック再生 **`1.34 ms`**（`p50`、ウォーム時 **`88.54x`** 高速、100 回償却で **`32.58x`** 高速）。
- **圧倒的なトークン・ターン削減**: 100 回の連続実行でトークン消費を **`87.96%`** 削減（`59,196` トークン節約、`673 -> 68.96` tokens/run）。6 シナリオの Agent-OS ベンチマーク（`bench:agent`）では、ターン数を **`3.67x`**（`33 -> 9`）、`tokens_v1` を **`10.04x`**（`110,045 -> 10,965`）削減し、総合効率指数 **`36.85x`** を達成しました。
- **CoW `fork()` 投機実行 + `HostWriteBarrier`**: 分離された VM ブランチを **`1.27 ms` `p50`**（`thread` モード時 **`0.96 ms`**）でフォークし、`HostWriteBarrier` が非冪等な通信（`POST`/`PUT`/`PATCH`/`DELETE`）を捕捉します。破棄時（`fork_discard`）はオリジンへの誤送信 **`0` 件** を保証し、確定時（`fork_commit`）は `HttpOnly` Cookie を保持して再生します。
- **自己修復型因果プレイブック（`CausalPlaybookStoreV2`）**: 実行時の `401`/`403`/`410` や `schema_drift` を自動検知して再記録・修復します（51 回目の `401` を `125.2 ms` で自動修復、`schema_drift` 3 件違反を `132.3 ms` で修復）。`0o700`/`0o600` の平文ゼロ永続化を強制します。

---

## 4 層ハイブリッドアーキテクチャと `v2.0.0` の主な新機能

`HybridEngineRouter` は各ナビゲーションに最適な軽量カーネルを選び、必要に応じて `PortableSessionBundle`（`HttpOnly` Cookie、`localStorage`/`sessionStorage`、DOM 下書き、`TaintBit` マニフェスト）で状態を保ったまま上位エンジンへ昇格します。

| 層 / エンジン | ID | 実行機構と強化点 | 選択条件 |
| :--- | :--- | :--- | :--- |
| **Tier-0** (`FastHttpDomEngine`) | `fast-http` | Chrome 不要の HTTP/DOM パーサ（ウォーム `1.16 ms` `p50`）。汎用 **HTTP-200 Bot / Cookie / Anubis-PoW インタースティシャル検出**（`interstitial:bot_check`、`interstitial:js_pow_or_cookie_gate`）を搭載し、回避せず `waf_or_challenge` として正確に分類。 | 静的サイト、SSR、JSON-LD、ドキュメントページ。 |
| **Tier-1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork`（デフォルト）またはオプトイン `isolationMode: "thread"` + `node:vm` + `Layout2D` 空間グリッド（`0.752 ms` `p50`）+ 因果ゼロアイドル `Quiescence` 高速安定化 + CoW `fork()` ＆ `HostWriteBarrier`。 | ハイドレーションが必要な SPA、フォーム、仮想リスト、投機的探索。 |
| **Tier-2 ネイティブ** (`cairn-shell` / `ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `cairn-shell`, `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Castlabs Electron ネイティブ **`cairn-shell`**、および `--remote-debugging-pipe` による永続 Linux Chrome（TCP ポート不要）、依存ゼロの RFC 6455 WebSocket クライアント（`remote-cdp`）、`storageKey` 分離を備えた `FirefoxBiDiEngine`（Firefox `136+`）。 | WebGL、リッチエディタ、OOPIF、認証フロー、空 DOM 昇格時。 |
| **Tier-2 IPC** (`ExternalProcEngine`) | `external-proc` | `stdio` または Unix ドメインソケット上の外部プロセス `cairn-ext-v1` NDJSON プロトコル（サニタイズ済み環境と watchdog 付き）。 | 外部エンジンの分離とライセンス境界の維持。 |

### `v2.0.0` の主な新機能

- **AI Cockpit サイドバー**: `cairn-shell` 内で `Ctrl+Shift+A` またはトップバーのピルボタンから切り替え可能。ゼロトラストのループバック LLM ブリッジ経由で接続し、Obsidian / Paper テーマ同期、単調リクエストゲート制御、200 メッセージのリングバッファ上限を備えます。
- **オプトイン システムトレイ**: `--tray` または `CAIRN_TRAY=1` で起動すると、開く・隠す・終了のクイックトレイ操作を有効化します（無効時は**オーバーヘッドゼロ**）。
- **独立・依存ゼロの `@cairn/3d-studio` プラグイン（`plugins/cairn-3d-studio`）**: 純粋 JS 製 CSG ブール演算エンジン、GLB / STL / OBJ エクスポータ、オフライン WebGL2 プレビュースタジオ、MCP サーバーを独立パッケージとして提供（**`.deb` パッケージには厳密に含めません**）。
- **検証済み `v2.0.0` ホットパス性能・信頼性強化**（`Node v22.23.5 linux-x64` 上の `old vs new` ペア不変ベンチマーク）：
  - **3D Studio リビジョンキャッシュ（`inspect` / `GLB` / `STL` / `OBJ`）**: **`1,805x–69,001x`** 高速化、1 操作あたりのヒープ割り当てを **`18,766x–49,429x`** 削減。
  - **3D Studio 非キャッシュ経路 ＆ アイドル描画**: 純粋非キャッシュ CSG（`loadDemoScene`）`509.7 ms -> 19.4 ms`（**`26.2x`** 高速）、純粋非キャッシュ OBJ `179.5 ms -> 26.8 ms`（**`6.7x`** 高速）、WebGL2 静止アイドル描画 `60fps -> 0 draws/sec`。
  - **Shell オムニボックス（`2,500` 件 x `300` キー入力）**: `499.0 ms -> 0.40 ms`（**`1,244x`** 高速化、ヒープ割り当て **`32.2x`** 削減；コールド選択クエリ **`~335x`** 高速）。
  - **Core ホットパス**: `buildSnapshotResult` `55.1 ms -> 10.9 ms`（**`5.1x`** 高速）、`matchPromptInjections` **`2.7x`** 高速 ＆ **`47.5x`** ヒープ削減、`computeLayout2d` **`2.3x`** 高速。
  - **誠実なメモリ注記**: ベースラインの Chromium / Electron / Node OS 常駐 RSS は物理的制約（約 `120–180 MB`）の範囲に留まります。`>1,000x` のメモリ削減はホットパスにおける 1 操作あたりのヒープ割り当て / GC 負荷の削減を指します。
  - **セキュリティ ＆ 信頼性**: ブラインド監査の P0/P1/P2 指摘を全面修正し、CI の `ENOTEMPTY` フレークを完全解消（`20/20` クリーン通過）。シード付きプロパティベース回帰テスト群（**`1,552+`** core + **`77`** shell + **`16`** 3D Studio + **`40`** plugin テスト）を拡充しました。

<details>
<summary><strong>前バージョン <code>v1.9.0</code> の主な変更点（ネイティブ <code>cairn-shell</code>、Tier-2 AX 防御、SDK 改善）</strong></summary>

- **Castlabs Electron ネイティブ `cairn-shell` ＆ マルチウィンドウ分離（`.deb` `126M`）**: マルチウィンドウ分離（`cairn open` カスケード起動、`--new-window`、`--focus`、`--engine=chrome` / `CAIRN_SHELL=chrome` 即時フォールバック）、`--process-per-site` によるレンダラ統合、AppArmor 4.0 対応、および同梱 Node の `strip` 軽量化により `.deb` パッケージを **`126M`**（展開後 `382,408 KB`）へスリム化しました。
- **`P0-1` Tier-2 AXTree `opacity < 0.05` インジェクション対策フィルタ**: `snapshot-ax.ts` において単一のバッチ CDP チェックで不可視・極薄要素（祖先からの伝播を含め `effectiveOpacity < 0.05`）を除外しつつ、透過スタイルの正当な操作可能 `<input>`/`<button>` は維持します（`EGO_SNAPSHOT_OPACITY_FILTER=0` でオプトアウト可能）。
- **`P0-2` SDK ＆ `doctor --json` のエルゴノミクス改善**: 引数なしの `task.finish()`、2 引数呼び出し対応の `waitForFunction(fn, opts)`（従来の 3 引数呼び出しと完全互換）、および `cairn doctor --json`（全 **20 項目**）トップレベルへの `shellMode` と `summary` 出力を追加しました。
- **`P0-4` OAuth 折り返し URL ペースト・サニタイザ**: オムニボックス（`#omnibox-input`）へのペースト時およびナビゲーション時に、端末から折り返された複数行や空白混入の `https?://` URL を自動整形し、`client_id` 内の空白混入による Google OAuth `Error 401: invalid_client` を防止します。
- **`P1-1` 遅延セッション復元（`shared`/`profile` 限定）**: `shared` および `profile` 空間のウィンドウ・タブ状態を永続化し、非アクティブタブはフォーカスされるまで遅延ロードします。**`ephemeral` 空間は一切永続化しません**（`CAIRN_SESSION_RESTORE=0` で無効化可）。
- **`P1-2` オムニボックス自動補完と全テスト緑化**: 既存の `getHistory` / `getBookmarks` プリロード API を再利用し、**新規 IPC チャネル `0`**・実行時依存関係 **`acorn` のみ `1` 個** のままドロップダウン補完を実装しました（`v1.9.0` 時点で `1,548/1,548` `cairn` + `42/42` `cairn-shell` main + `11/11` `cairn-shell` UI テスト合格）。

</details>

---

## 検証済みベンチマークと外部エージェント CLI E2E 監査

<div align="center">

<img src="docs/assets/cairn-v16-competitor-matrix.svg" alt="Cairn Cross-Competitor & Cross-Paradigm Matrix" width="100%" />

</div>

### Table 5 · 外部エージェント CLI E2E 実機能力監査（`LIVE`、インストール済み `cairn 1.8.0` `.deb`、`2026-12-08`）

<sub>独立した外部エージェント CLI が、隔離された `Xvfb` + 一時状態ディレクトリ環境で `/usr/bin/cairn`（`1.8.0`、ネイティブ `cairn-shell`）を駆動し、動的ローカル HTTP ナンスフィクスチャ（`CLI/doctor`、2 ウィンドウカスケード/`--focus`/競合終了コード `2`/`theme aurora`、実 Chromium JS + `POST /api/verify` + フィルタ表計算、17 ツール MCP stdio ハンドシェイク、終了時プロセス残留 `0`；Kimi は Tier-2 `page.snapshot()` の隠しプロンプト注入トラップも実測検証）をテストした結果です。</sub>

| CLI ランナー ＆ モデル | コア 14 項目 | 拡張合計 | ステップ / ツール呼出 | トークン（`In [Uncached + Cache]` + `Out`） | 所要時間 | 検証結果と観測された課題 |
| :--- | :---: | :---: | :---: | :--- | ---: | :--- |
| **Kimi CLI `2.9.0`**<br><sub>`deepseek/deepseek-v4.1-flash-1017`</sub> | **`14/14`**<br><sub>100%</sub> | **`15/16`**<br><sub>93.8%</sub> | 20 steps<br><sub>29 bash calls</sub> | `786,013` `[71,261 + 714,752]` + `7,940`<br><sub>`793,953` total · `90.9%` cache hit</sub> | **71.2&nbsp;s** turn<br><sub>74.1&nbsp;s CLI · 54.5&nbsp;s LLM</sub> | CLI/doctor（`19 ok/1 warn/0 fail`）、2 ウィンドウカスケード、JS/フォーム/`POST`（`BETA`）、カタログ集計（`495`）、17 MCP ツール、終了後プロセス `0` を達成。`opacity:0.001` による **1/3 ライブ AXTree リーク**と SDK 引数/`doctor --json` の改善点を検出（**いずれも `v1.9.0` の `P0-1`/`P0-2` で修正済み**）。 |
| **OpenCode `1.19.2`**<br><sub>`opencode/deepseek-v4.1-flash-free`</sub> | **`14/14`**<br><sub>100%</sub> | `14/14`<br><sub>100%</sub> | `--pure --auto`<br><sub>独立 1 ラン</sub> | — *（CLI ランナーから未出力）* | **96.3&nbsp;s**<br><sub>CLI wall</sub> | コア 14 項目すべて合格（`Chrome/156.0.8078.109` 上の `/`, `/form`, `/catalog`, `POST /api/verify`, 17 MCP ツール, 残留プロセス `0`）；`EGO_LINUX_STATE_DIR` → `CAIRN_LINUX_STATE_DIR` 非推奨警告を検出。 |

### 主要ランタイム・エージェント指標（`v1.8.0` マトリクス ＆ `v1.3.0` ベースライン）

| スイート / 指標 | 実測結果 | 測定条件・内訳 |
| :--- | :--- | :--- |
| **固定ローカル `Qwen3.5-4B` 5 タスク閉ループ**（`v1.8.0`） | **`5/5` PASS**（`100%`）、`18` ターン、`7,296` トークン、ウォール **`9,578.98 ms`** | `@playwright/mcp`（`20,928.45 ms`）比で全体 **`2.18x`**・ブラウザ処理 **`6.33x`** 高速、かつ唯一の `c8` 分離 + **`6/6`** カバートゲート遮断を達成。 |
| **同一ハーネス 競合比較（20 回反復）**（`v1.8.0`） | Tier-0 抽出 **`3.24 ms`**、`773 tok`（2 ターン）、**`6/6` カバート遮断**、20 回ウォール **`2,216.75 ms`**（最速） | 並列 `c8` 分離 **`41.98 ops/s`**（`167.34 ms`）；Tier-1 `thread` モードは単一プロセス RSS `154.59 MB`（`c8` `289.43 MB`、プロセスプール比 `2.45x` 低メモリ）。 |
| **100 回自己修復プレイブック曲線**（`v1.3.0` ベースライン） | **償却 `32.58x` 高速化**（`429.1 ms` vs `13,980.0 ms`）、**ウォーム `88.54x`**（`1.34 ms` `p50`、`98/100` ヒット）、**トークン `87.96%` 削減** | `R1` コールド `149.1 ms` -> `R2-50` `1.49 ms` `p50` -> `R51` `401` 自動修復 `125.2 ms` -> `R52-100` `1.26 ms` `p50`；`schema_drift` 修復 `132.3 ms`。 |
| **Agent-OS 6 シナリオ（`bench:agent`）**（`v1.3.0` ベースライン） | **ターン数 `3.67x` 削減**（`33 -> 9`）、**`tokens_v1` `10.04x` 削減**（`110,045 -> 10,965`）、**総合効率 `36.85x`** | 抽出・フォーム精度 `100.0%`、敵対的プロンプト注入等 `3/3` ゲート検知。 |
| **CoW `fork()` ＆ 並列コンテキスト密度** | `fork()` **`p50=1.27 ms`**（`thread` 時 **`0.96 ms`**）；**`300` 分離コンテキスト**を **`73.15 KB/ctx`** で実行 | **`1,552+`** core + **`77`** shell + **`16`** 3D Studio + **`40`** plugin テスト PASS（`v2.0.0`）。 |

再現手順と詳細は [README.md](README.md) および [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md) を参照してください。

---

## Linux へのインストールと使い方

### システム要件

- **OS**: Linux `x86_64`（Chrome サンドボックスは常に有効のまま動作します）。
- **Node.js**: **`>= 22`**（ソースからのビルド・テスト時に必要；`.deb` には Node 22 ランタイムと Castlabs Electron ネイティブ `cairn-shell` を同梱）。
- **ブラウザ**: Chrome または Chromium メジャーバージョン **`140–170`**（`CAIRN_CHROME_BIN` 指定可）。Firefox `136+` があれば `FirefoxBiDiEngine` を利用可能。

### 1. `.deb` / `.zip` リリース（`tomato991/cairn-browser`）またはソースから導入

`tomato991/cairn-browser` の Releases（`v2.0.0`）から `cairn_2.0.0_amd64.deb`（`126M`、任意で `cairn-ego-compat_2.0.0_amd64.deb`）または `cairn-v2.0.0.zip` を取得し、`SHA256SUMS` で検証後にインストールします（`@cairn/3d-studio` は `plugins/cairn-3d-studio` の独立プラグインであり、`.deb` には含まれません）：

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/cairn_2.0.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/cairn-v2.0.0.zip
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v2.0.0/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
sudo dpkg -i cairn_2.0.0_amd64.deb
sudo dpkg -i cairn-ego-compat_2.0.0_amd64.deb   # ego-browser 互換エイリアス（任意）
cairn doctor --json
```

リポジトリのチェックアウトから導入・ビルドする場合：

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=2.0.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` は **20 項目**（Node、Chrome バージョン、ヘッドレスプローブ、Display、プロキシ、状態ディレクトリ権限、プロファイル分離、MCP、`DiffBaselineStore`、インタースティシャル検出、`shell-runtime` など）を診断します。

### 2. スクリプト実行（`cairn nodejs`）・ウィンドウ操作（`cairn open`）・MCP 接続（`cairn mcp`）

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
await task.finish()
EOF

cairn open                              # 新しいカスケードウィンドウを開く
cairn open https://example.com          # アクティブウィンドウのタブで開く
cairn open --new-window https://example.com
cairn open --focus                      # 既存ウィンドウにフォーカス
cairn open --tray                       # オプトイン システムトレイ有効化（または CAIRN_TRAY=1）
cairn open --engine=chrome              # システム Chrome への即時フォールバック
```

Claude Code / Cursor / Codex からは `stdio` 経由で **17 ツール**（**うち 8 個は読み取り専用**；`CAIRN_MCP_READONLY=1`、`CAIRN_MCP_TOOLS=snapshot,network`、`CAIRN_MCP_DISABLE=1` で制御可）の MCP サーバーに接続します：

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

MCP スキーマ一覧は [docs/mcp.md](docs/mcp.md)、ワークフローコマンド（`record` / `schedule` / `teleport` / `archive` / `export` / `router`）や 6 種類のスタジオテーマ（`cairn theme <id>`）は [README.md](README.md) をご覧ください。

---

## セキュリティ、ゼロテレメトリと互換性

- **テレメトリ完全非収集 ＆ 合成プロファイル分離**: Cairn は**利用状況データやテレメトリを一切収集しません**。また、初回起動時に**個人の Chrome ログイン情報や Cookie を取り込むこともありません**。すべてのプロファイルは専用の合成ディレクトリ（`0o700`/`0o600`）で分離され、`ephemeral` 空間はセッション復元でも永続化されません。
- **ホスト側強制ポリシー（プロンプト外制御）**: ダウンロード・アップロード・ダイアログ・権限はデフォルト拒否。`cred://` / `{{cred:...}}` 資格情報はホスト側でのみ注入し、ストレージバンドルは AES-256-GCM 暗号化（`0600`）、監査ログも `0600` JSONL で記録します。SSRF 遮断、Layer 0 `cairn router` ガード、および `opacity < 0.05` を含む隠しテキスト由来のプロンプト注入を除去・検知する `TaintBit` を備えています。
- **厳格な境界**: JS によるフィンガープリント偽装、CAPTCHA / アンチボット回避（`handoff` のみ）、Chrome サンドボックス無効化は一切行いません。実行時依存関係は **`acorn` 1 個のみ** です。
- **互換性と由来**: 環境変数は `CAIRN_*` を正規プレフィックスとしつつ `EGO_*` 互換マッピングを保持し、`globalThis.ego`、16 ヘルパー、`role "name" [ref=N]` スナップショット形式を維持しています。Cairn は `ego-lite`（MIT, © CitroLabs）から派生した独立の Linux プロジェクトであり、CitroLabs との提携・支援関係はありません。

[Changelog](CHANGELOG.md) · [MCP ドキュメント](docs/mcp.md) · [リリースガイド](docs/release.md) · [ベンチマーク](package/cairn/scripts/bench/README.md) · [セキュリティ](SECURITY.md) · [コントリビュート](CONTRIBUTING.md) · [サポート](SUPPORT.md) · [NOTICE](NOTICE) · [MIT ライセンス](LICENSE)
