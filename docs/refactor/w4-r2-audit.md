# W4-4 / R2: measured Wave 3/4A audit and Wave 4B plan

Pinned `46ed976d71d232dbdb6c4fa1131b4c739bf6e14b`; Linux x86_64, AMD EPYC 9V74,
Node v24.24.0 / V8 13.6.233.17-node.66, TypeScript 6.0.3. Final run: 2026-12-13
15:06:54–15:07:08 UTC. Build, style and typecheck passed; three bundles builtins-only,
155 built modules, no static import cycles. Offline npm cache missed undici-types;
Focused tests: 284/284 (host-rwlock, queue, page-model, page-discovery, snapshot-archive, layout-2d).
the run used installed dependencies from a byte-identical lockfile.

## Interleaved wall clock

All values are **µs per workload**. A = legacy, B = pinned current; entries are p50 / p95 / IQR.
Use 20 warmup and 40 measured pairs, alternating AB/BA with `process.hrtime.bigint()`.
Noise rule: undecidable if |median paired B−A| ≤ max(IQR(A), IQR(B), IQR(B−A)).
This is a conservative descriptive cutoff, not a confidence interval. Small workloads batch
repeats; their p95 is over per-batch normalized time. Output/order equivalence is checked
outside the measured region. These are in-process workloads, not browser wall time.

| Workload | A p50/p95/IQR | B p50/p95/IQR | Paired Δ / noise | Result |
|---|---:|---:|---:|---|
| W3-4: 1,024 same-tag paths | 22340.301/26226.816/1638.565 | 382.394/508.453/65.739 | -21957.907 / 2239.815 | faster |
| W3-6: 1,024 targets, all new | 167299.549/200021.733/14357.355 | 580.591/1350.375/161.923 | -167833.128 / 16048.436 | faster |
| W3-6: 8 targets, none new | 0.327/0.833/0.179 | 0.237/0.495/0.055 | -0.079 / 0.179 | undecidable |
| W3-6: 8 targets, 1 popup | 0.879/2.346/0.049 | 0.842/0.913/0.033 | -0.051 / 0.082 | undecidable |
| W3-7: 1,024 interleaved writes | 1547.320/1797.205/60.291 | 403.806/773.319/30.426 | -1141.451 / 69.223 | faster |
| W3-7: 8 interleaved writes | 3.203/5.073/0.381 | 3.902/5.822/0.310 | 0.699 / 0.415 | slower |
| W4-3: 2,048 entries, 512 middle cancels | 589.492/618.632/24.397 | 148.833/166.935/11.353 | -439.005 / 28.833 | faster |

Large-input p50: CSS **58.4×**, discovery **288×**, wait queue **3.83×**, FIFO **3.96×**
on this fixture. Both default-budget discovery cases are undecidable; the eight-write
queue was **+0.699 µs/batch** on this run. Disclose that CPU overhead; it isn't a measured
browser latency regression. Initial unbatched FIFO pilot was undecidable (legacy IQR 2,314.599 µs);
the final run amortizes timer/JIT noise with 16 FIFO bursts per sample.

In a non-shallow clone, checkout the pinned commit, then run from `package/cairn`.
CSS compares the actual old/new path functions with a guest-like children getter (no VM/DOM
serialization), building the new per-export index in the timed section. Discovery times
only reconciliation notices; scheduler times real write grants at a fixed clock. The
FIFO A arm reproduces the legacy push/findIndex/splice/shift mechanics, not worker IPC.

```bash
test "$(git rev-parse HEAD)" = 46ed976d71d232dbdb6c4fa1131b4c739bf6e14b
unset CAIRN_BROWSER_REUSE_BUILD EGO_BROWSER_REUSE_BUILD
npm ci --ignore-scripts
npm run build
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import ts from 'typescript'
import {GUEST_CSS_PATH_SOURCE} from './dist/src/engine/worker-spa-path-source.js'
import {discoveredPageNotices} from './dist/src/page-discovery-index.js'
import {SpaceScheduler} from './dist/src/linux/host.js'
import * as policy from './dist/src/linux/space-policy.js'
import {FifoQueue} from './dist/src/engine/worker-spa-engine.js'
const cut=(rev,file,i,j)=>execFileSync('git',['show',rev+':package/cairn/src/'+file+'.ts'],
  {encoding:'utf8'}).split('\n').slice(i-1,j).join('\n')
const compile=s=>ts.transpile(s,{target:ts.ScriptTarget.ES2024})
const rows=n=>Array.from({length:n},(_,i)=>i), clock=process.hrtime.bigint
const q=(a,p)=>a.toSorted((x,y)=>x-y)[Math.ceil(a.length*p)-1]
const iqr=a=>q(a,.75)-q(a,.25), fmt=a=>[q(a,.50),q(a,.95),iqr(a)].map(v=>v.toFixed(3)).join('/')
async function bench(name,A,B,reps=1,asyncWork=false){
  const expected=await A(), arms=[A,B], times=[[],[]]
  assert.deepEqual(await B(),expected)
  for(let i=-20;i<40;i++) for(const j of i%2?[1,0]:[0,1]){
    const fn=arms[j]; let last, count=0; const t=clock()
    for(let k=0;k<reps;k++){last=asyncWork?await fn():fn(); count+=last.length}
    const us=Number(clock()-t)/1000/reps
    assert.equal(count,reps*expected.length); assert.deepEqual(last,expected)
    if(i>=0) times[j].push(us)
  }
  const [a,b]=times,d=a.map((v,i)=>b[i]-v),m=q(d,.5)
  const noise=Math.max(iqr(a),iqr(b),iqr(d))
  console.log(name,fmt(a),fmt(b),m.toFixed(3),noise.toFixed(3),
    Math.abs(m)<=noise?'undecidable':m<0?'faster':'slower')
}
const p={nodeType:1,id:'p',get children(){return this.childNodes.filter(c=>c.nodeType===1)}}
p.childNodes=rows(1024).map(()=>({nodeType:1,parentElement:p}))
const meta=new WeakMap([p,...p.childNodes].map(x=>[x,{lowerTag:x===p?'ul':'li'}]))
const css=s=>Function('nodeMeta','_Map','_WeakMap',s+'\nreturn computeCssPathFor')(meta,Map,WeakMap)
const oldPath=css(cut('502392d','engine/worker-spa-dom',3356,3377)), path=css(GUEST_CSS_PATH_SOURCE)
await bench('css1024',()=>p.childNodes.map(x=>oldPath(x)),()=>{
  const idx=new WeakMap(); return p.childNodes.map(x=>path(x,idx))
})
const oldPage=(i,j)=>cut('f58a3fd','page-model',i,j)
const notices=Function('before','ledger','tabs',compile(oldPage(2318,2326))+
  'const out=[],recordDiscoveredPage=(_,page,openerLabel,url)=>out.push({page,openerLabel,url});'+
  oldPage(2205,2221)+';return out').bind({id:1})
for(const [n,k] of [[1024,1024],[8,0],[8,1]]){
  const entries=rows(n).map(i=>['p'+i,{targetId:'t'+i,openedBy:'agent'}])
  const tabs=rows(n).map(i=>({targetId:'t'+i,openerId:'t'+Math.max(0,i-1),url:'https://test.invalid/'+i}))
  const before={pages:Object.fromEntries(entries.slice(0,n-k))}, after={pages:Object.fromEntries(entries)}
  await bench('tabs'+n+'_'+k,()=>notices(before,after,tabs),()=>discoveredPageNotices(before,after,tabs),n===8?512:1)
}
const oldClass=cut('4b59425','linux/host',304,450).replace('export class','class')
const Old=Function(...Object.keys(policy),compile(oldClass)+';return SpaceScheduler')(...Object.values(policy))
for(const n of [1024,8]){
  const jobs=rows(n).map(i=>({kind:'write',priority:['interactive','normal','bulk'][i%3]}))
  const run=C=>async()=>{
    const s=new C({now:()=>0,readConcurrency:6}), order=[]
    await Promise.all(jobs.map((job,i)=>s.schedule('s',job,async()=>order.push(i))))
    return order
  }
  await bench('writes'+n,run(Old),run(SpaceScheduler),n===8?256:1,true)
}
const all=rows(2048).map(i=>({timer:{i}})), cancel=all.slice(768,1280)
await bench('fifo2048',()=>{
  const q=[], out=[]; for(const v of all) q.push(v)
  for(const v of cancel) q.splice(q.findIndex(w=>w.timer===v.timer),1)
  while(q.length) out.push(q.shift()); return out
},()=>{
  const q=new FifoQueue(), out=[]; for(const v of all) q.enqueue(v)
  for(const v of cancel) q.delete(v)
  while(q.size) out.push(q.dequeue()); return out
},16)
JS
```

## Measured hotspots and ownership

Physical lines: `wc -l`. AST spans include both ends, use the first token and exclude
bodyless signatures. Nested function spans are not additive. Run from `package/cairn`:

```bash
node --input-type=module <<'JS'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
for (const p of [
  'src/linux/host', 'src/snapshot-archive', 'src/engine/layout-2d',
  '../cairn-shell/src/main/shell-app', '../cairn-shell/src/main/window-manager',
  '../cairn-shell/src/main/auth-handoff', 'src/linux/launcher',
]) {
  const s = readFileSync(p + '.ts', 'utf8'), f = ts.createSourceFile(p + '.ts', s, ts.ScriptTarget.Latest, true)
  const out = [[], []], line = i => f.getLineAndCharacterOfPosition(i).line + 1
  function walk(n) {
    const k = ts.isClassLike(n) ? 1 : ts.isFunctionLike(n) && n.body ? 0 : -1
    if (k >= 0) { const a = line(n.getStart(f)), b = line(n.end - 1)
      out[k].push([b-a+1, a, b, n.name?.getText(f) ?? ts.SyntaxKind[n.kind]]) }
    ts.forEachChild(n, walk)
  }
  walk(f); console.log(p, s.split('\n').length - Number(s.endsWith('\n')),
    ...out.map(x => x.sort((a,b) => b[0]-a[0])[0] ?? null))
}
JS
```

- **host.ts, 8,321:** LinuxHost 7,077 lines (642–7718); dispatchInner 921 (5677–6597),
  47 cases. Cookie bundle trio 61 lines; account/workspace locks 56 (keep TTL/default distinctions).
  createTaskSpace is 203 lines before scaffolding: extraction alone exceeds the 400-line diff cap.
  Remaining shifts: restore selection (2460, at most 8) and history (3796, retained 40).
  Reverse-order nested OOPIF attachment can rescan the pending list quadratically (3155–3172);
  remapDiffBaselines (2730–2734) scans baselines once per mapped tab. Neither is timed here.
- **snapshot-archive.ts, 2,305:** SnapshotArchiveStore 657 (1092–1748); parseArchiveArgs 317
  (1753–2069), runArchiveCli 160 (2146–2305), assembleContext 177. BM25 scoring isn't a document
  cross-product: after hydration, linear scan plus postings and hit sort (O(N + Σdf + H log H)).
  Context loads again on the query path and re-joins/re-tokenizes growing prefixes (1653–1707):
  quadratic in equal-size blocks, bounded to 200 selections. Don't change sanitizer or traversal
  order in a CLI extraction. No shift or front splice.
- **engine/layout-2d.ts, 3,723:** longest layoutNode 297 (2098–2394); grid/tree 211 each, flex 202.
  hitTestPoint (3670) reverse-scans O(N); uncached results re-sort O(N log N) each call.
  Occlusion uses a ≤48×48 grid on larger cases; dense footprints or wide item fallback still
  approach O(targets × masks). Explicit-column/auto-row placement (2828) restarts at cursorRow:
  N same-column unit cells can take N(N+1)/2 fit probes. Flex has separate linear sibling passes;
  nested layout cost depends on tree shape. No shift or front splice.
- **Shell, pinned source:** shell-app 565 / bootstrap 357 (169–525);
  window-manager 553 / createWindow 104 (207–310) / WindowManager 486 (68–553);
  auth-handoff 670 / launchTrustedChromeSpace 62 (579–640);
  core linux/launcher 2,072 / launchChrome 216 (1591–1806). All four: no head shift/front splice.
  State broadcast rebuilds tab/space summaries per window (W×T traversal); cached-bin discovery
  uses includes inside its cold scan. No Dock activate handler; standalone keep-alive uses
  X11/Wayland gating. Frameless Window with custom topbar, no hiddenInset. External opener is
  xdg-open; auth discovery leans Linux before override/PATH. Shell lookup omits
  /Applications/Cairn.app; verify the real executable from bundle metadata before adding it.
  Chrome darwin flag fixes don't establish native-shell launch parity.

## W4B execution DAG

All four slices depend on this audit and carry exclusive write sets. W4-5 ∥ W4-6 ∥ W4-7 ∥ W4-8;
land independently, rebase and replay the common checks on the published integration tip before
W5. Each is a single commit, **additions + deletions ≤400**, path allowlist includes tests.
Paths in the first three slices are relative to package/cairn/src.

1. **W4-5 · Cookie-bundle RPC leaf.** Only `linux/host.ts`, new `linux/cookie-bundle-rpc.ts`,
   `linux/storage-state-rpc.test.mjs`. Extract import/export/delete with typed narrow context;
   lock RPCs/createTaskSpace/sessionState unchanged. Replay storage-state-rpc, host-rwlock and
   socket-capable host fixtures; include strict-policy and ownership denials, malformed input,
   ephemeral/default scoping, redaction and audit payload parity. Revert on any byte/error,
   side-effect ordering or credential-exposure diff.
2. **W4-6 · Archive CLI input leaf.** Only `snapshot-archive.ts`, new
   `snapshot-archive-cli-input.ts`, `snapshot-archive.test.mjs`. Move readAllStream and
   readMarkdownSource plus narrow options, passing the existing byte cap; leave parser,
   output/exit codes, sanitization, storage and BM25 unchanged. Test stdin/file, multibyte exact
   cap and cap+1, missing/nonregular input, JSON/help/stderr byte parity from the CLI.
   Revert any code/string/validation drift. Later extract runArchiveCli with dependencies
   supplied explicitly; moving the 317-line parser verbatim cannot fit this cap.
3. **W4-7 · Grid explicit-column probe bound.** Only `engine/layout-2d.ts`,
   `engine/layout-2d.test.mjs`. Use an incremental first-free row hint for explicit-column,
   auto-row unit spans; invalidate/bypass when a layout mode or spans can defeat the invariant.
   Compare full boxes, paint and hit order against a frozen slow oracle on mixed spans, overlaps
   and gaps. Fixture: 8/1,024 same-column units; require ≤2N occupancy probes in the eligible
   path (observed baseline 36/524,800; 2,048 units took 2,098,176), byte-equivalent layout and no small-case p95 slowdown
   >5% outside paired noise. Revert on any wrong cell, cache leak or count/latency regression.
4. **W4-8 · macOS Dock reopen, not full shell redesign.** Only
   `package/cairn-shell/src/main/{shell-app.ts,tray.ts,tray.test.mjs}`. Wire one darwin activate
   path to existing showOrReopenWindow. Honor standalone opt-in keep-alive, no control socket,
   even with no DISPLAY/Wayland; guard quit/signals; preserve Linux/default policy.
   Run `npm --prefix package/cairn-shell test` from root with fake darwin and Linux fixtures.
   On native macOS opt in, close→Dock click opens one window, second focuses it; Cmd-Q exits;
   socket/default mode doesn't linger. Revert duplicate windows, lost session, hanging quit or
   Linux drift. Defer opener, bundle discovery, titlebar and native-shell flags to W5.

Use the [W3 common gates](w3-modularization.md):
style/build/typecheck, slice+integration tests, all three nonempty node-checkable builtins-only
bundles, resolved acyclic dist/src imports, diff whitespace/allowlist and ≤400 total changed lines.
New internal leaves do not back-import hosts or become public entries. No accepting skipped socket
or Darwin cases as a pass; rerun those on appropriate machines. Preserve the baseline 155-module
DAG invariant, allowing only the expected new nodes per slice.
