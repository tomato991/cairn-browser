import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PageLedgerStore,
  clearRecoveryMapping,
  setRecoveryMapping,
} from "../dist/src/page-ledger.js";

test("recovery remaps labels, marks old refs restarted and persists the mapping", async () => {
  const root = await mkdtemp(join(tmpdir(), "ledger-recovery-"));
  try {
    clearRecoveryMapping();
    const store = new PageLedgerStore({
      rootDir: root,
      browserInstanceId: "linux-recovery:test",
    });
    await store.initializeCreatedSpace(1, "old-1");
    const p2 = await store.addPage(1, "old-2", { as: "p2" });
    assert.equal(p2.label, "p2");
    await store.setPageRefs(1, "p2", {
      nextRef: 2,
      refs: [
        {
          refId: "1",
          backendNodeId: 5,
          role: "button",
          name: "B",
          active: true,
        },
      ],
    });

    setRecoveryMapping(
      { "old-1": "new-1", "old-2": "new-2" },
      { hostInstanceId: "host-2", generation: 3 },
    );
    const recovered = await store.read(1);
    assert.equal(recovered.pages.p1.targetId, "new-1");
    assert.equal(recovered.pages.p2.targetId, "new-2");
    assert.equal(recovered.hostInstanceId, "host-2");
    assert.equal(recovered.generation, 3);
    assert.equal(recovered.pages.p2.refs.refs[0].active, false);
    assert.equal(recovered.pages.p2.refs.refs[0].staleReason, "restarted");

    // The rebound ledger is written back so a later host generation can chain.
    clearRecoveryMapping();
    const reread = await store.read(1);
    assert.equal(reread.pages.p2.targetId, "new-2");
    assert.equal(reread.pages.p2.refs.refs[0].staleReason, "restarted");
  } finally {
    clearRecoveryMapping();
    await rm(root, { recursive: true, force: true });
  }
});
