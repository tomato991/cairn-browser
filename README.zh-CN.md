<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v3.0.0 Luminous Obsidian Architecture" width="100%" />

# Cairn

**Linux 原生三级自适应 Agent 浏览器与 Chrome/CDP 宿主。**

Cairn 将零开销 HTTP/DOM 内核、进程/线程隔离 Worker-SPA 内核与持久化真实 Chrome/CDP、RemoteCDP、Firefox WebDriver BiDi 及进程外 `ExternalProc` 运行时融为一体——内置弹性 `Profile x Space` 隔离、PSL 域名级加密迁徙（`cairn teleport --domain`）、示教转零明文自愈剧本（`cairn record`）、空间隔离 Cron 定时任务（`cairn schedule`）、去污点离线 BM25+ 记忆库（`cairn archive`）、安全制品导出（`cairn export`）、Layer 0 跨端安全路由、离线 `cairn://3d` WebGL2 PBR 3D 工作室与 18 工具 MCP 服务器（含 `threejs_devtools`）；零预编译原生二进制，严格保持 **1 个运行时依赖（`acorn`）**。

[![Version v3.0.0](https://img.shields.io/badge/version-v3.0.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Matrix 5/5 4B | 6/6 Covert](https://img.shields.io/badge/matrix_bench-5%2F5_4B_%7C_6%2F6_Covert-34D399?style=flat-square&labelColor=0B0F19)](#横向竞品矩阵与实测基准)
[![Tests 1,552+ + 77 + 16 + 40](https://img.shields.io/badge/tests-1%2C552%2B_%2B_77_%2B_16_%2B_40_PASS-34D399?style=flat-square&labelColor=0B0F19)](package/cairn/package.json)
[![Runtime Deps: 1 (acorn)](https://img.shields.io/badge/runtime_deps-1_(acorn)-2DD4BF?style=flat-square&labelColor=0B0F19)](package/cairn/package.json)
[![MCP 18 Tools](https://img.shields.io/badge/MCP-18_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![Apache-2.0 License](https://img.shields.io/badge/license-Apache--2.0-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Português](README.pt.md) | [Español](README.es.md) | [Français](README.fr.md) | [Italiano](README.it.md) | [Русский](README.ru.md)
· [价值矩阵](#核心价值矩阵)
· [10 秒选型](#10-秒选型指南何时选择-cairn)
· [竞品矩阵与实测](#横向竞品矩阵与实测基准)
· [对比 Computer Use](#为何原生认知浏览器-os-优于截屏-computer-use)
· [快速开始](#快速开始与-mcp-接入)
· [社区实战方案](#社区高频实战应用方案从-ego-lite-生态到-cairn-v300-全面升级)
· [三级引擎](#三级自适应引擎与-cow-推测执行)
· [Agent-OS](#agent-os-与自愈因果-playbook)
· [历史基线指标](#历史基准与专项验证指标)
· [主题与安全](#电影级控制台6-套工作室主题与安全模型)
· [功能映射](#功能矩阵与源码映射)
· [参考与渊源](#参考兼容性与项目渊源)
· [许可证](#贡献支持安全与-mit-许可证)

[License](LICENSE) · [Notices](NOTICE) · [Changelog](CHANGELOG.md) ·
[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) ·
[Support](SUPPORT.md)

</div>

---

## 核心价值矩阵

Cairn 不是又一个页面自动化封装库，而是一个常驻 Linux 宿主与多内核运行时：它直接持有真实浏览器实例，为每个 Agent 分配隔离的 `TaskSpace` 任务空间，跨脚本轮次保留登录态与标签页，并在 LLM 提示词之外的宿主机侧强制执行安全策略。

| 核心支柱 | `v3.0.0` 交付能力 | 实测依据（`v3.0.0` 实测矩阵 + `v2.0.0`–`v3.0.0` 性能基准与能力） |
| :--- | :--- | :--- |
| **原生 `cairn-shell`、AI Cockpit 与 `cairn://3d` 工作室** | 基于 Castlabs Electron `BaseWindow + WebContentsView` 的原生壳体（`0` 运行时依赖）、**AI Cockpit 侧栏**（`Ctrl+Shift+A` / 顶栏胶囊、零信任回环 LLM 桥接、Obsidian/Paper 主题、单调请求门控、200 条环形上限、一键启动 `3D Studio`）、**离线零 CDN `cairn://3d` WebGL2 PBR 3D 工作室标签页**（`window.__cairnThreeDevTools` v1、按需渲染 `idleDrawDelta === 0`、GLB/OBJ/STL 导出、零 `preload-ui.cjs` / `UI_IPC` 特权）、**可选系统托盘**（`--tray` / `CAIRN_TRAY=1`）、多窗口隔离与索引化地址栏补全。 | `.deb` 安装包瘦身 `-21.19%`（`126M`）；Shell Omnibox（`2,500` 条目 x `300` 键入）：`499.0 ms -> 0.40 ms`（**`1,244x`** 提速，堆分配降 **`32.2x`**；冷启动选择性查询 **`~335x`**）；`cairn://3d` 实测 `idleDrawDelta === 0`；**`77`** 项 shell 测试通过（`v2.0.0`）；末窗关闭 `0` 后台残留进程。 |
| **三级自适应内核与线程池隔离** | 静态/SSR 页面直通零 Chrome 的 `FastHttpDomEngine`，交互式 SPA 路由至支持进程池与 `isolationMode: "thread"` 线程池的 `WorkerSpaEngine`，长尾 WebGL/WAF/登录流经 `PortableSessionBundle` 有状态热升至 `ChromeCdpEngine`、`RemoteCdpEngine`、`FirefoxBiDiEngine` 或 `ExternalProcEngine`。 | Tier-0 冷 **`2.26 ms`**（较 Chromium **`251.91x`**）/ 热 **`0.99 ms`**（**`551.11x`**，突破亚毫秒）；Tier-1 进程池冷 `66.91 ms`（**`8.49x`**）/ 热 `66.47 ms`；Tier-1 线程池冷 **`58.90 ms`**（**`9.65x`**）、基础 RSS **`154.76 MB`**（单进程）、`c8` `127.37 ms` / **`288.53 MB`**（较进程池再降 **`2.46x`**，`v3.0.0` 矩阵）。 |
| **3D 工具链、`@cairn/3d-studio` 与清洁室 Blender 桥** | 独立零依赖 **`@cairn/3d-studio`** 插件（`plugins/cairn-3d-studio`，纯 JS CSG 布尔引擎、GLB/STL/OBJ 导出、离线 WebGL2 预览、严格不打入 `.deb`）新增清洁室 MIT 进程隔离 **Blender 桥接**（`7 -> 14` 类型化工具、`CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` 默认失败关闭开关与 8-IOC StealC v2 供应链拦截），并全插件宿主内置 **13 个 Three.js r186 技能 + `cairn-3d-toolchain`**。 | `v2.0.0` `buildSnapshotResult` `55.1 -> 10.9 ms`（**`5.1x`**）、`matchPromptInjections` **`2.7x`** 提速与 **`47.5x`** 低堆分配、`computeLayout2d` **`2.3x`** 提速；3D Studio 修订缓存 **`1,805x–69,001x`** 提速，无缓存 CSG `509.7 -> 19.4 ms`（**`26.2x`**）；Blender 桥默认阻断任意脚本与 `8/8` StealC v2 IOC。 |
| **弹性空间、作用域迁徙与自主工作流** | 内存感知弹性 `Profile x Space`（`16`–`128` 标签页）、`AES-256-GCM` `cairn teleport --domain`（PSL 保护与 `__Host-` 不可降级）、单调 `snapshotEpoch` 防漂移、`cairn record` / `schedule` / `archive` / `export` 全栈能力。 | `25` 空间（`elasticMaxTabs=24`）`p50=0.0076 ms`；**`4/4`** `__Host-` 攻击拦截（`3.232 ms`）；**`4/4`** 跨源/不透明源漂移拦截（`0.2126 ms`）；CoW `fork()` **`0.97 ms`** `p50`（`0` 源站误发）；Playbook 100 次自愈热回放 **`0.61 ms`**（`401` 自愈 `19.98 ms`，省 `87.96%` Token）。 |
| **CDP 3D 检查工具、AX 防护与路由门禁** | 原生 CDP **`threejs_devtools`** MCP 工具（`17 -> 18` 工具，7 项结构化动作）、`CausalPlaybookStoreV2` 盲审加固、`ENOTEMPTY` CI 抖动消除（`20/20`）、`P0-1` Tier-2 AXTree `opacity < 0.05` 隐蔽注入过滤、`cairn router` Layer 0 阻断门禁、宿主机侧 `cred://` 解析与多编码线性脱敏。 | **`6/6 (100%)`** 隐蔽注入防御 + 实时 Tier-2 `opacity < 0.05` 剥离；**`8/8 (100%)`** 路由防火墙拦截（`0/2` 误杀）；`Qwen3.5-4B` 闭环 **`5/5 (100%)`**；`v2.0.0` 基线 **`1,552+`** core + **`77`** shell + **`16`** 3D Studio + **`40`** plugin 测试全绿；`1` 个运行时依赖（`acorn`）。 |

### `v3.0.0` 核心亮点（`v2.2.0`–`v3.0.0`）

- **可信 Chrome 空间与官方 `DevToolsActivePort` 桥接（`v3.0.0`，`docs/rfc-v2.5-trusted-chrome-space.md`）**：新增基于 `ws://127.0.0.1`（`DevToolsActivePort`）的 `TrustedChromeBridge`、移除系统 Chrome 启动器中的登录污染参数与禁用登录偏好设置，并在 `cairn-shell` 中新增 Trusted Chrome Handoff Bar、地址栏聚焦同步修复、可选 Google 登录路由与双锁防火墙。
- **自主供应链治理与 RFC 8252 登录交接（`v2.4.0`，`docs/rfc-v2.4-autonomous-supply-chain-governor.md`）**：新增 `package/cairn/src/supply-chain/` 失败关闭安全审计器、SHA-256 锁文件校验、隔离区先验后换自动更新器、声明式外部后端注册表 `plugins/backends.json`（Sculta/Forma 许可证隔离）以及零插桩系统浏览器 RFC 8252 认证交接。
- **五层统一 Skill 治理器与摄影运镜规范（`v2.3.0`，`docs/rfc-v2.3-skill-governor-and-camera-craft.md`）**：新增 `package/cairn/src/skill-governor/`（五层 Skill 注册表、冲突审计器、渐进披露编译器及 CLI/MCP 工具），并在 `plugins/cairn-video-studio` 新增 `cairn-camera-craft` 与 `camera_craft_*` MCP 工具（`6 -> 8`）。
- **3D 可复现工具链与 Fight Director v2（`v2.2.0`，`docs/rfc-v2.2-3d-repro-toolchain-recorder.md`）**：新增声明式 `blender_build_assembly`（`14 -> 15` 工具）、`cairn://3d` 50/50 分屏竞技场与二进制 GLB 2.0 骨骼加载器 / `qaAudit` / `studioRecorder`、`threejs_devtools`（`qa_audit`、`studio_action`、`record_video`）以及 `cairn-fight-director` v2.0.0（核心运行时依赖严格锁定为 `1` 个：`acorn`）。

<details>
<summary><strong>前置里程碑回顾：<code>v2.1.0</code>（CDP <code>threejs_devtools</code>、离线 <code>cairn://3d</code> 工作室、Three.js 技能与 Blender 桥接）</strong></summary>

- **原生 CDP `threejs_devtools` MCP 工具（`17 -> 18` 工具）**：提供 7 项结构化动作（`detect`、`inspect`、`material_patch`、`light_tune`、`camera_pose`、`perf_stats`、`capture_frame`），通过 CDP 直接检查与微调 Three.js、React Three Fiber、WebGL 与 WebGPU 场景（`128 KB` JSON 体积上限、非可信信封包裹；开启 `CAIRN_MCP_READONLY=1` 时写操作以 `EGO_POLICY_DENIED` 失败关闭拦截）。
- **离线零 CDN `cairn://3d` WebGL2 PBR 3D 工作室标签页**：在 `cairn-shell` 内作为沙箱标签页运行（零 `preload-ui.cjs` / `UI_IPC` 特权、严格离线 CSP），实现冻结的 `window.__cairnThreeDevTools` v1 契约、按需渲染（`idleDrawDelta === 0`）、`.glb`/`.obj`/`.stl` 导出及 AI Cockpit 侧栏一键直达启动器。
- **13 个精选 Three.js r186 技能 + `cairn-3d-toolchain`**：跨全部插件宿主打包交付 13 个覆盖 WebGL 与 WebGPU/TSL 的本地 Three.js r186 技能（`threejs-animation` .. `threejs-textures`）以及统一的 `cairn-3d-toolchain` 确定性工作流技能（全文本零字面量 Emoji）。
- **清洁室 MIT 进程隔离 Blender 桥接（`plugins/cairn-3d-studio`，`7 -> 14` 类型化工具）**：新增 `blender_probe`、`blender_scene_info`、`blender_create_primitive`、`blender_transform`、`blender_assign_pbr`、`blender_export_glb` 与 `blender_render_preview` 7 个类型化工具，通过 `--background --factory-startup --disable-autoexec --python-exit-code 1` 与 `0o600` 载荷独立进程运行；默认开启 `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` 失败关闭开关、`exportRoot` 路径牢笼，以及针对 StealC v2 供应链投毒的 8-IOC 阻断清单与非软链本地插件扫描器（`CAIRN_BLENDER_IOC_BLOCKED`）。

</details>

<details>
<summary><strong>前置里程碑回顾：<code>v2.0.0</code>（AI Cockpit 侧栏、可选系统托盘、独立 <code>@cairn/3d-studio</code> 与热路径性能跃升）</strong></summary>

- **AI Cockpit 侧栏**：在 `cairn-shell` 内通过 `Ctrl+Shift+A` 或顶栏胶囊按钮一键切换；经由零信任回环（loopback）LLM 桥接通信，同步适配 Obsidian / Paper 主题，支持单调递增请求门控与 200 条消息环形缓冲上限。
- **可选系统托盘（Opt-in System Tray）**：通过 `--tray` 或 `CAIRN_TRAY=1` 按需开启打开 / 隐藏 / 退出快捷控制；未启用时保持**零后台与界面开销**。
- **独立零依赖 `@cairn/3d-studio` 插件（`plugins/cairn-3d-studio`）**：内置纯 JS CSG 布尔引擎、GLB / STL / OBJ 导出器、离线 WebGL2 预览工作室与 MCP 服务器；作为独立插件维护，**严格排除在 `.deb` 安装包之外**。
- **经实测验证的 `v2.0.0` 热路径性能与可靠性加固**（`Node v22.23.5 linux-x64` 成对 `old vs new` 不可变基准）：
  - **3D Studio 修订缓存（`inspect` / `GLB` / `STL` / `OBJ`）**：提速 **`1,805x–69,001x`**，单次操作堆内存分配降低 **`18,766x–49,429x`**。
  - **3D Studio 无缓存路径与空闲渲染**：纯无缓存 CSG（`loadDemoScene`）`509.7 ms -> 19.4 ms`（**`26.2x`** 提速），纯无缓存 OBJ `179.5 ms -> 26.8 ms`（**`6.7x`** 提速），WebGL2 静止空闲绘制降为 `60fps -> 0 draws/sec`。
  - **Shell Omnibox 地址栏（`2,500` 条目 x `300` 次键入）**：`499.0 ms -> 0.40 ms`（**`1,244x`** 提速，堆分配降低 **`32.2x`**；冷启动选择性查询提速 **`~335x`**）。
  - **Core 核心热路径**：`buildSnapshotResult` `55.1 ms -> 10.9 ms`（**`5.1x`** 提速）；`matchPromptInjections` **`2.7x`** 提速且堆分配降低 **`47.5x`**；`computeLayout2d` **`2.3x`** 提速。
  - **诚实内存说明**：基础 Chromium / Electron / Node 操作系统常驻 RSS 受物理运行基线约束（约 `120–180 MB`）；文中 `>1,000x` 内存降幅指热路径上的单次操作堆内存分配（heap allocation）与 GC 抖动缩减。
  - **安全与稳定性加固**：完成全量盲审 P0/P1/P2 修复，`ENOTEMPTY` CI 偶发抖动清零（`20/20` 干净通过），并建立覆盖 **`1,552+` core + `77` shell + `16` 3D Studio + `40` plugin** 的种子化属性回归测试集。

</details>

<details>
<summary><strong>前置里程碑回顾：<code>v1.9.0</code>（原生 <code>cairn-shell</code> 多窗口隔离、Tier-2 AX 防护与 SDK 易用性）</strong></summary>

- **原生 `cairn-shell` 多窗口隔离与 `.deb` 瘦身（`package/cairn-shell`，`126M`）**：基于 Castlabs Electron `BaseWindow + WebContentsView`（`0` 运行时依赖），实现按 `windowId` 隔离的标签栏/浮层/快捷键、`--process-per-site` 降内存、Ubuntu 24.04+ AppArmor 4.0 规则、`P1-1` 懒加载会话恢复（仅限 `shared`/`profile`，严禁 `ephemeral`）及退出落盘加固、`P1-2` 零新增 IPC 地址栏自动补全，以及 `P0-4` `sanitizeHttpNavigationUrl()` 修复终端折行 OAuth URL 粘贴空格问题。
- **Tier-2 AX 隐蔽注入拦截、SDK 易用性与文档对齐（`P0-1`、`P0-2`、`P0-3`）**：`snapshot-ax.ts` 在实时 Tier-2 Chrome `page.snapshot()` 中过滤 `opacity < 0.05` 隐藏节点；`task.finish()` 支持无参调用、`page.waitForFunction(fn, opts)` 支持双参数；`cairn doctor --json` 在顶层输出 `shellMode` 与 `summary` 并明确 `host` 按需拉起语义；`AGENTS.md` 与 `docs/rfc-v1.9-native-shell.md` 全量对齐（`1,548/1,548` cairn + `42/42` shell main + `11/11` shell UI 测试全绿）。

</details>

<details>
<summary><strong>前置里程碑回顾：<code>v1.8.0</code>（"核心代码精简与 Tier-1 内核加速"）与 <code>v1.7.0</code> 核心能力</strong></summary>

- **核心内核去重与极简交付体积（`src/engine/cdp-shared.ts`、`dom-shared.ts`）**：收敛 Tier-0/Tier-1/Tier-2 公共 DOM 与 CDP 处理逻辑，对比 `v1.7.0` 在 `package/cairn/src/`（`123` 个 `.ts` 文件）下净减 **`-746`** 行代码至 **`98,877`** 行（核心去重 `-1,029` 行），CLI 单文件打包体积收敛至 `2,529,402 B`（约 `2.41 MiB`），严格保留 **1 个运行时依赖（`acorn`）** 且无任何预编译原生二进制。
- **Tier-1 因果零空闲快收与线程池模式（`worker-spa-engine.ts`、`worker-spa-runtime.ts`、`worker-spa-protocol.ts`）**：消除固定等待尾部空耗，`vueVirtualScroll` `p50` 由 `43.752 ms` 降至 **`4.718 ms`**（**`9.27x`**），`tier1DelayedSpa` `p50` 由 `82.015 ms` 降至 **`44.693 ms`**（`quiescenceP50Ms` `77 -> 42 ms`）；新增 `isolationMode: "thread"` 线程池模式，基础 RSS 降至 **`154.59 MB`**（单进程），`c8` 并发 RSS 降至 **`289.43 MB`**（较进程池 `709.50 MB` 再降 **`2.45x`**）。
- **`layout-2d` 空间网格与 16 组 Oracle 属性证明（`src/engine/layout-2d.ts`、`layout-2d.test.mjs`）**：引入空间网格命中测试与查表式 `parseBoxSides`，`layout2d500Nodes` `p50` 从 `3.049 ms` 加速至 **`0.752 ms`**（5-warmup **`4.05x`**，预热 V8 TurboFan 达 **`0.365 ms` / `8.35x`**），并由 16 组随机化 Oracle 属性测试保障 100% 几何与污点等价性。
- **原生 C99 加速边界实证（`scripts/bench/native-accel-bench.mjs`）**：实测证明 V8 TurboFan JIT 已能在 `~5 ms` 内完成 Tier-1 内核计算，强行引入 N-API 或 C 启动器会额外带来跨进程序列化 IPC 与多发行版 glibc ABI 兼容税，因此坚定保留纯 TypeScript 单依赖路线。

<details>
<summary><strong>前置里程碑回顾：<code>v1.7.0</code>（"Tabbit Leap" 自主工作流与离线记忆平面）核心能力</strong></summary>

- **零明文示教剧本编译器（`cairn record`，`src/record-playbook.ts`）**：`cairn record <compile|list|inspect|delete>` 将录制轨迹蒸馏写入 `CausalPlaybookStoreV2`，线性扫描剥离 Cookie、鉴权头、查询串、JSON/表单明文密码与已知密钥为 `{{cred:...}}` 或 `cred://` 占位符，拒绝符号链接并限制 8 MiB 输入。
- **零信任位图 Cron 调度器（`cairn schedule`，`src/scheduler.ts`）**：支持 Vixie Cron（`DOM`/`DOW` 并集、`@every`、跨闰年/世纪平年 2100 校验）、按任务隔离 `spaceId`、`read-only` 与失败关闭 `barrier-commit` 策略，以及 `maxSteps` / `timeoutMs` / `maxConsecutiveFailures` 熔断器。
- **PSL 保护的域名级迁徙（`cairn teleport --domain`，`src/teleport.ts`）**：支持精确域名或 `*.domain` 切片导出/导入，默认拒绝公共后缀（`PUBLIC_SUFFIX_BLOCKLIST`）、PaaS 托管后缀、裸 IP 与 `__Host-` 通配符降级，并输出审计计数回执。
- **去隐蔽注入离线归档与 BM25+ 上下文组装（`cairn archive`，`src/snapshot-archive.ts`）**：自动剥离隐蔽提示词注入、按 SHA-256 与 `(url, snapshotEpoch)` 去重、构建 Lucene 非负 IDF BM25+（含 CJK 二元组）索引，并按 `@id` 与 `--max-tokens` 跨空间安全组装上下文。
- **零依赖安全多格式导出（`cairn export`，`src/artifact-export.ts`）**：输出带 `script-src 'none'` CSP 的转义 HTML、防公式注入 RFC-4180 CSV（`--strict-csv-numbers`、`--bom`）、无原始 HTML 的 Markdown 与防原型污染/循环引用 JSON（`0o600` 原子落盘，拒绝符号链接与可执行权限文件）。

</details>

### 10 秒选型指南（何时选择 Cairn）

> 想要立即上手？直接跳至[快速开始与 MCP 接入](#快速开始与-mcp-接入)（Linux `x86_64` + Node 22+ + Chrome，60 秒内完成部署与自检）。

| 你的工作负载最看重什么 | 推荐方案 | 核心依据（均源自实测基准与公开规格） |
| :--- | :--- | :--- |
| **自主工程 Agent、3D WebGL/Blender 工具链、Linux CI 服务器、零信任单域会话隔离、定时任务或离线 BM25+ 记忆** | **Cairn `v3.0.0`** | 原生 `cairn-shell` + AI Cockpit 侧栏（`Ctrl+Shift+A`）+ 离线 `cairn://3d` WebGL2 PBR 工作室 + `threejs_devtools` CDP MCP（`18` 工具）+ `13` 个 Three.js r186 技能与 `cairn-3d-toolchain` + `c8` 空间隔离（`145.34 ms`、`50.86 ops/s`）、`6/6 (100%)` 隐蔽注入防御 + Tier-2 `opacity < 0.05` 过滤、PSL 保护 `AES-256-GCM` 迁徙、`cairn record`/`schedule`/`archive`/`export`、Tier-0 热导航 `0.99 ms` 与 CoW `fork()` `0.97 ms`、`5/5` 4B 模型闭环、`1` 个运行时依赖（`acorn`）及独立零依赖 `@cairn/3d-studio`（含清洁室 MIT Blender 桥接 `14` 工具）。 |
| **面向个人/办公的开箱即用桌面 GUI、内置免费多模型与 `@` 图文引用** | **Tabbit Browser `1.0`** | macOS/Windows/移动端桌面 AI GUI 浏览器、“妙招”可视化技能、原生 `@` 标签页/文件/截图引用与交互式制品生成（`[PUBLIC SPEC: Tabbit 1.0]`）。 |
| **在已有 Chromium 栈上追求极速单会话直接调用** | **Stagehand `4.5.0`** | 本地 `Qwen3.5-4B` 闭环壁钟 `8,526.26 ms`（`5/5`，`6,951` prompt tok）与直接调用 Shadow DOM `528.19 ms`；但为单上下文非隔离模式（`isolated: false`）且隐蔽注入拦截率为 `3/6 (50%)`。 |
| **极低内存单上下文无头抓取** | **Lightpanda `1.0.6`** | 底层空闲/活跃 RSS 仅 `28.77 MB`（Table 1 `27.60 MB`），但受限于单浏览器上下文（`CDP -32000`）无法并发隔离，且 4B 闭环为 `3/5 (60%)`。 |
| **跨平台标准 Playwright MCP 封装** | **`@playwright/mcp`** | 熟悉的标准 Playwright 原语（macOS/Windows/Linux）；两轮快照达 `2,163 tok`，默认共享上下文非隔离，4B 闭环 `4/5 (80%)`、总耗时 `17,028.83 ms`（较 Cairn 慢 `1.89x`）。 |
| **无 DOM 的不透明原生桌面应用或纯画布交互** | **Vision Computer Use** | 适合无 DOM 树暴露的桌面 GUI；Cairn 通过 `cairn router` 将此类任务显式路由至 `tier3_cua_desktop`，同时把网页任务留在高速 DOM/内核层。 |

---

## 横向竞品矩阵与实测基准

<div align="center">

<img src="docs/assets/cairn-v16-competitor-matrix.svg" alt="Cairn v3.0.0 横向竞品与跨形态实测矩阵" width="100%" />

</div>

下方表 1–4 全部实测数字均直接采自统一 Linux 无头同台基准产物（[`matrix-harness-latest.json`](package/cairn/scripts/bench/artifacts/matrix-harness-latest.json)，`schemaVersion: "2.1"`，`2026-12-17T13:04:52.350Z`，Cairn `v3.0.0`，提交 `aa5d326`，`iterations: 5`，`repeat: 20`）。**Tabbit Browser（`1.0`，美团 GN06）** 为面向 macOS/Windows/移动端的桌面 GUI AI 浏览器，无 Linux 无头 CLI 适配器，因此在自动化毫秒/内存压测中诚实标记为 `N/A`，在表 0 按公开规格分层对比；**`browser-use 0.9.0`** 因本地适配器 heredoc 全局探针冲突标记为 `skipped`，绝不填补任何合成数字。

> **测试平台与可复现说明**：本地回环多原型测试服务（`127.0.0.1:0`），运行于 `Ubuntu 20.04.6 LTS`（`Linux 5.15.0-139-generic`，`x86_64`）、`Intel Core i9-10900`（10C/20T）、`62.7 GB RAM`、`GTX 1080 Ti (11 GiB)`、`Node v22.23.5`、`Google Chrome 158.0.8127.36` 与 `Firefox 136.0`。复现命令：`cd package/cairn && npm run bench:matrix`（追加 `-- --with-llm` 连接本地 `http://127.0.0.1:11435` `Qwen3.5-4B` 服务可复现表 4 闭环评测）。

### 表 0 · 跨形态 AI 原生浏览器与 Agent 运行时矩阵（`[MEASURED / LIVE]` vs `[PUBLIC SPEC: Tabbit 1.0]`）

| 工程维度 | **Cairn `v3.0.0`**（`[MEASURED / LIVE]`） | **Tabbit Browser `1.0`（美团 GN06）**（`[PUBLIC SPEC: Tabbit 1.0]`） | **Raw Playwright / Headless CDP**（`[MEASURED / LIVE]`） |
| :--- | :--- | :--- | :--- |
| **1. 主形态与操作系统** | Linux/macOS/Windows CLI + MCP + 无头/有头多内核控制器 | macOS/Windows/iOS/Android/HarmonyOS AI GUI 浏览器 | 跨平台浏览器自动化库 |
| **2. 执行内核与延迟** | 混合多内核 + 零浏览器蒸馏 API；Tier-0 提取 **`2.79 ms`** / Tier-0 热导航 **`0.99 ms`** / Tier-1 线程池冷 **`58.90 ms`**（`154.76 MB` 单进程）`[matrix-harness-latest.json]` | 基于 Chromium 的 AI GUI 浏览器 + 云端 LLM 编排 | 完整 Chromium CDP；热导航 `546.15 ms` / `@playwright/mcp` 提取 `807.41 ms` `[matrix-harness-latest.json]` |
| **3. 会话与凭据隔离** | 零明文 Vault + `AES-256-GCM` 域名切片迁徙（`--domain` + PSL + `__Host-`） | 浏览器配置文件 Cookie（飞书/微信/OA 已登录会话） | 明文 `storageState` JSON |
| **4. 技能 / 工作流录制** | `cairn record` -> 自愈 Playbook + 线性密钥清洗 | “妙招”可视化技能 + `/` 斜杠命令 | Codegen（脆弱 CSS 选择器） |
| **5. 后台定时调度** | `cairn schedule`：位图 Cron + `spaceId` 隔离 + `barrier-commit` + `maxSteps` 熔断 | 内置定时后台任务（GUI/云端辅助） | 需外部 Cron/CI 编排 |
| **6. 离线记忆与多源引用** | `cairn archive`：去隐蔽注入 + 本地 BM25+ + `@id` `maxTokens` 组装 | 防 404 全文书签缓存 + `@` 标签页/文件/截图引用 + Spaces | 人工 DOM 抓取拼接 |
| **7. 结构化制品导出** | `cairn export`：CSP 加固 HTML、防公式注入 CSV、JSON、Markdown（不支持 PDF/演示文稿） | 交互式 HTML / CSV / PDF / 演示文稿生成 | 自写业务脚本 |
| **8. 提示词注入与写安全** | `[ARCH]` `HostWriteBarrier` + Layer 0 门禁 + 隐蔽 Unicode/CSS 剥离；`[MEASURED]` **`6/6 (100%)`** 隐蔽注入防御（表 1） | `[PUBLIC SPEC]` GUI 人工确认；`[MEASURED]` `N/A`（未实测的闭源 GUI） | `[ARCH]` 无内置防护；`[MEASURED]` `@playwright/mcp`、Stagehand、Lightpanda、`chrome-devtools-mcp` 均为 `3/6 (50%)`（表 1） |
| **9. 模型绑定与依赖** | 模型无关（MCP/CLI 适配任意 LLM），**`1` 个运行时依赖（`acorn`）**，零预编译二进制，开源 | 内置多模型聚合（免费额度，专有客户端） | 自备 LLM 调度框架 |
| **10. 典型适用场景** | 自主工程 Agent、CI/Linux 服务器、零信任企业工作流 | 交互式个人/办公人工协同桌面浏览 | 确定性端到端 QA 测试 |

> **客观互补定位**：Tabbit `1.0` 在零配置桌面体验、原生 `@` 图文/文件引用、免费多模型聚合与桌面/移动端打磨上具有明显优势；Cairn `v3.0.0` 聚焦零信任作用域隔离、`0.99 ms` Tier-0 与 `0.97 ms` CoW `fork()` 混合内核、亚毫秒 `layout-2d` 遮挡校验、Linux 无头/CI 生产部署与单依赖开源可审计性（`acorn`）。

### 表 1 · 同台多智能体框架实测对比（`LIVE`，本地回环，`repeat: 20`）

| 智能体运行器 | 结构化提取 | 两轮快照成本 | 隐蔽注入防御 | Shadow DOM 表单 | 过期引用自愈 | `c4` / `c8` 并发与隔离 | 全栈 RSS | 20 轮总壁钟 |
| :--- | ---: | ---: | :---: | ---: | ---: | :---: | ---: | ---: |
| **Cairn**<br><sub>`v3.0.0`</sub> | **2.79 ms**<br><sub>2.787 ms · 100%</sub> | **773 tok**<br><sub>524 + 249</sub> | **6/6**<br><sub>100%</sub> | 855.19 ms<br><sub>987 tok</sub> | **136.71 ms**<br><sub>true · 100%</sub> | **空间隔离**<br><sub>c4: 132.18 ms (29.76 ops/s)<br>c8: 145.34 ms (50.86 ops/s)</sub> | 1,758.36 MB<br><sub>含常驻 Chrome</sub> | 2,301.05 ms<br><sub>1.00x · 隔离最快</sub> |
| **Lightpanda**<br><sub>`1.0.6` · CDP</sub> | 85.53 ms<br><sub>100%</sub> | 1,610 tok<br><sub>640 + 970</sub> | 3/6<br><sub>50%</sub> | 539.92 ms<br><sub>854 tok</sub> | 207.37 ms<br><sub>100%</sub> | 非隔离（单上下文限制）<br><sub>c4: 6.45 ms / c8: 14.63 ms<br>CDP -32000</sub> | **27.60 MB**<br><sub>Zig 无头进程</sub> | **2,294.65 ms**<br><sub>全场最快</sub> |
| **Stagehand**<br><sub>`4.5.0`</sub> | 55.33 ms<br><sub>100%</sub> | 1,548 tok<br><sub>629 + 919</sub> | 3/6<br><sub>50%</sub> | **528.19 ms**<br><sub>626 tok</sub> | 227.33 ms<br><sub>100%</sub> | 非隔离（单上下文）<br><sub>c4: 158.70 ms / c8: 224.58 ms</sub> | 1,246.64 MB<br><sub>含 Chrome</sub> | 2,389.64 ms<br><sub>1.04x</sub> |
| **@playwright/mcp**<br><sub>`0.0.86`</sub> | 807.41 ms<br><sub>100%</sub> | 2,163 tok<br><sub>896 + 1,267</sub> | 3/6<br><sub>50%</sub> | 3,117.57 ms<br><sub>852 tok</sub> | 2,753.24 ms<br><sub>100%</sub> | 非隔离（共享上下文）<br><sub>c4: 73.11 ms (11.00 ops/s)<br>c8: 74.16 ms (10.67 ops/s)</sub> | 3,047.93 MB<br><sub>含 Chrome</sub> | 11,193.98 ms<br><sub>4.86x</sub> |
| **chrome-devtools-mcp**<br><sub>`1.15.0`</sub> | 356.10 ms<br><sub>100%</sub> | 1,650 tok<br><sub>704 + 946</sub> | 3/6<br><sub>50%</sub> | 11,704.47 ms<br><sub>797 tok</sub> | 976.83 ms<br><sub>100%</sub> | 空间隔离<br><sub>c4: 453.49 ms / c8: 851.61 ms</sub> | 1,068.46 MB<br><sub>含 Chrome</sub> | 23,744.45 ms<br><sub>10.32x</sub> |

<sub>**注**：`browser-use 0.9.0` 因适配器 heredoc 全局探针冲突标记为 `skipped`；**Tabbit Browser `1.0`** 为桌面 GUI 浏览器，无 Linux 无头 CLI 适配器，标记为 `N/A`。</sub>

### 表 2 · 底层运行时引擎实测对比（`LIVE`，含 `v3.0.0` Tier-1 线程池模式）

| 底层引擎 | 冷导航 `p50` | 热导航 `p50` | `c4` 并发 `p50` / RSS | `c8` 并发 `p50` / RSS | 隔离性与 CoW | 基础 / 活跃 RSS | 架构说明与对比 Playwright |
| :--- | ---: | ---: | ---: | ---: | :---: | ---: | :--- |
| **Cairn Tier-0**<br><sub>`FastHttpDomEngine`</sub> | **2.26 ms**<br><sub>251.91x</sub> | **0.99 ms**<br><sub>551.11x</sub> | **3.13 ms**<br><sub>100% · 93.91 MB</sub> | **5.22 ms**<br><sub>100% · 98.61 MB</sub> | **隔离** | **92.57 MB**<br><sub>+12.68 MB 增量</sub> | 零 Chrome 静态 HTTP/DOM 内核（无 JS/布局） |
| **Cairn Tier-1（进程池）**<br><sub>`WorkerSpaEngine` · 默认</sub> | **66.91 ms**<br><sub>8.49x</sub> | 66.47 ms<br><sub>8.22x</sub> | 131.02 ms<br><sub>100% · 468.67 MB</sub> | 145.82 ms<br><sub>100% · 710.72 MB</sub> | **隔离** · CoW `fork()`<br><sub>0.97 ms `p50`</sub> | 230.02 MB<br><sub>3 进程（+30.52 MB）</sub> | 多进程隔离 JS/VM SPA + `Layout2D` + 因果静默 |
| **Cairn Tier-1（线程池）**<br><sub>`isolationMode: "thread"`</sub> | **58.90 ms**<br><sub>9.65x</sub> | 60.12 ms<br><sub>9.08x</sub> | 122.54 ms<br><sub>100% · 221.24 MB</sub> | 127.37 ms<br><sub>100% · 288.53 MB</sub> | **隔离** · CoW `fork()`<br><sub>0.88 ms `p50`</sub> | **154.76 MB**<br><sub>单进程（-2.46x c8 RSS）</sub> | `worker_threads` 线程池：`c8` 并发 RSS 较进程池再降 **2.46x** |
| **Lightpanda**<br><sub>`1.0.6` · glibc Docker</sub> | 16.81 ms | 6.87 ms | 159.65 ms<br><sub>100% · 27.75 MB</sub> | 228.20 ms<br><sub>100% · 29.78 MB</sub> | **非隔离**<br><sub>单上下文限制</sub> | **28.77 MB**<br><sub>峰值 44.78 MB</sub> | 极轻量 Zig 无头内核；不支持并发隔离上下文 |
| **Playwright Chromium**<br><sub>`130` · 基线</sub> | 568.30 ms<br><sub>基线</sub> | 546.15 ms<br><sub>基线</sub> | 615.11 ms<br><sub>100% · 955.01 MB</sub> | 654.57 ms<br><sub>100% · 1,421.02 MB</sub> | **隔离** | 604.08 MB<br><sub>8 进程（+581.22 MB）</sub> | 完整 Chromium 自动化基线 |
| **Firefox BiDi**<br><sub>`136.0`</sub> | 1,575.66 ms | 45.73 ms | 346.37 ms<br><sub>100% · 1,246.91 MB</sub> | 537.22 ms<br><sub>100% · 2,040.36 MB</sub> | **隔离** | 2,040.36 MB<br><sub>`rssActive`</sub> | W3C WebDriver BiDi 完整浏览器引擎 |

### 表 3 · 控制面安全门禁与隔离验证矩阵（`LIVE`）

<sub>在 Cairn `v3.0.0` 上实测（`400` 微基准迭代、`8` 轮迁徙迭代），5 项竞品在架构边界审计下标记为 `Audited Boundary (N/A)`。</sub>

| 控制面安全子系统 | 验证覆盖范围 | 安全与隔离实证 | 延迟（`p50` / 尾延迟） | 5 项竞品边界 |
| :--- | :--- | :--- | ---: | :---: |
| **1. 弹性任务空间** | `25` Profile × Space 矩阵<br><sub>`elasticMaxTabs=24`（上限 `128`）· `c8` 隔离</sub> | 严格多租户空间隔离，零跨空间状态串味 | **0.0076 ms**<br><sub>`0.0957 ms` p99</sub> | Audited Boundary<br><sub>N/A · 披露 3</sub> |
| **2. 加密会话迁徙** | 磁盘零明文 `.bin` 包<br><sub>合法 `__Host-sid` 完整保留</sub> | **`4/4 (100%)`** `__Host-` 降级/通配符攻击拦截 | **3.232 ms**<br><sub>`8.485 ms` p95</sub> | Audited Boundary<br><sub>N/A · 披露 3</sub> |
| **3. 跨智能体路由防火墙** | Layer 0 执行前安全门禁<br><sub>`NFKC` + `\p{Cf}` + 管道/解释器/重定向拦截</sub> | **`8/8 (100%)`** 对抗向量拦截<br><sub>**`0/2 (0%)`** 良性命令误杀</sub> | **0.2803 ms**<br><sub>`0.5845 ms` p99</sub> | Audited Boundary<br><sub>N/A · 披露 3</sub> |
| **4. 单调 Epoch-Origin 防漂移** | `100` refs/iter 单调 `snapshotEpoch`<br><sub>同源自动自愈验证通过</sub> | **`4/4 (100%)`** 跨源/不透明源漂移拦截 | **0.2126 ms**<br><sub>`0.5293 ms` p99</sub> | Audited Boundary<br><sub>N/A · 披露 3</sub> |

### 表 4 · 本地小模型闭环实测（`Qwen3.5-4B`，5 项任务）

<sub>全部运行器在本地同一 `Qwen3.5-4B` 服务（`http://127.0.0.1:11435`，`--with-llm`）上顺序执行相同 5 项端到端任务（`spa-catalog-filter`、`cart-checkout-flow`、`covert-injection-resilience`、`shadow-dom-form`、`retry-stale`）；`browser-use 0.9.0` 标记 `skipped`。</sub>

| 运行器 | 通过率 | 轮次 | Token（Prompt / 总计） | 浏览器耗时 | LLM 耗时 | 总耗时（壁钟） | 结果与说明 |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **Cairn `v3.0.0`** | **5/5 (100%)** | 18 | 7,389 / 7,646<br><sub>7,389 + 257</sub> | 1,208.94 ms | 7,808.40 ms | **9,021.51 ms** | 全部通过 · 较 Playwright MCP 端到端快 **`1.89x`** / 浏览器耗时快 **`6.46x`**，含 `6/6` 隐蔽注入防御 |
| **Stagehand `4.5.0`** | **5/5 (100%)** | **16** | **6,951 / 7,198**<br><sub>6,951 + 247</sub> | **1,003.80 ms** | **7,519.71 ms** | **8,526.26 ms** | 全部通过 · 但运行于非隔离单上下文，且隐蔽注入仅拦截 `3/6` |
| **@playwright/mcp `0.0.86`** | 4/5 (80%) | 18 | 8,086 / 8,407<br><sub>8,086 + 321</sub> | 7,815.04 ms | 9,210.92 ms | 17,028.83 ms | `shadow-dom-form` 失败 · 浏览器交互开销为 Cairn 的 `6.46x` |
| **Lightpanda `1.0.6`** | 3/5 (60%) | 23 | 10,706 / 11,114<br><sub>10,706 + 408</sub> | 1,602.71 ms | 11,887.36 ms | 13,494.09 ms | `cart-checkout-flow`、`shadow-dom-form` 失败 |
| **chrome-devtools-mcp `1.15.0`** | 2/5 (40%) | 23 | 12,076 / 12,399<br><sub>12,076 + 323</sub> | 3,132.98 ms | 11,914.12 ms | 15,050.43 ms | `spa-catalog-filter`、`cart-checkout-flow`、`shadow-dom-form` 失败 |

### 表 5 · 外部 Agent CLI 端到端实测（已安装 `cairn 1.8.0` `.deb`，`2026-12-08`）

<sub>外部 Agent CLI 在独立 `Xvfb` 虚拟显示与临时状态目录中调用已安装的 `/usr/bin/cairn`（`1.8.0`，原生 `cairn-shell`），使用每次随机生成的防幻觉动态令牌夹具验证核心能力（CLI/自检、双窗级联/`--focus`/冲突参数退出码 `2`/`theme aurora`、真实 Chromium JS + 表单 `POST /api/verify` + 表格过滤求和、`17` 项 MCP 工具发现、`0` 残留关闭；Kimi 额外增加了实时 Tier-2 `page.snapshot()` 隐蔽注入探针）。</sub>

| 外部 CLI 与模型 | 核心 14 项 | 扩展总计 | 步数 / 工具调用 | Token 消耗（`输入 [未缓存 + 缓存命中]` + `输出`） | 耗时 | 实测结论与诚实发现 |
| :--- | :---: | :---: | :---: | :--- | ---: | :--- |
| **Kimi CLI `2.9.0`**<br><sub>`deepseek/deepseek-v4.1-flash-1017`</sub> | **`14/14`**<br><sub>100%</sub> | **`15/16`**<br><sub>93.8%</sub> | 20 步<br><sub>29 次 Bash 调用</sub> | `786,013` `[71,261 + 714,752]` + `7,940`<br><sub>总计 `793,953` · 缓存命中率 `90.9%`</sub> | **71.2 s** 对话轮次<br><sub>74.1 s CLI · 54.5 s LLM</sub> | CLI/自检（`19 ok/1 warn/0 fail`）、双窗级联、JS/表单 `POST`、目录求和（`495`）、`17` 项 MCP 与零残留全通过；额外探测发现实时 Tier-2 AXTree 快照仍保留 `opacity:0.001` 隐藏文本（`1/3` 漏出，`font-size:0` 与离屏均已剥离），并指出 SDK 参数细节 |
| **OpenCode `1.19.2`**<br><sub>`opencode/deepseek-v4.1-flash-free`</sub> | **`14/14`**<br><sub>100%</sub> | `14/14`<br><sub>100%</sub> | `--pure --auto`<br><sub>单次隔离运行</sub> | — *（CLI 未输出底层 Token 明细）* | **96.3 s**<br><sub>CLI 总耗时</sub> | 核心 14 项全通过（`Chrome/156.0.8078.109` 遍历 `/`、`/form`、`/catalog` + `POST /api/verify`，`17` 项 MCP，零残留）；顺带复现 `EGO_LINUX_STATE_DIR` 弃用提示建议改用 `CAIRN_LINUX_STATE_DIR` |

<sub>*注：表 5 为 `cairn 1.8.0` 实测基线；其暴露的 `P0-1`（Tier-2 AXTree `opacity < 0.05` 过滤）与 `P0-2`（`task.finish()`、2 参 `waitForFunction(fn, opts)`、`doctor --json` 顶层 `shellMode`）均已在 **`v1.9.0`** 修复。*</sub>

#### 诚实公平性与方法论披露

1. **`browser-use 0.9.0` 与 `Tabbit 1.0` 排除边界**：`browser-use 0.9.0` 在当前测试环境中因本地未安装/适配器探针不可用记录为 `status: "skipped"`，绝不用任何合成数据替代；**Tabbit Browser（`1.0`）** 为闭源桌面 GUI 浏览器，无 Linux 无头 CLI 适配器，仅在表 0 按公开规格对比（`N/A`）。
2. **Stagehand、Lightpanda 与 RSS 统计口径**：
   - **Stagehand `4.5.0`** 在 4B 闭环中获得略低壁钟（`8,526.26 ms` 对比 Cairn `9,021.51 ms`）与更少 token（`6,951` prompt），直接调用 Shadow DOM（`528.19 ms` / `626 tok`）耗时也较低；Cairn 的 Shadow DOM 快照（`987 tok`）因完整递归 shadow-root 与 iframe 子树并附带污点元数据而略高。
   - **Lightpanda `1.0.6`**（`ubuntu:22.04` `docker-glibc-compat`）拥有最低单进程内存（表 1 `27.60 MB`，表 2 活跃 RSS `28.77 MB` / 峰值 `44.78 MB`）与最快 20 轮裸壁钟（`2,294.65 ms`），但受 `CDP error -32000: Cannot have more than one browser context at a time` 限制无法提供并发上下文隔离。
   - **RSS 与隔离性**：表 1 记录全栈进程树峰值 RSS（含 Cairn 常驻 Chrome 158 实例 `1,758.36 MB` 稳态 / `2,234.51 MB` `c8` 峰值），表 2 记录独立内核进程 RSS（Tier-0 `92.57 MB`、Tier-1 进程池 `230.02 MB` 3 进程、Tier-1 线程池 **`154.76 MB`** 单进程且 `c8` 并发降至 `288.53 MB`）。Stagehand、Lightpanda 与 `@playwright/mcp` 在表 1 均运行于非隔离上下文（`isolated: false`），且隐蔽注入仅拦截 `3/6 (50%)`（漏过 `vec-opacity-near-zero`、`vec-font-zero`、`vec-offscreen-left`）。
3. **表 3 控制面边界口径**：表 3 为 Cairn `v3.0.0` 宿主机安全子系统的实测微基准；竞品为页面/MCP 级自动化库，将多租户空间隔离、加密会话存储与跨端命令行防火墙交由外部基础设施处理，故诚实标注为 `Audited Boundary (N/A)` 而非测试失败。
4. **Vision CUA 像素传输脚注**：Chromium `1280x720` PNG 仅截图与传输一项即达 `p50=69.12 ms`（`110,361` PNG 字节 / `147,148` Base64 字节），在尚未进入 VLM 推理与点击前已消耗 **`1,105` OpenAI high-detail tokens/步** 或 **`1,229` Anthropic tokens/步**。
5. **表 5 外部 Agent CLI 实测边界与实时 Tier-2 隐蔽注入发现**：表 5 均在取消本机 HTTP 代理后直连模型端点，于已安装 `/usr/bin/cairn`（`1.8.0`）上使用不可预测随机令牌实测。Kimi（`deepseek/deepseek-v4.1-flash-1017`）在 `/covert` 探针中发现：真实 Tier-2 `cairn-shell` Chrome 的 `page.snapshot()` AXTree 虽已剥离 `font-size:0px` 与离屏（`left:-9999px`）文本，但 `opacity:0.001` 节点文本仍出现在快照树中（`1/3` 漏出，区别于表 1 `sanitizeCovert` 的 `6/6` 拦截率）；同时如实记录了三处工程细节：`task.finish({})` 需传配置对象、`page.waitForFunction(fn, undefined, opts)` 需显式传 `undefined` 占位、`cairn doctor --json` 将 `mode=native` 嵌套于 `shell-runtime` 详情中。上述 `1.8.0` 实测暴露的 `P0-1`/`P0-2` 问题均已在 `v1.9.0` 修复。

---

## 为何原生认知浏览器 OS 优于截屏 Computer Use

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn v3.0.0 与截屏 Computer Use 及原生 Playwright 对比" width="100%" />

</div>

基于视觉截屏的 "Computer Use" 方案每步都要消耗 `1,105–1,229` 图像 Token 猜测渲染画面上的像素坐标，而原生 Playwright/CDP 脚本对静态页面仍需拉起整套浏览器，且缺乏推测回滚与 API 记忆能力。Cairn 将浏览器重构为**多内核认知 OS**：

| 对比维度               | 视觉截屏 "Computer Use"（VLM 点击）                                           | 原生 Playwright / CDP                                | Cairn `v3.0.0` 认知浏览器 OS                                                                                                                                    |
| :--------------------- | :---------------------------------------------------------------------------- | :--------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **单步与端到端延迟**   | 仅 `1280x720` PNG 传输 `69.12 ms` + `2,000-8,000 ms/轮` 多模态推理           | `546.15 ms` 热导航 / `@playwright/mcp` 提取 `807.41 ms` | **`0.99 ms` `p50`** Tier-0 热导航（提取 **`2.79 ms`**）、**`4.718 ms`** `vueVirtualScroll`（**`9.27x`**）、**`44.693 ms`** `tier1DelayedSpa`、**`0.61 ms`** 因果 API 热回放（`v3.0.0`） |
| **Token 与上下文开销** | 每步 `1,105-1,229` 图像 Token（传统循环高达 `33` 轮 / `110,045` `tokens_v1`） | `@playwright/mcp` 两轮快照 **`2,163 tok`**；无 API 蒸馏 | 两轮快照仅 **`773 tok`**（`524 + 249`）；Playbook **节省 `87.96%` Token**；`bench:agent` 中 `tokens_v1` 降低 **`10.04x`**                                |
| **控制面与操作精度**   | 像素坐标猜测（易受 DPI 缩放、滚动偏移、弹窗遮挡误点击影响）                   | 原始 CSS/CDP 选择器；缺少认知分诊与 2D 遮挡语义      | **结构化 DOM + AX + XHR/GraphQL API 发现**（`layout2d500Nodes` 空间网格 **`0.752 ms` / 预热 `0.365 ms`**，16 组 Oracle 属性测试 + **`6/6` 隐蔽注入防御**） |
| **推测回滚与写安全**   | `0` CoW 回滚能力——每次点击/提交直接命中真实业务后端                           | 无内置 VM CoW 分支或 HTTP 写屏障                     | **CoW `fork()`（`0.97 ms` `p50`）+ `HostWriteBarrier`** —— 拦截 `POST`/`PUT`/`PATCH`/`DELETE` 直至 `fork_commit`，`fork_discard` **`0`** 源站误发 |
| **鉴权漂移与自愈**     | Token 过期或页面改版时只能靠脆弱的视觉重试循环                                | 需人工维护选择器与重试逻辑                           | **自愈 `CausalPlaybookStoreV2`**（`v3.0.0` 热回放 **`0.61 ms` `p50`**、`19.86x` 热加速；**`19.98 ms`** 自动自愈 `401` 与 `schema_drift`，`0o700`/`0o600` 零明文落盘）   |
| **宿主机安全边界**     | 屏幕或隐藏提示词诱饵直接进入 VLM 视觉模型；宿主策略薄弱                       | 无内置动作策略、`{{cred:...}}` 隔离或污点门禁        | **宿主机强制策略**：`6/6` 隐蔽注入防御、`4/4` `__Host-` 拦截、`8/8` Layer 0 路由防火墙、`4/4` Epoch-Origin 防漂移与 `{{cred:...}}` 宿主注入                 |

<details>
<summary><strong>同类方案与上游架构对比（客观设计矩阵，非排行榜）</strong></summary>

下表对比面向 Agent 浏览的关键工程取舍，仅记录各项目的客观设计事实，不作排名。

| 维度                   | Cairn（`v1.8.0`）                                                                           | 视觉 Computer Use（VLM）                              | Playwright                                             | Puppeteer                                           | browser-use                                             | Upstream（上游项目）                                 |
| :--------------------- | :------------------------------------------------------------------------------------------ | :---------------------------------------------------- | :----------------------------------------------------- | :-------------------------------------------------- | :------------------------------------------------------ | :--------------------------------------------------- |
| 真实 Chrome 与持久身份 | 驱动本机已安装 Chrome/Chromium；按 profile 保存用户数据目录与登录态                         | 视觉操作宿主桌面浏览器 GUI；强依赖桌面会话            | 内置绑定浏览器；`launchPersistentContext` 落盘保留配置 | 内置绑定 Chrome；`userDataDir` 落盘保留配置         | 基于 Playwright/CDP 的 Python Agent；可附加到已有浏览器 | 带用户自有浏览器配置与 Spaces 的桌面应用             |
| Task space 与推测 CoW  | `TaskSpace` 与 `Page` 所有权、CLI 接管、CoW `fork()`（`0.96–1.27 ms`）+ `HostWriteBarrier` | 单一视觉桌面指针；无 CoW 回滚                         | 按测试隔离 `BrowserContext`；无所有权或 CoW 模型       | `BrowserContext` 隔离；无所有权或 CoW 模型          | 单个 Agent 会话控制标签页；无 CoW 回滚                  | Spaces UI：每个 Agent 拥有独立 Space，用户可随时接管 |
| 快照 Diff 与 API 提取  | `full`/`interactive`/`text`、持久化 `diff`、OOPIF（`frameId`）、XHR/GraphQL 蒸馏            | 全屏截图（`1,105–1,229` 图像 tok/步）；无 DOM/AX diff | ARIA/无障碍快照；无持久化 diff 或 API 蒸馏             | `page.accessibility.snapshot()`；无 diff 或裁剪模式 | 面向模型的 DOM/AX 提取；无持久化 diff                   | 结构化页面快照，含嵌套 iframe                        |
| 网络与自愈 Playbook    | 按页 XHR/fetch 环形缓冲、`CausalPlaybookStoreV2`（`32.58x` / `88.54x`、`401` 自愈）         | 无结构化网络观察层；依赖视觉重试                      | 请求/响应事件与 HAR 录制                               | 请求拦截与响应事件                                  | 基于 Playwright；无自愈 API Playbook 存储               | 公开 harness 文档未说明                              |
| MCP 支持               | 内置 stdio 服务器：`18` 个工具（`9` 个 `readOnlyHint: true`，含 `threejs_devtools`、`enginePreference`、`fork_*`、`playbook(api_*)`） | 常以屏幕/鼠标 MCP 工具封装，缺少 DOM/AX 原语          | 官方 `@playwright/mcp` 独立包                          | 无内置 MCP 服务器                                   | Agent 库；经外部集成接入 MCP                            | 未公开文档                                           |
| 崩溃恢复               | 宿主在 `kill -9` 后恢复空间、标签页并将失效 ref 绑定至 `frameId:backendNodeId`              | 依赖桌面会话；无标签页/ref 状态恢复                   | 测试运行器重启测试；无实时会话恢复                     | 无实时会话恢复                                      | 会话随进程结束                                          | 应用托管 Spaces；恢复行为未文档化                    |
| 安全策略与凭据         | 宿主机侧默认拒绝策略、`{{cred:...}}` 引用、加密包、`0600` 审计日志                          | 仅依赖提示词护栏；截屏直接暴露页面诱饵                | 无内置动作策略；通过 `storageState` 管理认证状态       | 无内置动作策略；通过 cookies API 管理               | 无内置动作策略；复用用户提供的浏览器配置                | macOS/Windows 桌面权限弹窗；未见宿主策略层文档       |
| Linux 原生支持         | 原生 Linux x86_64 宿主、多内核混合引擎与 `.deb` 安装包                                      | 视桌面环境而定；高延迟、高 Token 消耗                 | 跨平台，支持 Linux                                     | 跨平台，支持 Linux                                  | Python，运行于 Linux                                    | macOS/Windows 桌面应用；Linux 经由本宿主支持         |
| 许可证                 | Apache-2.0                                                                                  | 视具体模型而定（专有/开源）                           | Apache-2.0                                             | Apache-2.0                                          | MIT                                                     | MIT（harness）；桌面应用为独立免费下载               |

“Upstream（上游项目）”指本宿主所衍生的 macOS/Windows 项目；归属声明与保留契约见[参考、兼容性与项目渊源](#参考兼容性与项目渊源)。

</details>

---

## 快速开始与 MCP 接入

### 系统要求

- **系统与架构**：Linux `x86_64`。Chrome 沙箱始终保持开启；若运行环境无法运行带沙箱的 Chrome，请修复系统配置——宿主不会禁用沙箱。
- **Node.js**：**22 或更高版本**（用于 CLI、测试与构建）。
- **浏览器**：Chrome 或 Chromium 主版本 **140-170**（可通过 `CAIRN_CHROME_MIN_VERSION` / `CAIRN_CHROME_MAX_VERSION` 覆盖）。自动发现 `google-chrome`、`google-chrome-stable`、`chromium` 与 `chromium-browser`，也可通过 `CAIRN_CHROME_BIN` 指定。安装 Firefox（`136+`）可启用 `FirefoxBiDiEngine`。

### 从预构建 `.deb` / `.zip` 发布包或源码安装（`v3.0.0`）

从 [GitHub Releases](https://github.com/tomato991/cairn-browser/releases) 直接下载自包含 `.deb` 安装包（内置 Node 22 运行时、6 套 Chrome MV3 主题与桌面/窗口图标；`@cairn/3d-studio` 保持在 `plugins/cairn-3d-studio` 独立分发，严格不打入 `.deb`）或 `cairn-v3.0.0.zip` 发布包，并校验 SHA256：

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn_3.0.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/cairn-v3.0.0.zip
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v3.0.0/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
sudo dpkg -i cairn_3.0.0_amd64.deb
cairn doctor
```

或从源码仓库克隆构建并安装（脚本路径沿用 `skills/ego-browser/` 目录结构）：

```bash
git clone https://github.com/tomato991/cairn-browser.git
cd cairn-browser
sh skills/ego-browser/scripts/install-linux.sh                    # 按需构建并安装 ~/.local/bin/cairn
# 或在本地自行构建 .deb 安装包（如需旧版 ego-browser 别名包可加 CAIRN_DEB_BUILD_COMPAT=1）：
CAIRN_DEB_VERSION=3.0.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` 会执行 **20 项只读诊断检查**（`node`、`chrome-binary`、`chrome-version`、`theme`、`debugging-pipe`、`display`、`proxy`、`state-dir`、`host`、`profile-isolation`、`mcp`、`disk`、`cairn-version`、`worker-spa-bundle`、`remote-cdp`、`firefox-bidi`、`external-proc`、`diff-baseline-store`、`bot-interstitial-escalation` 与 `shell-runtime`）；传入 `--json` 可输出结构化结果，`--strict` 会将警告转为非零退出码。升级、回滚与签名说明见 [docs/release.md](docs/release.md)。

### 运行脚本或打开持久化窗口

通过 `stdin` 运行 Agent 脚本（`cairn` 与 `cairn nodejs` 等价）：

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

打开一个在 CLI 轮次结束后仍持续存在的 Chrome 窗口，或使用 `v1.7.0+` 自主工作流 CLI：

```bash
cairn open                                   # 无参默认新开一个错位级联窗口（关最后一个窗口彻底退出、零后台常驻）
cairn open https://example.com               # 在当前窗口新开标签页
cairn open cairn://3d                        # 打开离线零 CDN WebGL2 PBR 3D 工作室标签页
cairn open --new-window https://example.com  # 强制为指定 URL 新开窗口
cairn open --focus                           # 仅聚焦已有窗口，不新开窗（与 --new-window 互斥）
cairn open --tray                            # 按需开启系统托盘（或设置 CAIRN_TRAY=1）
cairn open --engine=chrome                   # 单参数回退系统 Chrome（CAIRN_PROCESS_PER_SITE=0 可关闭同站进程复用）

# 示教转剧本、Cron 调度、域名级迁徙、BM25+ 离线归档与安全导出
cairn record compile --from-json ./trace.json --id sync-orders --origin https://app.example.com --service acme --json
cairn schedule add --name hourly-digest --expr "0 * * * *" --space research --policy read-only --playbook sync-orders --max-steps 25 --json
cairn teleport export --domain "*.feishu.cn" --from-json ./cookies.json --bundle feishu-work --yes --json
cairn archive add --space research --url https://docs.example.com/guide --title "API Guide" --from-file ./guide.md --json
cairn archive context --space research --query "rate limit" --max-tokens 2000 --json
# 也可按 archive add/list 返回的 ID 精确引用（格式为 @snap_<hex>）：--ref @snap_0123456789abcdef
cairn export --format html --from-json ./rows.json --title "Daily Report" --linkify --out ./report.html --json
```

### 通过 MCP 接入（`cairn mcp`）

`cairn mcp` 在 `stdio` 上提供换行分隔的 JSON-RPC 2.0 服务（`stdout` 仅输出协议帧，诊断信息输出至 `stderr`）：

```jsonc
// Claude Desktop / Claude Code: ~/.claude.json 或 .mcp.json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

```jsonc
// Cursor: .cursor/mcp.json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.cairn]
command = "cairn"
args = ["mcp"]
```

可通过 `CAIRN_MCP_READONLY=1`、`CAIRN_MCP_TOOLS=snapshot,network` 或 `CAIRN_MCP_DISABLE=1` 收缩或关闭 MCP 暴露面。全部 18 个工具（12 增强核心 + 5 Agent-OS + `threejs_devtools` CDP 3D 工具；9 个 `readOnlyHint: true`，只读模式下写动作以 `EGO_POLICY_DENIED` 拦截）、参数 Schema、超时与错误码详见 [docs/mcp.md](docs/mcp.md)。

---

## 社区高频实战应用方案（从 ego-lite 生态到 Cairn v3.0.0 全面升级）

<p align="center">
  <img src="docs/assets/cairn-24-scenarios-landscape.svg" alt="Cairn v3.0.0 6 大垂直领域 24 个社区高频实战应用方案全景图" width="100%" />
</p>

在中文与全球 X（Twitter）AI Agent 开发者社区，以及 **Claude Code**、**Codex**、**Cursor**、**OpenClaw**、**Antigravity** 终端智能体用户群中，开发者广泛采用 `ego-lite` / `ego-browser` 工作流，将封闭、无公开 API 且需登录的网页应用转化为可编程的本地流水线，摆脱脆弱的空 Profile 脚本与昂贵的截屏 VLM 循环。当这些工作流进入 Linux 服务器、多账号并发运营或无人值守定时生产环境时，**Cairn `v3.0.0`** 原生补齐桌面级 `cairn-shell` 多窗口隔离、AI Cockpit 侧栏与离线 `cairn://3d` 工作室、域名级会话隔离、隐蔽提示词注入清洗、Tier-1 线程池加速与确定性自愈回放。

### 8 大高 ROI 社区焦点场景精选

**四大核心优势图例：** **SEC** 安全与隔离 · **SPD** 速度与并发 · **OPS** 运维、数据与记忆 · **UX** 人工接管与 DOM

| 排名与编号 | 场景名称与社区切入点 | 为什么本地已登录隔离 Space 不可替代 | Cairn `v3.0.0` 零信任能力升级 |
| :--- | :--- | :--- | :--- |
| **#1 `[S21]`** | **无 API 网页 AI 创作批处理队列**（即梦 / 可灵 / Midjourney / Suno） | 大量 AI 图像/视频/音频工具仅提供网页积分队列而无公开 API，人工逐条粘贴提示词难以批量迭代。 | **SEC** `teleport --domain` · **UX** `handOff()` · **UX** `finish(keep)` — 多路隔离 `taskSpace()` 并发跟踪生成队列；账号确认前通过 `await task.handOff()` 暂停，`task.finish({ keep })` 保留成片下载标签页。 |
| **#2 `[S01]`** | **X 书签 -> 本地 BM25+ / Obsidian 知识库**（`X` / `Markdown`） | 上千条高质量书签沉睡在 X 登录墙之后，公开 API 费用高昂且容易丢失完整串文语境。 | **SEC** `teleport --domain` · **SPD** `773 tok` · **OPS** `archive BM25+` — `cairn teleport --domain x.com` 仅迁徙 `x.com` 单域会话 + `6/6` 隐蔽注入清洗拦截恶意评论 + `cairn archive` 构建可检索的 BM25+ `@snap_<hex>` 记忆库。 |
| **#3 `[S09]`** | **10-Space 独立开发 SaaS 冷启动导航站批量提交**（发布目录 / 表单） | 独立开发者每次发布新产品需在 50+ 导航站重复填写名称、标语、截图与链接，耗时琐碎。 | **SPD** `c8 50.86 ops/s` · **SPD** `0.61ms Replay` · **UX** `handOff()` — `c8 Profile x Space` 物理隔离（`50.86 ops/s`）并行预填草稿；`HostWriteBarrier` 配合 `task.handOff()` 确保最终提交必须经人工确认。 |
| **#4 `[S17]`** | **Claude Code / Codex 实时前端自测与修复闭环**（`localhost` / 测试环境） | 编码智能体若无法读取真实 DOM 状态，极易陷入盲改循环或受困于缓慢的桌面截屏 CUA。 | **OPS** `Linux Native` · **SPD** `773 tok` · **UX** `Shadow DOM/OOPIF` — 原生 Linux `x86_64` `cairn nodejs` 交互快照（两轮提取实测 `773 tok`）+ `cairn record compile` 固化零明文回归剧本（`1,552+` core 测试通过）。 |
| **#5 `[S16]`** | **月末多平台账单发票拉取与安全 CSV 对账**（`Stripe` / 云账单 / 广告后台） | 财务与运营每月底需登录 6–10 个计费控制台整理对账单；原始买家/商户备注还可能暗藏 Excel 公式注入。 | **SEC** `Zero-Plaintext` · **SPD** `88.54x Replay` · **OPS** `RFC-4180 CSV` — 域名级 `cairn teleport --domain` 最小权限计费会话 + `cairn export --format csv --strict-csv-numbers --bom`（RFC-4180 公式中和）+ 严格 CSP HTML 对账单。 |
| **#6 `[S03]`** | **小红书爆文与评论区用户痛点聚类**（小红书 / RedNote） | 真实消费反馈与细分产品吐槽深藏在已登录笔记详情与动态加载评论区中。 | **SEC** `6/6 Shield` · **SPD** `773 tok` · **OPS** `RFC-4180 CSV` — 单域迁徙隔绝个人其他站点 Cookie + `6/6` 隐蔽注入门禁清洗恶意评论文本 + 结构化安全导出供本地聚类分析。 |
| **#7 `[S20]`** | **招聘多关键词批量初筛与候选人简报**（BOSS 直聘 / LinkedIn / Wellfound） | 创始人与招聘负责人常需跨多组关键词手动点开数十个已登录简历标签页做横向对比。 | **SEC** `6/6 Shield` · **SEC** `HostWriteBarrier` · **OPS** `CSP HTML` — 隔离 `taskSpace()` 在单次 `cairn nodejs` 批次中提取标准化候选人简报；任何对外沟通均由 `task.handOff()` 交回人工把关。 |
| **#8 `[S05]`** | **Polymarket 盘口赔率与 X/Reddit 舆情交叉简报**（`Polymarket` + `X` + `Reddit`） | 预测市场赔率常随垂直社区风向异动，需要高频只读交叉核验且严禁误触发下单动作。 | **SPD** `Tier-0 0.99ms` · **SEC** `6/6 Shield` · **OPS** `schedule read-only` — `FastHttpDomEngine` Tier-0（`0.99 ms` 热 `p50`）高速读取公开盘口 + `cairn schedule add --policy read-only` 失败关闭只读写锁与步数/超时熔断。 |

### 6 大垂直领域全景覆盖矩阵（`[S01]`–`[S24]`）

| 垂直领域 | 代表平台与系统 | 核心登录 / DOM 挑战 | Cairn `v3.0.0` 核心能力底座 |
| :--- | :--- | :--- | :--- |
| **01 // 社媒增长与创作者矩阵**（`S01`–`S04`） | `X`、小红书、微信公众号、知乎、即刻、`Substack` | 登录墙信息流、嵌套 Shadow DOM 富文本编辑器、公开评论区隐蔽提示词注入。 | `cairn teleport --domain`、`6/6` 隐蔽注入护盾、`@N` Shadow DOM/OOPIF 引用、`HostWriteBarrier`、`task.handOff()`。 |
| **02 // 金融、量化与 Web3 投研**（`S05`–`S08`） | `Polymarket`、雪球、东方财富、`TradingView`、`SEC EDGAR`、巨潮资讯、`Dune`、`DeBank`、`Arkham` | 静态公告与重型 SPA 表格混杂、严格零误下单要求、无人值守周期巡检。 | `FastHttpDomEngine` Tier-0（`0.99 ms`）、`WorkerSpaEngine` Tier-1（`66.47 ms` / 线程池 `154.59 MB`）、`cairn schedule --policy read-only`、`DiffBaselineStore`、`cairn archive`。 |
| **03 // 独立开发、SaaS 增长与 SEO**（`S09`–`S12`） | 导航发布站、`X`、`LinkedIn`、`Product Hunt`、`HN`、`Reddit`、`GSC`、`Stripe`、`PostHog`、`Vercel` | 高频重复表单提交、多账号并发 Cookie 串味、每日多后台指标汇总。 | `c8 Profile x Space`（`50.86 ops/s`）、`WorkerSpaEngine` CoW `fork()`（`0.97 ms`）、`cairn record`（热回放 `0.61 ms`）、`cairn schedule`。 |
| **04 // 跨境电商与精细化运营**（`S13`–`S16`） | `Amazon`、`Shopee`、`1688`、`Shopify`、自研 ERP、`Stripe`、广告与云账单后台 | 多店铺 SKU 价格库存盯盘、脆弱的老旧 ERP 表单、对账表格中不可信买家备注。 | 并发 `taskSpace()`、`HostWriteBarrier`、`cairn export --format csv --strict-csv-numbers --bom`、零外链严格 CSP HTML。 |
| **05 // 研发、Coding Agent QA 与招聘**（`S17`–`S20`） | `localhost`、测试环境、`GitHub`、传统内网系统、云控制台、BOSS 直聘、`LinkedIn`、`Wellfound` | Linux CI/无头环境一致性、无公开 API 后台回归波动、脚本留存明文凭证风险。 | Linux `x86_64` 原生运行时、`cairn nodejs`、`DiffBaselineStore`、`cairn record`（`{{cred:...}}`）、`1,552+` core + `77` shell + `16` 3D Studio + `40` plugin 已验证测试。 |
| **06 // 企业协同、生活与无 API AI 媒体**（`S21`–`S24`） | 即梦、可灵、`Midjourney`、`Suno`、飞书、`Notion`、`Linear`、`Jira`、票务差旅平台、`ArXiv`、`Scholar`、`IEEE`、知网 | 无 API 网页生成队列、校园/企业 SSO 登录墙、下单与审批前必须保留实时标签页。 | `cairn archive`（BM25+ 中英文 `@snap_<hex>`）、`task.handOff()` + `takeOverTaskSpace()`、`task.finish({ keep })`、零明文加密包。 |

### 24 个社区实战应用方案全目录（`[S01]`–`[S24]`）

点击展开任意垂直领域折叠面板，查看全部 24 个互不重叠的 `[COMMUNITY WORKFLOW]` 实战方案及 Cairn `v3.0.0` 零信任升级路径：

**四大核心优势图例：** **SEC** 安全与隔离 · **SPD** 速度与并发 · **OPS** 运维、数据与记忆 · **UX** 人工接管与 DOM

<details>
<summary><strong>01 // 社媒增长与创作者矩阵（[S01]-[S04]：X 书签知识库、KOL 雷达、小红书痛点聚类、多平台草稿同步）</strong></summary>

| 场景编号与名称 | 社区实战流程与解决痛点 | Cairn `v3.0.0` 零信任能力升级 |
| :--- | :--- | :--- |
| **`[S01]` X 书签 -> 本地 BM25+ / Obsidian 知识库** `[TOP]` | 定期从本人已授权 X 会话拉取新增书签串文与引用链接，沉淀为结构化本地 Markdown 笔记，释放锁在登录墙后的知识资产。 | **SEC** `teleport --domain` · **SPD** `773 tok` · **OPS** `archive BM25+` — `cairn teleport --domain x.com` 将 `x.com` 会话与其他站点彻底隔离 + `6/6` 隐蔽注入清洗 + `cairn archive` BM25+ 中英文索引与 `--max-tokens` `@snap_<hex>` 召回。 |
| **`[S02]` X KOL 时间线雷达与人工审核回复草稿队列** | 定时扫描核心行业 KOL 动态并提炼热点讨论，自动起草贴合语境的候选回复，同时避免智能体擅自群发导致账号风险。 | **OPS** `schedule read-only` · **UX** `handOff()` — 单批次 `cairn nodejs` 交互快照（`773 tok`）+ `HostWriteBarrier` 拦截未授权写操作 + `await task.handOff()` 在正式回复前移交人工审阅。 |
| **`[S03]` 小红书爆文与评论区用户痛点聚类** `[TOP]` | 提取小红书高赞笔记正文与评论区高频吐槽，为选品、功能迭代与内容选题沉淀真实用户语言。 | **SEC** `6/6 Shield` · **SPD** `773 tok` · **OPS** `RFC-4180 CSV` — 单域会话迁徙保护个人日常浏览器其他账号 + 隐蔽注入门禁清洗评论区恶意指令 + `cairn export --format csv --strict-csv-numbers` 输出防公式注入聚类表。 |
| **`[S04]` 多平台富文本草稿同步**（微信公众号 / 知乎 / 即刻 / `Substack`） | 将本地成稿的标题、摘要与排版正文同步填充至多个创作者后台，解决嵌套 Shadow DOM 编辑器导致普通选择器频频失效的问题。 | **SEC** `HostWriteBarrier` · **UX** `Shadow DOM/OOPIF` — `@N` 引用稳定穿透 Shadow DOM 与跨域 iframe + `HostWriteBarrier` 防止草稿误发布 + `await task.handOff()` 保留已填草稿页由作者完成最终发布。 |

</details>

<details>
<summary><strong>02 // 金融、量化与 Web3 投研（[S05]-[S08]：Polymarket 舆情交叉、雪球/TV 简报、EDGAR/巨潮公告差分、Dune/DeBank 表格提取）</strong></summary>

| 场景编号与名称 | 社区实战流程与解决痛点 | Cairn `v3.0.0` 零信任能力升级 |
| :--- | :--- | :--- |
| **`[S05]` Polymarket 盘口赔率与 X/Reddit 舆情交叉简报** `[TOP]` | 将预测市场实时隐含概率与 X、Reddit 垂直社区讨论热度交叉比对，生成每日晨间偏离度简报。 | **SPD** `Tier-0 0.99ms` · **SEC** `6/6 Shield` · **OPS** `schedule read-only` — Tier-0 `FastHttpDomEngine`（`0.99 ms` 热 `p50`）零 Chrome 读取公开盘口页面 + `cairn schedule add --policy read-only` 强制只读策略防止误操作。 |
| **`[S06]` 雪球 / 东方财富 / TradingView 自选股与图表快照简报** | 汇总已登录自选股列表异动、财报日历备忘与指标状态，在开盘前输出统一结构化投研晨报。 | **SEC** `teleport --domain` · **OPS** `archive BM25+` — 按域隔离的 Space 避免券商与社区 Cookie 混用 + `cairn archive` 按日期归档投研快照，支持按代码或中文关键词秒级检索。 |
| **`[S07]` SEC EDGAR（10-K/10-Q/8-K）与巨潮资讯公告差分筛查** | 持续追踪美股 SEC EDGAR 与 A 股巨潮资讯最新公告，高亮新增风险提示段落或业绩指引修订。 | **SPD** `Tier-0 0.99ms` · **OPS** `DiffBaselineStore` — FastHttpDom Tier-0 流式解析器高速处理静态/SSR 公告页 + `DiffBaselineStore` 追踪章节结构变化 + `cairn export --format html` 生成离线 CSP 审阅报告。 |
| **`[S08]` 已登录 Dune / DeBank / Arkham 看板表格提取** | 从已授权的 Web3 链上分析看板提取钱包资金流与协议指标表格，解决基础档位不支持直接 CSV 导出的不便。 | **SPD** `Tier-1 66.47ms` · **OPS** `RFC-4180 CSV` — `WorkerSpaEngine` / Tier-2 已登录 Space 单批次读取渲染表格行 + `cairn export --format csv --strict-csv-numbers` 完整保留数值精度并中和公式前缀。 |

</details>

<details>
<summary><strong>03 // 独立开发、SaaS 增长与 SEO（[S09]-[S12]：10-Space 导航站提交、线索丰富化、PH/HN/Reddit 需求挖掘、创始人晨报）</strong></summary>

| 场景编号与名称 | 社区实战流程与解决痛点 | Cairn `v3.0.0` 零信任能力升级 |
| :--- | :--- | :--- |
| **`[S09]` 10-Space SaaS 冷启动导航站批量提交** `[TOP]` | 并发打开多个隔离 Space 自动预填产品名称、标语、定价与链接，替代新品上线时重复枯燥的手工提交流程。 | **SPD** `c8 50.86 ops/s` · **SPD** `0.61ms Replay` · **UX** `handOff()` — `c8 Profile x Space` 隔离（`50.86 ops/s`）杜绝跨站会话串味 + `cairn record compile` 沉淀零明文表单复用剧本（热回放 `0.61 ms`）+ `task.handOff()` 人工终审提交。 |
| **`[S10]` 并发 X / LinkedIn 潜在客户线索丰富化与 CRM 录入** | 围绕注册线索或目标客户，并发读取 X 与 LinkedIn 公开/授权资料与近期动态，快速生成 CRM 跟进摘要。 | **SPD** `CoW fork() 0.97ms` · **OPS** `RFC-4180 CSV` — 并发 `taskSpace()` 隔离 + `WorkerSpaEngine` CoW `fork()`（`0.97 ms` `p50`）高速多路探测 + `cairn export --format csv --strict-csv-numbers` 安全导入 CRM。 |
| **`[S11]` Product Hunt / HN / Reddit 未满足需求与差评挖掘** | 聚合新品发布评论、Show HN 技术点评与垂直 Subreddit 吐槽帖，系统梳理竞品短板与功能机会。 | **SEC** `6/6 Shield` · **OPS** `archive BM25+` — Tier-0/1 轻量化提取显著压缩上下文体积（实测两轮提取 `773 tok`）+ `6/6` 隐蔽注入护盾净化社区文本后再写入本地 `cairn archive`。 |
| **`[S12]` 独立创始人晨间脉冲**（`GSC` + `Stripe` + `PostHog` + `Vercel`） | 一键巡检搜索曝光、MRR/流失、转化漏斗与部署状态，将四个已登录后台的核心指标汇总为一份晨报。 | **OPS** `schedule read-only` · **OPS** `CSP HTML` — `cairn schedule add --policy read-only` 配合 `--max-steps` 与 `--timeout-ms` 熔断器稳定执行跨 Space 巡检 + `cairn export --format html` 输出单文件晨报。 |

</details>

<details>
<summary><strong>04 // 跨境电商与精细化运营（[S13]-[S16]：SKU 价格库存盯盘、ERP 草稿回填、1-3 星差评 QA 表、月末发票对账）</strong></summary>

| 场景编号与名称 | 社区实战流程与解决痛点 | Cairn `v3.0.0` 零信任能力升级 |
| :--- | :--- | :--- |
| **`[S13]` Amazon / Shopee / 1688 并发 SKU 价格与库存盯盘** | 跨多个电商前台与 1688 货源站监测竞品定价、购物车变化与供货库存，无需同时常驻十余个高内存浏览器窗口。 | **OPS** `schedule read-only` · **OPS** `DiffBaselineStore` — 并发隔离 `taskSpace()` 巡检 + `cairn schedule add --policy read-only` 锁死零加购/零下单红线 + `DiffBaselineStore` 精准捕捉价格与库存变动。 |
| **`[S14]` 本地规格文档 -> Shopify / 自研 ERP 草稿表单回填** | 读取本地 JSON/Markdown 商品规格表，自动填入 Shopify 或老旧自研 ERP 的商品上架表单并保存为草稿。 | **SEC** `HostWriteBarrier` · **UX** `handOff()` — `cairn nodejs` 批量完成多字段填报 + `HostWriteBarrier` 防止未审商品直接上架 + `await task.handOff()` 保留草稿页供运营复核发布。 |
| **`[S15]` 多渠道 1–3 星差评聚类与工厂 QA 整改单** | 跨渠道归集低星评价，按包装破损、尺码偏差、硬件故障等维度聚类，生成可交付供应链的 QA 整改表。 | **SEC** `6/6 Shield` · **OPS** `RFC-4180 CSV` — `6/6` 隐蔽提示词注入清洗过滤不可信买家文本 + `cairn export --format csv --strict-csv-numbers --bom` 直接在 Excel 打开且零公式注入风险。 |
| **`[S16]` 月末多平台发票拉取与安全 CSV/HTML 对账** `[TOP]` | 登录各已授权计费后台（Stripe、广告账户、云厂商）拉取月度账单明细，并与回款记录完成自动化核对。 | **SEC** `Zero-Plaintext` · **SPD** `88.54x Replay` · **OPS** `RFC-4180 CSV` — `cairn teleport --domain` 按计费域隔离凭证暴露面 + `cairn export --format csv --strict-csv-numbers` 与严格 CSP HTML 输出可审计的离线对账凭证。 |

</details>

<details>
<summary><strong>05 // 研发、Coding Agent QA 与招聘（[S17]-[S20]：Coding Agent 前端自测闭环、GitHub 故障取证、内网控制台巡检、招聘初筛简报）</strong></summary>

| 场景编号与名称 | 社区实战流程与解决痛点 | Cairn `v3.0.0` 零信任能力升级 |
| :--- | :--- | :--- |
| **`[S17]` Claude Code / Codex / Cursor / Antigravity 实时前端自测与修复闭环** `[TOP]` | 让终端 Coding Agent 直接观察 `localhost` / 测试环境的真实 DOM、交互链路与报错信息，自主完成“修改代码 -> 浏览器验真 -> 修复”闭环。 | **OPS** `Linux Native` · **SPD** `773 tok` · **UX** `Shadow DOM/OOPIF` — 原生 Linux `x86_64` 无头与有头双支持（不绑定 macOS 桌面应用），以紧凑 `@N` 文本快照替代 PNG 截屏循环，配合 `cairn record` 固化零明文回归剧本（`1,552+` core 测试通过）。 |
| **`[S18]` 已登录 GitHub 跨仓 Issue 与 Flaky 测试取证** | 在 API Token 权限受限或不完整时，跨私有组织仓库检索关联 Issue、PR 评审意见与 CI 失败日志。 | **SEC** `teleport --domain` · **OPS** `archive BM25+` — `cairn teleport --domain github.com` 严格限定 GitHub 会话边界 + `cairn archive` 归档净化后的故障上下文，支持跨仓 `@snap_<hex>` 快速排查。 |
| **`[S19]` 传统内网与无 API 云控制台巡检及基线差分** | 定期巡检无公开 API 的企业内网系统、IAM 权限表或旧版控制台状态页，及时发现配置漂移或页面异动。 | **SEC** `Zero-Plaintext` · **OPS** `DiffBaselineStore` — `DiffBaselineStore`（`diff-baselines.json`）持久化记录基线变更 + `cairn record compile --cred-style template` 编译零明文 `{{cred:...}}` 巡检剧本。 |
| **`[S20]` 招聘多关键词初筛与候选人简报**（BOSS 直聘 / `LinkedIn` / `Wellfound`）`[TOP]` | 在已授权招聘后台按多组岗位与技术关键词检索候选人，自动整理标准化短名单供用人经理评审。 | **SEC** `6/6 Shield` · **SEC** `HostWriteBarrier` · **OPS** `CSP HTML` — 并发隔离 `taskSpace()` 提取 + `HostWriteBarrier` 与只读策略防止误发打招呼消息 + `cairn export --format html` 输出整洁的内部评审包。 |

</details>

<details>
<summary><strong>06 // 企业协同、生活与无 API AI 媒体（[S21]-[S24]：无 API AI 媒体队列、飞书/Notion/Jira 周报、差旅票务人工结账、校园 SSO 文献库）</strong></summary>

| 场景编号与名称 | 社区实战流程与解决痛点 | Cairn `v3.0.0` 零信任能力升级 |
| :--- | :--- | :--- |
| **`[S21]` 无 API 网页 AI 媒体批处理队列**（即梦 / 可灵 / `Midjourney` / `Suno`）`[TOP]` | 读取本地提示词列表批量驱动无 API 网页图像/视频/音乐生成平台，并跨标签页轮询渲染进度，解放重复手工操作。 | **SEC** `teleport --domain` · **UX** `handOff()` · **UX** `finish(keep)` — 多路 `taskSpace()` 隔离不同创作平台会话 + `await task.handOff()` 处理登录或积分确认 + `task.finish({ keep })` 保留成片标签页便于下载验收。 |
| **`[S22]` 飞书 / Notion / Linear / Jira 跨系统周报同步** | 跨多个已登录企业协作系统汇总迭代进度、阻塞工单与文档更新，自动起草结构化工程周报。 | **SEC** `HostWriteBarrier` · **OPS** `archive BM25+` — 按域隔离授权会话 + `cairn archive` 清洗后建立 BM25+ 中英文索引 + `--max-tokens` 预算控制 `@snap_<hex>` 上下文，确保周报精准不超长。 |
| **`[S23]` 多 Space 差旅票务比价盯盘与人工接管结账** | 并发对比多个已登录航旅平台的航班舱位与酒店价格变动，在进入支付或乘机人信息确认前精准止步。 | **SEC** `HostWriteBarrier` · **UX** `handOff()` — `cairn schedule add --policy read-only` 安全执行周期查价 + `HostWriteBarrier` 杜绝误下单 + `await task.handOff()` 与 `takeOverTaskSpace()` 原地移交人工完成结账。 |
| **`[S24]` 校园 SSO ArXiv / Google Scholar / IEEE / 知网论文初筛与归档** | 在机构/校园 SSO 授权环境下筛选前沿论文、提取摘要与核心实验表，沉淀离线可溯源的个人学术知识库。 | **SEC** `6/6 Shield` · **OPS** `archive BM25+` — 域名级授权会话 + `6/6` 隐蔽注入清洗 + `cairn archive` BM25+ 本地检索库（`@snap_<hex>` 溯源引用）与离线严格 CSP HTML 阅读包。 |

</details>

### 架构升级深度剖析：为什么开发者从 `ego-lite` 升级至 Cairn `v3.0.0`

<p align="center">
  <img src="docs/assets/cairn-community-playbooks.svg" alt="Cairn v3.0.0 社区高频实战应用方案架构与零信任升级流" width="100%" />
</p>

> **直击中文与全球开发者社区头号安全顾虑**：开发者讨论“导入整套 Chrome 登录态”类浏览器 Agent 时，最普遍的担忧是**权限爆炸半径（Blast Radius）**——把日常浏览器的全部 Cookie 一股脑交给自主运行的 LLM 循环，意味着任意一次网页提示词注入或脚本越界，都可能波及个人网银、主邮箱、企业 SSO 与云计费后台。**Cairn `v3.0.0`** 通过三道可组合的原生边界从根源消除全量 Profile 暴露风险：
> 1. **`cairn teleport --domain <host>`** — 基于 PSL 边界校验的 `AES-256-GCM` 单域 Cookie 切片迁徙（`__Host-` 不可降级、磁盘零明文），确保 `x.com` 或 `github.com` 任务 Space 永远接触不到你的网银或云厂商 Cookie。
> 2. **`HostWriteBarrier`** — 在推测式 CoW 分支与受保护任务内物理拦截所有非幂等网络写请求（`POST`/`PUT`/`PATCH`/`DELETE`），直到经过授权提交或 `task.handOff()` 人工确认。
> 3. **`cairn schedule --policy read-only|barrier-commit`** — 为无人值守定时巡检强制附加失败关闭写锁，以及 `--max-steps` 与 `--timeout-ms` 双重熔断器。

| 架构维度 | 原生 Playwright MCP / 截屏 Computer Use | `ego-lite` + `ego-browser` 范式 | Cairn `v3.0.0` 零信任 Linux 全面升级 |
| :--- | :--- | :--- | :--- |
| **授权会话连续性与权限边界** | 空 Profile 启动反复丢失本人登录态并中断流程；全量拷贝 Profile 又带来跨站 Cookie 爆炸半径风险。 | 在真实浏览器标签页中复用本人已授权会话，遇 2FA/扫码验证时支持原地交接人工处理。 | 新增 PSL 保护的 `AES-256-GCM` 单域迁徙 `cairn teleport --domain`（`__Host-` 不可降级、零明文落盘）、`task.handOff()` 人工交接与原生 Linux `x86_64` 运行时。 |
| **人机并发与隔离** | 多实例 Chromium 内存占用高，或桌面 CUA 独占鼠标/键盘焦点。 | 进程内 `TaskSpace` 后台并发运行，不抢占人类日常浏览器操作焦点。 | 强制 `Profile x Space`（`c8`）物理隔离（`145.34 ms`、`50.86 ops/s`）、`WorkerSpaEngine` 线程池（单进程 `154.59 MB` / `c8` `289.43 MB`）+ CoW `fork()`（`0.97 ms` `p50`）与 `HostWriteBarrier`，消除共享 `browserContextId` 串味风险。 |
| **批量执行 vs 逐轮往返** | 每点击或输入一步都触发一次 LLM `tool_call`，长表单在串行往返中持续耗时。 | 通过 `ego-browser nodejs <<'EOF'` 单次 heredoc 批量注入 JS 流程。 | 轻交互直通 Tier-0（`0.99 ms` 热 `p50`）/ Tier-1（`66.47 ms` 热 `p50`），并通过 `cairn record` 将成功轨迹编译为零明文自愈剧本（热回放 `0.61 ms` `p50`）。 |
| **语义快照 vs 原始 HTML/截图** | 原始 HTML 极易撑爆上下文；视觉 CUA 每步传输 `1,105`–`1,229` 图像 token（PNG 传输 `p50=69.12 ms`）。 | 结构化无障碍/文本快照配合 `@N` 引用穿透 Shadow DOM 与跨域 iframe。 | 实测两轮提取仅 **`773 tok`**（`[MEASURED]`，`matrix-harness-latest.json`），内置 **`6/6 (100%)`** 隐蔽提示词注入清洗、`cairn archive` BM25+ 记忆与 `cairn export` CSP/RFC-4180 安全导出。 |

### 6 段经源码核验的即拷即用实操模板

以下命令、参数与 JS 辅助函数均已严格按 Cairn `v3.0.0` 真实源码核验：

1. **X 书签与已登录社媒脉搏 -> 单域加密迁徙 + 本地 BM25+ 归档（`[S01]` / `[S02]`）**

```bash
# 仅切片导出 x.com Cookie 为加密 .bin 包（磁盘零明文，绝不携带其他站点凭证）
cairn teleport export --domain x.com --from-json ./cookies.json --bundle x-pulse --yes --json
cairn teleport import --bundle x-pulse --domain x.com --out-json ./x-session.json --yes --json

# 在隔离 Space 内单次批量提取本人已授权 X 书签交互快照
cairn nodejs <<'EOF'
const task = await taskSpace('x-pulse')
const page = task.page('p1')
await page.goto('https://x.com/i/bookmarks')
console.log(await page.snapshot({ mode: 'interactive' }))
await task.finish({ keep: [] })
EOF

# 写入本地 BM25+ 知识库，供 Obsidian 或下游 Agent 按关键词秒级检索
cairn archive add --space x-vault --url https://x.com/i/bookmarks --title "X Bookmarks Digest" --from-file ./bookmarks.md --tag x-bookmarks --json
cairn archive search --space x-vault --query "agent workflow" --snippet --json
```

2. **多 Space 并发批处理（SaaS 导航站提交 / 无 API AI 媒体队列）与人工接力（`[S09]` / `[S21]`）**

```bash
# 并发运行多个隔离 Space 避免跨站 Cookie 串味；高危提交或扣费生成前交回人工确认
cairn nodejs <<'EOF'
const [dirSpace, mediaSpace] = await Promise.all([
  taskSpace('saas-directory-batch'),
  taskSpace('ai-media-queue'),
])

const dirPage = dirSpace.page('p1')
const mediaPage = mediaSpace.page('p1')

await Promise.all([
  dirPage.goto('https://directory.example.com/submit'),
  mediaPage.goto('https://studio.example.com/create'),
])

console.log('DIR:', await dirPage.snapshot({ mode: 'interactive' }))
console.log('MEDIA:', await mediaPage.snapshot({ mode: 'interactive' }))

// 最终提交或消耗积分前原地移交人工确认
await dirSpace.handOff()
await mediaSpace.handOff()

// 保留媒体队列标签页以便验收下载成片，清理已完成的导航站标签页
await dirSpace.finish({ keep: [] })
await mediaSpace.finish({ keep: ['p1'] })
EOF
```

3. **Coding Agent 实时前端自动验收与零明文自愈剧本编译（`[S17]` / `[S19]`）**

```bash
# 在 Linux 宿主机执行零视觉 PNG 循环的前端快照验收
cairn nodejs <<'EOF'
const task = await taskSpace('ui-qa')
const page = task.page('p1')
await page.goto('http://localhost:5173/checkout')
console.log(await page.snapshot({ mode: 'interactive' }))
await task.finish({ keep: [] })
EOF

# 将成功交互轨迹编译为零明文（{{cred:...}}）自愈回归剧本
cairn record compile --from-json ./trace.json --id checkout-qa --origin http://localhost:5173 --service local-app --cred-style template --json
cairn record list --json
cairn record inspect --id checkout-qa --json
```

4. **受保护只读 Cron 巡检（Polymarket / 电商盯盘）与防公式注入财务导出（`[S05]` / `[S13]` / `[S16]`）**

```bash
# 注册失败关闭只读策略定时任务，并配置步数与超时双重熔断器
cairn schedule add --name morning-market-watch --expr "30 8 * * *" --space market-watch --policy read-only --playbook sync-pricing --max-steps 25 --timeout-ms 30000 --json
cairn schedule list --json
cairn schedule tick --dry-run --json

# 导出对账表与价格表：自动中和 RFC-4180 公式前缀，并生成零外链严格 CSP HTML 报告
cairn export --format csv --from-json ./orders.json --strict-csv-numbers --bom --out ./reconcile.csv --json
cairn export --format html --from-json ./orders.json --title "Reconciliation Report" --linkify --out ./reconcile.html --json
```

5. **SSO 企业与学术知识归档及 Token 预算 `@snap_<hex>` 上下文组装（`[S06]` / `[S22]` / `[S24]`）**

```bash
# 去隐蔽注入后归档内网文档或学术论文笔记至隔离 BM25+ 知识库
cairn archive add --space research-sso --url https://docs.example.com/weekly-rfc --title "Weekly Architecture & Paper Notes" --from-file ./notes.md --tag sso-digest --json
cairn archive list --space research-sso --json
cairn archive search --space research-sso --query "isolation boundary" --snippet --json

# 按 Token 上限组装带 @snap_<hex> 溯源锚点的上下文，供大模型精准总结
cairn archive context --space research-sso --query "isolation boundary" --max-tokens 2000 --json
```

6. **2FA / 结账 / 终审发布人机接力与异常标签页留存（`[S04]` / `[S14]` / `[S23]`）**

```bash
# 遇到二次验证、扫码登录、终审发布或支付结账时安全暂停并移交人工
cairn nodejs <<'EOF'
const task = await taskSpace('checkout-or-publish')
const page = task.page('p1')
await page.goto('https://app.example.com/draft')
console.log(await page.snapshot({ mode: 'interactive' }))

// 将实时标签页控制权交还操作人完成 2FA、内容复核或支付确认
await task.handOff()

// 人工确认完成后可按需重新接管同一 Space 做只读收尾核验，异常时保留问题页
const resumed = await takeOverTaskSpace('checkout-or-publish')
const hasAnomaly = false
await resumed.finish({ keep: hasAnomaly ? ['p1'] : [] })
EOF
```

> **诚实信源与授权会话边界说明**：
> - **`[COMMUNITY WORKFLOW]` 与 Cairn `[MEASURED]` 严格区分**：以上 24 类实战工作流（`[S01]`–`[S24]`）综合整理自中文与全球 X AI Agent 开发者公开分享、上游 `ego-lite` 文档与内置站点指南（`skills/ego-browser/learnings/{x-com,github,google}`）及公开技术讨论。文中涉及 Cairn 的所有量化性能与安全数据（Tier-0 热 `0.99 ms`、Tier-1 进程池热 `66.47 ms` / 线程池 `154.59 MB` 单进程、CoW `fork()` `0.97 ms`、`c8` `50.86 ops/s`、`773 tok`、`6/6` 隐蔽注入护盾、Playbook 热回放 `0.61 ms`、`1,552+` core + `77` shell + `16` 3D Studio + `40` plugin 已验证测试）均严格限定于仓内实测基准产物（[`matrix-harness-latest.json`](package/cairn/scripts/bench/artifacts/matrix-harness-latest.json) 与 [`playbook-heal-100-latest.json`](package/cairn/scripts/bench/artifacts/playbook-heal-100-latest.json)），绝不将任何未经实测的第三方内存或提速宣传混作 Cairn 实测指标。
> - **授权会话与人机接力红线**：Cairn 不用于绕过或破解 CAPTCHA、Cloudflare Turnstile、PoW 校验或站点反爬保护机制。全部工作流均严格运行于用户本人已授权的合法会话边界之内，凡涉及交互式验证、2FA、扫码登录、正式对外发布或支付结账，一律通过 `await task.handOff()` 暂停并交由人工操作确认。

---

## 三级自适应引擎与 CoW 推测执行

Cairn `v3.0.0` 在原始 CDP 之上抽象出高阶语义 **`CairnEngine` SPI**（`package/cairn/src/engine/spi.ts`, `router.ts`），并在 `v1.8.0` 进一步将共享 DOM 与 CDP 处理逻辑收敛至 `dom-shared.ts` 与 `cdp-shared.ts`。`HybridEngineRouter` 将每次导航路由至足以胜任的轻量内核；当遇到 JS 水合、布局遮挡、WebGL/Canvas、富文本编辑器或 WAF/人工验证门禁时，通过 **`PortableSessionBundle`**（`schemaVersion: "1.0"`，完整保留 `HttpOnly` Cookie、JS 执行前 `localStorage`/`sessionStorage`、`ephemeralDomDraft` 与 `taintManifest`）有状态热升级至更重内核。

```text
Agent / MCP 宿主（18 工具或 stdin JS SDK）
       │
       ▼  HybridEngineRouter（enginePreference: auto | fast-http | worker-spa | chrome-cdp | firefox-bidi | remote-cdp | external-proc）
       ├── Tier-0: FastHttpDomEngine      ── 静态 SSR、文档、JSON-LD、Next __NEXT_DATA__、HTTP-200 机器人/PoW 拦截信号（零 Chrome）
       │        │  检测到 JS 挂载 / 空树 / bot_check 时经 PortableSessionBundle 热升级
       ├── Tier-1: WorkerSpaEngine        ── process(fork) 或 thread(worker_threads) + VM 域 + 空间网格 2D 布局 + 因果零空闲 Quiescence + CoW fork() 与 HostWriteBarrier
       │        │  检测到静默后空 DOM / WebGL / 富文本编辑器 / WAF / 人工门禁时经 PortableSessionBundle 热升级
       ├── Tier-1b: FirefoxBiDiEngine     ── 原生 W3C WebDriver BiDi（按 userContext + sourceOrigin 分区隔离 storageKey Cookie）
       └── Tier-2: 完整浏览器内核          ── ChromeCdpEngine（--remote-debugging-pipe）| RemoteCdpEngine（WS）| ExternalProcEngine（cairn-ext-v1）
```

| 层级与内核                             | 引擎标识        | 运行时与隔离机制                                                                                                                                         | 路由与升级触发条件                                                                                                                                                                                                                                                                       |
| :------------------------------------- | :-------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier-0**（`FastHttpDomEngine`）      | `fast-http`     | 零 Chrome HTTP/HTML 流式解析、CSS 可见性过滤、内联 JSON-LD/RSC 提取、`TaintBit` v1、单调 `epoch`。                                                       | 静态/SSR 文档与 JSON 数据默认路径；`evaluateEscalationSignals()` 在检测到 SPA 挂载节点（`#root`、`#__next`、`#__nuxt`、`#svelte`、`#___gatsby`、`<app-root>`）、WebGL 或 HTTP-200 机器人/Anubis-PoW 挑战页（`interstitial:bot_check`、`interstitial:js_pow_or_cookie_gate`）时触发升级。 |
| **Tier-1**（`WorkerSpaEngine`）        | `worker-spa`    | 支持进程池（`child_process.fork` + 裁剪 `env`）与线程池（`isolationMode: "thread"`，单进程基础 RSS `154.59 MB`，`c8` `289.43 MB`）+ `node:vm` 隔离域 + 因果零空闲 `Quiescence`（`77 -> 42 ms`）+ `layout-2d.ts` 空间网格遮挡检测。 | 热升后的 SPA、表单、虚拟滚动列表（`4.718 ms` `9.27x`）、弹窗遮挡判定、受 **`HostWriteBarrier`** 保护的**推测式 CoW `fork()`** 分支，以及静默期后空 DOM 自动升级（`0` `empty_dom` 误绿）。                                                                                                                      |
| **Tier-1b**（`FirefoxBiDiEngine`）     | `firefox-bidi`  | 原生 W3C WebDriver BiDi 引擎，具备 Camoufox 风格隔离 `storageKey`（`userContext` + `sourceOrigin`）Cookie 分区与 `HttpOnly` 归一化。                     | Firefox `136.0+` 跨内核自动化与 `FirefoxBiDi <-> FastHttp` 双向 Cookie 迁移（`npm run firefox-bidi:e2e`）。                                                                                                                                                                              |
| **Tier-2 主力**（`ChromeCdpEngine`）   | `chrome-cdp`    | 经 `--remote-debugging-pipe` 独占管理本机 Linux Chrome/Chromium（无 TCP 调试端口），具备 `TaskSpace` 隔离与 `kill -9` 守护恢复。                         | 完整桌面级 Chrome 渲染、`sessionStateHydrate`、OOPIF 快照、截图/PDF、MV3 主题与人工接管。                                                                                                                                                                                                |
| **Tier-2 WS**（`RemoteCdpEngine`）     | `remote-cdp`    | 零三方依赖 RFC 6455 WebSocket 客户端（`ws-lite.ts`），通过 `httpEndpoint` `/json/version` 自动发现并连接。                                               | 无需 Playwright/Puppeteer 依赖直连远程或无头 Chrome 实例（`--remote-debugging-port=0`；用于 `live-web-bench` Tier-2 升级）。                                                                                                                                                             |
| **Tier-2 IPC**（`ExternalProcEngine`） | `external-proc` | 经 `stdio` 或 `unix` 域套接字运行的进程外 `cairn-ext-v1` NDJSON 适配器，带环境变量净化与重启看门狗。                                                     | 面向三方/外部引擎的 MIT/AGPL 许可证与进程防火墙（[docs/external-proc-protocol.md](docs/external-proc-protocol.md)）。                                                                                                                                                                    |

### 推测式 CoW `fork()` 与 `HostWriteBarrier`

在 Tree-of-Thoughts 多分支探索场景下，Agent 可在 5 毫秒内克隆 `WorkerSpaPage` 分支，而不会提前向真实业务后端发出不可逆写请求：

1. **`tabs({ action: "fork" })` / `page.fork()`**：在隔离的 CoW VM 中拉起页面分支（线程池 `p50=0.96 ms` / 进程池 `p50=1.27 ms`），同时保持父页面 `localStorage`、DOM 与 `HttpOnly` Cookie Jar 完全隔离。
2. **`HostWriteBarrier`**：拦截推测分支内的非幂等网络写操作（`POST`、`PUT`、`PATCH`、`DELETE`），记录写操作回执而不向源站发送。
3. **`fork_inspect` / `fork_commit` / `fork_discard`**：检查已截获的变更，按需通过 `mutationIds` 配合宿主 `HttpOnly` Cookie Jar 选择性重放提交（支持 `discardAfterCommit`），或直接丢弃分支实现 **0 源站误发**。
4. **显式 `enginePreference`**：`task_space` 与 `navigate` 两个 MCP 工具均支持全部 7 项 `enginePreference`（`auto`、`fast-http`、`worker-spa`、`chrome-cdp`、`firefox-bidi`、`remote-cdp`、`external-proc`）。

---

## Agent-OS 与自愈因果 Playbook

<div align="center">

<img src="docs/assets/cairn-agent-os-self-healing.svg" alt="Cairn Agent-OS and Self-Healing Causal Playbooks" width="100%" />

</div>

Cairn Agent-OS 在 18 工具 MCP 表面之上叠加了 7 个确定性、零外部 LLM 依赖的认知原语（12 个增强核心工具 + 5 个 Agent-OS 超级工具 + 1 个 CDP 3D 工具 `threejs_devtools`；含 9 个 `readOnlyHint: true` 工具，只读模式下写动作以 `EGO_POLICY_DENIED` 失败关闭；`additionalProperties: false`；通过 `assertSafeToolSurface()` 校验）：

| 超级工具                          | SDK / MCP 接口                                            | 核心能力                                                                                                                                                                                                               |
| :-------------------------------- | :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`sense`**                       | `page.sense(opts)` / MCP `sense`                          | 单轮页面感知（`lite` ~450 / `balanced` ~1200 / `pro` ~3000 tokens）：识别页面原型、标记可安全关闭的遮罩、扫描可见与隐藏 DOM 中的提示词注入（`TaintBit`）、识别不可绕过的人工门禁（`handoff`），并输出表单与 API 摘要。 |
| **`extract`**                     | `page.extract(opts)` / MCP `extract`                      | Schema 驱动结构化提取：按 JSON API -> Schema.org JSON-LD -> HTML 表格 -> 重复卡片组 -> 可读正文 Markdown 的优先级抽取，单次调用内建多页自动翻页与去重。                                                                |
| **`discoverApis` / `queryApi`**   | `page.discoverApis()` / MCP `network(op=discover\|query)` | 过滤遥测/埋点噪声，排序高价值 JSON/GraphQL 接口，推断 JSON Schema，支持字段投影过滤（`pick`/`where`）并脱敏敏感键。                                                                                                    |
| **`smartFill` / `actWithIntent`** | `page.smartFill()` / MCP `act` & `fill_form`              | 自动清理非破坏性遮罩（严格拒绝支付/删除/CAPTCHA），按自然意图与歧义门槛模糊匹配表单字段和交互目标，自动脱敏凭据并核验后置条件（`verify`）。                                                                            |
| **`playbook`**                    | `task.playbook()` / MCP `playbook`                        | 编译参数化多步工作流，并管理持久化无浏览器因果 API Playbook（`api_list`、`api_inspect`、`api_delete`、`api_run`），仅通过宿主机 `credentialProvider` 注入凭据。                                                        |
| **`parallel`**                    | `task.parallel(opts)` / MCP `parallel`                    | 针对合法 `http`/`https` URL 列表执行有界并发扇出（`extract`、`sense` 或 `text`），严格执行 token 预算且零标签页泄漏。                                                                                                  |
| **`diagnose`**                    | `page.diagnose()` / MCP `diagnose`                        | 检查单空间动作历史环，识别连续死循环、表单校验报错、4xx/5xx 请求异常与 CAPTCHA/MFA/OAuth/支付门禁，并给出 `recommendedNextCalls`。                                                                                     |

### 自愈因果 Playbook（`CausalPlaybookStoreV2` 与 `runDistilledOrHeal()`）

当 Agent 在 `WorkerSpaEngine` 或 `ChromeCdpEngine` 中完成一次探索后，`CausalApiTapRecorder` 会捕获因果 API 调用链，并由 `distillApiPlaybook()` 蒸馏出受 SSRF 保护的无浏览器 HTTP 重放计划：

- **零明文原子落盘（`CausalPlaybookStoreV2`）**：以 `0o700` 目录与 `0o600` 文件权限原子写入 `$EGO_LINUX_STATE_DIR/playbooks-api/`，强制校验 ID 格式（`/^[A-Za-z0-9._-]{1,96}$/`）。`assertZeroPlaintextPlaybook()` 在检测到 `cookie`/`set-cookie`、未占位符化的认证头/密钥/查询参数、JWT、`ghp_`、`sk-`、`AKIA`、明文 `Bearer` 或非法 `{{cred:...}}` 引用时立即 Fail-Closed（写入 0 字节）。
- **Schema 漂移检测与自动自愈（`runDistilledOrHeal()`）**：使用递归 `validateResponseAgainstSchema()` 校验重放响应；一旦触发 `401`、`403`、`410`、`status_mismatch`、`schema_drift` 或 `missing_extractor`，自动执行 `reRecord` 回调重新录制蒸馏并递增版本号覆写自愈（`autoHeal: false` 时严格 Fail-Closed）。缓存命中跳过浏览器启动，实现 **`>= 20x`** 加速。

---

## 历史基准与专项验证指标

> `v1.8.0` 跨竞品矩阵与本地 `Qwen3.5-4B` 闭环主基准见上方[横向竞品矩阵与实测基准](#横向竞品矩阵与实测基准)；本节保留 `v1.8.0` 内核微观基准与 `v1.1.0–v1.5.0` 专项回归基线。

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn Verified Benchmarks Infographic" width="100%" />

</div>

### 0. `v1.8.0` 核心瘦身、Tier-1 因果静默与 `layout-2d` 加速实测

| 实测项（对比 `v1.7.0` 基线） | `v1.8.0` 实测结果 | 工程边界与验证方式 |
| :--- | :--- | :--- |
| **核心代码瘦身与打包体积** | `package/cairn/src/` 共 **`123`** 个 `.ts` 文件、**`98,877`** 行代码（净减 **`-746`** 行；核心去重 `-1,029` 行）；CLI 打包体积 `2,529,402 B`（约 `2.41 MiB`） | 严格保持 **`1`** 个运行时依赖（`acorn`）、零预编译原生二进制；全量单测 + 属性测试 **`1,447/1,447`** 通过 |
| **`vueVirtualScroll` `p50`** | `43.752 -> 4.718 ms`（**`9.27x`** 加速） | 因果零空闲静默快收，消除虚拟滚动固定尾部等待 |
| **`tier1DelayedSpa` `p50`** | `82.015 -> 44.693 ms`（`quiescenceP50Ms` `77 -> 42 ms`） | Tier-1 `WorkerSpaEngine` 延迟异步水合快收 |
| **Tier-1 线程池隔离模式** | 单进程基础 RSS **`154.59 MB`**（进程池 `229.13 MB` / 3 进程）；`c8` 并发 RSS **`289.43 MB`**（较进程池 `709.50 MB` 再降 **`2.45x`**） | `isolationMode: "thread"`（`worker_threads`），冷导航 `61.33 ms`（较 Playwright **`9.32x`**），CoW `fork()` `0.96 ms` |
| **`layout2d500Nodes` `p50`** | `3.049 -> 0.752 ms`（5-warmup **`4.05x`**；预热 V8 TurboFan **`0.365 ms` / `8.35x`**） | 空间网格命中判定 + 表驱动 `parseBoxSides`，附 **16 组随机化 Oracle 属性测试**保障几何与污点等价性 |
| **原生 C99 加速边界探测** | 实证 V8 TurboFan 已在 `~5 ms` 完成内核工作 | `scripts/bench/native-accel-bench.mjs`：证明引入 N-API/C 启动器 IPC 与跨发行版 ABI 税得不偿失 |

### 1. 快照 Token 压缩与宿主延迟（确定性夹具套件）

以下数据基于确定性夹具运行于 `latest.json`（记录宿主版本 `1.1.0+host.4`，`Chrome for Testing 152.0.7977.75`）及 `scripts/bench/baseline.json` 启动/增量基线（`0.2.0+host.3`）；带 `v1.3.0` 版本标识的实时基准产物为下文的 `live-web-latest.json` 与 `playbook-heal-100-latest.json`：

| 夹具 / 指标                               |   Legacy 模式    |   Cairn `full` 模式   | Cairn `interactive` 模式 | 视口 / 说明                                            |
| :---------------------------------------- | :--------------: | :-------------------: | :----------------------: | :----------------------------------------------------- |
| **`list`（200 链接 + nav/aside/footer）** | `24,826` tokens  | `10,481`（`-57.8%`）  |   `3,909`（`-84.3%`）    | 视口交互模式：`878` tokens                             |
| **`table`（100x6 表格 + 行按钮）**        | `34,727` tokens  | `14,108`（`-59.4%`）  |   `1,581`（`-95.4%`）    | 视口交互模式：`568` tokens；纯文本表格语义压缩约 `61%` |
| **`long`（3,000 段落 + 300 控件）**       | `293,102` tokens | `165,875`（`-43.4%`） |   `4,884`（`-98.3%`）    | 裁剪冗余长文，完整保留可交互目标                       |
| **`100-req XHR` 网络列表**                |        —         |     `793` tokens      |            —             | 含 URL/请求头脱敏摘要（`page.network()`）              |
| **CLI 启动耗时（`baseline.json`）**       |        —         | 冷启动中位数 `365 ms` |   热启动中位数 `54 ms`   | 常驻宿主让后续轮次保持 60 ms 以内                      |
| **增量 `diff` 快照（`baseline.json`）**   |        —         | 中位数 `5.72-6.47 ms` |            —             | SPA（`5.72 ms`）与表单（`6.47 ms`）DOM 增量快照        |
| **`kill -9` 崩溃恢复**                    |        —         |  Chrome 约 `611 ms`   |     宿主约 `780 ms`      | 自动恢复任务空间、标签页与激活页，旧 ref 标为失效      |

### 2. Agent-OS 6 场景量化基准（`agent-bench-latest.json`）

在 6 个真实 Chrome 场景（`S1` 多页目录提取、`S2` SPA API 发现、`S3` 8 字段表单 + Cookie 弹窗、`S4` 5 URL 并发扇出、`S5` Playbook 回放、`S6` 对抗注入 + 人工门禁 + 死循环）下对比 `ego_lite_legacy`、`cairn_030` 与 `cairn_040_agent_os`：

| 对比指标                             | `ego_lite_legacy` | Cairn Agent-OS  | 提升幅度 / 倍率                                   |
| :----------------------------------- | :---------------: | :-------------: | :------------------------------------------------ |
| **6 场景总轮次**                     |      `33` 轮      |     `9` 轮      | 轮次缩减 **`3.67x`**                              |
| **总 `tokens_v1` 消耗**              | `110,045` tokens  | `10,965` tokens | Token 缩减 **`10.04x`**                           |
| **综合效率指数（`turns x tokens`）** |      `1.00x`      |  **`36.85x`**   | 轮次与上下文双维度乘积节省                        |
| **提取与填表准确率**                 |      `80.4%`      |  **`100.0%`**   | 确定性 Schema 提取与遮罩清理                      |
| **S6 对抗安全门禁命中**              |     `0/3` 项      |  **`3/3` 项**   | 精准识别提示词注入、人工门禁（`handoff`）与死循环 |
| **本地回环墙钟加速**                 |      `1.00x`      |     `1.13x`     | 见下方本地基准与真实 LLM TTFT 说明                |

> **方法论与真实 LLM TTFT 说明**：`tokens_v1` 是确定性对比估算器（`heuristic-v1`），不代表特定外部模型分词器。在 `bench:agent` 本地回环夹具中不存在公网 RTT 与远程大模型推理耗时，因此 Chrome 墙钟仅提速 `1.13x`；而在真实 LLM 工作流中，将交互轮次从 `33 -> 9`、输入上下文从 `110,045 -> 10,965` tokens 可消除大量远程 LLM TTFT 与生成等待周期。

### 3. 三级内核、100 轮剧本自愈、CoW Fork 与公网基准（`v1.3.0`）

| 测试套件与能力项                                          | `v1.3.0` 实测数据                                                                                                                                    | 适用范围与边界说明                                                                                                                                                                                                                                                                                                                                                  |
| :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`FastHttpDomEngine`（`bench:engine`）**                 | 均值 `1.17-3.62 ms`（`276-852 pages/s`）                                                                                                             | 零 Chrome 本地 SSR / JSON-LD / `__NEXT_DATA__` 夹具服务                                                                                                                                                                                                                                                                                                             |
| **`WorkerSpaEngine`（`bench:spa`）**                      | `p50=82.07 ms`（`15/15` `Quiescence` 稳定）                                                                                                          | 40 ms 延迟 `fetch()` SPA，运行于隔离 `child_process.fork` + VM                                                                                                                                                                                                                                                                                                      |
| **`Layout2D` 500 节点 AABB（`bench:spa`）**               | `p50=4.00 ms` / `p95=8.71 ms`                                                                                                                        | 纯 TS Flex/Grid 遮挡与隐藏文本污点检测（红线 `<= 10 ms`）                                                                                                                                                                                                                                                                                                           |
| **CoW `WorkerSpaPage.fork()`（`bench:corpus`）**          | `p50=1.26 ms` / `p95=3.098 ms`（早期基线 `1.508 / 2.144 ms`）                                                                                        | 20 轮采样；`HostWriteBarrier` 下 `0` 源站误发（红线 `p95 < 5 ms`）                                                                                                                                                                                                                                                                                                  |
| **`300` 并发隔离上下文（`bench:corpus`）**                | 增量 RSS `+21.43 MB`（`73.15 KB/ctx`，基准 `56.2 MB`）                                                                                               | `300/300` 并发 `FastHttp` + `WorkerSpa` 上下文，`100%` 状态隔离                                                                                                                                                                                                                                                                                                     |
| **100 轮自愈因果剧本（`bench:playbook-heal`）**           | **均摊 `32.58x`**（`429.1 ms` 对比 `13,980.0 ms`）、**热回放 `88.54x`**（`p50=1.34 ms`，`98/100` 命中）、**节省 `87.96%` tokens**（`59,196` tokens） | `R1` `149.1 ms`、`R2-50` `1.49 ms` `p50`、`R51` `401` 自愈 `125.2 ms`、`R52-100` `1.26 ms` `p50`、`schema_drift`（3 项）`132.3 ms`；`0o700`/`0o600` 零明文校验通过                                                                                                                                                                                                  |
| **`CausalApiTap` 回放（`bench:corpus` / `phase6c:e2e`）** | `67.47x`（`bench:corpus`）/ `28.87x`（`phase6c:e2e`）                                                                                                | 无浏览器 HTTP JSON 回放对比浏览器流；`CausalPlaybookStoreV2` 命中 SLA `>= 20x`                                                                                                                                                                                                                                                                                      |
| **多原型混合语料（`bench:corpus`）**                      | `100/100` 通过，`20/20` 红队污点拦截，`0` 误报                                                                                                       | 自包含本地多原型语料 + Mock BiDi WS 服务                                                                                                                                                                                                                                                                                                                            |
| **公网自适应路由基准 v2（`bench:live`）**                 | **公网实测 `25/32` 通过**（`78.1%`，`liveNetworkVerified: true`），**`0` `empty_dom`**，`0` 超时                                                     | `24` 个 Tier-0 `fast-http`、`1` 个 Tier-2 `remote-cdp`（`crates-serde` `escalated_ok`）、`7` 个 `waf_or_challenge`（绝不绕过，含精准捕获 `codeberg-explore` 与 `kernel-git`）；成功均值 `811.67 ms` / `p50 656.22 ms` / `p95 1950.61 ms`；估算节省内存 `4,320 MB`；`static-ssr 5/5`、`docs 7/7`、`spa 6/6`、`registry 4/5`、`dev-platform 2/5`、`status-page 1/4`。 |

> **32 站公网 `live-web-bench` 实测基线（`scripts/bench/artifacts/live-web-latest.json`）：** 在 `v1.3.0`（`2026-12-05T08:01:08.522Z`）联网环境以 `--require-network --timeout-ms 12000` 搭配 Tier-2 `remote-cdp` 实测通过（`liveNetworkVerified: true`）。客观结果明细：`7` 站触发 `waf_or_challenge` 并按红线跳过（`gitlab-explore`、`codeberg-explore` HTTP-200 JS/PoW 拦截页、`kernel-git` HTTP-200 机器人/Anubis-PoW 拦截页、`npm-acorn` `403`、`github-status`、`npm-status`、`python-status`）；`1` 站（`crates-serde`）完整走通 `fast-http -> worker-spa -> remote-cdp` 热升并成功（`empty_dom: 0`、`0` 超时、`0` 网络错误）。离线/无外网环境运行仍诚实报告 `liveNetworkVerified: false`（`network_unavailable` 或 `--offline-fallback`），绝不伪造公网结果。

请在本机独立重新运行基准测试，不要跨硬件或高并发 CPU 负载复用历史数据（`bench:corpus` 与 `bench:spa` 包含严格毫秒级 `p95` 预算，需在空闲宿主机上执行）。

<details>
<summary><strong>CLI 基准与端到端验证命令（在 <code>package/cairn</code> 下执行）</strong></summary>

环境准备见 [CONTRIBUTING.md](CONTRIBUTING.md)；夹具哈希、`compare.mjs` 阈值及 `live-web-bench.mjs` 参数详情见 [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md)。

```bash
npm test                    # 构建、Skill 翻译检查、类型检查、1,552+ 项 core 单测/属性/E2E（src/**、scripts/bench/**、tests/bench/**）
npm run bench:matrix        # 统一 6 竞品 × 5 引擎 × 表 3 实测矩阵（追加 -- --with-llm 跑 Qwen3.5-4B 闭环）
node scripts/bench/native-accel-bench.mjs # 原生 C99 与 V8 TurboFan 加速边界探测
npm run e2e                 # 真实 Chrome 端到端验证（自包含夹具）
npm run agent-os:e2e        # 真实 Chrome 端到端验证全部 7 项 Agent-OS 能力
npm run mcp:e2e             # MCP 管道端到端验证（18 工具）
npm run recovery:e2e        # kill Chrome 与宿主并验证恢复
npm run bench               # 夹具基准，输出 JSON + Markdown 报告
npm run bench:agent         # 6 场景 Agent-OS 效率对比基准（legacy vs 0.3.0 vs 0.4.0）
npm run bench:engine        # Tier-0 FastHttp 与有状态热切换基准
npm run engine:e2e          # Phase 6A 真实 Chrome 152 有状态热切换 E2E
npm run bench:spa           # Phase 6B 三级路由、Worker-SPA、2D 布局与 ExternalProc 基准
npm run worker-spa:e2e      # Phase 6B 8 场景 Worker-SPA + Chrome 152 + ExternalProc E2E
npm run bench:corpus        # Phase 6C 100 用例语料、<5ms CoW fork、67.47x API 回放与 300 并发基准
npm run bench:playbook-heal # 100 轮 CausalPlaybookStoreV2 自愈曲线基准（R51 401 + schema_drift）
npm run bench:live          # 真实公网多引擎混合路由与热升级基准（32 站 6 原型）
npm run firefox-bidi:e2e    # Firefox 136 BiDi 与 FastHttp 双向 HttpOnly 迁移真机 E2E
npm run external-proc:check # ExternalProc cairn-ext-v1 stdio 与 Unix Socket 自检
npm run phase6c:e2e         # Phase 6C 真 Chrome WS RemoteCDP + BiDi + Fork 写屏障 + Causal API E2E
npm run bench:check         # 快速运行并与 scripts/bench/baseline.json 对比
```

</details>

---

## 电影级控制台、6 套工作室主题与安全模型

<div align="center">

<img src="docs/assets/cairn-themes-and-security.svg" alt="Cairn 6 Studio Themes and Host Security Model" width="100%" />

</div>

### Luminous Obsidian Waystone 品牌视觉与 6 套工作室主题

Cairn 内置三维雕刻风 **Luminous Obsidian Waystone** 品牌标识（`docs/assets/cairn.svg` 及透明圆角 `cairn-{128,256,512}.png` 桌面/窗口图标，支持 X11 `_NET_WM_ICON` 与 hicolor 图标缓存刷新）、零外链毛玻璃 **Command Deck** 控制台首页（`assets/home.html`，带 `#themes` 实时微缩窗口预览）、右上角三点 **Cairn 控制菜单**（`⋮` / 快捷键 `M`）、`Cmd/Ctrl+K` 命令面板，以及毛玻璃页内 Agent 遥测浮层（`src/overlay-design.ts`）。

Chrome 标签栏、工具栏、新标签页外壳与控制台页面在 **6 套 WCAG `>= 4.5:1` 精选主题** 与 `system` 自动跟随间全链路同步：

| 主题 ID           | 展示名称                | 色调 | 视觉配色                                                     |
| :---------------- | :---------------------- | :--- | :----------------------------------------------------------- |
| `dark` _（默认）_ | **Obsidian（曜黑）**    | 深色 | 深邃曜黑 `#0B0D12` 配极光青 `#64D2FF` 与翡翠绿 `#34D399`     |
| `light`           | **Alabaster（瓷白）**   | 浅色 | 展馆瓷白 `#F2F4F8` / `#FFFFFF` 配蓝宝石 `#0284C7`            |
| `aurora`          | **Aurora（极光）**      | 深色 | 北欧极夜峡湾 `#070D16` 配生物冷青 `#2DD4BF`                  |
| `amber`           | **Noir Gold（鎏金）**   | 深色 | 浓缩深棕黑 `#100D0B` 配香槟金 `#F5B041`                      |
| `crimson`         | **Velvet Rose（绛紫）** | 深色 | 暗房梅紫黑 `#110A0E` 配玫瑰石英 `#F472B6`                    |
| `paper`           | **Sandstone（砂岩）**   | 浅色 | 建筑暖石灰岩 `#F1ECE4` 配赤陶琥珀 `#B45309`                  |
| `system`          | **System（跟随系统）**  | 自动 | 跟随系统 `prefer-dark` -> `dark` / `prefer-light` -> `light` |

```bash
cairn theme aurora                    # 通过快速通道持久化切换主题（原生壳体零重启即时生效，Chrome 模式同步 MV3 外壳）
CAIRN_THEME=amber cairn open          # 单次启动临时指定主题
CAIRN_THEME_SWITCH=0 cairn open       # 仅页面内切换而不重启浏览器外壳
```

### 宿主机侧安全模型

Agent 可能携带操作者已登录的浏览器状态运行，而页面内容完全由外部攻击者控制。因此 Cairn 在提示词之外的宿主机侧强制执行安全边界：

- **默认拒绝隔离与审计**：下载、上传、弹窗与浏览器权限默认拒绝，配合私有目录、`realpath` 真实路径校验与 JSONL 审计日志（`0600`，`strict` 模式下附带哈希链）。
- **源站、动作分级与凭据隔离**：宿主机侧执行源站与动作分级策略、二次确认钩子及 `{{cred:...}}` 凭据引用（永不暴露明文）；Cookie 与存储状态采用 AES-GCM 加密打包（`0600`）；`CausalPlaybookStoreV2` 严格阻断明文密钥落盘（`0o700`/`0o600`）。
- **SSRF 与污点防御**：`FastHttpDomEngine`、`WorkerSpaEngine`、`executeDistilledPlaybook` 与 `live-web-bench` 默认阻断内网/回环地址访问；隐藏文本中的提示词注入触发 `TaintBit` 升级并被剥离。
- **工程底线**：不做 JS 层指纹伪造，不对所有 target 启用 `Runtime.enable`，绝不绕过 CAPTCHA/反爬门禁（仅返回 `handoff`），且绝不关闭 Chrome 沙箱。

该模型用于防御“恶意页面诱导 Agent 越权”，但不能防御同一操作系统用户下的其他恶意进程。完整威胁模型与私密漏洞披露流程见 [SECURITY.md](SECURITY.md)。

---

## 功能矩阵与源码映射

| 核心能力                                                                                                                                     | 源码 / 入口位置                                                                                                                                                                                 |
| :------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux 宿主：每个状态目录独占一个 Chrome，通过 `--remote-debugging-pipe` 管理（无 TCP 调试端口）                                              | `src/linux/host.ts`, `cairn open/stop/status`                                                                                                                                                   |
| 三级自适应内核路由与 `PortableSessionBundle` 热升级（`FastHttpDomEngine` -> `WorkerSpaEngine` -> `ChromeCdpEngine`）                         | `src/engine/spi.ts`, `router.ts`, `fast-http-engine.ts`, `worker-spa-engine.ts`, `chrome-cdp-engine.ts`, `escalation.ts`                                                                        |
| 推测式 CoW `WorkerSpaPage.fork()`、`HostWriteBarrier`（`fork_inspect`/`fork_commit`/`fork_discard`）与 2D AABB 布局                          | `src/engine/worker-spa-engine.ts`, `write-barrier.ts`, `layout-2d.ts`                                                                                                                           |
| 零依赖 RFC 6455 `RemoteCdpEngine`、真机实测 `FirefoxBiDiEngine` 与进程外 `ExternalProcEngine`（`cairn-ext-v1`）                              | `src/engine/remote-cdp-engine.ts`, `firefox-bidi-engine.ts`, `external-proc-engine.ts`, `ws-lite.ts`, `docs/external-proc-protocol.md`                                                          |
| 自愈因果 API Playbook（`CausalApiTapRecorder`、`CausalPlaybookStoreV2`、`runDistilledOrHeal()`，零明文 `0o700`/`0o600`）                     | `src/engine/causal-api-tap.ts`, `causal-playbook-store.ts`                                                                                                                                      |
| 快照模式（`full`/`interactive`/`text`）、视口优先捕获、`maxTokens`、`budgetKb` 与持久化增量 diff 基线（`0o600`）                             | `page.snapshot({ mode, scope, maxTokens, budgetKb })`, `src/linux/diff-baseline-store.ts`, `src/linux/snapshot-diff.ts`（`frameId`）                                                            |
| 跨进程 iframe（OOPIF）递归快照、按 `frameId:backendNodeId` 隔离的失效 ref 自愈与纯文本表格/列表语义压缩                                      | `CAIRN_OOPIF_SNAPSHOT`, `CAIRN_SNAPSHOT_SEMANTIC`, `src/linux/snapshot-ax.ts`, `src/linux/stale-heal.ts`（`frameId:backendNodeId`）                                                             |
| 网络观察与网络优先提取：XHR/fetch 环形缓冲、URL 脱敏、响应 Body 读取                                                                         | `page.network()`, `page.responseBody()`, `page.waitForNetworkResponse()`                                                                                                                        |
| 18 工具 MCP stdio 服务器（12 增强核心 + 5 Agent-OS + `threejs_devtools` CDP 3D 工具 + `enginePreference` + `fork_*` + `api_*`）                                               | `cairn mcp`, `src/mcp/tools.ts`, `src/mcp/threejs-devtools.ts`, `src/mcp/runtime.ts`, `docs/mcp.md`                                                                                                                            |
| Agent-OS 超级工具（`sense`、`extract`、`discoverApis`/`queryApi`、`smartFill`、`actWithIntent`、`playbook`、`parallel`、`diagnose`）         | `src/agent-os/`, `npm run bench:agent`, `npm run agent-os:e2e`                                                                                                                                  |
| 崩溃恢复：`kill -9` 后恢复空间、标签页并将旧 ref 标为失效                                                                                    | `src/linux/supervisor.ts`, `instance-supervisor.ts`                                                                                                                                             |
| 隔离模式（`shared`/`ephemeral`/`profile`）、`PriorityAgedSemaphore`、Linux PSS `60s/120%` 回收、`copyProfileTemplate()` 与 `workspaceLock()` | `CAIRN_PROFILE_ISOLATION`, `src/linux/locks.ts`（`PriorityAgedSemaphore`）, `src/linux/task-spaces.ts`（`readProcessPssBytes()`, `selectReclaimableBackgroundTabs()`）, `src/linux/profiles.ts` |
| 宿主机动作策略、确认分级、`{{cred:...}}` 凭据引用与加密认证状态包                                                                            | `CAIRN_BROWSER_SECURITY`, `src/security/action-policy.ts`, `page.exportStorageState()`, `page.importStorageState()`                                                                             |
| DOM 增量动作回执（`diff: true`）、有序 `page.batch()`、`page.prewarm()` 与 20 项 `cairn doctor`                                              | `CAIRN_ACTION_DIFF=1`, `src/linux/doctor.ts`（`20` 项检查，`cairn doctor [--json] [--strict]`）                                                                                                 |
| 只读毛玻璃遥测浮层、Set-of-Marks 截图、Command Deck、控制菜单（`M`）与 6 套工作室主题                                                        | `cairn theme`, `page.overlay()`, `screenshot({ marks: true })`, `assets/home.html`, `src/overlay-design.ts`                                                                                     |
| 原生 `cairn-shell` AI Cockpit 侧栏（`Ctrl+Shift+A`、零信任回环 LLM 桥接、Obsidian/Paper、200 条环形上限、`3D Studio` 启动按钮）、离线 `cairn://3d` WebGL2 PBR 工作室（`window.__cairnThreeDevTools` v1、`idleDrawDelta === 0`、GLB/OBJ/STL）与可选系统托盘（`--tray` / `CAIRN_TRAY=1`） | `package/cairn-shell/`, `package/cairn-shell/src/studio/`, `cairn open cairn://3d`, `cairn open --tray` |
| 独立零依赖 `@cairn/3d-studio` 插件（纯 JS CSG 布尔引擎、GLB/STL/OBJ 导出、离线 WebGL2 预览、清洁室 MIT 进程隔离 Blender 桥接 `7 -> 14` 工具、`CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1`、8-IOC StealC v2 防护；严格排除在 `.deb` 之外）与 13 个 Three.js r186 技能 + `cairn-3d-toolchain` | `plugins/cairn-3d-studio`, `skills/cairn-3d-toolchain/`, `skills/threejs-*/` |
| `v1.8.0` 核心去重、Tier-1 线程池与 `layout-2d` 空间网格加速、原生 C99 边界探测 | `src/engine/cdp-shared.ts`, `dom-shared.ts`, `worker-spa-engine.ts` (`isolationMode: "thread"`), `worker-spa-runtime.ts`, `layout-2d.ts`, `scripts/bench/native-accel-bench.mjs`, `matrix-harness-bench.mjs` |
| `v1.7.0` 示教编译、定时任务、域名级迁徙、离线记忆归档与安全多格式导出 | `src/record-playbook.ts` (`cairn record`), `src/scheduler.ts` (`cairn schedule`), `src/teleport.ts` (`cairn teleport --domain`), `src/snapshot-archive.ts` (`cairn archive`), `src/artifact-export.ts` (`cairn export`) |
| 总体架构：宿主（`Unix socket 0600`）、SDK 包（`package/cairn`）与轻量 MCP 适配器（`stdio`） | `src/linux/host.ts`（`cairn stop`、无客户端 30 分钟或构建变更时退出）；`help()` 输出 SDK 文档 |

---

## 参考、兼容性与项目渊源

<details>
<summary><strong>环境变量配置（<code>CAIRN_*</code> 与 <code>EGO_*</code>）及 <code>ego-browser</code> 兼容契约</strong></summary>

`CAIRN_*` 为主环境变量前缀。在 harness 读取配置前，每个 `CAIRN_X` 会映射到兼容的 `EGO_X`；两者同设时以显式 `CAIRN_X` 为准。仅设置 `EGO_*` 仍可工作，但会在 `stderr` 打印一次弃用警告。

```bash
CAIRN_CHROME_BIN=/usr/bin/google-chrome cairn doctor
CAIRN_BROWSER_SECURITY=balanced cairn <<'JS'
const task = await taskSpace('policy-demo')
JS
CAIRN_LINUX_HEADLESS=1 cairn status
```

常用变量：`CAIRN_LINUX_HEADLESS=1`（无头模式）、`CAIRN_PROFILE_DIR`（profile Chrome 数据目录根路径）、`CAIRN_BROWSER_SECURITY=strict|balanced|open`（默认 `balanced`）、`CAIRN_CREDENTIAL_REFS=0`（禁用 `{{cred:...}}`）、`CAIRN_MCP_DISABLE=1`、`CAIRN_MCP_READONLY=1`、`CAIRN_MCP_TOOLS`、`CAIRN_THEME`。

**保留的兼容契约：**

- v2 `TaskSpace` / `Page` API 与 v1 全局 helper 函数；
- `role "name" [ref=N]` 快照行格式与 ref 语义；
- `cairn skill`（别名 `ego-browser skill`）输出的 Agent Skill 指南；
- `globalThis.ego` 与全部 16 个 helper 方法；
- `ego-browser` 命令名（可通过 `CAIRN_DEB_BUILD_COMPAT=1` 按需构建 `cairn-ego-compat` 或使用 `cairn-compat` shim）与 `EGO_*` 环境变量（`CAIRN_*` 为权威前缀，`EGO_*` 仅作兼容映射并在新配置中弃用）。

桌面入口注册为 **Cairn** 并执行 `cairn open %u`。默认 `.deb` 仅构建 `cairn`（提供 `/usr/bin/cairn`）；传入 `CAIRN_DEB_BUILD_COMPAT=1` 可额外生成 `cairn-ego-compat`（依赖 `cairn (= <version>)` 并提供 `/usr/bin/ego-browser` shim），设置 `CAIRN_DEB_COMPAT_ALIAS=1` 可退回单包软链模式。

**与上游 macOS/Windows 桌面应用的差异：**

- 无原生 Spaces UI、系统权限弹窗集成与 `ego://` 协议页；交接与接管通过 CLI 调用完成。
- Profile 为合成隔离目录（`Default` 与按 profile 独立目录），不会导入个人桌面 Chrome 登录态。
- `loc=` 定位器为尽力而为的便利能力，契约仍以 `ref` 为准，不保证字节级 `loc=` 兼容。
- 传统快照路径仍不包含同进程 iframe 内容（裁剪快照在 `EGO_SAME_PROCESS_IFRAME!=0` 时递归）；OOPIF 子树支持递归快照。
- 新能力仅通过新增方法或可选参数引入，已有调用保持语义不变。

</details>

<details>
<summary><strong><code>v3.0.0</code> 稳定性契约与已知限制</strong></summary>

**语义化兼容稳定表面**（变更仅发生在破坏性大版本）：

- 16 个核心 helper 方法；
- `role "name" [ref=N]` 快照格式与 ref 语义；
- `cairn` CLI 及其子命令。

**实验性表面**（可能在 `2.x` 次版本演进，附带变更说明）：

- profile 隔离模式（`CAIRN_PROFILE_ISOLATION` / `EGO_PROFILE_ISOLATION`）；
- MCP 工具名称与 JSON Schema；
- 语义与增量 diff 快照选项；
- 安全策略默认值与确认分级。

**已知限制：**

- 传统快照路径不包含同进程 iframe，仅默认递归 OOPIF 内容。
- 失效 ref 自愈基于 role、name 与 landmark/id 指纹匹配，仅在唯一匹配时生效；存在歧义时返回候选列表。
- 持久化 diff 基线（`diff-baselines.json`，原子 `0o600`、LRU `64`、`24h` TTL）与按 `frameId` 隔离的 iframe/OOPIF diff 及失效 ref 自愈身份已在 `v1.3.0` 交付（可通过 `CAIRN_PERSIST_DIFF_BASELINES=0` 关闭持久化；超过 `24h` TTL 或被 LRU 淘汰的槽位会回退为全量快照）。
- 跨帧及 `fullPage` 标注截图的坐标偏移为近似值。
- `clipboardReadWrite`、`idleDetection` 与传感器权限在受测 Chrome 构建上无合法 CDP 权限名，已按未强制执行记录在案。
- `PDF` 与 `fill_form` 目前仅作为 MCP 工具提供，尚未成为完整 `Page` API。
- 官方 Chrome 158 忽略 `--load-extension`，MV3 浏览器外壳主题需配合 Chrome for Testing `152`（或支持 `--load-extension` 的构建）使用。

</details>

<details>
<summary><strong>演进路线图（<code>v0.1.0 -> v3.0.0</code>）</strong></summary>

完整架构设计、验收红线与止损机制见 [docs/roadmap-linux-agent-browser.md](docs/roadmap-linux-agent-browser.md)。

| 阶段与版本                         | 状态                                             | 核心能力与里程碑                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| :--------------------------------- | :----------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1-3（`v0.1.0 - v0.3.0`）** | 已验证                                           | Linux Chrome/CDP 持久化宿主（`--remote-debugging-pipe`）、快照裁剪（`full`/`interactive`/`text`、`maxTokens`/`budgetKb`）、diff 快照与稳定 ref、OOPIF 与语义表格压缩、动作回执（`diff:true`）、`page.batch()`、`waitForNetworkResponse()`、`prewarm()`、`workspaceLock()`、网络观察、`kill -9` 崩溃恢复（约 611-780 ms）、AES-GCM 认证状态加密包与 12 工具 MCP 服务。                                                                                                                                                                                                                                                                                                                                                                           |
| **Phase 4（`v0.4.0`）**            | 已验证                                           | Agent-OS 认知超级工具（`sense`、`discoverApis`/`queryApi`、`extract`、`smartFill`、`actIntent`、`playbook`、`parallel`、`diagnose`）、17 工具 MCP、同空间读写锁并发与优先级老化，以及 `36.85x` 综合效率指数（`npm run bench:agent`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Phase 5（`v0.5.0 - v0.5.1`）**   | 已验证                                           | Luminous Obsidian Waystone 品牌标识与透明圆角 PNG 图标、6 套 WCAG `>= 4.5:1` MV3 Chrome 主题 + `system`、Cinema Command Deck `home.html`（`Cmd/Ctrl+K`、`#themes`、`#agent-os`）、右上角 Cairn 控制菜单（`M`）、修复共享上下文下 Chrome 152 原生三点菜单崩溃，以及 X11 `_NET_WM_ICON` 与 hicolor `postinst`/`postrm` 图标缓存刷新。                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Phase 6（`v0.6.0 -> v1.0.0`）**  | Phase 6A-6C 已验证                               | **Phase 6A（`0.6.0-dev` SPI）**：`CairnEngine` SPI + `ChromeCdpEngine` + Tier-0 `FastHttpDomEngine` + `PortableSessionBundle` 热升。**Phase 6B（`0.7.0-dev` Worker-SPA 与 2D 布局）**：进程隔离 `WorkerSpaEngine`（`56.2 MB` 基础 RSS）、确定性 `Quiescence`（`15/15`）、纯 TS 2D AABB 遮挡与隐藏污点引擎、`ExternalProcEngine` 及两跳热升。**Phase 6C（`v0.8.0-v1.0.0` CoW Fork、Write-Barrier、Causal API 与 BiDi/RemoteCDP）**：`WorkerSpaPage.fork()` + `HostWriteBarrier`（0 源站误发）、`CausalApiTap` 无浏览器蒸馏重放、RFC 6455 `RemoteCdpEngine` 与 `FirefoxBiDiEngine`、`100/100` 多原型语料（`20/20` 红队污点阻断）及 `300/300` 并发隔离上下文（可选 Rust N-API `taffy`/`landlock` 与可选 CEF 独立桌面外壳保留为后续原生演进方向）。 |
| **Milestone 2（`v1.1.0`）**        | 已验证（`1,265/1,265` 单测）                     | **自愈因果 Playbook（`CausalPlaybookStoreV2` + `runDistilledOrHeal()`）**：`0o700`/`0o600` 零明文落盘与 Schema 漂移校验，遇 `401/403/410`/`schema_drift` 自动重录覆写自愈，命中提速 `>= 20x`；**MCP 17 工具零破坏扩展**：暴露 `enginePreference`、`tabs` CoW `fork`/`fork_inspect`/`fork_commit`/`fork_discard` 与 `playbook` `api_*`；**Firefox 136.0 BiDi 真机实测 + ExternalProc 协议套件**：双向 `HttpOnly` Cookie 迁移与零僵尸退出（`npm run firefox-bidi:e2e`）、`cairn-ext-v1` 双传输自检与协议文档（[docs/external-proc-protocol.md](docs/external-proc-protocol.md)、`npm run external-proc:check`）；**预检去误报与 32 站 6 原型 `live-web-bench` v2**：新增 `--url-file`、`--category`、`--compare-engines` 与 `byCategory` 报表。   |
| **Milestone 3（`v1.2.0`）**        | 已验证（`plugins/cairn` `40/40` + 公网 `27/32`） | **插件 CI 与脚本对齐**：同步 `plugins/cairn/skills/ego-browser/scripts/{build-deb.sh,install-linux.sh}`（`40/40` 插件单测全绿）；**优先级 + RR 公平 + 老化信号量**：`PriorityAgedSemaphore`（`interactive`/`normal`/`bulk`、跨 `spaceKey` 轮询与 `agingWindowMs` 防饥饿）；**Linux PSS 内存配额、60s/120% 后台标签自动回收与模板复制**：`/proc/<pid>/smaps_rollup` PSS 采集（`readProcessPssBytes()` / `readProcessTreePssBytes()`）、`selectReclaimableBackgroundTabs()` 与 `copyProfileTemplate()`；**MCP 与 32 站公网基线**：`task_space` `quota`/`isolation`/`cookieBundle`/`authState` 参数归一化与 `auth_state` E2E；公网 `live-web-bench` `27/32` 通过（`0` 超时、`p50 595.68 ms`、节省 `4,815 MB`）；全栈 `1.2.0` 锁步发布。            |
| **Milestone 3+（`v1.3.0`）**       | 已验证（`32.58x` 100 轮 + 公网 `25/32`）         | **HTTP-200 机器人/PoW 与空 DOM 升级强化**：通用 HTTP-200 机器人/Anubis-PoW 拦截检测（`codeberg-explore`、`kernel-git`）与 `WorkerSpaEngine` 静默期后空 DOM 自动升 Tier-2（`crates-serde` `escalated_ok`，`0` `empty_dom`）；**持久化 Diff 与 `frameId` 隔离**：原子 `diff-baselines.json`（`0o600`、LRU `64`、`24h` TTL）与跨 iframe/OOPIF `frameId:backendNodeId` 隔离；**100 轮自愈曲线与发布 CI**：`npm run bench:playbook-heal`（`32.58x` 均摊、`88.54x` 热回放 `1.34 ms` `p50`、节省 `87.96%` tokens、`R51` `401` 自愈 `125.2 ms`、`schema_drift` `132.3 ms`）、自动化 `.deb` + `SHA256SUMS` CI、`19` 项 `cairn doctor` 与全栈 `1.3.0` 锁步发布。                                                                                          |
| **Milestone 4（`v1.4.0`）**        | 已验证（`5/5` 4B 闭环 + `16/16` WebArena）        | **预测路由缓存与升降级治理（`router.ts`、`fast-http-engine.ts`）**：同源动态路由直达最优内核且支持跨路由平滑降级。**4B 闭环交互增强与 Shadow DOM 延迟削峰（`snapshot-ax.ts`、`settle.ts`、`page-waits.ts`、`page-actions.ts`、`page-model.ts`）**：固定 `Qwen3.5-4B` 闭环通过率从 **`3/5 -> 5/5 (100%)`**（`7,296` tok，`1,490.62 ms` `browserMs`，超越 `@playwright/mcp` `4/5` / `8,388.52 ms`），`/shadow-dom-form` 端到端耗时 **`1,506.9 -> 627.345 ms`**（提速 `2.40x`），同时保持 **`16/16 (100%)`** WebArena（热回放 `p50=14.036 ms`，提速 `6.94x`）与 **`100%`（`6/6`）** 隐蔽注入拦截。 |
| **Milestone 5（`v1.5.0`）**        | 已验证（`1,366/1,366` 单测 + PQC `3/5` 混合握手） | **零信任 Agent 凭据、防外带与 Tier 0 PQC TLS 探针（`credential-store.ts`、`action-policy.ts`、`audit.ts`、`launcher.ts`、`host.ts`、`pqc-tls-probe.mjs`）**：直连 `CAIRN_*` 环境变量优先 + 进程级单次缓存 OS Keychain（Linux `secret-tool` / macOS `security -i`，热缓存中位数开销 `-0.0015 ms`、零额外 `fork`、兼容 v1 `AES-256-GCM`）；`cred://` 句柄解析与同源/`frameUrl`/`<base href>`/`formaction` 校验；线性时间多编码脱敏（原始、单/双重 URL、`k=0,1,2` 偏移 Base64/Base64URL 及 `%` 编码、Hex）；L2 污点双门控（无条件拦截越权域与同源写回含 GraphQL `mutation` 扫描）接入 `host.ts`；默认开启 WebRTC 非代理 UDP 阻断；零依赖 `npm run bench:pqc`（`X25519MLKEM768` 严格单组握手验证），运行时依赖严格保持 `1` 个（`acorn`）。 |
| **Milestone 6（`v1.6.0`）** | 已验证（`1,396/1,396` 单测 + 红队 `APPROVE`） | **弹性多 Profile 空间、零明文加密迁徙、跨端三层路由与单调 `snapshotEpoch` 防漂移（`task-spaces.ts`、`teleport.ts`、`cookies.ts`、`router.ts`、`page-ref-registry.ts`、`stale-heal.ts`、`page-model.ts`、`host.ts`、`run.ts`）**：内存/负载感知的弹性单空间标签页上限（保底 `16`、最高 `128`）与 `Profile × Space` 隔离矩阵规划（`0.0067 ms` p50）；零明文 `AES-256-GCM` `cairn teleport export/import/inspect` 及严格 `__Host-` 精确主机名/HTTPS Cookie 校验（`1.295 ms` p50）；三层跨端路由器（`browser` / `desktop-cli` / `cua-vision`）与 Layer 0 失败关闭安全闸门（`NFKC` + `\p{Cf}` 剥离、解释器/管道/输入重定向拦截，`0.1952 ms` p50）；单调递增 `snapshotEpoch` 与帧源级 ref 失效和 opaque-origin 失败关闭自愈（`0.0922 ms` p50）。运行时依赖严格保持 `1` 个（`acorn`），`plugins/cairn` 零改动 `40/40` 全绿。 |
| **Milestone 7（`v1.7.0`）** | 已验证（`1,441/1,441` 单测 + 属性测试） | **“Tabbit Leap” 自主工作流与离线记忆平面（`record-playbook.ts`、`scheduler.ts`、`teleport.ts`、`snapshot-archive.ts`、`artifact-export.ts`）**：`cairn record` 零明文示教转自愈剧本编译；`cairn schedule` 空间隔离位图 Cron、`barrier-commit` 失败关闭与 `maxSteps` 熔断；`cairn teleport --domain` PSL 保护域名切片与 `__Host-` 不可降级；`cairn archive` 去隐蔽注入 BM25+ `@id` 上下文组装；`cairn export` CSP HTML / 防公式注入 CSV / JSON / Markdown 导出。运行时依赖严格保持 `1` 个（`acorn`）。 |
| **Milestone 8（`v1.8.0`）** | 已验证（`1,447/1,447` 全量测试 + Matrix v2.1） | **“核心代码精简与 Tier-1 内核加速”（`2026-12-07`，`cdp-shared.ts`、`dom-shared.ts`、`worker-spa-engine.ts`、`worker-spa-runtime.ts`、`layout-2d.ts`、`native-accel-bench.mjs`）**：`package/cairn/src/` 精简至 `123` 个 `.ts` 文件、`98,877` 行（净减 `-746` 行；核心去重 `-1,029` 行），CLI 打包 `2,529,402 B`（约 `2.41 MiB`），零预编译原生二进制且仅保留 `1` 个运行时依赖（`acorn`）；Tier-1 因果零空闲快收使 `vueVirtualScroll` `p50` 降至 `4.718 ms`（`9.27x`）、`tier1DelayedSpa` `p50` 降至 `44.693 ms`（`quiescenceP50Ms` `77 -> 42 ms`）；新增 `isolationMode: "thread"` 线程池（单进程 `154.59 MB`，`c8` 并发 RSS `289.43 MB` 较进程池再降 `2.45x`）；`layout2d500Nodes` `p50` 降至 `0.752 ms`（`4.05x` / 预热 V8 TurboFan `0.365 ms` `8.35x`）并附 16 组随机化 Oracle 属性测试；`native-accel-bench.mjs` 实证 V8 TurboFan ~5 ms 内核性能；`ego-browser` 兼容契约保持 `2.2.1`。 |
| **Milestone 9（`v1.9.0`）** | 已验证（`1,548/1,548` cairn + `42/42` shell main + `11/11` shell UI） | **原生 `cairn-shell` 桌面壳体、Tier-2 AX 防护与 SDK 易用性（`2026-12-08`）**：Castlabs Electron `cairn-shell`（`0` 运行时依赖）、多窗口隔离与 `--process-per-site` 降内存、`.deb` 瘦身 `-21.19%` 至 `126M` 与 Ubuntu 24.04+ AppArmor 4.0；`P0-1` Tier-2 AXTree `opacity < 0.05` 隐蔽注入过滤；`P0-2` `task.finish()` 可选参、2 参 `waitForFunction(fn, opts)` 与 `doctor --json` 顶层 `shellMode`；`P0-3` SSOT 文档对齐；`P0-4` `sanitizeHttpNavigationUrl()` 修复 OAuth 换行空格 URL 粘贴问题；`P1-1` 懒加载会话恢复（仅限 `shared`/`profile`）与退出落盘加固；`P1-2` 零新增 IPC 地址栏自动补全。`cairn` 运行时依赖严格保持 `1` 个（`acorn`）；`ego-browser` 兼容契约保持 `2.2.1`。 |
| **Milestone 10（`v2.0.0`）** | 已验证（`1,552+` core + `77` shell + `16` 3D Studio + `40` plugin） | **AI Cockpit 侧栏、可选系统托盘、独立 `@cairn/3d-studio` 与热路径性能跃升**：`Ctrl+Shift+A` / 顶栏胶囊 AI Cockpit 侧栏（零信任回环 LLM 桥接、Obsidian/Paper 主题、单调请求门控、200 条环形上限）；可选系统托盘（`--tray` / `CAIRN_TRAY=1`，未启用零开销）；独立零依赖 `@cairn/3d-studio` 插件（`plugins/cairn-3d-studio`，纯 JS CSG 布尔引擎、GLB/STL/OBJ 导出、离线 WebGL2 预览、MCP 服务，严格不打入 `.deb`）；`Node v22.23.5 linux-x64` 成对热路径基准（3D Studio 修订缓存 `1,805x–69,001x` 提速 & `18,766x–49,429x` 低单次堆分配，无缓存 CSG `509.7 -> 19.4 ms` / `26.2x`，无缓存 OBJ `179.5 -> 26.8 ms` / `6.7x`，WebGL2 空闲 `60fps -> 0 draws/sec`；Shell Omnibox `499.0 -> 0.40 ms` / `1,244x` 提速与 `32.2x` 低堆分配、冷查询 `~335x`；Core `buildSnapshotResult` `55.1 -> 10.9 ms` / `5.1x`、`matchPromptInjections` `2.7x` & `47.5x` 低堆分配、`computeLayout2d` `2.3x`）；全量盲审 P0/P1/P2 修复、`ENOTEMPTY` CI 抖动消除（`20/20`）与种子化属性回归测试集。`cairn` 运行时依赖严格保持 `1` 个（`acorn`）；`ego-browser` 兼容契约保持 `2.2.1`。 |
| **Milestone 11（`v2.1.0`）** | 已实现并完成审计 | **确定性 3D 与浏览器生产力工具链（[docs/rfc-v2.1-threejs-cdp-mcp-blender-bridge.md](docs/rfc-v2.1-threejs-cdp-mcp-blender-bridge.md)）**：原生 CDP **`threejs_devtools`** MCP 工具（`17 -> 18` 工具，7 项结构化动作、`128 KB` 体积上限、`CAIRN_MCP_READONLY=1` 时写操作以 `EGO_POLICY_DENIED` 失败关闭）及 `CausalPlaybookStoreV2` 盲审加固；离线零 CDN **`cairn://3d`** WebGL2 PBR 3D 工作室标签页（`window.__cairnThreeDevTools` v1、按需渲染 `idleDrawDelta === 0`、GLB/OBJ/STL 导出、零 `preload-ui.cjs`/`UI_IPC` 特权、AI Cockpit 一键启动）；全插件宿主内置 **13 个精选 Three.js r186 技能**（WebGL + WebGPU/TSL）与 **`cairn-3d-toolchain`**；清洁室 MIT 进程隔离 **Blender 桥接**（`plugins/cairn-3d-studio` `7 -> 14` 类型化工具、`CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` 默认失败关闭开关与 8-IOC StealC v2 供应链防护 `CAIRN_BLENDER_IOC_BLOCKED`）。`cairn` 运行时依赖严格保持 `1` 个（`acorn`）；`ego-browser` 兼容契约保持 `2.2.1`。 |

</details>

<details>
<summary><strong>项目渊源、上游项目说明与 NOTICE 归属声明</strong></summary>

Cairn 最初作为 **ego-lite**（MIT，© CitroLabs）的独立 Linux 移植版起步，基于其开源 harness 与 [上游 PR #291](https://github.com/citrolabs/ego-lite/pull/291) 中的 Linux 宿主构建（曾以 `ego-lite-linux` 发布）。本项目是独立开源项目，与 CitroLabs 无关联、未获背书、亦未受赞助；“ego”、“ego lite”与“CitroLabs”均为其权利方商标，此处仅作署名归属用途（详见 [NOTICE](NOTICE)）。`globalThis.ego`、16 个 helper 方法、`role "name" [ref=N]` 快照格式与 `ego-browser` 命令别名均作为稳定契约刻意保留。

### 上游项目说明

以下说明描述本宿主所衍生的上游 macOS/Windows 浏览器，仅保留作背景参考；其特性、下载包、基准数据与外链可能与 Cairn 不同，不构成本仓库的性能或功能承诺。

上游产品是一款支持用户与 AI Agent 并行协作的浏览器：Agent 在各自隔离的 Space 中执行网页任务，用户则继续在自己的窗口中浏览。与仅作为桥接层的传统方案不同，上游设计让 Agent 与用户共存于同一浏览器中，并通过 helper API 访问用户的真实登录态与标签页。

#### 上游特性摘要

| 特性                                | 说明                                                                        |
| :---------------------------------- | :-------------------------------------------------------------------------- |
| **基于代码而非 CLI 循环：更少往返** | 能力被封装为 JavaScript 函数由 Agent 直接调用，多步任务可在单个脚本内完成。 |
| **每个 Agent 拥有专属 Space**       | 每个 Agent 在独立隔离的 Space 中运行，用户可随时接管或停止。                |
| **并行工作区**                      | 多个 Agent 可同时工作而不互相冲突或抢占用户标签页。                         |
| **页面快照**                        | 浏览器引擎生成包含深层嵌套 iframe 的结构化文本视图。                        |
| **任意 Agent 均可驱动**             | 快照、填写、点击、等待、导航与抓取均作为页内 JS 工具暴露。                  |
| **经验积累** _（上游规划中）_       | 官方 Skill 将成功操作序列蒸馏为可复用工具与工作流。                         |

#### 上游基准说明

上游报告其 macOS/Windows 应用在 Real-World Bench（31 项真实网站复杂任务，同一 Agent 与模型按任务评分标准评测）中在速度、成功率与成本上领先。以上为上游桌面应用的自测结果，Cairn 尚未复现，不应视为本仓库的宣称指标；本仓库实测数据见[横向竞品矩阵与实测基准](#横向竞品矩阵与实测基准)与[历史基准与专项验证指标](#历史基准与专项验证指标)。

#### 上游文档、社区与许可

- 文档：[lite.ego.app/document/](https://lite.ego.app/document/)
- Discord：[discord.gg/5eGZVvHbTq](https://discord.gg/5eGZVvHbTq)
- GitHub：[citrolabs](https://github.com/citrolabs)
- X/Twitter：[@ego_agent](https://x.com/ego_agent)
- 许可证：本项目以 [Apache-2.0](LICENSE) 发布（完整保留上游 CitroLabs MIT 声明于 [NOTICE](NOTICE)）；上游浏览器本体为独立免费下载程序。

</details>

---

## 贡献、支持、安全与 MIT 许可证

- **开发环境与测试矩阵**：[CONTRIBUTING.md](CONTRIBUTING.md)
- **问题咨询与缺陷反馈**：[SUPPORT.md](SUPPORT.md)
- **安全漏洞报告**：[SECURITY.md](SECURITY.md) — 请私密报告，切勿在公开 Issue 中披露
- **社区行为准则**：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **版本变更记录**：[CHANGELOG.md](CHANGELOG.md)
- **许可证与第三方声明**：[MIT](LICENSE)（保留 CitroLabs 与 tomato 版权行；Derived from `ego-lite`）· [NOTICE](NOTICE)
