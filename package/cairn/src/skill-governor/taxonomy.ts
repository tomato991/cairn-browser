import { resolve } from "node:path";

import type {
  PolicyPinEntry,
  PrecedenceOutcome,
  SkillLayer,
  SkillOrigin,
  SkillRecord,
  SkillsPolicy,
} from "./types.js";

export const LAYER_RANK: Record<SkillLayer, number> = {
  L0_runtime: 500,
  L1_platform: 400,
  L2_orchestration: 300,
  L3_domain: 200,
  L4_project: 100,
};

export const ORIGIN_RANK: Record<SkillOrigin, number> = {
  workspace: 50,
  user: 40,
  repo: 30,
  plugin: 20,
  bundled: 10,
};

function parseSemver(version: string): {
  nums: [number, number, number];
  pre: string;
} {
  const cleaned = version.trim().replace(/^v/i, "");
  const [core, pre = ""] = cleaned.split("-", 2);
  const parts = core.split(".");
  const major = Number.parseInt(parts[0] ?? "0", 10);
  const minor = Number.parseInt(parts[1] ?? "0", 10);
  const patch = Number.parseInt(parts[2] ?? "0", 10);
  return {
    nums: [
      Number.isFinite(major) ? major : 0,
      Number.isFinite(minor) ? minor : 0,
      Number.isFinite(patch) ? patch : 0,
    ],
    pre,
  };
}

export function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) {
      return pb.nums[i] - pa.nums[i];
    }
  }
  if (pa.pre === pb.pre) return 0;
  // Release version outranks pre-release version.
  if (!pa.pre) return -1;
  if (!pb.pre) return 1;
  return pb.pre.localeCompare(pa.pre);
}

export function matchesPin(record: SkillRecord, pin: PolicyPinEntry): boolean {
  if (pin.version && record.meta.version !== pin.version) {
    return false;
  }
  if (
    pin.sha256 &&
    !record.sha256.toLowerCase().startsWith(pin.sha256.toLowerCase())
  ) {
    return false;
  }
  if (pin.source) {
    const src = pin.source.trim();
    const matchesOrigin = record.origin === src;
    const matchesRoot = resolve(record.rootPath) === resolve(src);
    const matchesDir = resolve(record.dirPath) === resolve(src);
    if (!matchesOrigin && !matchesRoot && !matchesDir) {
      return false;
    }
  }
  return true;
}

export function compareRecordsByPrecedence(
  a: SkillRecord,
  b: SkillRecord,
): number {
  // L0_runtime cannot be shadowed by lower layers unless explicitly pinned.
  const aIsL0 = a.meta.layer === "L0_runtime" ? 1 : 0;
  const bIsL0 = b.meta.layer === "L0_runtime" ? 1 : 0;
  if (aIsL0 !== bIsL0) return bIsL0 - aIsL0;

  const layerDiff = LAYER_RANK[b.meta.layer] - LAYER_RANK[a.meta.layer];
  if (layerDiff !== 0) return layerDiff;

  const priorityDiff = b.meta.priority - a.meta.priority;
  if (priorityDiff !== 0) return priorityDiff;

  const originDiff = ORIGIN_RANK[b.origin] - ORIGIN_RANK[a.origin];
  if (originDiff !== 0) return originDiff;

  const semverDiff = compareSemverDesc(a.meta.version, b.meta.version);
  if (semverDiff !== 0) return semverDiff;

  return a.id.localeCompare(b.id);
}

export function resolvePrecedence(
  records: SkillRecord[],
  policy: SkillsPolicy,
): PrecedenceOutcome {
  const byName = new Map<string, SkillRecord[]>();
  for (const record of records) {
    const bucket = byName.get(record.name);
    if (bucket) bucket.push(record);
    else byName.set(record.name, [record]);
  }

  const disabled: PrecedenceOutcome["disabled"] = [];
  const pinDrifts: PrecedenceOutcome["pinDrifts"] = [];
  const duplicateGroups: PrecedenceOutcome["duplicateGroups"] = [];
  const superseded: PrecedenceOutcome["superseded"] = [];
  const winners: SkillRecord[] = [];
  const pinnedWinners = new Set<string>();

  const sortedNames = [...byName.keys()].sort((a, b) => a.localeCompare(b));
  for (const name of sortedNames) {
    const group = byName.get(name)!;
    if (group.length > 1) {
      const uniqueHashes = new Set(group.map((item) => item.sha256));
      duplicateGroups.push({
        name,
        records: [...group].sort(compareRecordsByPrecedence),
        syncedMirror: uniqueHashes.size === 1,
      });
    }

    const disabledEntry = policy.disabled[name];
    if (disabledEntry) {
      for (const rec of group) {
        disabled.push({
          record: rec,
          ...(disabledEntry.reason ? { reason: disabledEntry.reason } : {}),
        });
      }
      continue;
    }

    const pinEntry = policy.pins[name];
    const ordered = [...group].sort(compareRecordsByPrecedence);
    let winner = ordered[0];

    if (pinEntry) {
      const matched = ordered.filter((rec) => matchesPin(rec, pinEntry));
      if (matched.length > 0) {
        winner = matched[0];
        pinnedWinners.add(winner.id);
      } else {
        pinDrifts.push({
          name,
          pin: pinEntry,
          candidateCount: ordered.length,
        });
      }
    }

    winners.push(winner);
    for (const candidate of ordered) {
      if (candidate.id !== winner.id) {
        superseded.push({
          record: candidate,
          winner,
          reason: "same_name",
        });
      }
    }
  }

  // Check pins targeting undiscovered skills.
  for (const [pinnedName, pinEntry] of Object.entries(policy.pins)) {
    if (!byName.has(pinnedName) && !policy.disabled[pinnedName]) {
      pinDrifts.push({
        name: pinnedName,
        pin: pinEntry,
        candidateCount: 0,
      });
    }
  }

  // Apply cross-skill `supersedes` in descending precedence order so mutual
  // declarations resolve deterministically without cycles.
  winners.sort(compareRecordsByPrecedence);
  const supersededByName = new Map<string, SkillRecord>();

  for (const candidate of winners) {
    if (supersededByName.has(candidate.name)) continue;
    for (const targetName of candidate.meta.supersedes) {
      if (targetName === candidate.name) continue;
      const target = winners.find((item) => item.name === targetName);
      if (!target || supersededByName.has(target.name)) continue;
      const candidateCanShadowL0 =
        candidate.meta.layer === "L0_runtime" ||
        pinnedWinners.has(candidate.id);
      if (target.meta.layer === "L0_runtime" && !candidateCanShadowL0) {
        continue;
      }
      supersededByName.set(target.name, candidate);
    }
  }

  const active: SkillRecord[] = [];
  for (const winner of winners) {
    const byOther = supersededByName.get(winner.name);
    if (byOther) {
      superseded.push({
        record: winner,
        winner: byOther,
        reason: "supersedes",
      });
    } else {
      active.push(winner);
    }
  }

  return {
    active,
    superseded,
    disabled,
    pinDrifts,
    duplicateGroups,
  };
}
