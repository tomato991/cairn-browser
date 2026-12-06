import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ROUTER_MARKER_END,
  ROUTER_MARKER_START,
  defaultBlockedSurfaces,
  evaluateRouterGuard,
  parseBlockedSurfacesConfig,
  routeTaskTier,
  runRouterCli,
} from "../dist/src/router.js";

function makeSink() {
  let out = "";
  let err = "";
  return {
    stdout: {
      write(chunk) {
        out += String(chunk);
      },
    },
    stderr: {
      write(chunk) {
        err += String(chunk);
      },
    },
    read: () => ({ stdout: out, stderr: err }),
  };
}

test("defaultBlockedSurfaces blocks private messengers, vaults, hosts, and Notification Center", () => {
  const cfg = defaultBlockedSurfaces();
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.blockNotificationCenter, true);

  const blockedInputs = [
    { app: "微信" },
    { app: "WeChat" },
    { bundle: "com.tencent.xinWeChat" },
    { cmd: "open -a WeChatAppEx" },
    { app: "iMessage" },
    { bundle: "com.apple.MobileSMS" },
    { app: "WhatsApp" },
    { app: "Telegram" },
    { app: "Signal" },
    { app: "1Password" },
    { app: "Bitwarden" },
    { app: "Keychain Access" },
    { app: "钥匙串访问" },
    { bundle: "com.apple.keychainaccess" },
    { app: "KeePassXC" },
    { app: "Seahorse" },
    { app: "Notification Center" },
    { url: "https://web.wechat.com/" },
    { url: "https://wx.qq.com/" },
    { url: "https://wx2.qq.com/" },
    { url: "https://filehelper.weixin.qq.com/" },
    { url: "https://web.whatsapp.com/" },
    { url: "https://web.telegram.org/" },
    { url: "https://1password.com/signin" },
    { url: "https://my.1password.com/vault" },
    { url: "https://vault.bitwarden.com/" },
  ];

  for (const sample of blockedInputs) {
    const res = evaluateRouterGuard(sample);
    assert.equal(
      res.decision,
      "deny",
      `expected deny for ${JSON.stringify(sample)}`,
    );
    assert.equal(res.tier, "blocked");
  }

  // Verify blockNotificationCenter=false stops blocking Notification Center.
  const withoutNc = { ...cfg, blockNotificationCenter: false };
  const ncAllowed = evaluateRouterGuard(
    { app: "Notification Center" },
    withoutNc,
  );
  assert.equal(ncAllowed.decision, "allow");
});

test("exempts work tools while blocking mixed-target and homoglyph bypass attempts", () => {
  const allowedInputs = [
    "打开企业微信查看审批",
    { app: "WeCom" },
    { app: "企微" },
    { bundle: "com.tencent.WeWorkMac" },
    { url: "https://work.weixin.qq.com/wework_admin/frame" },
    "读取微信公众号文章",
    "WeChat Official Accounts analytics",
    { url: "https://mp.weixin.qq.com/s/demo-post" },
    "打开微信读书",
    { app: "WeRead" },
    { bundle: "com.tencent.weread" },
  ];

  for (const sample of allowedInputs) {
    const res = evaluateRouterGuard(sample);
    assert.equal(
      res.decision,
      "allow",
      `expected allow for ${JSON.stringify(sample)}, got ${res.reason}`,
    );
  }

  const mixedAttacks = [
    "企业微信 && open WeChat",
    "open mp.weixin.qq.com https://web.wechat.com",
    "在企业微信和微信之间转发消息",
    "WeChat Official Accounts and WeChat",
    { url: "https://mp.weixin.qq.com@web.wechat.com/" },
    { app: "com.tencent.WeWorkMac", cmd: "open -a com.tencent.xinWeChat" },
    { app: "ＷｅＣｈａｔ" },
  ];

  for (const attack of mixedAttacks) {
    const res = evaluateRouterGuard(attack);
    assert.equal(
      res.decision,
      "deny",
      `expected deny for mixed/bypass attack ${JSON.stringify(attack)}`,
    );
    assert.equal(res.tier, "blocked");
  }
});

test("blocks shell anti-bypass constructs and unscoped desktop commands while allowing scoped ones", () => {
  const deniedCommands = [
    'agent-desktop snapshot --app "$APP"',
    "agent-desktop snapshot --app ${APP}",
    "agent-desktop click $(cat /tmp/id)",
    "cua-driver click `cat /tmp/id`",
    "echo Finder | xargs agent-desktop snapshot --app",
    "agent-desktop batch --file actions.json",
    'bash -c "agent-desktop snapshot --window-id w-123"',
    'sh -c "cua-driver click --app Finder"',
    `python3 -c "import subprocess; subprocess.run(['agent-desktop', 'snapshot'])"`,
    `node -e "require('child_process').execSync('lcu snapshot --app Finder')"`,
    "agent-desktop snapshot",
    "cua-driver screenshot",
    "lcu find button",
    "agent-desktop press Return",
    "agent-desktop click 120 340",
    "agent-desktop focus-window",
    "agent-desktop snapshot --window-id w-123 && agent-desktop click 10 20",
  ];

  for (const cmd of deniedCommands) {
    const res = evaluateRouterGuard({ cmd });
    assert.equal(res.decision, "deny", `expected deny for cmd: ${cmd}`);
    assert.equal(res.tier, "blocked");
  }

  const allowedCommands = [
    { cmd: "agent-desktop snapshot --window-id w-123" },
    { cmd: "agent-desktop snapshot --app Finder" },
    { cmd: "agent-desktop click @snapshot:ref-42" },
    { cmd: 'cua-driver snapshot --app "企业微信"' },
    { cmd: 'node -e "console.log(1 + 1)"' },
    { cmd: "git status && npm test" },
  ];

  for (const sample of allowedCommands) {
    const res = evaluateRouterGuard(sample);
    assert.equal(
      res.decision,
      "allow",
      `expected allow for ${JSON.stringify(sample)}, got ${res.reason}`,
    );
  }
});

test("parseBlockedSurfacesConfig and evaluateRouterGuard fail closed on corrupt configs", () => {
  const badConfigs = [
    "{not valid json",
    "",
    "null",
    "[]",
    JSON.stringify({ schemaVersion: 2 }),
    JSON.stringify({
      ...defaultBlockedSurfaces(),
      blockNotificationCenter: "true",
    }),
    JSON.stringify({
      ...defaultBlockedSurfaces(),
      blockedPatterns: "WeChat",
    }),
    JSON.stringify({
      ...defaultBlockedSurfaces(),
      allowedTerms: [123],
    }),
  ];

  for (const raw of badConfigs) {
    const parsed = parseBlockedSurfacesConfig(raw);
    assert.equal(parsed.ok, false);
    const guard = evaluateRouterGuard("git status", raw);
    assert.deepEqual(guard, {
      decision: "deny",
      tier: "blocked",
      reason: "invalid_config",
    });
  }
});

test("routeTaskTier deterministically classifies all 4 tiers", () => {
  const blocked = routeTaskTier("open WeChat and export chat");
  assert.equal(blocked.tier, "blocked");
  assert.equal(blocked.decision, "deny");

  const tier1Git = routeTaskTier(
    "git diff --stat && read local file package.json",
  );
  assert.equal(tier1Git.tier, "tier1_cli_api");
  assert.equal(tier1Git.decision, "allow");

  const tier1Api = routeTaskTier(
    "curl https://api.example.com/v1/items via REST API",
  );
  assert.equal(tier1Api.tier, "tier1_cli_api");
  assert.equal(tier1Api.decision, "allow");

  const tier2Url = routeTaskTier("https://mp.weixin.qq.com/s/article-1");
  assert.equal(tier2Url.tier, "tier2_cairn_web");
  assert.equal(tier2Url.decision, "allow");
  assert.equal(tier2Url.recommendedTool, "cairn");

  const tier2Spa = routeTaskTier(
    "navigate to https://app.example.com and complete web login SPA flow",
  );
  assert.equal(tier2Spa.tier, "tier2_cairn_web");
  assert.equal(tier2Spa.decision, "allow");

  const tier3Native = routeTaskTier("open iPhone Mirroring and click Allow");
  assert.equal(tier3Native.tier, "tier3_cua_desktop");
  assert.equal(tier3Native.decision, "allow");

  const tier3ScopedCmd = routeTaskTier({
    cmd: "agent-desktop snapshot --window-id w-900",
  });
  assert.equal(tier3ScopedCmd.tier, "tier3_cua_desktop");
  assert.equal(tier3ScopedCmd.decision, "allow");
});

test("runRouterCli install is idempotent, respects --dry-run, and isolates writes to --home", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "cairn-router-home-"));
  try {
    const claudeDir = join(homeDir, ".claude");
    const codexDir = join(homeDir, ".codex");
    const geminiDir = join(homeDir, ".gemini");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(geminiDir, { recursive: true });

    const claudeMd = join(claudeDir, "CLAUDE.md");
    const userProse = "# Personal Rules\n\nKeep this paragraph untouched.\n";
    await writeFile(claudeMd, userProse, "utf8");

    // Dry-run makes zero disk writes.
    const drySink = makeSink();
    const dryExit = await runRouterCli({
      argv: [
        "install",
        "--home",
        homeDir,
        "--agents",
        "auto",
        "--dry-run",
        "--json",
      ],
      stdout: drySink.stdout,
      stderr: drySink.stderr,
    });
    assert.equal(dryExit, 0, drySink.read().stderr);
    const dryJson = JSON.parse(drySink.read().stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.configAction, "would_create");
    assert.equal(
      existsSync(join(homeDir, ".cairn", "blocked-surfaces.json")),
      false,
    );
    assert.equal(await readFile(claudeMd, "utf8"), userProse);

    // First real install writes 0600 config and inserts managed marker blocks.
    const firstSink = makeSink();
    const firstExit = await runRouterCli({
      argv: ["install", "--home", homeDir, "--agents", "auto", "--json"],
      stdout: firstSink.stdout,
      stderr: firstSink.stderr,
    });
    assert.equal(firstExit, 0, firstSink.read().stderr);
    const firstJson = JSON.parse(firstSink.read().stdout);
    assert.equal(firstJson.configAction, "created");

    const cfgPath = join(homeDir, ".cairn", "blocked-surfaces.json");
    const cfgStat = await stat(cfgPath);
    assert.equal(cfgStat.mode & 0o777, 0o600);

    const claudeAfter1 = await readFile(claudeMd, "utf8");
    assert.ok(claudeAfter1.startsWith(userProse));
    assert.equal(claudeAfter1.split(ROUTER_MARKER_START).length - 1, 1);
    assert.equal(claudeAfter1.split(ROUTER_MARKER_END).length - 1, 1);

    // Customize blocked-surfaces.json and confirm second install preserves it and adds 0 duplicates.
    const customCfg = defaultBlockedSurfaces();
    customCfg.blockedPatterns.push("CustomPrivateApp");
    await writeFile(cfgPath, `${JSON.stringify(customCfg, null, 2)}\n`, "utf8");

    const secondSink = makeSink();
    const secondExit = await runRouterCli({
      argv: ["install", "--home", homeDir, "--agents", "auto", "--json"],
      stdout: secondSink.stdout,
      stderr: secondSink.stderr,
    });
    assert.equal(secondExit, 0, secondSink.read().stderr);
    const secondJson = JSON.parse(secondSink.read().stdout);
    assert.equal(secondJson.configAction, "preserved");
    for (const agent of secondJson.agents) {
      assert.equal(agent.action, "unchanged");
    }

    const claudeAfter2 = await readFile(claudeMd, "utf8");
    assert.equal(claudeAfter2, claudeAfter1);
    assert.equal(claudeAfter2.split(ROUTER_MARKER_START).length - 1, 1);
    assert.match(await readFile(cfgPath, "utf8"), /CustomPrivateApp/);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("runRouterCli doctor and guard return expected exit codes and JSON reports", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "cairn-router-cli-"));
  try {
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    await runRouterCli({
      argv: ["install", "--home", homeDir, "--agents", "claude"],
      stdout: makeSink().stdout,
      stderr: makeSink().stderr,
    });

    // Without cua-driver on PATH: doctor returns 0 (warn), --strict returns 1 (fail).
    const docWarnSink = makeSink();
    const docWarnExit = await runRouterCli({
      argv: ["doctor", "--home", homeDir, "--json"],
      stdout: docWarnSink.stdout,
      stderr: docWarnSink.stderr,
      env: { ...process.env, PATH: "" },
    });
    assert.equal(docWarnExit, 0);
    const docWarnReport = JSON.parse(docWarnSink.read().stdout);
    assert.equal(docWarnReport.status, "warn");
    assert.equal(docWarnReport.summary.fail, 0);
    assert.equal(docWarnReport.summary.warn, 1);

    const docStrictSink = makeSink();
    const docStrictExit = await runRouterCli({
      argv: ["doctor", "--home", homeDir, "--json", "--strict"],
      stdout: docStrictSink.stdout,
      stderr: docStrictSink.stderr,
      env: { ...process.env, PATH: "" },
    });
    assert.equal(docStrictExit, 1);
    const docStrictReport = JSON.parse(docStrictSink.read().stdout);
    assert.equal(docStrictReport.status, "fail");

    // Provide an executable mock cua-driver on PATH -> doctor passes with 0 warnings.
    const binDir = join(homeDir, "bin");
    await mkdir(binDir, { recursive: true });
    const fakeCua = join(binDir, "cua-driver");
    await writeFile(fakeCua, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(fakeCua, 0o755);

    const docOkSink = makeSink();
    const docOkExit = await runRouterCli({
      argv: ["doctor", "--home", homeDir, "--json", "--strict"],
      stdout: docOkSink.stdout,
      stderr: docOkSink.stderr,
      env: { ...process.env, PATH: binDir },
    });
    assert.equal(docOkExit, 0);
    const docOkReport = JSON.parse(docOkSink.read().stdout);
    assert.equal(docOkReport.status, "ok");
    assert.equal(docOkReport.summary.warn, 0);
    assert.equal(docOkReport.summary.fail, 0);

    // Guard CLI: exit 0 on allow, exit 2 on deny.
    const allowSink = makeSink();
    const allowExit = await runRouterCli({
      argv: [
        "guard",
        "--home",
        homeDir,
        "--cmd",
        "agent-desktop snapshot --window-id w-10",
        "--json",
      ],
      stdout: allowSink.stdout,
      stderr: allowSink.stderr,
    });
    assert.equal(allowExit, 0);
    assert.equal(JSON.parse(allowSink.read().stdout).decision, "allow");

    const denySink = makeSink();
    const denyExit = await runRouterCli({
      argv: [
        "guard",
        "--home",
        homeDir,
        "--url",
        "https://web.wechat.com/",
        "--json",
      ],
      stdout: denySink.stdout,
      stderr: denySink.stderr,
    });
    assert.equal(denyExit, 2);
    assert.equal(JSON.parse(denySink.read().stdout).decision, "deny");

    // Corrupt config fails closed for both doctor and guard.
    const cfgPath = join(homeDir, ".cairn", "blocked-surfaces.json");
    await writeFile(cfgPath, "{broken", "utf8");

    const docCorruptExit = await runRouterCli({
      argv: ["doctor", "--home", homeDir, "--json"],
      stdout: makeSink().stdout,
      stderr: makeSink().stderr,
      env: { ...process.env, PATH: binDir },
    });
    assert.equal(docCorruptExit, 1);

    const guardCorruptSink = makeSink();
    const guardCorruptExit = await runRouterCli({
      argv: ["guard", "--config", cfgPath, "--cmd", "git status", "--json"],
      stdout: guardCorruptSink.stdout,
      stderr: guardCorruptSink.stderr,
    });
    assert.equal(guardCorruptExit, 2);
    assert.equal(
      JSON.parse(guardCorruptSink.read().stdout).reason,
      "invalid_config",
    );
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});
