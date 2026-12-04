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
- 电影级品牌视觉、控制菜单与 6 套工作室主题（0.5.1）：全新三维雕刻风 **Luminous Obsidian Waystone** 品牌 Logo（`cairn.svg` + `128/256/512` 透明圆角 PNG 窗口与桌面图标，并自动刷新 hicolor 图标缓存）、零外链毛玻璃 **Command Deck** 控制台首页（含右上角三点毛玻璃 **Cairn 控制菜单** `M`、实时缩略窗口预览的 `#themes` 主题工坊、`#agent-os` 7 工具交互台与 `Cmd/Ctrl+K` 键盘命令面板）、共享持久上下文零崩溃修复，以及 6 套 WCAG `>= 4.5:1` 精选主题（`dark` 曜黑、`light` 瓷白、`aurora` 极光、`amber` 鎏金、`crimson` 绛紫、`paper` 砂岩）+ `system` 自动跟随，Chrome 外壳与页面及页内遥测浮层全链路同步。
- Linux 原生：Linux x86_64 宿主，一个 profile 一个 Chrome，提供 `.deb`。

## 安装

要求 Node.js ≥22、Chrome/Chromium 140–170、Linux x86_64（Chrome 沙箱保持开启）。

从仓库安装（构建并安装 `~/.local/bin/cairn`）：

```bash
sh skills/ego-browser/scripts/install-linux.sh
```

或构建自包含 `.deb`（内置 Node 运行时）：

```bash
CAIRN_DEB_VERSION=0.5.1 sh skills/ego-browser/scripts/build-deb.sh
sudo dpkg -i ~/Downloads/cairn_0.5.1_amd64.deb
sudo dpkg -i ~/Downloads/cairn-ego-compat_0.5.1_amd64.deb   # 可选：保留 ego-browser 命令名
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

## 主题切换（0.5.1 6 套工作室主题）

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

## 基准与端到端验证

在 `package/cairn` 目录下执行：

```bash
npm test             # 构建、类型检查与单元/夹具测试
npm run agent-os:e2e # 真实 Chrome 端到端验证全部 7 项 Agent-OS 能力
npm run bench:agent  # 6 场景量化对比基准（legacy vs 0.3.0 vs 0.4.0）
```

## 文档

- [README.md](README.md)
- [docs/mcp.md](docs/mcp.md)
- [SECURITY.md](SECURITY.md)
- [docs/roadmap-linux-agent-browser.md](docs/roadmap-linux-agent-browser.md)

## 许可证

MIT，保留 CitroLabs 与 tomato 版权行；Derived from ego-lite。第三方声明见 [NOTICE](NOTICE)。

_本文件是中文摘要，完整细节以 README.md 为准。_
