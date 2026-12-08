import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  MAX_STATE_BYTES,
  SpaceStore,
  STATE_VERSION,
  validateState,
} from "../../dist/src/linux/space-store.js";
import { homeUrl } from "../../dist/src/linux/assets.js";

function state(overrides = {}) {
  return {
    version: STATE_VERSION,
    hostInstanceId: "host-1",
    generation: 2,
    tier: "balanced",
    nextId: 1790000000000001,
    savedAt: Date.now(),
    counters: { restarts: 1 },
    spaces: [
      {
        id: 1790000000000001,
        name: "demo",
        ownership: "agent",
        createdBy: "agent",
        profileId: "Default",
        profileName: "Isolated Linux sessions",
        createdAt: Date.now(),
        epoch: 1,
        activeOrdinal: 2,
        tabs: [
          { ordinal: 1, targetId: "old-1", url: "about:blank", title: "" },
          {
            ordinal: 2,
            targetId: "old-2",
            url: "https://example.test/x",
            title: "x",
          },
        ],
      },
    ],
    ...overrides,
  };
}

async function temp() {
  return mkdtemp(join(tmpdir(), "space-store-"));
}

test("state writes atomically with private permissions and round-trips", async () => {
  const dir = await temp();
  try {
    const store = new SpaceStore(dir);
    store.schedule(state());
    await store.flush();
    const info = await stat(join(dir, "spaces.json"));
    assert.equal(info.mode & 0o777, 0o600);
    const loaded = await store.load();
    assert.equal(loaded.generation, 2);
    assert.equal(loaded.spaces[0].tabs[1].url, "https://example.test/x");
    const files = await readFile(join(dir, "spaces.json"), "utf8");
    assert.match(files, /"version":1/);
    assert.equal(
      (await readFile(join(dir, "spaces.json"), "utf8")).includes("cookie"),
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state validation rejects TTL, version and unsafe URLs", async () => {
  const dir = await temp();
  try {
    const store = new SpaceStore(dir);
    await writeFile(
      join(dir, "spaces.json"),
      JSON.stringify(state({ savedAt: Date.now() - 48 * 60 * 60 * 1000 })),
      { mode: 0o600 },
    );
    assert.equal(await store.load({ ttlMs: 24 * 60 * 60 * 1000 }), undefined);
    assert.ok(
      await stat(join(dir, "spaces.json.quarantine")).catch(() => false),
    );

    await writeFile(
      join(dir, "spaces.json"),
      JSON.stringify(state({ version: 99 })),
      { mode: 0o600 },
    );
    assert.equal(await store.load(), undefined);
    assert.ok(
      await stat(join(dir, "spaces.json.quarantine")).catch(() => false),
    );

    const saved = state();
    saved.spaces[0].tabs[0].url = "file:///etc/passwd";
    await writeFile(join(dir, "spaces.json"), JSON.stringify(saved), {
      mode: 0o600,
    });
    const loaded = await store.load();
    assert.equal(loaded.spaces[0].tabs[0].url, "about:blank");

    const home = homeUrl();
    assert.ok(home);
    const themed = state();
    themed.spaces[0].tabs[0].url = `${home}?theme=dark&chrome=1#tasks`;
    await writeFile(join(dir, "spaces.json"), JSON.stringify(themed), {
      mode: 0o600,
    });
    const restored = await store.load();
    const url = new URL(restored.spaces[0].tabs[0].url);
    assert.equal(url.pathname, new URL(home).pathname);
    assert.equal(url.searchParams.get("theme"), "dark");
    assert.equal(url.searchParams.get("chrome"), "1");
    assert.equal(url.hash, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a symlinked state file is quarantined, not followed", async () => {
  const dir = await temp();
  const outside = await temp();
  try {
    await writeFile(join(outside, "state.json"), JSON.stringify(state()), {
      mode: 0o600,
    });
    await symlink(join(outside, "state.json"), join(dir, "spaces.json"));
    const store = new SpaceStore(dir);
    assert.equal(await store.load(), undefined);
    assert.ok(
      await stat(join(dir, "spaces.json.quarantine")).catch(() => false),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("validateState enforces limits", () => {
  assert.equal(validateState(state()).spaces.length, 1);
  assert.throws(() => validateState(state({ version: 1, spaces: "x" })));
  const tooMany = state();
  tooMany.spaces = Array.from({ length: 9 }, (_, index) => ({
    ...tooMany.spaces[0],
    id: index + 1,
  }));
  assert.throws(() => validateState(tooMany), /spaces/);
});

test("oversized state files are quarantined", async () => {
  const dir = await temp();
  try {
    await writeFile(join(dir, "spaces.json"), "x".repeat(MAX_STATE_BYTES + 1), {
      mode: 0o600,
    });
    assert.equal(await new SpaceStore(dir).load(), undefined);
    assert.ok(
      await stat(join(dir, "spaces.json.quarantine")).catch(() => false),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent SpaceStore instances flush in the same tick without EEXIST or leftover tmp files", async () => {
  const dir = await temp();
  try {
    const storeA = new SpaceStore(dir);
    const storeB = new SpaceStore(dir);
    storeA.schedule(state({ generation: 10 }));
    storeB.schedule(state({ generation: 11 }));
    await Promise.all([storeA.flush(), storeB.flush()]);

    const loaded = await new SpaceStore(dir).load();
    assert.ok(loaded);
    assert.ok(loaded.generation === 10 || loaded.generation === 11);
    const entries = await readdir(dir);
    assert.deepEqual(entries, ["spaces.json"]);

    // Verify close() cancels pending debounced writes without creating post-close files.
    const closedDir = await temp();
    try {
      const storeC = new SpaceStore(closedDir);
      storeC.schedule(state({ generation: 12 }));
      await storeC.close();
      await storeC.flush();
      assert.deepEqual(await readdir(closedDir), []);
    } finally {
      await rm(closedDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
