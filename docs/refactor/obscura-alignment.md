# Cairn R0：从事件队列切入的 Obscura 对照审计

只审计，不换引擎。沿用 Cairn 的 Chrome/CDP、CLI 和 SDK 契约；后续补丁各自验收，不把假设当成收益。

## 1. 锁基线

在仓库根目录、干净工作树运行。R0 的 before 指向 staging 提交 `8df979a56355ee45024290ff0e37bfdda8cb06df`。

| 条目 | 复现命令 | 当前数字或状态 |
| --- | --- | --- |
| 版本 | `node -v; npm -v; git rev-parse HEAD` | Linux，Node v24.24.0，npm 11.21.3，上述 SHA |
| 跟踪文件 | `git ls-files \| wc -l` | 730（R0 新文档之前） |
| 代码行，含测试、空行和注释 | `git ls-files -z -- '*.js' '*.mjs' '*.ts' \| xargs -0 wc -l \| tail -1` | 289,001；其中 JS + MJS 154,138，TS 134,863。不能把前者当成 JS + TS |
| 热点 | `wc -l package/cairn/src/{linux/host,page-model,browser-runtime,element-resolver,artifact-export}.ts`（Bash） | 8,698 / 6,883 / 2,045 / 2,703 / 1,254 行。规模是审计线索，不是性能证据 |
| 常驻指令 / 项目说明 | `wc -c AGENTS.md README.md` | 10,388 / 119,885 B；不假设 README 每轮都会加载 |
| 包 / npm 锁 | `git ls-files 'package/*/package*.json' 'plugins/*/package*.json'` | 5 包、1 把锁，仅 package/cairn 有锁；根无 package.json |
| 核心测试文件 | `git ls-files 'package/cairn/src/*.test.mjs' \| wc -l` | 122 个文件，不等于用例数 |
| 本地模拟测试 | `node --test plugins/cairn-video-studio/test/edl-engine.test.mjs` | 5 通过、0 失败、0 跳过，不代表全仓绿 |
| 冷缓存离线安装 | `(cd package/cairn && npm ci --offline --ignore-scripts --no-audit --no-fund --cache "$(mktemp -d)")` | BLOCKED，退出 1：ENOTCACHED，缺 undici-types 6.21.0 压缩包 |
| 核心全套 / Chrome 基准 | `(cd package/cairn && npm test && npm run bench:check)` | BLOCKED：上一步失败，未构建 dist；不把本地历史红例当成云端复现 |
| CI | `git grep -nE 'node-version:|working-directory:|continue-on-error:' -- .github/workflows/ci.yml` | Node 22；显式验核心、插件 cairn 和 shell，两个 Studio 未各自跑测试；bench 允许失败 |

以下微基准只取**固定基线**中的纯函数，在单队列连续写入 100,000 个整数，中途不 drain。统计真实头删次数，不启动浏览器、不读取页面数据。可在 R0 后复跑。

```sh
git show 8df979a56355ee45024290ff0e37bfdda8cb06df:package/cairn/src/browser-runtime.ts |
node -e '
const s=require("fs").readFileSync(0,"utf8");
const c=+s.match(/const MAX_BUFFERED_EVENTS = (\d+)/)[1];
const cap=Function("MAX_BUFFERED_EVENTS",s.match(/function capEvents\(events\) \{[^]*?\n\}/)[0]+";return capEvents")(c);
let q=[],n=0;
q.splice=function(...a){if(a[0]===0)n++;return Array.prototype.splice.apply(this,a)};
for(let i=0;i<100000;i++){q.push(i);cap(q)}
console.log(n,q.length,q[0],q.at(-1))'
```

实测输出 `90000 10000 90000 99999`。这是机制计数，不是端到端耗时。

## 2. 许愿与架构动作

**同样输入、容量 10,000、同样输出，溢出时搬移队首的次数从 90,000 降至 ≤9,000（至少 10×，设计目标 0）。**

卡在 `browser-runtime.ts` 入队后调用 `capEvents`：缓冲区满后每条事件都触发一次头删。先锁定顺序和生命周期，再删去头删路径，改为有界环形存储。别把搬移改名成 shift、slice 或复制整段；计数包含所有等效的溢出搬移，显式 drain 输出不计。容量不变，禁止靠提前丢弃、缩小负载或降低保真度过关。

## 3. 借结构，不搬代码

参考 [Obscura 源树](https://github.com/h4ckf0r0day/obscura)，左列为其文件路径；右列是 Cairn 的改造和验法，不承诺协议全兼容。

| 借鉴点 | Cairn 现状 → 目标 | 如何证明 |
| --- | --- | --- |
| Cargo.toml：组件分层 | host 和 page-model 体量大 → 先把队列从传输层分出，保留两个 drain API | S1–S2：对同一事件流比对新旧输出 |
| AGENTS.md：按页面分离会话 | 已有 targetStates 和 sessionTargets → 明确子帧失效与重挂的边界 | S3：双页交错、旧会话迟到，另一页不丢也不串 |
| Cargo.toml / docs：渲染能力可选 | router 有 capabilities 和 fallbackOrder → 按操作显式选择支持它的引擎 | S4：截图、PDF 等能力各开关一次；不支持就明确失败或按约定回退 |
| render-repros/：固定最小复现 | 定位器在一个大文件中处理多种选择器 → 每个歧义或失效问题留最小本地夹具 | S5：固定 DOM、字体和视口，比较命中的元素身份；生成图不入库 |
| AGENTS.md：隔离测试，速度与保真分账 | bench 软失败 → 加独立无浏览器队列硬门禁；真实渲染另报 | S2：交错跑基线和候选，延迟与输出一致性分别判定 |
| deny.toml：依赖来源有边界 | 五个包共一把核心锁，CI 没逐包覆盖 → 逐包明确锁、零依赖声明和验收入口 | S6：未声明来源或少跑必测包就失败 |
| skills/obscura/SKILL.md：按需指南 | 根文件复述目录和代码，还提到 skills/ego-browser/ → 仅保留硬约束与真实入口，长流程按需加载 | S7：字节、链接、三臂盲测分别过关 |

## 4. 切片与硬验证

每片独立提交，新增 + 删除含测试和夹具，不超过 400 行。下表命令从根用 Bash 运行；带 `*` 的文件是切片要交付的新增测试，**不是 R0 已通过的命令**。核心片在准备好锁定依赖后先跑 `(cd package/cairn && npm run build)`；路径中 `C/` 表示 `package/cairn/src/`。预算是上限，删除数是预估，不为凑数删断言。

| 片 / 目标 | 仅允许路径 | 验收命令 | diff 上限 / 预计删除 LOC |
| --- | --- | --- | ---: |
| S1 固化队列参照模型，先于 S2 | C/browser-runtime.test.mjs | `node --test package/cairn/src/browser-runtime.test.mjs` | 180 / 0 |
| S2 去掉头删，插入有界队列 | C/browser-runtime.ts、C/event-ring.ts、C/event-ring.test.mjs（新增） | `node --test package/cairn/src/{event-ring,browser-runtime}.test.mjs` | 360 / 18 |
| S3 锁定页面与子帧失效语义 | C/browser-runtime.ts、C/browser-runtime.test.mjs | `node --test package/cairn/src/browser-runtime.test.mjs` | 240 / 10 |
| S4 收拢引擎能力判断 | C/engine/router.ts、C/engine/hybrid-router.test.mjs | `node --test package/cairn/src/engine/hybrid-router.test.mjs` | 280 / 20 |
| S5 合并定位器重复解析，保留最小复现 | C/element-resolver.ts、C/element-resolver.test.mjs | `node --test package/cairn/src/element-resolver.test.mjs` | 300 / 25 |
| S6 五包策略和必测项校验 | .github/workflows/ci.yml、scripts/package-contract.test.mjs* | `node --test scripts/package-contract.test.mjs` | 220 / 4 |
| S7 常驻指令瘦身 | AGENTS.md、skills/cairn-browser/SKILL.md、scripts/guide-contract.test.mjs* | `test "$(wc -c < AGENTS.md)" -le 4096 && node --test scripts/guide-contract.test.mjs` | 300 / 50 |

S1 → S2 → S3 共享队列契约；S4、S5、S6 可并行，S7 等契约稳定。逐片在提交后执行：

```sh
git diff --check HEAD^ HEAD &&
git diff --numstat HEAD^ HEAD | awk '$1=="-" {bad=1} {a+=$1;d+=$2} END{print a,d,a+d;exit (bad||a+d>400)}'
```

- **队列 property test**：固定种子生成 push、drain、clear、detach、reattach；检查长度 0、1、9,999、10,000、10,001、100,000。每步与简单数组保留最后 10,000 项的参照模型比较。浏览器 drain 先全局后目标页，页面 drain 不取走全局或其他页；二次 drain 为空。只测替代容器不够，必须再过 runtime 集成测试。
- **速度不替代行为**：同 Node、机器、输入和预热，基线与候选交错 20 对，报告入队和 drain 各自 p50/p95；任一 p95 退化超过 5% 不收。无等待测延迟；另用就绪条件固定的本地夹具验行为和画面，缺渲染环境记 BLOCKED。
- **Text Ablation**：先从源码、package.json 和 CI 列事实，删重复目录说明；路径存在、脚本名和预算交测试；发布与排障细节按需读。A 原文、B ≤4,096 B 指针版、C 同样精简但不提供可选 SOP；三臂都保留安全约束。12 个固定任务，三种顺序轮换，各用独立上下文；评分人只见匿名产物。记录全程输入 tokens、通过数、补读次数；只有 B 不低于 A 的通过数、零漏必做步骤且输入更少才替换。若 C 同样可靠且更省，删掉无增益的可选段落。

## 5. 记分卡

| 指标 | before | target | after |
| --- | ---: | ---: | --- |
| 每 100k 写入的溢出头搬移 | 90,000 | ≤9,000，优选 0 | 待 S2 |
| 最终 FIFO 后缀 | 10,000 项，90,000…99,999 | 逐项相等 | 待 S2 |
| 入队 / 排空 p95 | 未测，S1 建档 | 各 ≤1.05× 基线 | 待 S2 |
| CI 显式跑测试的包 | 3/5 | 5/5 | 待 S6 |
| AGENTS.md 字节 | 10,388 | ≤4,096，盲测不降质 | 待 S7 |
| 累计删除 LOC（含测试与文档） | R0 删除 0 | 预计 127，另记新增与净变化 | 逐片累加 numstat |

## 6. 三个高风险断点

1. **混页和顺序漂移**：替换容器若改变浏览器与页面先后、让失效会话继续入队，立即回退 S2/S3，不能用吞事件提速。
2. **错误回退或命中错误元素**：同一输入在不同引擎的结果必须由能力矩阵和夹具界定，禁止只比成功状态或帧耗时。
3. **窄测试冒充全绿**：锁缺失、零用例、软失败基准、文本删去验收步骤都不能记 PASS；分包列出执行数、失败数和未跑原因。
