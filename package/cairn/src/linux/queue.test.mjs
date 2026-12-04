import assert from "node:assert/strict";
import { test } from "node:test";
import { LinuxHost } from "../../dist/src/linux/host.js";

function host() {
  const chrome = {
    headless: true,
    bridge: { call: async () => ({}), onEvent: null },
  };
  return new LinuxHost(chrome);
}

test("per-space lanes run independently while one space is busy", async () => {
  const instance = host();
  let release;
  instance.dispatch = async (_client, request) => {
    if (request.id === 1) await new Promise((resolve) => (release = resolve));
    return request.id;
  };
  const client = {};
  const first = instance.enqueue(client, {
    id: 1,
    method: "x",
    spaceId: 1,
    args: [],
  });
  const second = instance.enqueue(client, {
    id: 2,
    method: "x",
    spaceId: 2,
    args: [],
  });
  assert.equal(await second, 2);
  release();
  assert.equal(await first, 1);
});

test("a waiting workspace lock does not block release on the control lane", async () => {
  const instance = host();
  let release;
  instance.dispatch = async (_client, request) => {
    if (request.id === 1) await new Promise((resolve) => (release = resolve));
    return request.id;
  };
  const client = {};
  const waiting = instance.enqueue(client, {
    id: 1,
    method: "workspaceLockAcquire",
    spaceId: null,
    args: ["dataset-build", { waitMs: 20_000 }],
  });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
  const unlocked = instance.enqueue(client, {
    id: 2,
    method: "workspaceLockRelease",
    spaceId: null,
    args: ["lock-id"],
  });
  assert.equal(await unlocked, 2);
  release();
  assert.equal(await waiting, 1);
});

test("a queued request can be cancelled before it starts", async () => {
  const instance = host();
  let release;
  instance.dispatch = async (_client, request) => {
    await new Promise((resolve) => (release = resolve));
    return request.id;
  };
  const client = {};
  const blocker = instance.enqueue(client, {
    id: 1,
    method: "x",
    spaceId: 7,
    args: [],
  });
  while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
  const queued = instance
    .enqueue(client, { id: 2, method: "x", spaceId: 7, args: [] })
    .catch((error) => error);
  const cancelled = instance.enqueue(client, {
    id: 3,
    method: "cancel",
    spaceId: 7,
    args: [2],
  });
  assert.deepEqual(await cancelled, { cancelled: true });
  release();
  assert.equal((await queued).error_code, "EGO_CANCELLED");
  await blocker;
});
