import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  copyProfileTemplate,
  createProfile,
  listProfileDirs,
  markProfileDeleting,
  profileDir,
  profileExists,
  removeProfileDir,
  sweepDeletingProfiles,
} from "../../dist/src/linux/profiles.js";

test("profiles create, list, delete and sweep temporary directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "profiles-"));
  const env = { HOME: root, EGO_PROFILE_DIR: join(root, "profiles") };
  try {
    assert.equal(await profileExists("a", env), false);
    const a = await createProfile("A Team", env);
    assert.equal(a.id, "a-team");
    assert.equal(await profileExists("a-team", env), true);
    assert.equal((await listProfileDirs(env))[0].id, "a-team");
    assert.equal(profileDir("a-team", env), join(root, "profiles", "a-team"));
    assert.throws(() => profileDir("Bad ID", env));
    await assert.rejects(createProfile("default", env));

    const moved = await markProfileDeleting("a-team", env);
    assert.ok(moved.movedTo.includes(".deleting-a-team-"));
    assert.equal(await profileExists("a-team", env), false);
    await removeProfileDir(moved.movedTo);
    await assert.rejects(() => stat(moved.movedTo));

    const stale = join(root, "profiles", ".deleting-old-1");
    await createProfile("old", env);
    await (
      await import("node:fs/promises")
    ).rename(join(root, "profiles", "old"), stale);
    await sweepDeletingProfiles(env);
    assert.equal(
      (await readdir(join(root, "profiles"))).includes(".deleting-old-1"),
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("copyProfileTemplate copies bookmarks/prefs cleanly and skips Chrome locks and caches", async () => {
  const root = await mkdtemp(join(tmpdir(), "profiles-tpl-"));
  const tplRoot = join(root, "templates");
  const env = {
    HOME: root,
    EGO_PROFILE_DIR: join(root, "profiles"),
    EGO_PROFILE_TEMPLATE_ROOT: tplRoot,
  };
  try {
    // 1. Copy from an existing profile ID
    const base = await createProfile("base-tpl", env);
    const baseData = join(profileDir(base.id, env), "data");
    await mkdir(join(baseData, "Default", "Cache"), { recursive: true });
    await mkdir(join(baseData, "Default", "Code Cache"), { recursive: true });
    await mkdir(join(baseData, "Default", "GPUCache"), { recursive: true });
    await mkdir(join(baseData, "Crashpad"), { recursive: true });
    await mkdir(join(baseData, "ShaderCache"), { recursive: true });
    await writeFile(
      join(baseData, "Default", "Bookmarks"),
      JSON.stringify({ roots: { bookmark_bar: { children: ["item1"] } } }),
    );
    await writeFile(
      join(baseData, "Default", "Preferences"),
      JSON.stringify({ homepage: "https://example.com" }),
    );
    // Real Chrome SingletonLock is often a dangling symlink; must be skipped safely
    await symlink("host-99999", join(baseData, "SingletonLock"));
    await writeFile(join(baseData, "SingletonCookie"), "cookie");
    await writeFile(join(baseData, "SingletonSocket"), "sock");
    await writeFile(join(baseData, ".meta.json"), "{}");
    await writeFile(join(baseData, "Default", "Cache", "data_0"), "cached");
    await writeFile(join(baseData, "Default", "Code Cache", "wasm"), "wasm");
    await writeFile(join(baseData, "Default", "GPUCache", "index"), "gpu");
    await writeFile(join(baseData, "Crashpad", "minidump.dmp"), "dump");
    await writeFile(join(baseData, "ShaderCache", "shader.bin"), "shader");

    const cloned = await copyProfileTemplate("base-tpl", "Cloned Work", env);
    assert.equal(cloned.id, "cloned-work");
    assert.equal(cloned.copiedFiles, 2);
    assert.equal(cloned.skippedEntries, 9);

    const clonedDir = profileDir(cloned.id, env);
    const clonedData = join(clonedDir, "data");
    assert.equal((await stat(clonedData)).mode & 0o777, 0o700);
    assert.deepEqual(
      JSON.parse(
        await readFile(join(clonedData, "Default", "Bookmarks"), "utf8"),
      ),
      { roots: { bookmark_bar: { children: ["item1"] } } },
    );
    assert.deepEqual(
      JSON.parse(
        await readFile(join(clonedData, "Default", "Preferences"), "utf8"),
      ),
      { homepage: "https://example.com" },
    );
    const clonedEntries = await readdir(clonedData);
    assert.equal(clonedEntries.includes("SingletonLock"), false);
    assert.equal(clonedEntries.includes("SingletonCookie"), false);
    assert.equal(clonedEntries.includes("SingletonSocket"), false);
    assert.equal(clonedEntries.includes("Crashpad"), false);
    assert.equal(clonedEntries.includes("ShaderCache"), false);
    assert.equal(clonedEntries.includes(".meta.json"), false);
    const clonedDefaultEntries = await readdir(join(clonedData, "Default"));
    assert.equal(clonedDefaultEntries.includes("Cache"), false);
    assert.equal(clonedDefaultEntries.includes("Code Cache"), false);
    assert.equal(clonedDefaultEntries.includes("GPUCache"), false);

    // 2. Copy from an explicit absolute template directory inside allowed root
    const dirTpl = join(tplRoot, "clean-starter");
    await mkdir(join(dirTpl, "Default"), { recursive: true });
    await writeFile(join(dirTpl, "Default", "Preferences"), '{"clean":true}');
    await writeFile(join(dirTpl, "SingletonLock"), "lock");

    const fromDir = await copyProfileTemplate(dirTpl, "from-dir", env);
    assert.equal(fromDir.id, "from-dir");
    assert.equal(fromDir.copiedFiles, 1);
    assert.equal(fromDir.skippedEntries, 1);
    assert.equal(
      await readFile(
        join(profileDir(fromDir.id, env), "data", "Default", "Preferences"),
        "utf8",
      ),
      '{"clean":true}',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("copyProfileTemplate rejects path traversal, out-of-root paths, and escaping symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "profiles-sec-"));
  const tplRoot = join(root, "allowed-templates");
  const outsideDir = join(root, "outside");
  const env = {
    HOME: root,
    EGO_PROFILE_DIR: join(root, "profiles"),
    EGO_PROFILE_TEMPLATE_ROOT: tplRoot,
  };
  try {
    await mkdir(tplRoot, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.txt"), "top-secret");

    // Reject traversal segments
    await assert.rejects(
      copyProfileTemplate(`${tplRoot}/../outside`, "bad-trav", env),
      { error_code: "EGO_INVALID_ARGUMENT" },
    );
    await assert.rejects(copyProfileTemplate("../outside", "bad-rel", env), {
      error_code: "EGO_INVALID_ARGUMENT",
    });

    // Reject missing profile ID
    await assert.rejects(
      copyProfileTemplate("missing-id", "bad-missing", env),
      {
        error_code: "EGO_PROFILE_NOT_FOUND",
      },
    );

    // Reject absolute path outside allowed template root
    await assert.rejects(copyProfileTemplate(outsideDir, "bad-outside", env), {
      error_code: "EGO_POLICY_DENIED",
    });

    // Reject symlink inside template directory that escapes source root
    const escapeTpl = join(tplRoot, "escape-tpl");
    await mkdir(escapeTpl, { recursive: true });
    await writeFile(join(escapeTpl, "ok.txt"), "ok");
    await symlink(join(outsideDir, "secret.txt"), join(escapeTpl, "leak.txt"));
    await assert.rejects(copyProfileTemplate(escapeTpl, "bad-symlink", env), {
      error_code: "EGO_POLICY_DENIED",
    });
    assert.equal(await profileExists("bad-symlink", env), false);

    // Reject symlinked template directory pointing outside allowed root
    const linkDir = join(tplRoot, "linked-outside");
    await symlink(outsideDir, linkDir);
    await assert.rejects(copyProfileTemplate(linkDir, "bad-link-dir", env), {
      error_code: "EGO_POLICY_DENIED",
    });

    // Allow safe internal symlink staying within source root
    const safeTpl = join(tplRoot, "safe-tpl");
    await mkdir(join(safeTpl, "Default"), { recursive: true });
    await writeFile(join(safeTpl, "Default", "origin.json"), '{"safe":1}');
    await symlink(
      join(safeTpl, "Default", "origin.json"),
      join(safeTpl, "Default", "alias.json"),
    );
    const safe = await copyProfileTemplate(safeTpl, "safe-copy", env);
    assert.equal(safe.copiedFiles, 2);
    assert.equal(
      await readFile(
        join(profileDir(safe.id, env), "data", "Default", "alias.json"),
        "utf8",
      ),
      '{"safe":1}',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
