<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v3.0.0 Architecture" width="100%" />

# Cairn

**`ego-browser` 하네스와 호환되는 Linux 네이티브 멀티-커널 AI 에이전트 브라우저 & Chrome/CDP 호스트.**

Cairn은 Chrome 없는 HTTP/DOM 커널(`FastHttpDomEngine`)과 격리된 Worker-SPA 커널(`WorkerSpaEngine`: `process` / 옵트인 `thread`)을 Castlabs Electron 기반 네이티브 `cairn-shell`, 영속 Chrome/CDP, `RemoteCdp`, `FirefoxBiDi`, 외부 프로세스 `ExternalProc` 런타임과 결합합니다. `Profile × Space` 탄력 격리, 증분 `diff` 스냅샷, `HostWriteBarrier` 기반 CoW `fork()` 투기적 실행, 자가 치유 인과 플레이북(`CausalPlaybookStoreV2`), 워크플로 도구(`record`/`schedule`/`teleport`/`archive`/`export`), 오프라인 `cairn://3d` 스튜디오 및 `threejs_devtools`를 포함한 18개 도구 MCP 서버를 **단 1개의 런타임 의존성(`acorn`)** 으로 제공합니다.

[![Version v3.0.0](https://img.shields.io/badge/version-v3.0.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Matrix 5/5 4B | 6/6 Covert](https://img.shields.io/badge/matrix_bench-5%2F5_4B_%7C_6%2F6_Covert-34D399?style=flat-square&labelColor=0B0F19)](#검증된-벤치마크-및-외부-에이전트-cli-e2e-감사)
[![MCP 18 Tools](https://img.shields.io/badge/MCP-18_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Runtime Deps: 1 (acorn)](https://img.shields.io/badge/runtime_deps-1_(acorn)-2DD4BF?style=flat-square&labelColor=0B0F19)](package/cairn/package.json)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![Apache-2.0 License](https://img.shields.io/badge/license-Apache--2.0-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

<p>
  <a href="README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <a href="README.ja.md">日本語</a> |
  <b>한국어</b> |
  <a href="README.pt.md">Português</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[왜 Cairn인가](#왜-네이티브-cdpdom--agent-os가-스크린샷-기반-computer-use를-압도하는가) · [아키텍처 및 v3.0.0 핵심 기능](#4계층-하이브리드-아키텍처-및-v300-핵심-개선-사항) · [벤치마크 & Table 5](#검증된-벤치마크-및-외부-에이전트-cli-e2e-감사) · [설치 및 사용법](#linux-설치-및-사용법) · [보안](#보안-제로-텔레메트리-및-호환성)

</div>

---

## 왜 네이티브 CDP/DOM + Agent-OS가 스크린샷 기반 "Computer Use"를 압도하는가

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

스크린샷 기반 "Computer Use" 에이전트는 매 턴 픽셀 렌더링, 이미지 전송, 좌표 추론에 **`2,000–8,000 ms`**를 소모합니다. Cairn은 구조화된 **Accessibility / DOM / Network** 트리 위에서 직접 동작하며 반복 작업을 결정론적 HTTP 플레이북으로 증류합니다:

- **자릿수가 다른 실행 속도**: Tier-0 웜 탐색 **`1.16 ms`** `p50`(Chromium 대비 **`469.75x`**, 콜드 **`2.50 ms`** / **`228.71x`**), Tier-1 Process 웜 **`56.34 ms`** `p50`(콜드 **`59.25 ms`** / **`9.65x`**), 플레이북 재생 **`1.34 ms`**(`p50`, 웜 캐시 **`88.54x`** 가속, 100회 분할 상환 **`32.58x`** 가속).
- **압도적인 토큰 및 턴 절감**: 100회 실행 기준 토큰 **`87.96%`** 절감(`59,196` 토큰 절약, 회당 `673 -> 68.96` 토큰). 6개 시나리오 Agent-OS 벤치마크(`bench:agent`)에서 턴 수 **`3.67x`**(`33 -> 9`), `tokens_v1` **`10.04x`**(`110,045 -> 10,965`)를 줄여 종합 효율 지수 **`36.85x`**를 기록했습니다.
- **CoW `fork()` + `HostWriteBarrier`**: 격리된 VM 분기를 **`1.27 ms` `p50`**(`thread` 모드 **`0.96 ms`**)에 복제하고 `HostWriteBarrier`가 비멱등 요청(`POST`/`PUT`/`PATCH`/`DELETE`)을 가로챕니다. `fork_discard` 시 원본 서버 오발송 **`0`건**을 보장하며 `fork_commit` 시 `HttpOnly` 쿠키를 유지해 재생합니다.
- **자가 치유 인과 플레이북(`CausalPlaybookStoreV2`)**: 실행 중 `401`/`403`/`410` 또는 `schema_drift`를 자동 감지해 재녹화/복구하며(`401` 51회차 `125.2 ms` 자동 치유, `schema_drift` 3건 위반 `132.3 ms` 치유), `0o700`/`0o600` 제로 평문 저장을 강제합니다.

---

## 4계층 하이브리드 아키텍처 및 `v3.0.0` 핵심 개선 사항

`HybridEngineRouter`는 각 탐색에 가장 가벼운 커널을 배정하고, 필요 시 `PortableSessionBundle`(`HttpOnly` 쿠키, `localStorage`/`sessionStorage`, DOM 초안, `TaintBit` 매니페스트)을 통해 상태를 유지한 채 상위 엔진으로 에스컬레이션합니다:

| 계층 / 엔진 | ID | 런타임 메커니즘 및 강화 | 선택 기준 |
| :--- | :--- | :--- | :--- |
| **Tier-0** (`FastHttpDomEngine`) | `fast-http` | Chrome 없는 HTTP/DOM 파서(웜 `1.16 ms` `p50`). 범용 **HTTP-200 봇 / 쿠키 / Anubis-PoW 인터스티셜 탐지**(`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`)로 우회 없이 `waf_or_challenge`로 정확히 분류. | 정적 페이지, SSR, JSON-LD, 기술 문서. |
| **Tier-1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork`(기본) 또는 옵트인 `isolationMode: "thread"` + `node:vm` + `Layout2D` 공간 그리드(`0.752 ms` `p50`) + 인과 제로 유휴 `Quiescence` 고속 안정화 + CoW `fork()` & `HostWriteBarrier`. | 하이드레이션 SPA, 폼, 가상 스크롤 목록, 투기적 분기 탐색. |
| **Tier-2 네이티브** (`cairn-shell` / `ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `cairn-shell`, `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Castlabs Electron 기반 네이티브 **`cairn-shell`**, `--remote-debugging-pipe` 영속 Linux Chrome(TCP 포트 미사용), 무의존성 RFC 6455 WebSocket(`remote-cdp`), `storageKey` 격리를 갖춘 `FirefoxBiDiEngine`(Firefox `136+`). | WebGL, 리치 에디터, OOPIF, 스크린샷, 인증 흐름, 빈 DOM 에스컬레이션. |
| **Tier-2 IPC** (`ExternalProcEngine`) | `external-proc` | `stdio` 또는 Unix 소켓 기반 외부 프로세스 `cairn-ext-v1` NDJSON 프로토콜(환경 변수 정제 및 watchdog 포함). | 외부 엔진 격리 및 라이선스 방화벽. |

### `v3.0.0` 핵심 개선 사항 (`v2.2.0`–`v3.0.0`)

- **Trusted Chrome Space, 공식 `DevToolsActivePort` 브리지 및 Dual-Lock 방화벽 (`v3.0.0`)**: `ws://127.0.0.1` 기반 `TrustedChromeBridge`, 로그인 차단 플래그/설정을 제거한 클린 시스템 Chrome 실행, `cairn-shell`의 Trusted Chrome Handoff Bar, 옴니박스 동기화 수정 및 옵트인 Google 인증 라우터를 제공합니다.
- **자율 공급망 거버너 (`v2.4.0`) 및 5계층 스킬 거버너 (`v2.3.0`)**: fail-closed 보안 감사(`src/supply-chain/`), SHA-256 잠금 파일, 격리 단계형 자동 업데이터, 선언적 백엔드 레지스트리 `plugins/backends.json`, `src/skill-governor/`, `cairn-camera-craft`(`plugins/cairn-video-studio` `6 -> 8` 도구) 및 비계측 RFC 8252 인증 핸드오프를 추가했습니다.
- **재현 가능한 3D 툴체인 및 Fight Director v2 (`v2.2.0`)**: 선언적 `blender_build_assembly`(`14 -> 15` 도구), `cairn://3d` 50/50 분할 아레나·바이너리 GLB 2.0 로더·`studioRecorder`, `threejs_devtools`(`qa_audit`, `studio_action`, `record_video`), `cairn-fight-director` v2.0.0을 추가했습니다(런타임 의존성은 `acorn` `1`개 유지).

<details>
<summary><strong>이전 마일스톤 <code>v2.1.0</code>(CDP <code>threejs_devtools</code>, 오프라인 <code>cairn://3d</code> 스튜디오, Three.js 스킬 및 Blender 브리지)</strong></summary>

- **네이티브 CDP `threejs_devtools` MCP 도구(17 -> 18개 도구)**: `detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame` 등 7가지 구조화된 액션으로 Three.js / R3F / WebGL / WebGPU 장면을 CDP로 직접 검사·조정합니다(`128 KB` JSON 상한, `CAIRN_MCP_READONLY=1` 시 변경 액션은 `EGO_POLICY_DENIED`로 fail-closed 차단).
- **오프라인·무-CDN `cairn://3d` WebGL2 PBR 3D 스튜디오 탭**: `cairn-shell` 내 샌드박스 탭으로 동작하며 `window.__cairnThreeDevTools` v1 계약, 수요 기반 렌더링(`idleDrawDelta === 0`), GLB / OBJ / STL 내보내기 및 AI Cockpit 원클릭 실행 버튼을 제공합니다(`preload-ui.cjs` / `UI_IPC` 권한 제로).
- **엄선된 Three.js r186 스킬 13종 + `cairn-3d-toolchain`**: WebGL 및 WebGPU/TSL을 다루는 13개 `threejs-*` 스킬과 통합 `cairn-3d-toolchain` 스킬을 모든 플러그인 호스트에 기본 번들링했습니다.
- **클린룸 MIT 프로세스 격리 Blender 브리지(`plugins/cairn-3d-studio`, `7 -> 14` 타입드 도구)**: `blender_probe`, `blender_scene_info`, `blender_create_primitive`, `blender_transform`, `blender_assign_pbr`, `blender_export_glb`, `blender_render_preview` 7종 도구를 추가했습니다. 기본 fail-closed 킬 스위치(`CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1`), 최소 허용 환경 서브프로세스 격리, 8-IOC StealC v2 공급망 차단(`CAIRN_BLENDER_IOC_BLOCKED`)을 강제합니다.

</details>

<details>
<summary><strong>이전 마일스톤 <code>v2.0.0</code>·<code>v1.9.0</code> 주요 내역(AI Cockpit, <code>@cairn/3d-studio</code>, 핫패스 가속)</strong></summary>

- **AI Cockpit 사이드바 & 옵트인 트레이(`v2.0.0`)**: `Ctrl+Shift+A`로 전환하는 제로 트러스트 루프백 LLM 사이드바(Obsidian/Paper 테마, 200메시지 링 상한)와 `--tray` / `CAIRN_TRAY=1` 시스템 트레이(비활성 시 오버헤드 제로).
- **독립 무의존성 `@cairn/3d-studio` 및 핫패스 가속(`v2.0.0`)**: 순수 JS CSG 불리언 엔진, GLB/STL/OBJ 내보내기, 오프라인 WebGL2 프리뷰(**`.deb` 패키지 제외**); 3D Studio 리비전 캐시 **`1,805x–69,001x`** 가속, 비캐시 CSG **`26.2x`**, Shell 주소창 **`1,244x`**, `buildSnapshotResult` **`5.1x`**, 시드 기반 속성 회귀 테스트(**`1,552+`** core + **`77`** shell + **`16`** 3D Studio + **`40`** plugin 통과).
- **Castlabs Electron 네이티브 `cairn-shell` 및 보안 강화(`v1.9.0`)**: 다중 창 격리(`.deb` `126M`), `P0-1` Tier-2 AXTree `opacity < 0.05` 필터, `P0-2` SDK/`doctor --json` 개선, `P0-4` OAuth 줄바꿈 URL 정리, `P1-1` 지연 세션 복원(`shared`/`profile` 전용), `P1-2` 무-IPC 주소창 자동완성.

</details>

---

## 검증된 벤치마크 및 외부 에이전트 CLI E2E 감사

<div align="center">

<img src="docs/assets/cairn-v16-competitor-matrix.svg" alt="Cairn Cross-Competitor & Cross-Paradigm Matrix" width="100%" />

</div>

### Table 5 · 외부 에이전트 CLI E2E 역량 감사(`LIVE`, 설치된 `cairn 1.8.0` `.deb`, `2026-12-08`)

<sub>독립된 외부 에이전트 CLI가 격리된 `Xvfb` + 임시 상태 디렉터리 환경에서 설치된 `/usr/bin/cairn`(`1.8.0`, 네이티브 `cairn-shell`)을 직접 구동해 동적 로컬 HTTP 논스 픽스처(`CLI/doctor`, 2창 캐스케이드/`--focus`/충돌 종료 코드 `2`/`theme aurora`, 실제 Chromium JS + `POST /api/verify` + 필터 테이블 합산, 17개 도구 MCP stdio 핸드셰이크, 종료 후 잔류 프로세스 `0`; Kimi는 라이브 Tier-2 `page.snapshot()` 숨김 인젝션 트랩도 추가 검증)를 수행한 실측 결과입니다.</sub>

| CLI 러너 & 모델 | 핵심 14항목 | 확장 합계 | 스텝 / 도구 호출 | 토큰(`In [Uncached + Cache]` + `Out`) | 소요 시간 | 검증 결과 및 발견 사항 |
| :--- | :---: | :---: | :---: | :--- | ---: | :--- |
| **Kimi CLI `2.9.0`**<br><sub>`deepseek/deepseek-v4.1-flash-1017`</sub> | **`14/14`**<br><sub>100%</sub> | **`15/16`**<br><sub>93.8%</sub> | 20 steps<br><sub>29 bash calls</sub> | `786,013` `[71,261 + 714,752]` + `7,940`<br><sub>`793,953` total · `90.9%` cache hit</sub> | **71.2&nbsp;s** turn<br><sub>74.1&nbsp;s CLI · 54.5&nbsp;s LLM</sub> | CLI/doctor(`19 ok/1 warn/0 fail`), 2창 캐스케이드, JS/폼/`POST`(`BETA`), 카탈로그 합산(`495`), 17개 MCP 도구, 잔류 프로세스 `0` 통과; `opacity:0.001` 기반 **1/3 라이브 AXTree 누수** 및 SDK 인자/`doctor --json` 개선점 포착(**`v1.9.0`의 `P0-1`/`P0-2`에서 수정 완료**). |
| **OpenCode `1.19.2`**<br><sub>`opencode/deepseek-v4.1-flash-free`</sub> | **`14/14`**<br><sub>100%</sub> | `14/14`<br><sub>100%</sub> | `--pure --auto`<br><sub>격리 1회 실행</sub> | — *(CLI 러너 미출력)* | **96.3&nbsp;s**<br><sub>CLI wall</sub> | 핵심 14항목 전체 통과(`Chrome/156.0.8078.109`에서 `/`, `/form`, `/catalog`, `POST /api/verify`, 17개 MCP 도구, 잔류 프로세스 `0`); `EGO_LINUX_STATE_DIR` → `CAIRN_LINUX_STATE_DIR` 지원 중단 경고 확인. |

### 주요 런타임·에이전트 지표 (`v1.8.0` 매트릭스 & `v1.3.0` 기준선)

| 스위트 / 역량 | 실측 결과 | 범위 및 세부 수치 |
| :--- | :--- | :--- |
| **고정 로컬 `Qwen3.5-4B` 5개 태스크 폐루프**(`v1.8.0`) | **`5/5` PASS**(`100%`), `18`턴, `7,296` 토큰, 총 **`9,578.98 ms`** | `@playwright/mcp`(`20,928.45 ms`) 대비 전체 **`2.18x`**·브라우저 **`6.33x`** 빠르며 유일하게 `c8` 격리 + **`6/6`** 숨김 인젝션 차단 달성. |
| **동일 하네스 다중 러너 비교(20회 반복)**(`v1.8.0`) | Tier-0 추출 **`3.24 ms`**, `773 tok`(2턴), **`6/6` 차단**, 20회 총 **`2,216.75 ms`**(최고 속도) | 병렬 `c8` 격리 **`41.98 ops/s`**(`167.34 ms`); Tier-1 `thread` 모드는 단일 프로세스 RSS `154.59 MB`(`c8` `289.43 MB`, 프로세스 풀 대비 `2.45x` 절감). |
| **100회 자가 치유 플레이북 곡선**(`v1.3.0` 기준선) | **분할 상환 `32.58x` 가속**(`429.1 ms` vs `13,980.0 ms`), **웜 `88.54x`**(`1.34 ms` `p50`, `98/100` 적중), **토큰 `87.96%` 절감** | `R1` 콜드 `149.1 ms` -> `R2-50` `1.49 ms` `p50` -> `R51` `401` 자가 치유 `125.2 ms` -> `R52-100` `1.26 ms` `p50`; `schema_drift` 치유 `132.3 ms`. |
| **Agent-OS 6개 시나리오(`bench:agent`)**(`v1.3.0` 기준선) | **턴 수 `3.67x` 감소**(`33 -> 9`), **`tokens_v1` `10.04x` 감소**(`110,045 -> 10,965`), **종합 효율 지수 `36.85x`** | 추출/폼 정확도 `100.0%`, 적대적 프롬프트 주입 등 `3/3` 안전 게이트 탐지. |
| **CoW `fork()` 및 컨텍스트 밀도** | `fork()` **`p50=1.27 ms`**(`thread` **`0.96 ms`**); **`300`개 격리 컨텍스트** **`73.15 KB/ctx`** | **`1,552+`** core + **`77`** shell + **`16`** 3D Studio + **`40`** plugin 테스트 PASS(`v2.0.0`). |

전체 방법론 및 실행 스크립트는 [README.md](README.md) 및 [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md)를 참고하세요.

---

## Linux 설치 및 사용법

### 요구 사양

- **OS**: Linux `x86_64` (Chrome 샌드박스는 항상 활성 상태를 유지합니다).
- **Node.js**: **`>= 22`** (소스 빌드/테스트 시 필요; `.deb` 패키지에는 Node 22 런타임과 Castlabs Electron 네이티브 `cairn-shell`이 내장됨).
- **브라우저**: Chrome 또는 Chromium **`140–170`** (`CAIRN_CHROME_BIN` 지정 가능), 선택적 Firefox `136+` (`FirefoxBiDiEngine`).

### 1. `.deb` / `.zip` 릴리스(`tomato991/cairn-browser`) 또는 소스 체크아웃 설치

`tomato991/cairn-browser` Releases(`v3.0.0`)에서 `cairn_3.0.0_amd64.deb`(선택 사항: `cairn-ego-compat_3.0.0_amd64.deb`) 또는 `cairn-v3.0.0.zip`을 내려받아 `SHA256SUMS` 확인 후 설치합니다(`@cairn/3d-studio`는 `plugins/cairn-3d-studio` 독립 플러그인으로 제공되며 `.deb`에서는 엄격히 제외됩니다):

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn_3.0.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn-v3.0.0.zip
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
sudo dpkg -i cairn_3.0.0_amd64.deb
sudo dpkg -i cairn-ego-compat_3.0.0_amd64.deb   # 선택적 ego-browser 별칭 심(shim)
cairn doctor --json
```

저장소 체크아웃에서 직접 설치/빌드하는 경우:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=3.0.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor`는 **20개 항목**(Node, Chrome 버전 범위, 헤드리스 프로브, 디스플레이, 프록시, 상태 디렉터리 권한, 프로필 격리, MCP 가용성, `DiffBaselineStore`, 인터스티셜 탐지, `shell-runtime` 등)을 점검합니다.

### 2. JS 스크립트 실행(`cairn nodejs`), 창 관리(`cairn open`) 및 MCP 연결(`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
await task.finish()
EOF

cairn open                              # 새 계단식 창 열기
cairn open https://example.com          # 활성 창의 탭에서 열기
cairn open cairn://3d                   # 오프라인 WebGL2 3D 스튜디오 열기
cairn open --new-window https://example.com
cairn open --focus                      # 기존 창 포커스
cairn open --tray                       # 옵트인 시스템 트레이 활성화(또는 CAIRN_TRAY=1)
cairn open --engine=chrome              # 시스템 Chrome으로 즉시 폴백
```

Claude Code, Cursor, Codex를 `stdio` 기반 **18개 도구**(`threejs_devtools` 포함; `readOnlyHint: true` 9개, 읽기 전용 모드에서는 변경 액션을 `EGO_POLICY_DENIED`로 차단; `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network`, `CAIRN_MCP_DISABLE=1`로 제한 가능) MCP 서버에 연결합니다:

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

전체 MCP 스키마는 [docs/mcp.md](docs/mcp.md), 워크플로 CLI(`record`/`schedule`/`teleport`/`archive`/`export`/`router`) 및 6종 스튜디오 테마(`cairn theme <id>`)는 [README.md](README.md)에서 확인할 수 있습니다.

---

## 보안, 제로 텔레메트리 및 호환성

- **제로 텔레메트리 및 합성 프로필 격리**: Cairn은 **어떠한 사용 통계나 텔레메트리도 수집하지 않으며**, 첫 실행 시 **개인 Chrome 로그인 정보나 쿠키를 절대 가져오지 않습니다**. 모든 프로필은 격리된 합성 디렉터리(`0o700`/`0o600`)에서 동작하며 `ephemeral` 공간은 세션 복원 시에도 저장되지 않습니다.
- **호스트 측 강제 보안 정책(프롬프트 외부 제어)**: 다운로드/업로드/대화상자/권한 기본 거부, 호스트 전용 `cred://` 및 `{{cred:...}}` 자격 증명 주입, AES-256-GCM 암호화 번들(`0600`), JSONL 감사 로그(`0600`), SSRF 차단, Layer 0 `cairn router` 가드 및 `opacity < 0.05`를 포함한 숨김 텍스트 프롬프트 주입을 제거·탐지하는 `TaintBit`을 제공합니다.
- **엄격한 경계**: JS 지문 스푸핑 금지, CAPTCHA/안티봇 우회 금지(`handoff`만 지원), Chrome 샌드박스 비활성화 금지. 런타임 의존성은 **`acorn` 단 1개**로 고정되어 있습니다.
- **호환성 및 출처**: `CAIRN_*`이 기본 환경 변수 접두사이며(`EGO_*` 호환 매핑 유지), `globalThis.ego`, 16개 헬퍼, `role "name" [ref=N]` 스냅샷 계약을 유지합니다. Cairn은 `ego-lite`(MIT, © CitroLabs)에서 파생된 독립 Linux 프로젝트로, CitroLabs와 제휴 또는 후원 관계가 없습니다.

[Changelog](CHANGELOG.md) · [MCP 문서](docs/mcp.md) · [릴리스 가이드](docs/release.md) · [벤치마크](package/cairn/scripts/bench/README.md) · [보안](SECURITY.md) · [기여 가이드](CONTRIBUTING.md) · [지원](SUPPORT.md) · [고지 사항](NOTICE) · [MIT 라이선스](LICENSE)
