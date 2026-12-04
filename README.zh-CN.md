# Cairn — 兼容 ego-browser harness 的 Linux Chrome/CDP 宿主

Cairn 是独立开源项目（MIT），用真实 Chrome + CDP 实现 `globalThis.ego` 桥。与 CitroLabs 无关联、未获背书；源自 ego-lite（MIT，© CitroLabs）。

## 为什么用 Cairn

- 真实 Chrome 持久身份：按 profile 保存的 Chrome 用户数据目录，登录态跨脚本轮次保留。
- Task space 所有权：`TaskSpace`/`Page` 带 agent/user 所有权，支持 CLI 交接与接管。
- 快照成本可控：`full`/`interactive`/`text` 模式、`maxTokens` 预算、diff 快照与语义压缩。
- 网络观察：XHR/fetch 列表、过滤、URL 脱敏、响应 Body 读取。
- MCP：内置 stdio JSON-RPC 服务器（17 个工具：12 个增强核心工具 + 5 个 Agent-OS 超级工具），Claude、Cursor、Codex 可直接接入。
- Agent-OS 超级工具（0.4.0）：提供 `sense`（单轮感知与提示词注入检测）、`extract`（API/JSON-LD/表格/卡片/正文自动分页提取）、`discoverApis`/`queryApi`（过滤噪声的 JSON API 发现与切片）、`smartFill`（自动清理遮罩并模糊填表校验）、`playbook`（参数化确定性工作流编译与回放）、`parallel`（有界并发抓取且零标签页泄漏）与 `diagnose`（死循环与 CAPTCHA/MFA 人工接管诊断）。
- 崩溃恢复：Chrome 或宿主被 `kill -9` 后恢复任务空间、标签页，并把旧 ref 标记为失效。
- 隔离与配额：shared/ephemeral/每 profile 独立 Chrome，含队列、配额与账号锁。
- 策略与凭据：宿主机侧默认拒绝的下载/上传/权限/弹窗策略，`{{cred:...}}` 凭据引用与污点升级。
- 审计：JSONL 审计日志（`0600`；strict 模式带哈希链）。
- 动作回执：`diff:true`（或 `CAIRN_ACTION_DIFF=1`）在回执上附带 DOM 增量 `{diff,diffText}`，并报告弹窗与对话框。
- 动作管线：`page.batch(steps)` 按序执行一组动作，返回 `{total,completed,results}`。
- 快照预算：`page.snapshot({budgetKb})` 以 KB 换算 token 预算（`maxTokens` 优先）。
- 网络优先提取：`page.waitForNetworkResponse(pattern)` 等待匹配的 XHR/fetch 响应，直接读取 JSON。
- 页面预热：`page.prewarm()` 在首个动作前抓取视口快照并短暂稳定，降低后续轮次成本。
- 并行读取：不同 task space 的页面读取可并发进行。
- 工作区锁：`workspaceLock()` 提供带 TTL、等待与 fencing 的跨进程命名锁（SDK-only）。
- 电影级品牌视觉、控制菜单与 6 套工作室主题（1.0.0）：全新三维雕刻风 **Luminous Obsidian Waystone** 品牌 Logo（`cairn.svg` + `128/256/512` 透明圆角 PNG 窗口与桌面图标，并自动刷新 hicolor 图标缓存）、零外链毛玻璃 **Command Deck** 控制台首页（含右上角三点毛玻璃 **Cairn 控制菜单** `M`、实时缩略窗口预览的 `#themes` 主题工坊、`#agent-os` 7 工具交互台与 `Cmd/Ctrl+K` 键盘命令面板）、共享持久上下文零崩溃修复，以及 6 套 WCAG `>= 4.5:1` 精选主题（`dark` 曜黑、`light` 瓷白、`aurora` 极光、`amber` 鎏金、`crimson` 绛紫、`paper` 砂岩）+ `system` 自动跟随，Chrome 外壳与页面及页内遥测浮层全链路同步。
- Linux 原生：Linux x86_64 宿主，一个 profile 一个 Chrome，提供 `.deb`。

## 安装

要求 Node.js ≥22、Chrome/Chromium 140–170、Linux x86_64（Chrome 沙箱保持开启）。

从仓库安装（构建并安装 `~/.local/bin/cairn`）：

```bash
sh skills/ego-browser/scripts/install-linux.sh
```

或构建自包含 `.deb`（内置 Node 运行时）：

```bash
CAIRN_DEB_VERSION=1.0.0 sh skills/ego-browser/scripts/build-deb.sh
sudo dpkg -i ~/Downloads/cairn_1.0.0_amd64.deb
sudo dpkg -i ~/Downloads/cairn-ego-compat_1.0.0_amd64.deb   # 可选：保留 ego-browser 命令名
cairn doctor
```

## 快速开始

脚本从 stdin 读取（`cairn` 与 `cairn nodejs` 等价）：

```bash
cairn nodejs <<'JS'
const task = await taskSpace('demo')
const page = await task.newPage()
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
JS
```

以 MCP 方式提供同一套能力（换行分隔的 JSON-RPC 2.0，stdout 只输出协议帧）：

```bash
cairn mcp
```

## 主题切换（1.0.0 6 套工作室主题）

支持 `system` 及 6 套与 Chrome MV3 外壳同步的高对比度主题（`dark` 曜黑、`light` 瓷白、`aurora` 极光、`amber` 鎏金、`crimson` 绛紫、`paper` 砂岩）：

```bash
cairn theme aurora                    # 持久化切换主题并同步 Chrome 外壳
CAIRN_THEME=amber cairn open          # 单次启动临时指定主题
```

## 环境变量

`CAIRN_*` 为主前缀，读取配置前会映射到兼容的 `EGO_*`；只设 `EGO_*` 仍可用，但会在 stderr 打一次弃用警告。

- `CAIRN_LINUX_HEADLESS=1`：无头模式
- `CAIRN_PROFILE_DIR`：各 profile 的 Chrome 数据目录根路径
- `CAIRN_MCP_DISABLE=1`：禁用 MCP 服务器
- `CAIRN_BROWSER_SECURITY=strict|balanced|open`：安全策略等级（默认 `balanced`）
- `CAIRN_CREDENTIAL_REFS=0`：禁用 `{{cred:...}}` 凭据引用

## 兼容性

保留 `globalThis.ego`、16 个 helper 方法、`role "name" [ref=N]` 快照格式、`ego-browser` 命令别名（经 `cairn-compat` shim）与 `EGO_*` 环境变量。

## 安全

默认 `balanced`：下载写入私有目录并拒绝可执行文件；上传走白名单；权限默认拒绝；凭据以 `{{cred:...}}` 引用、不暴露明文。完整威胁模型见 [SECURITY.md](SECURITY.md)。

## 限制

profile 模板复制与 PSS 内存配额延后，配额目前统计标签页与声明预算；官方 Chrome 158 忽略 `--load-extension`，主题外壳需 Chrome for Testing 152。

## 演进路线图（v0.1.0 -> v1.0.0）

Cairn 从 Linux Chrome/CDP 持久化宿主（`v0.1.0`）逐步演进为 Agent-OS 认知超级浏览器（`v0.4.0`）、电影级控制平台（`v0.5.0–v0.5.1`）以及可拔插双核 AI 原生引擎（`v0.6.0 -> v1.0.0`）。完整架构设计、验收红线与止损机制见 [docs/roadmap-linux-agent-browser.md](docs/roadmap-linux-agent-browser.md)。

| 阶段与版本                                      | 状态                         | 核心能力与里程碑                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1–3（`v0.1.0 – v0.3.0`）**              | 已验证                       | Linux Chrome/CDP 持久化宿主（`--remote-debugging-pipe`）、快照裁剪（`full`/`interactive`/`text`、`maxTokens`/`budgetKb`）、diff 快照与稳定 ref、OOPIF 与语义表格压缩、动作回执（`diff:true`）、`page.batch()`、`waitForNetworkResponse()`、`prewarm()`、`workspaceLock()`、网络观察、`kill -9` 崩溃恢复（约 611–780 ms）、AES-GCM 认证状态加密包与 12 工具 MCP 服务。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Phase 4（`v0.4.0`）**                         | 已验证                       | Agent-OS 认知超级工具（`sense`、`discoverApis`/`queryApi`、`extract`、`smartFill`、`actIntent`、`playbook`、`parallel`、`diagnose`）、17 工具 MCP、同空间读写锁并发与优先级老化，以及 `36.85x` 综合效率指数（`npm run bench:agent`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Phase 5（`v0.5.0 – v0.5.1`）**                | 已验证                       | Luminous Obsidian Waystone 品牌标识与透明圆角 PNG 图标、6 套 WCAG >= 4.5:1 MV3 Chrome 主题 + `system`、Cinema Command Deck `home.html`（`Cmd/Ctrl+K`、`#themes`、`#agent-os`）、右上角 Cairn 控制菜单（`M`）、修复共享上下文下 Chrome 152 原生三点菜单崩溃，以及 X11 `_NET_WM_ICON` 与 hicolor `postinst`/`postrm` 图标缓存刷新。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Phase 6（`v0.6.0 -> v1.0.0`）**               | Phase 6A–6C 已验证           | **Phase 6A（`0.6.0-dev` SPI）**：高阶 `CairnEngine` SPI + `ChromeCdpEngine`（`sessionStateHydrate`）+ Tier-0 `FastHttpDomEngine` + `PortableSessionBundle` 热升 Chrome 152（`190.5–206 ms`）。**Phase 6B（`0.7.0-dev` Worker-SPA 与 2D 布局）**：进程隔离 `WorkerSpaEngine`（`56.2 MB` RSS）、确定性 `Quiescence`（`15/15` settled）、纯 TS 2D 盒模型遮挡与隐藏污点引擎（500 节点 `p95=6.214–7.583 ms`）、进程外 `ExternalProcEngine` 及两跳热升 Chrome 152（`246 ms`）。**Phase 6C（`v0.8.0–v1.0.0` CoW Fork、Write-Barrier、Causal API 与 RemoteCDP/BiDi，已实测通过）**：ToT `WorkerSpaPage.fork()`（`p50=1.508 ms`、`p95=2.144 ms`）+ 非幂等 `HostWriteBarrier`（丢弃零误发、提交回放保 `HttpOnly`）、内核级 `CausalApiTap` 无浏览器蒸馏重放（`bench:corpus` **71.56x** / `phase6c:e2e` **44.65x**，SSRF 强制阻断）、零三方依赖 `RemoteCdpEngine`（真 `Chrome/152` WS `/json/version`）与 `FirefoxBiDiEngine`、`100/100` 多原型语料基准（`20/20` Red-Team 污点全阻断、0 误杀）、`300/300` 并发轻量隔离上下文（增量 RSS `20.52 MB` / 单上下文 `70.04 KB`、`1,232/1,232` 单测全绿；可选 Rust N-API 原生加速与 CEF 独立桌面外壳保留为后续可选演进项）。 |
| **Milestone 2（`1.1.0` 目标，特性分支已验证）** | 已验证（`1,265/1,265` 单测） | **自愈因果 Playbook（`CausalPlaybookStoreV2` + `runDistilledOrHeal`）**：`0o700`/`0o600` 零明文落盘与 Schema 漂移校验，遇 `401/403/410`/`schema_drift` 自动重录覆写自愈，命中提速 `>= 20x`；**MCP 17 工具零破坏扩展**：暴露 `enginePreference`、`tabs` CoW `fork`/`fork_inspect`/`fork_commit`/`fork_discard` 与 `playbook` `api_*`；**Firefox 136.0 BiDi 真机实测 + ExternalProc 协议套件**：双向 `HttpOnly` Cookie 迁移与零僵尸退出（`npm run firefox-bidi:e2e`）、`cairn-ext-v1` 双传输自检与协议文档（`npm run external-proc:check`）；**预检去误报与 32 站 6 原型 `live-web-bench` v2**：新增 `--url-file`、`--category`、`--compare-engines` 与 `byCategory` 报表。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## 基准与端到端验证

在 `package/cairn` 目录下执行：

```bash
npm test                 # 构建、类型检查与单元/夹具测试
npm run e2e              # 真实 Chrome 端到端验证
npm run agent-os:e2e     # 真实 Chrome 端到端验证全部 7 项 Agent-OS 能力
npm run mcp:e2e          # MCP 管道端到端验证
npm run bench:agent      # 6 场景量化对比基准（legacy vs 0.3.0 vs 0.4.0）
npm run bench:engine     # Tier-0 FastHttp 与有状态热切换基准
npm run engine:e2e       # Phase 6A 真实 Chrome 152 有状态热切换 E2E
npm run bench:spa        # Phase 6B 三级路由、Worker-SPA、2D 布局与 ExternalProc 基准
npm run worker-spa:e2e   # Phase 6B 8 场景 Worker-SPA + Chrome 152 + ExternalProc E2E
npm run bench:corpus     # Phase 6C 100 用例语料、<5ms CoW fork、71x API 重放与 300 并发基准
npm run bench:live       # 真实公网多引擎混合路由与热升级基准（32 站 6 原型）
npm run firefox-bidi:e2e  # Firefox 136 BiDi 与 FastHttp 双向 HttpOnly 迁移真机 E2E
npm run external-proc:check # ExternalProc cairn-ext-v1 stdio 与 Unix Socket 自检
npm run phase6c:e2e      # Phase 6C 真 Chrome WS RemoteCDP + BiDi + Fork 写屏障 + Causal API E2E
```

## 文档

- [README.md](README.md)
- [docs/mcp.md](docs/mcp.md)
- [SECURITY.md](SECURITY.md)
- [docs/roadmap-linux-agent-browser.md](docs/roadmap-linux-agent-browser.md)

## 许可证

MIT，保留 CitroLabs 与 tomato 版权行；Derived from ego-lite。第三方声明见 [NOTICE](NOTICE)。

_本文件是中文摘要，完整细节以 README.md 为准。_
