// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProfile } from "../../dist/src/linux/profiles.js";
import {
  DEFAULT_SPACE_IDLE_TTL_MS,
  LinuxTaskSpaces,
  discoverProfiles,
  planProfileSpaceMatrix,
  planTabSpillover,
  selectIdleReclaimableSpaces,
  selectReclaimableBackgroundTabs,
} from "../../dist/src/linux/task-spaces.js";

function fixture() {
  const calls = [];
  let nextContext = 0;
  const spaces = new LinuxTaskSpaces(async (method, params) => {
    calls.push({ method, params });
    if (method === "Target.createBrowserContext")
      return { browserContextId: `context-${++nextContext}` };
    return {};
  });
  return { calls, spaces };
}

test("each space creates a distinct real browser context", async () => {
  const { calls, spaces } = fixture();
  const first = await spaces.createTaskSpace("first");
  const second = await spaces.createTaskSpace("second");
  assert.equal(
    calls.filter((c) => c.method === "Target.createBrowserContext").length,
    2,
  );
  assert.notEqual(first.browserContextId, second.browserContextId);
});

test("complete retains the same space for the user", async () => {
  const { spaces } = fixture();
  const task = await spaces.createTaskSpace("keep");
  await spaces.completeTaskSpace(task.id);
  const { taskSpaces } = await spaces.listTaskSpaces();
  assert.equal(taskSpaces.length, 1);
  assert.equal(taskSpaces[0].id, task.id);
  assert.equal(taskSpaces[0].ownership, "user");
});

test("unknown profile is rejected before creating a context", async () => {
  const { calls, spaces } = fixture();
  await assert.rejects(spaces.createTaskSpace("bad", "personal"), {
    error_code: "EGO_PROFILE_NOT_FOUND",
  });
  assert.equal(calls.length, 0);
});

test("discoverProfiles puts Default first, sorts disk profiles, skips default, and survives missing dir", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-discover-"));
  const missingEnv = { HOME: root, EGO_PROFILE_DIR: join(root, "missing") };
  try {
    const empty = await discoverProfiles(missingEnv);
    assert.deepEqual(empty.profiles, [
      {
        id: "Default",
        name: "Isolated Linux sessions",
        isDefault: true,
        kind: "default",
      },
    ]);

    const profileRoot = join(root, "profiles");
    const env = { HOME: root, EGO_PROFILE_DIR: profileRoot };
    await createProfile("zebra", env);
    await createProfile("alpha", env);
    await mkdir(join(profileRoot, "default"), { recursive: true });
    await writeFile(
      join(profileRoot, "default", "meta.json"),
      JSON.stringify({ name: "default", createdAt: 1 }),
    );

    const discovered = await discoverProfiles(env);
    assert.equal(discovered.profiles.length, 3);
    assert.deepEqual(discovered.profiles[0], {
      id: "Default",
      name: "Isolated Linux sessions",
      isDefault: true,
      kind: "default",
    });
    assert.equal(discovered.profiles[1].id, "alpha");
    assert.equal(discovered.profiles[1].isDefault, false);
    assert.equal(discovered.profiles[1].kind, "profile");
    assert.equal(typeof discovered.profiles[1].createdAt, "number");
    assert.equal(discovered.profiles[2].id, "zebra");
    assert.equal(
      discovered.profiles.filter((p) => p.id.toLowerCase() === "default")
        .length,
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("planProfileSpaceMatrix builds deterministic matrix, deduplicates profiles, and enforces caps", () => {
  const plan = planProfileSpaceMatrix({
    profiles: ["Default", "work", "Default", " research ", "shop", "dev"],
    spacesPerProfile: 5,
    tabsPerSpace: 16,
  });
  assert.equal(plan.totalSpaces, 25);
  assert.equal(plan.slots.length, 25);
  assert.equal(plan.truncated, false);
  assert.equal(plan.slots[0].profileId, "Default");
  assert.equal(plan.slots[0].isolation, "shared");
  assert.equal(plan.slots[0].slotIndex, 0);
  assert.equal(plan.slots[0].spaceName, "Default-space-1");
  assert.equal(plan.slots[0].quota.tabs, 16);
  assert.equal(plan.slots[5].profileId, "work");
  assert.equal(plan.slots[5].isolation, "profile");
  assert.equal(plan.slots[5].spaceName, "work-space-1");

  const defaultCap = planProfileSpaceMatrix({
    profiles: ["Default", "a", "b", "c", "d", "e", "f"],
    spacesPerProfile: 5,
  });
  assert.equal(defaultCap.totalSpaces, 32);
  assert.equal(defaultCap.truncated, true);
  assert.equal(defaultCap.slots[0].quota.tabs, 8);

  const ceilingCap = planProfileSpaceMatrix({
    profiles: ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"],
    spacesPerProfile: 8,
    maxTotalSpaces: 100,
    tabsPerSpace: 99,
  });
  assert.equal(ceilingCap.totalSpaces, 64);
  assert.equal(ceilingCap.truncated, true);
  assert.equal(ceilingCap.slots[0].quota.tabs, 24);

  assert.throws(
    () =>
      planProfileSpaceMatrix({
        profiles: ["Default"],
        spacesPerProfile: 0,
      }),
    { error_code: "EGO_INVALID_ARGUMENT" },
  );
  assert.throws(
    () =>
      planProfileSpaceMatrix({
        profiles: ["Default"],
        spacesPerProfile: 1,
        maxTotalSpaces: 0,
      }),
    { error_code: "EGO_INVALID_ARGUMENT" },
  );
  assert.throws(
    () =>
      planProfileSpaceMatrix({
        profiles: ["Default", " "],
        spacesPerProfile: 1,
      }),
    { error_code: "EGO_INVALID_ARGUMENT" },
  );
});

test("planTabSpillover reuses target, spills to least-loaded same-profile sibling, or requests new space", () => {
  const reuse = planTabSpillover(
    [
      { id: 1, profileId: "work", tabCount: 5, effectiveMaxTabs: 12 },
      { id: 2, profileId: "work", tabCount: 1, effectiveMaxTabs: 12 },
    ],
    1,
  );
  assert.equal(reuse.action, "reuse");
  assert.equal(reuse.spaceId, 1);

  const spilloverExisting = planTabSpillover(
    [
      { id: 1, profileId: "work", tabCount: 12, effectiveMaxTabs: 12 },
      { id: 2, profileId: "personal", tabCount: 0, effectiveMaxTabs: 16 },
      { id: 3, profileId: "work", tabCount: 8, effectiveMaxTabs: 12 },
      { id: 4, profileId: "work", tabCount: 3, effectiveMaxTabs: 12 },
      { id: 5, profileId: "work", tabCount: 3, effectiveMaxTabs: 16 },
    ],
    1,
  );
  assert.equal(spilloverExisting.action, "spillover_existing");
  assert.equal(spilloverExisting.spaceId, 5);

  const spilloverNew = planTabSpillover(
    [
      { id: 1, profileId: "work", tabCount: 12, effectiveMaxTabs: 12 },
      { id: 2, profileId: "personal", tabCount: 1, effectiveMaxTabs: 16 },
      { id: 3, profileId: "work", tabCount: 16, effectiveMaxTabs: 16 },
    ],
    1,
  );
  assert.equal(spilloverNew.action, "spillover_new");
  assert.equal(spilloverNew.spaceId, undefined);

  const missingTarget = planTabSpillover(
    [{ id: 1, profileId: "work", tabCount: 1, effectiveMaxTabs: 12 }],
    999,
  );
  assert.equal(missingTarget.action, "spillover_new");
  assert.equal(missingTarget.spaceId, undefined);
});

test("shell-partition ephemeral spaces skip Target.createBrowserContext and Target.disposeBrowserContext and support bindBrowserContextId", async () => {
  const calls = [];
  const spaces = new LinuxTaskSpaces(
    async (method, params) => {
      calls.push({ method, params });
      if (
        method === "Target.createBrowserContext" ||
        method === "Target.disposeBrowserContext"
      ) {
        throw new Error(
          `${method} should not be called in shell-partition mode`,
        );
      }
      return {};
    },
    { useShellPartitions: () => true },
  );

  const first = await spaces.createTaskSpace("ephemeral-shell-1");
  const second = await spaces.createTaskSpace("ephemeral-shell-2");
  const shared = await spaces.createTaskSpace("shared-shell", undefined, {
    isolation: "shared",
  });

  assert.equal(calls.length, 0);
  assert.equal(first.isolation, "ephemeral");
  assert.equal(first.shellPartitionBacked, true);
  assert.equal(first.browserContextId, `cairn-shell-ephemeral-${first.id}`);
  assert.notEqual(first.browserContextId, second.browserContextId);
  assert.equal(spaces.findByContext(first.browserContextId)?.id, first.id);

  assert.equal(
    spaces.bindBrowserContextId(first.id, "real-electron-ctx-1"),
    true,
  );
  assert.equal(
    spaces.findByContext(`cairn-shell-ephemeral-${first.id}`),
    undefined,
  );
  assert.equal(spaces.findByContext("real-electron-ctx-1")?.id, first.id);

  // Rejects empty, duplicate/colliding, and non-ephemeral bindings.
  assert.equal(spaces.bindBrowserContextId(first.id, "   "), false);
  assert.equal(
    spaces.bindBrowserContextId(second.id, "real-electron-ctx-1"),
    false,
  );
  assert.equal(
    spaces.bindBrowserContextId(shared.id, "real-electron-ctx-shared"),
    false,
  );

  await spaces.closeTaskSpace(first.id);
  await spaces.closeTaskSpace(second.id);
  assert.equal(calls.length, 0);
});

test("standard mode creates and disposes real browser contexts for ephemeral spaces", async () => {
  const calls = [];
  let seq = 0;
  const spaces = new LinuxTaskSpaces(
    async (method, params) => {
      calls.push({ method, params });
      if (method === "Target.createBrowserContext") {
        return { browserContextId: `real-ctx-${++seq}` };
      }
      return {};
    },
    { useShellPartitions: () => false },
  );

  const task = await spaces.createTaskSpace("standard-ephemeral");
  assert.equal(task.browserContextId, "real-ctx-1");
  assert.equal(task.shellPartitionBacked, undefined);

  await spaces.closeTaskSpace(task.id);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["Target.createBrowserContext", "Target.disposeBrowserContext"],
  );
  assert.equal(calls[1].params.browserContextId, "real-ctx-1");
});

test("upsertUserSpace registers reserved user space without advancing nextId or colliding with ephemeral contexts", async () => {
  let seq = 0;
  const spaces = new LinuxTaskSpaces(async (method) =>
    method === "Target.createBrowserContext"
      ? { browserContextId: `ephemeral-${++seq}` }
      : {},
  );
  const before = spaces.currentNextId();
  const user = spaces.upsertUserSpace({
    id: 1,
    taskId: "user-window",
    name: "Cairn Dock (user)",
    ownership: "user",
    createdBy: "user",
    browserContextId: "",
    profileId: "Default",
    profileName: "Cairn Dock (user)",
    createdAt: 1000,
    isolation: "shared",
    instanceId: "dock-user-1",
    quota: {
      tabs: 8,
      memoryBytes: 1024 ** 3,
      downloadBytes: 500 * 1024 ** 2,
      taskMs: 30 * 60_000,
      idleMs: 10 * 60_000,
    },
    lockIds: [],
  });
  assert.equal(user.id, 1);
  assert.equal(user.ownership, "user");
  assert.equal(spaces.currentNextId(), before);
  const eph = await spaces.createTaskSpace("work");
  assert.ok(eph.id > 1);
  assert.equal(spaces.claimTaskSpace(1, "claimed").ownership, "agent");
  await spaces.completeTaskSpace(1);
  assert.equal(spaces.require(1, false).ownership, "user");
  assert.equal(spaces.deleteSpace(1), true);
  assert.equal(spaces.deleteSpace(1), false);
});

test("selectIdleReclaimableSpaces and tab reclaim protect user/lease/draft/download/unknown/clock-rollback across 1200 cases", () => {
  assert.equal(DEFAULT_SPACE_IDLE_TTL_MS, 30 * 60_000);
  const now = 10_000_000;
  const stale = now - DEFAULT_SPACE_IDLE_TTL_MS - 1_000;

  let falseKills = 0;
  for (let i = 1; i <= 200; i += 1) {
    const protectedSpaces = [
      {
        id: i * 10 + 1,
        ownership: "user",
        lastActivityAt: stale,
        disposable: true,
      },
      {
        id: i * 10 + 2,
        ownership: "agentDelegatedToUser",
        lastActivityAt: stale,
        disposable: true,
      },
      {
        id: i * 10 + 3,
        ownership: "agent",
        activeLease: true,
        lastActivityAt: stale,
        disposable: true,
      },
      {
        id: i * 10 + 4,
        ownership: "agent",
        unsavedDraft: true,
        lastActivityAt: stale,
        disposable: true,
      },
      {
        id: i * 10 + 5,
        ownership: "agent",
        activeDownload: true,
        lastActivityAt: stale,
        disposable: true,
      },
      {
        id: i * 10 + 6,
        ownership: "agent",
        editState: "unknown",
        lastActivityAt: stale,
        disposable: true,
      },
      // Clock rollback (lastActivityAt in the future) must never reclaim.
      {
        id: i * 10 + 7,
        ownership: "agent",
        lastActivityAt: now + 5000,
        disposable: true,
      },
      // Implicit undefined disposable must NOT reclaim at space level.
      { id: i * 10 + 8, ownership: "agent", lastActivityAt: stale },
      // Throwing getter must fail-closed (protect).
      {
        id: i * 10 + 9,
        ownership: "agent",
        disposable: true,
        lastActivityAt: stale,
        get unsavedDraft() {
          throw new Error("boom");
        },
      },
      // Invalid id must be ignored.
      { id: -i, ownership: "agent", disposable: true, lastActivityAt: stale },
    ];
    const picked = selectIdleReclaimableSpaces(protectedSpaces, now);
    falseKills += picked.length;

    const pickedTabs = selectReclaimableBackgroundTabs(
      [
        { tabId: `u-${i}`, ownership: "user", lastUsedAt: stale },
        { tabId: `l-${i}`, activeLease: true, lastUsedAt: stale },
        { tabId: `d-${i}`, unsavedDraft: true, lastUsedAt: stale },
        { tabId: `dl-${i}`, activeDownload: true, lastUsedAt: stale },
        { tabId: `unk-${i}`, editState: "unknown", lastUsedAt: stale },
        { tabId: `rb-${i}`, ownership: "agent", lastUsedAt: now + 1000 },
        {
          tabId: `nd-${i}`,
          ownership: "agent",
          disposable: false,
          lastUsedAt: stale,
        },
      ],
      2_000,
      1_000,
      now,
    );
    falseKills += pickedTabs.length;
  }
  assert.equal(falseKills, 0);

  // Deduplicates duplicate IDs and picks oldest eligible disposable agent spaces.
  const eligible = selectIdleReclaimableSpaces(
    [
      {
        id: 42,
        ownership: "agent",
        disposable: true,
        lastActivityAt: stale - 500,
      },
      {
        id: 42,
        ownership: "agent",
        disposable: true,
        lastActivityAt: stale - 100,
      },
      {
        id: 7,
        ownership: "agent",
        disposable: true,
        lastActivityAt: stale - 900,
      },
      {
        id: 9,
        ownership: "agent",
        disposable: true,
        lastActivityAt: now - 1000,
      },
    ],
    now,
  );
  assert.deepEqual(eligible, [7, 42]);
});
