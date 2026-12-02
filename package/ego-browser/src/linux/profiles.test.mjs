import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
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
