import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUILTIN_PLAYBOOKS,
  PlaybookStore,
  compilePlaybook,
  matchPlaybooksForUrl,
  substitutePlaybookParams,
  runPlaybook,
} from "../../dist/src/agent-os/playbooks.js";

function createPlaybookMockBridge(overrides = {}) {
  const calls = [];
  let currentUrl = overrides.url ?? "https://docs.example.com/guide";
  return {
    calls,
    async url() {
      return currentUrl;
    },
    async title() {
      return "Guide";
    },
    async evaluate(expr) {
      calls.push({ op: "evaluate", expr });
      if (overrides.evaluate) return overrides.evaluate(expr);
      return [];
    },
    async goto(u) {
      calls.push({ op: "goto", url: u });
      currentUrl = u;
    },
    async snapshot() {
      return "";
    },
    async click(target, opts) {
      calls.push({ op: "click", target, opts });
      return { ok: true };
    },
    async fill(target, value) {
      calls.push({ op: "fill", target, value });
      return { ok: true };
    },
    async press(target, key) {
      calls.push({ op: "press", target, key });
      return { ok: true };
    },
    async waitForSettle() {
      calls.push({ op: "waitForSettle" });
    },
  };
}

test("compilePlaybook extracts user params and preserves cred placeholders", () => {
  const pb = compilePlaybook({
    name: "GitHub Login & Search",
    domainPattern: "github.com",
    steps: [
      { op: "goto", url: "https://github.com/login" },
      {
        op: "smartFill",
        data: {
          username: "{{username}}",
          password: "{{cred:github.password}}",
        },
        submit: true,
      },
      {
        op: "act",
        kind: "fill",
        target: "loc=css:#search",
        value: "{{query}}",
      },
    ],
  });

  assert.equal(pb.id, "pb:github-login-search");
  assert.deepEqual(pb.params.sort(), ["query", "username"]);
  assert.equal(pb.builtin, false);
});

test("PlaybookStore persists 0o600 playbooks, merges non-deletable builtins, matches URLs, and records runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "cairn-pb-"));
  try {
    const store = new PlaybookStore(dir);
    const initial = store.list();
    assert.ok(
      BUILTIN_PLAYBOOKS.every((b) => initial.some((x) => x.id === b.id)),
    );
    assert.equal(store.delete("builtin:clean-article-reader"), false);

    const pb = compilePlaybook({
      name: "News Reader",
      domainPattern: "*.news.example.com",
      steps: [{ op: "extract", mode: "article", saveAs: "story" }],
    });
    const saved = store.save(pb);
    assert.equal(saved.version, 1);

    const mode = statSync(join(dir, "playbooks.json")).mode & 0o777;
    assert.equal(mode, 0o600);

    const fetched = store.get(pb.id);
    assert.equal(fetched?.name, "News Reader");

    const matches = store.matchUrl("https://world.news.example.com/post/1");
    assert.equal(matches[0].id, pb.id);

    store.recordRun(pb.id, true, 120);
    store.recordRun(pb.id, false, 240);
    const updated = store.get(pb.id);
    assert.equal(updated?.stats?.runs, 2);
    assert.equal(updated?.stats?.successes, 1);
    assert.equal(updated?.stats?.avgDurationMs, 180);

    assert.equal(store.delete(pb.id), true);
    assert.equal(store.get(pb.id), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("substitutePlaybookParams replaces params, preserves {{cred:...}}, and rejects missing params", () => {
  const pb = compilePlaybook({
    name: "Auth flow",
    domainPattern: "app.example.com",
    steps: [
      {
        op: "smartFill",
        data: {
          email: "{{userEmail}}",
          password: "{{cred:app.password}}",
        },
        submit: true,
      },
    ],
  });

  const substituted = substitutePlaybookParams(pb.steps, pb.params, {
    userEmail: "dev@example.com",
  });
  assert.equal(substituted[0].op, "smartFill");
  if (substituted[0].op === "smartFill") {
    assert.equal(substituted[0].data.email, "dev@example.com");
    assert.equal(substituted[0].data.password, "{{cred:app.password}}");
  }

  assert.throws(
    () => substitutePlaybookParams(pb.steps, pb.params, {}),
    /Missing required playbook parameter\(s\): userEmail/,
  );
});

test("runPlaybook executes deterministic steps, captures outputs, and returns structured failure with recoveryHint", async () => {
  const bridge = createPlaybookMockBridge({
    evaluate: (expr) => {
      if (expr.includes("querySelectorAll") && expr.includes("menuitem")) {
        return [
          {
            index: 0,
            tag: "input",
            role: "searchbox",
            type: "search",
            name: "Search",
            label: "Search",
            ariaLabel: "Search",
            placeholder: "Search docs",
            title: "",
            id: "q",
            attrName: "q",
            dataTestId: "",
            context: "Header",
            isPrimary: false,
            target: "loc=css:#q",
          },
        ];
      }
      if (expr.includes("document.body ?")) {
        return "Results for cairn";
      }
      return [];
    },
  });

  const searchPb = BUILTIN_PLAYBOOKS.find(
    (b) => b.id === "builtin:search-and-extract",
  );
  assert.ok(searchPb);

  const okRes = await runPlaybook(bridge, searchPb, {
    params: { query: "cairn" },
    extractFn: async () => ({
      ok: true,
      source: "cards",
      url: "https://docs.example.com/search?q=cairn",
      title: "Search",
      pagesProcessed: 1,
      totalItems: 2,
      dedupedCount: 2,
      items: [{ title: "Cairn 1" }, { title: "Cairn 2" }],
      truncated: false,
      estimatedTokens: 30,
    }),
  });

  assert.equal(okRes.ok, true);
  assert.equal(okRes.stepsRun, searchPb.steps.length);
  assert.equal(okRes.receipts.length, searchPb.steps.length);
  assert.ok(okRes.outputs.results);

  const failPb = compilePlaybook({
    name: "Failing assert",
    domainPattern: "*",
    steps: [
      { op: "goto", url: "https://docs.example.com/start" },
      { op: "assert", verify: { urlIncludes: "/never-reached" } },
    ],
  });
  const failRes = await runPlaybook(bridge, failPb, {});
  assert.equal(failRes.ok, false);
  assert.equal(failRes.failedStep, 1);
  assert.match(failRes.error || "", /Assertion failed/);
  assert.ok(failRes.recoveryHint && failRes.recoveryHint.length > 10);
});

test("matchPlaybooksForUrl orders more specific patterns ahead of wildcard", () => {
  const custom = compilePlaybook({
    name: "Exact host",
    domainPattern: "docs.example.com",
    steps: [{ op: "dismissObstacles" }],
  });
  const matched = matchPlaybooksForUrl(
    [...BUILTIN_PLAYBOOKS, custom],
    "https://docs.example.com/page",
  );
  assert.equal(matched[0].id, custom.id);
});
