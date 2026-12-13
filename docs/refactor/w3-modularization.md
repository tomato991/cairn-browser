# W3-3 / R1：从重复扫描切入，而不是按行数拆类

首切 **W3-4**。宽列表的 CSS 路径在两种树导出中重复枚举兄弟；查询量随页面内容增长，不依赖人为抬高页预算或堆满调度队列。
下述倍数衡量明确的操作次数，不是页面吞吐、延迟或 RSS 的提升。W3-1/2 不在本基座，不能把其预期收益计作现状。

## 锁定与复算

在隔离副本根目录运行（Bash）；以下块沿用工作目录。实跑 Node v24.24.0、TypeScript 6.0.3；
本机离线安装缺 undici-types，复用相同 lockfile 的依赖副本，未将缓存纳入提交。新环境按锁安装。

```bash
git fetch origin && git checkout -B agent/w3-3-r1-audit 205069c946e1998b1e3ff8e2d72a8b5c474998f6
git rev-parse HEAD
ops='[.]shift[[:space:]]*\([[:space:]]*\)|[.]splice[[:space:]]*\([[:space:]]*0\b'
git grep -I -n -oE "$ops" -- ':!*.test.*' ':!*.spec.*' ':!**/tests/**'
git grep -I -oE "$ops" -- ':!*.test.*' ':!*.spec.*' ':!**/tests/**' | cut -d: -f2 | sort | uniq -c
git grep -lE 'linux/host\.|page-model\.|worker-spa-(dom|engine)\.' -- '*.test.*'
cd package/cairn
npm ci --ignore-scripts && npm run build && npm run typecheck
node -v; npm ls typescript --depth=0
wc -l src/{linux/host,page-model,engine/worker-spa-dom}.ts
git ls-files 'src/*.test.mjs'
```

| src/ 文件 | 物理行 | 有体函数 / 类 | 最长函数：行数（含首尾） | 最长类：行数（含首尾） |
|---|---:|---:|---|---|
| linux/host.ts | 8698 | 568 / 2 | dispatchInner 1187 (5788–6974) | LinuxHost 7343 (753–8095) |
| page-model.ts | 6883 | 475 / 9 | #snapshotPage 222 (3107–3328) | Page 3373 (2480–5852) |
| engine/worker-spa-dom.ts | 6072 | 103 / 1 | buildGuestBootstrapSource 3592 (599–4190) | WorkerSpaDomSession 1750 (4323–6072) |
| ↳ 内嵌 guest JS，另解析、不叠加 | — | 429 / 47 | 外层函数表达式 3590 (600–4189) | Node 191 (1323–1513) |

计嵌套函数、箭头、构造器、方法和访问器，不计无体签名。跨度从首 token 到末 token，不加前导注释；嵌套跨度不可累加。

```bash
node --input-type=module <<'JS'
import ts from 'typescript'
import {readFileSync} from 'node:fs'
function tally(name, text, offset=0) {
  const f=ts.createSourceFile(name,text,ts.ScriptTarget.Latest,true)
  if(f.parseDiagnostics.length) throw Error(name)
  const buckets=[[],[]], line=i=>1+offset+f.getLineAndCharacterOfPosition(i).line
  function visit(n){
    const group=ts.isClassLike(n)?1:ts.isFunctionLike(n)&&n.body?0:-1
    if(group>=0){
      const a=line(n.getStart(f)), b=line(n.end-1)
      buckets[group].push([b-a+1,a,b,n.name?.getText(f)??ts.SyntaxKind[n.kind]])
    }
    ts.forEachChild(n,visit)
  }
  visit(f)
  console.log(name,...buckets.map(x=>[x.length,x.sort((a,b)=>b[0]-a[0])[0]]))
}
for(const p of ['linux/host','page-model','engine/worker-spa-dom']){
  const text=readFileSync('src/'+p+'.ts','utf8')
  tally(p+'.ts',text)
  if(p.startsWith('engine/')) tally('guest.js',text.split('return String.raw`')[1].split('`')[0],599)
}
JS
```

全仓已跟踪文本，排除上述测试路径，按单行字面调用点计（含模板内代码，不展开别名）。**shift 15 / splice 首参 0 共 11**：
- cairn/src 为 11 / 9。shift：clipboard 620/636/642，worker-spa-engine 376/598/715，host 2571/3907，settle 433、cdp-shared 460、write-barrier 219。
  splice：diagnose 26 是前缀淘汰；worker-spa-dom 1132/1199/1245/3757/4583、worker-spa-engine 333/737、ws-lite 409 是整批取走。
- cairn/scripts 为 2 / 0（bench/adapters/shared、bench/tokens）；cairn-shell/src 为 2 / 2（downloads-bridge、persistence；glb-codec 两次定长替换）。
- 不能把整批 drain、定长赋值和反复队首删除混算。host 的恢复队列最多取 8 项、历史上限 40；真正要查的是未被此正则命中的动态下标 splice 与选优扫描。

测试文件清单（相对 src/，省略 .test.mjs；按上述模块路径引用筛选，不把命中当作分支覆盖率；全量 123 个由 git ls-files 列出）：
- host：linux/{chrome-version-host,diff-baseline-store,host-rwlock,host,queue,shell-bridge,storage-state-rpc,target-quarantine,transport}、engine/perf-invariants、v16-integration。
- page：agent-os/integration、page-model；关联行为另跑 page-discovery、page-ledger、snapshot-result、page-ref-registry。
- worker：engine/perf-invariants 直接引入 DOM 规则；经引擎进入的有 engine/{bot-interstitial-escalation,causal-api-tap,fork-barrier,worker-spa}。

## 固定工作量微基准

在刚构建的基座执行。前两项抽取原函数，第三项包裹编译后的实际调度器；断言标签、路径及授权顺序。行号仅用于基座，不要把切片取源码写进长期测试。

```bash
node --input-type=module <<'JS'
import ts from 'typescript'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {SpaceScheduler} from './dist/src/linux/host.js'
const cut=(p,a,b)=>readFileSync('src/'+p+'.ts','utf8').split('\n').slice(a-1,b).join('\n')
const label=Function(ts.transpile(cut('page-model',2318,2326),{target:ts.ScriptTarget.ES2022})+';return labelForTarget')()
for(const n of [8,1024]){
  const rows=Array.from({length:n},(_,i)=>i)
  let reads=0, visits=0, scores=0
  const pages=Object.fromEntries(rows.map(i=>['p'+i,{get targetId(){reads++;return String(i)}}]))
  for(const i of rows) assert.equal(label({pages},String(i)),'p'+i)
  const p={id:'p',nodeType:1}
  p.children=rows.map(()=>({nodeType:1,parentElement:p}))
  p.children.filter=f=>Array.prototype.filter.call(p.children,x=>{visits++;return f(x)})
  const path=Function('nodeMeta',cut('engine/worker-spa-dom',3356,3377)+';return computeCssPathFor')({
    get:x=>({lowerTag:x===p?'ul':'li'})})
  for(const i of rows) assert.equal(path(p.children[i]),'ul#p > li:nth-of-type('+(i+1)+')')
  const q=new SpaceScheduler({now:()=>0}), priority=['interactive','normal','bulk'], log=[]
  const rank=q.effectivePriority.bind(q)
  q.effectivePriority=(...a)=>{scores++;return rank(...a)}
  await Promise.all(rows.map(i=>q.schedule('s',{kind:'write',priority:priority[i%3]},async()=>log.push(i))))
  assert.deepEqual(log,[0,...rows.slice(1).sort((a,b)=>a%3-b%3)])
  console.log({n,reads,visits,scores})
}
JS
```

| 计数器 / 工作量 | n=8 | n=1024 | 候选硬目标（n=1024） |
|---|---:|---:|---|
| visits：同父同标签无 id，逐个求路径，filter 谓词次数 | 64 | 1,048,576 | 兄弟枚举 ≤1024，另计 1024 次索引取值；扫描量降 1024 倍 |
| reads：单 ledger 顺序查询所有 targetId | 36 | 524,800 | 建索引读 ≤1024，另计 1024 次查表；字段读降 512.5 倍 |
| scores：同 lane、时钟固定、三档交错写，优先级求值 | 29 | 523,777 | ≤3072（每次至多三队首），评分量降至少 170 倍 |

候选用同输入在对应测试中对比朴素参考；计数覆盖索引构建与失效，不能仅统计被删函数的调用。另报小样本开销。
页预算默认 8（page-model.ts:configuredPageBudget），1024 是压力边界，不值得建跨请求缓存。排队以写突发为例，不推断线上拥堵率。
对真实采样另做交错 A/B：相同 Node、输入和并发，热身后用 hrtime.bigint 记 p50/p95 与波动；差异落在噪声内写“不可判定”，不得宣称端到端百倍。

## 实施 DAG 与切片白名单

先并行 W3-4 / W3-5 / W3-6；W3-7 接 W3-5，W3-8 接 W3-6（同文件串行）。各片仅允许所列 src/ 相对路径；新文件用 + 标识。
每片单提交，新增与删除合计不超过 400 行。先增加可失败的行为/计数测试，再实现；验收从 package/cairn 执行共同门禁和本片命令。触发回退条件即撤回该片及其下游，不改阈值。

### W3-4 · guest 路径索引
- 路径：engine/worker-spa-dom.ts、+engine/worker-spa-path-source.ts、engine/worker-spa.test.mjs。
- 把 computeCssPathFor 与按父节点分组的序号生成器放进静态 String.raw 源片段，在原 guest 闭包拼入，使用其 nodeMeta、_WeakMap、_Map，禁止宿主函数注入。
- serializeDomNode、serializeLayoutTree 各次根导出各持独立索引；一次遍历记录各 lowerTag 总数与每个孩子的同类序号，只在同类重复时输出 nth-of-type。脏输入单点计算不持久化。
- 验收：`node --test src/engine/{worker-spa,fork-barrier,perf-invariants}.test.mjs`。混合标签、id 截断、插删后再导出、焦点和 fork 恢复均比较完整路径；任何错位、跨导出残留或 visits 超标即退。

### W3-5 · host 调度策略叶模块
- 路径：linux/host.ts、+linux/space-policy.ts、linux/host-rwlock.test.mjs。
- 仅移 249–372 的分类集合、优先级/并发解析及相应类型；QueuePriority 仅 type import 自 locks.js。host.js 继续具名导出原有符号，保留 SpaceScheduler、RPC 分派与所有可变状态。
- 验收：`node --test src/linux/{host-rwlock,queue,host}.test.mjs`。表驱动核对未知请求默认写、显式优先级覆盖、读取并发环境覆盖及写屏障；分类、导出或授权顺序漂移即退。

### W3-6 · page 发现批处理
- 路径：page-model.ts、+page-discovery-index.ts、page-model.test.mjs。
- 只替换 #reconcilePages:2206–2221 内 tabs.find 与 labelForTarget 的批量查找。纯函数接收 before/after 与 tabs，输出有序通知参数；仅发现新目标才建临时索引，重复键取首次。单点查询保留。
- 账本写入、withSpace、通知副作用、可选 read 缺省分支均留在 TaskSpace。禁止跨 await 保存索引。
- 验收：`node --test src/{page-model,page-discovery,page-ledger}.test.mjs`。延迟 popup、重复 id、缺 opener、缺 before、用户页不误收养；通知缺失/重复/乱序、reads 超标或默认预算显著变慢即退。

### W3-7 · host 等待队列
- 路径：linux/host.ts、+linux/space-wait-queue.ts、linux/host-rwlock.test.mjs。依赖 W3-5 的 rank 定义。
- 抽离每 lane 的 enqueue/cancel/peek/take，按基础级别分 FIFO，以 waiter 身份常数时间摘链。相同基础级别且入队时间单调时，最早者 aging 分不低于后继；跨头比较原有效分，再按 seq。
- 时间回拨导致入队时间乱序时，该 lane 退回精确全扫直到清空。pump、grant、release、活动读写计数及取消错误仍由 SpaceScheduler 持有。
- 验收：`node --test src/linux/{host-rwlock,queue,host}.test.mjs`。注入回拨、跨档 aging 同分、队首/中部取消、onStart 抛错；与旧队列授权序列不等、未释放或单调场景 scores 超标即退。

### W3-8 · page 快照呈现
- 路径：page-model.ts、+page-snapshot-format.ts、page-model.test.mjs。待 W3-6 合并后重放同一组页面夹具。
- 提取 offscreenViewportHint、viewportOverflowHint、clampBudgetKbToTokens、filterActionDiffNoise、rewriteDiffRefs；原模块重导出前两个。不移动订阅、会话选择、ref 分配和 CDP 取数。
- 验收：`node --test src/{page-model,snapshot-result,page-ref-registry}.test.mjs`。逐字节比对视口提示、预算边界、log 过滤但保留 alert/status、重写的文本和结构化 refs；泄出 backendNodeId 或改变文案即退。

## 公共门禁（W3-4 起，每片提交后在 package/cairn 运行）

不接受只迁 LOC、引入反向依赖、改公共签名、靠跳测过关或把内部模块暴露为新公共入口。叶模块不得回引宿主；显式 .js ESM 路径，禁新增 require 和动态拼接依赖。
基座 npm run style:check、build、typecheck 通过。下列 smoke 实跑 342/342；加 src/linux/host.test.mjs 后 379/383，四项 listen EPERM，必须在允许 Unix socket 的隔离机重跑，未放行完整 host 测试。

```bash
set -euo pipefail
git diff --check HEAD^ HEAD
git diff --numstat HEAD^ HEAD | awk '$1=="-" || $2=="-"{bad=1} {n+=$1+$2} END{print n;exit(bad||n>400)}'
git diff --name-only HEAD^ HEAD   # 与本片白名单逐条比对，包含测试
unset CAIRN_BROWSER_REUSE_BUILD EGO_BROWSER_REUSE_BUILD
npm run style:check && npm run build && npm run typecheck
node --test src/engine/{worker-spa,perf-invariants,fork-barrier}.test.mjs src/linux/{host-rwlock,queue}.test.mjs src/{page-model,page-discovery,page-ledger,snapshot-result,page-ref-registry}.test.mjs
for b in index host worker-spa-runtime; do test -s "dist/out/$b.js"; node --check "dist/out/$b.js"; done
node --input-type=module <<'JS'
import ts from 'typescript'
import fs from 'node:fs'
import {join,dirname} from 'node:path'
import {isBuiltin} from 'node:module'
const deps=p=>ts.preProcessFile(fs.readFileSync(p,'utf8'),true,true).importedFiles.map(x=>x.fileName)
const done=new Set(),stack=new Set()
function visit(p){
  if(stack.has(p)) throw Error([...stack,p].join(' -> '))
  if(done.has(p)) return
  stack.add(p)
  for(const x of deps(p)) if(x.startsWith('.')) visit(join(dirname(p),x))
  stack.delete(p);done.add(p)
}
for(const f of fs.readdirSync('dist/src',{recursive:true})) if(f.endsWith('.js')) visit(join('dist/src',f))
for(const b of ['index','host','worker-spa-runtime']){
  for(const x of deps('dist/out/'+b+'.js')) if(!isBuiltin(x)) throw Error(b+': '+x)
}
console.log('modules',done.size)
JS
```

基座 dist/src 实测 148 个 JS 文件，静态可识别的本地运行时导入图无环；三个产物仅允许 Node 内建依赖。该检查不解析任意运行时表达式。
合并前在支持套接字的机器执行 `npm test`；禁止改 scripts/build.mjs 的 Rollup inlineDynamicImports 或 esbuild bundle 来掩盖分包。
