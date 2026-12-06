import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runMain } from "../dist/src/run.js";
import { LinuxHost } from "../dist/src/linux/host.js";
import {
  PageRefRegistry,
  verifyRefEpochAndOrigin,
} from "../dist/src/page-ref-registry.js";

function bufferWriter() {
  let text = "";
  return {
    write(chunk) {
      text += String(chunk);
    },
    text() {
      return text;
    },
  };
}

test("runMain dispatches cairn teleport and cairn router subcommands and documents them in --help", async () => {
  const helpOut = bufferWriter();
  const helpCode = await runMain({
    argv: ["--help"],
    stdout: helpOut,
    stderr: bufferWriter(),
  });
  assert.equal(helpCode, 0);
  assert.match(
    helpOut.text(),
    /cairn teleport <export\|import\|inspect\|revoke>/,
  );
  assert.match(helpOut.text(), /cairn router <install\|doctor\|guard>/);

  const tpOut = bufferWriter();
  const tpCode = await runMain({
    argv: ["teleport", "--help"],
    stdout: tpOut,
    stderr: bufferWriter(),
  });
  assert.equal(tpCode, 0);
  assert.match(tpOut.text(), /cairn teleport export/);

  const blockOut = bufferWriter();
  const blockErr = bufferWriter();
  const blockCode = await runMain({
    argv: [
      "router",
      "guard",
      "--json",
      "--app",
      "WeChat",
      "--cmd",
      "read private messages",
    ],
    stdout: blockOut,
    stderr: blockErr,
  });
  assert.equal(blockCode, 2);
  const blockedPayload = JSON.parse(blockOut.text() || blockErr.text());
  assert.equal(blockedPayload.decision, "deny");
  assert.equal(blockedPayload.tier, "blocked");

  const allowOut = bufferWriter();
  const allowCode = await runMain({
    argv: [
      "router",
      "guard",
      "--json",
      "--app",
      "WeCom",
      "--cmd",
      "open enterprise sprint board",
    ],
    stdout: allowOut,
    stderr: bufferWriter(),
  });
  assert.equal(allowCode, 0);
  const allowedPayload = JSON.parse(allowOut.text());
  assert.equal(allowedPayload.decision, "allow");
});

test("runMain teleport export -> inspect round-trip keeps secrets out of stdout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-v16-tp-"));
  const stateDir = join(dir, "state");
  const inputPath = join(dir, "storage.json");
  try {
    await writeFile(
      inputPath,
      JSON.stringify({
        origins: [
          {
            origin: "https://app.example.test",
            localStorage: [
              { name: "auth_token", value: "SUPER_SECRET_V16_TOKEN" },
            ],
          },
        ],
        cookies: [
          {
            name: "__Host-sid",
            value: "SUPER_SECRET_COOKIE",
            domain: "app.example.test",
            path: "/",
            secure: true,
          },
          {
            name: "__Host-evil",
            value: "LEAKED_OTHER_ORIGIN",
            domain: "evil.test",
            path: "/",
            secure: true,
          },
        ],
      }),
      "utf8",
    );

    const exportOut = bufferWriter();
    const exportErr = bufferWriter();
    const exportCode = await runMain({
      argv: [
        "teleport",
        "export",
        "--from-json",
        inputPath,
        "--origin",
        "https://app.example.test",
        "--state-dir",
        stateDir,
        "--yes",
        "--json",
      ],
      stdout: exportOut,
      stderr: exportErr,
    });
    assert.equal(exportCode, 0, exportErr.text());
    assert.ok(!exportOut.text().includes("SUPER_SECRET_V16_TOKEN"));
    assert.ok(!exportOut.text().includes("SUPER_SECRET_COOKIE"));
    assert.ok(!exportOut.text().includes("LEAKED_OTHER_ORIGIN"));
    const receipt = JSON.parse(exportOut.text());
    assert.equal(receipt.cookieCount, 1);
    assert.equal(receipt.storageKeyCount, 1);

    const inspectOut = bufferWriter();
    const inspectCode = await runMain({
      argv: [
        "teleport",
        "inspect",
        "--bundle",
        receipt.bundleId,
        "--state-dir",
        stateDir,
        "--json",
      ],
      stdout: inspectOut,
      stderr: bufferWriter(),
    });
    assert.equal(inspectCode, 0);
    const inspected = JSON.parse(inspectOut.text());
    assert.equal(inspected.bundleId, receipt.bundleId);
    assert.deepEqual(inspected.origins, ["https://app.example.test"]);
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 30,
    });
  }
});

test("LinuxHost enforceQuota honors CAIRN_ELASTIC_TABS=1 while keeping default 8-tab cap when unset", async () => {
  const prevElastic = process.env.CAIRN_ELASTIC_TABS;
  const prevEgoElastic = process.env.EGO_ELASTIC_TABS;
  const prevMax = process.env.CAIRN_ELASTIC_MAX_TABS;
  const dir = await mkdtemp(join(tmpdir(), "cairn-v16-elastic-"));
  try {
    const createHost = () => {
      const targets = [];
      let seq = 0;
      const chrome = {
        headless: true,
        process: { pid: 4242, kill() {} },
        bridge: {
          async call(method, params = {}) {
            if (method === "Target.createBrowserContext")
              return { browserContextId: `ctx-${++seq}` };
            if (method === "Target.createTarget") {
              const target = {
                targetId: `t-${++seq}`,
                type: "page",
                url: params.url ?? "about:blank",
                title: "",
                browserContextId: params.browserContextId,
              };
              targets.push(target);
              return { targetId: target.targetId };
            }
            if (method === "Target.getTargets") return { targetInfos: targets };
            if (method === "Target.attachToTarget")
              return { sessionId: `s-${++seq}` };
            return {};
          },
        },
      };
      const host = new LinuxHost(chrome, dir, {
        readProcFile: async () => "Pss: 102400 kB\n",
      });
      const socket = new EventEmitter();
      socket.write = () => {};
      socket.destroyed = false;
      const client = host.add(socket);
      const call = (method, spaceId = null, args = []) =>
        host.enqueue(client, { method, spaceId, args });
      return { host, call };
    };

    delete process.env.CAIRN_ELASTIC_TABS;
    delete process.env.EGO_ELASTIC_TABS;
    delete process.env.CAIRN_ELASTIC_MAX_TABS;
    const strict = createHost();
    const s1 = await strict.call("createTaskSpace", null, ["default-cap"]);
    for (let i = 0; i < 7; i += 1) {
      await strict.call("createTab", s1.id, ["about:blank"]);
    }
    await assert.rejects(
      () => strict.call("createTab", s1.id, ["about:blank"]),
      /quota|tabs/i,
    );

    process.env.CAIRN_ELASTIC_TABS = "1";
    const elastic = createHost();
    const s2 = await elastic.call("createTaskSpace", null, ["elastic-cap"]);
    for (let i = 0; i < 10; i += 1) {
      await elastic.call("createTab", s2.id, ["about:blank"]);
    }
    const list = await elastic.call("listTabs", s2.id);
    assert.equal(list.tabs.length, 11);
  } finally {
    if (prevElastic === undefined) delete process.env.CAIRN_ELASTIC_TABS;
    else process.env.CAIRN_ELASTIC_TABS = prevElastic;
    if (prevEgoElastic === undefined) delete process.env.EGO_ELASTIC_TABS;
    else process.env.EGO_ELASTIC_TABS = prevEgoElastic;
    if (prevMax === undefined) delete process.env.CAIRN_ELASTIC_MAX_TABS;
    else process.env.CAIRN_ELASTIC_MAX_TABS = prevMax;
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 30,
    });
  }
});

test("PageRefRegistry origin + epoch integration rejects cross-origin drift cleanly", () => {
  const registry = new PageRefRegistry();
  const refs = [
    {
      refId: "1",
      backendNodeId: 10,
      role: "button",
      name: "Submit",
      frameId: "f-main",
      origin: "https://app.example.test:443",
    },
  ];
  registry.replace("t1", refs);
  const assignedId = String(refs[0].refId);
  const epoch = registry.currentEpoch("t1");
  assert.equal(epoch, 1);
  const ok = verifyRefEpochAndOrigin(registry.getRefMeta("t1", assignedId), {
    expectedEpoch: epoch,
    currentEpoch: epoch,
    currentOrigin: "https://app.example.test",
  });
  assert.equal(ok.ok, true);

  const changed = registry.invalidateChangedOrigins(
    "t1",
    new Map([["f-main", "https://evil.example.test"]]),
  );
  assert.equal(changed, true);
  assert.equal(
    registry.getRef("t1", assignedId)?.staleReason,
    "origin_changed",
  );
});
