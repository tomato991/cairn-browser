// Self-contained worker. The runner reads this file and pipes it to
// `ego-browser nodejs`, so it must not use top-level import statements.
// Configuration arrives as JSON in EGO_BENCH_CONFIG.

const config = JSON.parse(process.env.EGO_BENCH_CONFIG || "{}");
const tokens = await import(config.tokensModule);
const mode = config.mode;

function emit(payload) {
  console.log("__EGO_BENCH__" + JSON.stringify(payload));
}

async function settle(page, fixture, timeout = 5000) {
  if (fixture.readySelector)
    await page
      .waitForSelector(fixture.readySelector, { timeout })
      .catch(() => {});
  if (fixture.settleMs) await page.waitForTimeout(fixture.settleMs);
}

async function runOps() {
  const samples = {};
  let recording = false;
  const add = (key, ms) => {
    if (recording) (samples[key] ??= []).push(ms);
  };
  const time = async (key, fn) => {
    const start = performance.now();
    const value = await fn();
    add(key, performance.now() - start);
    return value;
  };
  const fixtures = config.fixtures;
  const warmup = config.warmup ?? 3;
  const iterations = config.samples ?? 20;
  const task = await taskSpace("bench-ops");
  const page = await task.newPage();
  ego.useTaskSpace(task.spaceId);
  const shotPath = (name) => `${config.shotDir}/${name}.png`;
  const diffs = {};

  const cycle = async (index) => {
    const rotated = fixtures.map(
      (_, offset) => fixtures[(index + offset) % fixtures.length],
    );
    for (const fixture of rotated) {
      await time(`goto.${fixture.name}`, () => page.goto(fixture.url));
      await settle(page, fixture);
      await time(`snapshot.first.${fixture.name}`, () =>
        page.snapshot({ scope: "full_page" }),
      );
      await time(`snapshot.next.${fixture.name}`, () =>
        page.snapshot({ scope: "full_page" }),
      );
      if (!["cookie-banner", "sticky-header"].includes(fixture.name)) {
        await time(`click.${fixture.name}`, () => page.click("#bench-action"));
        await time(`snapshot.after_action.${fixture.name}`, () =>
          page.snapshot({ scope: "full_page" }),
        );
      }
      await time(`screenshot.${fixture.name}`, () =>
        page.screenshot({ path: shotPath(fixture.name) }),
      );
      for (const mode of ["full", "interactive", "text"]) {
        await page.goto(fixture.url);
        await settle(page, fixture);
        await time(`snapshot.mode.${mode}.${fixture.name}`, () =>
          page.snapshot({ scope: "full_page", mode }),
        );
      }
      if (["form", "spa", "table"].includes(fixture.name)) {
        await page.goto(fixture.url);
        await settle(page, fixture);
        const baseline = await ego.snapshot({
          scope: "full_page",
          diff: true,
        });
        if (fixture.name === "form") await page.fill("#f1", "Ada");
        else if (fixture.name === "spa") {
          await page.click("#bench-action");
          await page.waitForTimeout(120);
        } else {
          await page.click("#row-action-50");
          await page.waitForTimeout(50);
        }
        const started = performance.now();
        const diffed = await ego.snapshot({ scope: "full_page", diff: true });
        const ms = performance.now() - started;
        if (recording) add(`snapshot.diff.${fixture.name}`, ms);
        const fullTokens = tokens.estimateTokens(baseline.content ?? "");
        const diffTokens = tokens.estimateTokens(diffed.diffText ?? "");
        diffs[fixture.name] = {
          fullTokens,
          diffTokens,
          saved: fullTokens ? 1 - diffTokens / fullTokens : 0,
          fallback: Boolean(diffed.diff?.fullFallback),
          reason: diffed.diff?.reason ?? null,
          ms,
        };
      }
    }
  };

  for (let index = 0; index < warmup; index++) await cycle(index);
  recording = true;
  for (let index = 0; index < iterations; index++) {
    await time("rpc_noop", () => page.evaluate("1"));
    const created = await time("task_space.create", () =>
      taskSpace(`bench-create-${index}`),
    );
    await created.finish({ keep: [] }).catch(() => {});
    const fresh = await time("page.new", () => task.newPage());
    await fresh.close().catch(() => {});
    await cycle(index);
  }
  await page.close().catch(() => {});
  await task.finish({ keep: [] }).catch(() => {});
  emit({ mode: "ops", samples, diffs });
}

async function runTokens() {
  const task = await taskSpace("bench-tokens");
  const results = [];
  const errors = [];
  const modes = config.modes ?? ["legacy"];
  for (const fixture of config.fixtures) {
    const page = await task.newPage();
    try {
      for (const scope of ["full_page", "only_within_viewport"]) {
        for (const mode of modes) {
          try {
            await page.goto(fixture.url);
            await settle(page, fixture);
            const text = tokens.normalizeSnapshot(
              await page.snapshot(
                mode === "legacy" ? { scope } : { scope, mode },
              ),
            );
            results.push({
              fixture: fixture.name,
              scope,
              mode,
              text,
              stats: tokens.snapshotStats(text),
            });
          } catch (error) {
            errors.push({
              fixture: fixture.name,
              scope,
              mode,
              message: String(error?.message ?? error).slice(0, 200),
            });
          }
        }
      }
    } finally {
      await page.close().catch(() => {});
    }
  }
  await task.finish({ keep: [] }).catch(() => {});
  emit({ mode: "tokens", results, errors });
}

async function runQuality() {
  const rounds = config.qualityRounds ?? 3;
  const task = await taskSpace("bench-quality");
  const page = await task.newPage();
  ego.useTaskSpace(task.spaceId);
  const fixture = Object.fromEntries(
    config.fixtures.map((item) => [item.name, item]),
  );
  const counters = {
    settleCount: 0,
    settleTimeout: 0,
    settleWaits: [],
    blocked: 0,
    healAttempt: 0,
    healSuccess: 0,
    healAmbiguous: 0,
    healMiss: 0,
    healWrongClick: 0,
    retryCount: 0,
    policyCdpDenied: 0,
    policyEvalMs: [],
    downloadTotal: 0,
    downloadDenied: 0,
    networkEntries: 0,
    networkListTokens: 0,
    networkBodyMs: 0,
    networkBodyBytes: 0,
    networkBodyJson: 0,
  };
  for (let round = 0; round < rounds; round++) {
    const evalStarted = performance.now();
    await page.evaluate("1");
    counters.policyEvalMs.push(performance.now() - evalStarted);
    try {
      await page.cdp("Network.getCookies", {});
    } catch {
      counters.policyCdpDenied += 1;
    }
    if (fixture["spa-items"]) {
      await page.goto(fixture["spa-items"].url);
      await settle(page, fixture["spa-items"]);
      const receipt = await page.click("#add-item", { settle: true });
      counters.settleCount += 1;
      if (receipt.settle) {
        counters.settleWaits.push(receipt.settle.waitedMs);
        if (!receipt.settle.settled) counters.settleTimeout += 1;
      }
      try {
        const observed = await page.network({
          filter: { urlIncludes: "/api/items", currentDocument: true },
        });
        counters.networkEntries = observed.entries.length;
        counters.networkListTokens = tokens.estimateTokens(
          JSON.stringify(observed.entries),
        );
        const target = [...observed.entries]
          .reverse()
          .find((entry) => entry.status === 200);
        if (target) {
          const bodyStarted = performance.now();
          const body = await page.responseBody(target.id);
          counters.networkBodyMs = performance.now() - bodyStarted;
          counters.networkBodyBytes = body.bytes;
          counters.networkBodyJson = body.json ? 1 : 0;
        }
      } catch (error) {
        counters.networkError = String(error?.message ?? error).slice(0, 160);
      }
    }
    if (fixture.longpoll) {
      await page.goto(fixture.longpoll.url);
      await settle(page, fixture.longpoll);
      const receipt = await page.click("#bench-action", {
        settle: { maxMs: 2000 },
      });
      counters.settleCount += 1;
      if (receipt.settle) {
        counters.settleWaits.push(receipt.settle.waitedMs);
        if (!receipt.settle.settled) counters.settleTimeout += 1;
      }
    }
    if (fixture["cookie-banner"]) {
      await page.goto(fixture["cookie-banner"].url);
      await settle(page, fixture["cookie-banner"]);
      const layout = await page.evaluate(() => {
        const b = document
          .getElementById("covered-button")
          .getBoundingClientRect();
        return { top: b.top, vh: innerHeight };
      });
      await page.evaluate(
        (delta) => window.scrollBy(0, delta),
        layout.top - (layout.vh - 100),
      );
      try {
        await page.click("#covered-button");
      } catch (error) {
        if (error?.details?.blockedBy) counters.blocked += 1;
      }
      await page.evaluate(() => window.scrollBy(0, 250));
      await page.click("#covered-button").catch(() => {});
    }
    if (fixture["stale-removed"]) {
      await page.goto(fixture["stale-removed"].url);
      await settle(page, fixture["stale-removed"]);
      await page.snapshot({ scope: "full_page", diff: true });
      const before = await page.snapshot({ scope: "full_page" });
      const ref = (before.match(/button "Recover action" \[ref=(\d+)\]/) ||
        [])[1];
      await page.evaluate(() => {
        const slot = document.getElementById("slot");
        slot.innerHTML = "";
        const button = document.createElement("button");
        button.id = "recover-2";
        button.textContent = "Recover action";
        slot.appendChild(button);
      });
      await page.snapshot({ scope: "full_page", diff: true });
      counters.healAttempt += 1;
      try {
        const receipt = await page.click("@" + ref, { heal: true });
        if (receipt.healed) counters.healSuccess += 1;
      } catch {
        counters.healMiss += 1;
      }
    }
    if (fixture["dup-buttons"]) {
      await page.goto(fixture["dup-buttons"].url);
      await settle(page, fixture["dup-buttons"]);
      await page.snapshot({ scope: "full_page", diff: true });
      const before = await page.snapshot({ scope: "full_page" });
      const ref = (before.match(/button "Duplicate action" \[ref=(\d+)\]/) ||
        [])[1];
      await page.evaluate(() => document.getElementById("dup-1")?.remove());
      await page.snapshot({ scope: "full_page", diff: true });
      counters.healAttempt += 1;
      try {
        await page.click("@" + ref, { heal: true });
        counters.healWrongClick += 1;
      } catch (error) {
        const details = error?.details;
        if (details?.code === "stale_ref" && details.candidates?.length)
          counters.healAmbiguous += 1;
        else counters.healMiss += 1;
      }
    }
  }
  // Download interception: one safe and one executable download.
  await page.goto(fixture["dup-buttons"]?.url ?? config.fixtures[0].url);
  await page.evaluate(() => {
    const add = (id, name) => {
      const link = document.createElement("a");
      link.id = id;
      link.download = name;
      link.href = "/api/items";
      link.textContent = id;
      document.body.appendChild(link);
    };
    add("bench-dl-safe", "bench-safe.txt");
    add("bench-dl-evil", "bench-evil.sh");
  });
  await page.click("#bench-dl-safe").catch(() => {});
  await page.waitForTimeout(500);
  await page.click("#bench-dl-evil").catch(() => {});
  await page.waitForTimeout(1000);
  const stats = await ego.downloadStats().catch(() => ({}));
  counters.downloadTotal = stats.total ?? 0;
  counters.downloadDenied = stats.denied ?? 0;
  await page.close().catch(() => {});
  await task.finish({ keep: [] }).catch(() => {});
  emit({ mode: "quality", quality: counters });
}

async function runWorkflows() {
  const task = await taskSpace("bench-workflows");
  const fixtures = Object.fromEntries(
    config.fixtures.map((fixture) => [fixture.name, fixture]),
  );

  const formSteps = [
    ["name", (page) => page.fill("#f1", "Ada Lovelace")],
    ["email", (page) => page.fill("#f2", "ada@example.com")],
    ["phone", (page) => page.fill("#f3", "555-0100")],
    ["age", (page) => page.fill("#f4", "36")],
    ["date", (page) => page.fill("#f5", "2026-12-02")],
    ["password", (page) => page.fill("#f6", "bench-secret")],
    ["notes", (page) => page.fill("#f7", "line one\nline two")],
    ["plan", (page) => page.selectOption("#f8", "b")],
    ["radio", (page) => page.click("#f9")],
    ["check one", (page) => page.click("#f11")],
    ["check two", (page) => page.click("#f12")],
    ["submit", (page) => page.click("#bench-action")],
  ];
  const spaSteps = [
    ["route one", (page) => page.click("#route-one"), 120],
    ["route two", (page) => page.click("#route-two"), 120],
    ["route three", (page) => page.click("#route-three"), 120],
  ];
  const tableSteps = [["row 50", (page) => page.click("#row-action-50"), 50]];

  const run = async (name, fixture, steps) => {
    const page = await task.newPage();
    const details = [];
    try {
      await page.goto(fixture.url);
      await settle(page, fixture);
      let previous = tokens.normalizeSnapshot(
        await page.snapshot({ scope: "full_page" }),
      );
      let naive = tokens.estimateTokens(previous);
      let ideal = naive;
      for (const [label, action, wait] of steps) {
        let error;
        try {
          await action(page);
        } catch (caught) {
          error = String(caught?.message ?? caught).slice(0, 200);
        }
        if (wait) await page.waitForTimeout(wait);
        const next = tokens.normalizeSnapshot(
          await page.snapshot({ scope: "full_page" }),
        );
        const diff = tokens.lineDiffStats(previous, next);
        const nextTokens = tokens.estimateTokens(next);
        naive += nextTokens;
        ideal += diff.addedTokens;
        details.push({
          step: label,
          snapshot_tokens: nextTokens,
          added_lines: diff.addedLines,
          added_tokens: diff.addedTokens,
          error,
        });
        previous = next;
      }
      return {
        name,
        steps: details.length,
        naive_total: naive,
        ideal_total: ideal,
        diff_potential: naive ? 1 - ideal / naive : 0,
        details,
      };
    } finally {
      await page.close().catch(() => {});
    }
  };

  const workflows = {};
  workflows.form = await run("form", fixtures.form, formSteps);
  workflows.spa = await run("spa", fixtures.spa, spaSteps);
  workflows.table = await run("table", fixtures.table, tableSteps);
  await task.finish({ keep: [] }).catch(() => {});
  emit({ mode: "workflows", workflows });
}

try {
  if (mode === "ops") await runOps();
  else if (mode === "tokens") await runTokens();
  else if (mode === "workflows") await runWorkflows();
  else if (mode === "quality") await runQuality();
  else throw new Error(`unknown worker mode: ${mode}`);
} catch (error) {
  emit({ mode, error: String(error?.stack ?? error) });
  process.exitCode = 1;
}
