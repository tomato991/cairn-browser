import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { auditSkillDirectory } from "../supply-chain/auditor.js";
import type {
  SecurityFinding,
  SupplyChainVerdict,
} from "../supply-chain/types.js";
import {
  estimateTokens,
  parseSkillDocument,
  VALID_SKILL_LAYERS,
} from "./frontmatter.js";
import type {
  ScanSkillsOptions,
  SkillGovernanceMeta,
  SkillLayer,
  SkillOrigin,
  SkillRecord,
  SkillReferenceEntry,
  SkillRootSpec,
} from "./types.js";

function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      const str = asString(item);
      if (str && !seen.has(str)) {
        seen.add(str);
        out.push(str);
      }
    }
    return out;
  }
  if (typeof value === "string") {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const part of value.split(",")) {
      const str = part.trim();
      if (str && !seen.has(str)) {
        seen.add(str);
        out.push(str);
      }
    }
    return out;
  }
  return [];
}

function normalizeTriggers(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const norm = item.trim().toLowerCase().replace(/\s+/g, " ");
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function inferLayer(
  name: string,
  origin: SkillOrigin,
  metaObj: Record<string, unknown>,
): SkillLayer {
  const bootstrap = asString(metaObj.bootstrap);
  if (
    name === "cairn-browser" ||
    name === "ego-browser" ||
    bootstrap === "true"
  ) {
    return "L0_runtime";
  }
  if (origin === "workspace" || origin === "user") {
    return "L4_project";
  }
  if (
    name === "cairn-3d-toolchain" ||
    name === "cairn-video-studio" ||
    name === "cairn-3d-studio" ||
    /-toolchain$|-studio$|-platform$/.test(name)
  ) {
    return "L1_platform";
  }
  if (
    name === "cairn-fight-director" ||
    /-director$|-orchestrator$|-workflow$/.test(name)
  ) {
    return "L2_orchestration";
  }
  return "L3_domain";
}

function inferDomain(name: string, description: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("browser")) return "browser";
  if (
    lower.includes("camera") ||
    lower.includes("video") ||
    lower.includes("fight-director")
  ) {
    return lower.includes("camera") ? "video-camera" : "video";
  }
  if (lower.startsWith("threejs-") || lower.includes("3d")) return "3d";
  const desc = description.toLowerCase();
  if (/\bthree\.?js\b|\bwebgl\b|\bwebgpu\b|\bblender\b/.test(desc)) return "3d";
  if (/\bvideo\b|\bcamera\b|\bffmpeg\b/.test(desc)) return "video";
  if (/\bbrowser\b|\bcdp\b/.test(desc)) return "browser";
  return "general";
}

export function inferOriginFromPath(
  rootPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): SkillOrigin {
  const resolvedRoot = resolve(rootPath).replace(/\\/g, "/");
  const resolvedCwd = resolve(cwd).replace(/\\/g, "/");
  const home = resolve(env.HOME?.trim() || homedir()).replace(/\\/g, "/");

  if (/\/plugins\/[^/]+\/skills(?:\/|$)/.test(resolvedRoot)) {
    return "plugin";
  }
  if (
    resolvedRoot.includes("/agent-skills") ||
    resolvedRoot.includes("/bundled")
  ) {
    return "bundled";
  }
  if (
    resolvedRoot.startsWith(`${resolvedCwd}/.agents/`) ||
    resolvedRoot.startsWith(`${resolvedCwd}/.claude/`) ||
    resolvedRoot === `${resolvedCwd}/.agents/skills` ||
    resolvedRoot === `${resolvedCwd}/.claude/skills`
  ) {
    return "workspace";
  }
  if (
    resolvedRoot.startsWith(`${home}/.agents/`) ||
    resolvedRoot.startsWith(`${home}/.claude/`) ||
    resolvedRoot.startsWith(`${home}/.config/`)
  ) {
    return "user";
  }
  return "repo";
}

export async function discoverDefaultRoots(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<SkillRootSpec[]> {
  const resolvedCwd = resolve(cwd);
  const home = resolve(env.HOME?.trim() || homedir());
  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
    ? resolve(env.XDG_CONFIG_HOME.trim())
    : join(home, ".config");

  const candidates: SkillRootSpec[] = [
    { path: join(resolvedCwd, ".agents", "skills"), origin: "workspace" },
    { path: join(resolvedCwd, ".claude", "skills"), origin: "workspace" },
    { path: join(home, ".agents", "skills"), origin: "user" },
    { path: join(home, ".claude", "skills"), origin: "user" },
    { path: join(xdgConfig, "cairn", "skills"), origin: "user" },
    { path: join(resolvedCwd, "skills"), origin: "repo" },
  ];

  const pluginsDir = join(resolvedCwd, "plugins");
  if (existsSync(pluginsDir)) {
    try {
      const entries = await readdir(pluginsDir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (!entry.isDirectory()) continue;
        const pluginSkills = join(pluginsDir, entry.name, "skills");
        if (existsSync(pluginSkills)) {
          candidates.push({ path: pluginSkills, origin: "plugin" });
        }
      }
    } catch {
      // Ignore unreadable plugins directory during discovery.
    }
  }

  const out: SkillRootSpec[] = [];
  const seen = new Set<string>();
  for (const cand of candidates) {
    const abs = resolve(cand.path);
    if (seen.has(abs) || !existsSync(abs)) continue;
    seen.add(abs);
    out.push({ path: abs, origin: cand.origin });
  }
  return out;
}

async function collectReferenceFiles(
  skillDir: string,
): Promise<Array<{ relPath: string; absPath: string; raw: Buffer }>> {
  const refsRoot = join(skillDir, "references");
  if (!existsSync(refsRoot)) return [];

  const found: Array<{ relPath: string; absPath: string; raw: Buffer }> = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        const relPath = relative(skillDir, full).replace(/\\/g, "/");
        const raw = await readFile(full);
        found.push({ relPath, absPath: full, raw });
      }
    }
  }
  await walk(refsRoot);
  found.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return found;
}

function buildGovernanceMeta(
  data: Record<string, unknown>,
  name: string,
  description: string,
  origin: SkillOrigin,
  parseErrors: string[],
): SkillGovernanceMeta {
  const nestedRaw = data.metadata;
  const nested =
    nestedRaw && typeof nestedRaw === "object" && !Array.isArray(nestedRaw)
      ? (nestedRaw as Record<string, unknown>)
      : {};

  const pick = (snakeKey: string, camelKey?: string): unknown => {
    if (Object.prototype.hasOwnProperty.call(data, snakeKey)) {
      return data[snakeKey];
    }
    if (camelKey && Object.prototype.hasOwnProperty.call(data, camelKey)) {
      return data[camelKey];
    }
    if (Object.prototype.hasOwnProperty.call(nested, snakeKey)) {
      return nested[snakeKey];
    }
    if (camelKey && Object.prototype.hasOwnProperty.call(nested, camelKey)) {
      return nested[camelKey];
    }
    return undefined;
  };

  const version = asString(pick("version")) ?? "0.0.0";
  const rawLayer = asString(pick("layer"));
  let layer: SkillLayer;
  let layerInferred = false;
  if (rawLayer) {
    if (VALID_SKILL_LAYERS.has(rawLayer as SkillLayer)) {
      layer = rawLayer as SkillLayer;
    } else {
      parseErrors.push(`invalid governance layer "${rawLayer}"`);
      layer = inferLayer(name, origin, nested);
      layerInferred = true;
    }
  } else {
    layer = inferLayer(name, origin, nested);
    layerInferred = true;
  }

  const domain = asString(pick("domain")) ?? inferDomain(name, description);

  const rawPriority = pick("priority");
  let priority = 0;
  if (rawPriority !== undefined && rawPriority !== "") {
    const parsedNum = Number(rawPriority);
    if (Number.isFinite(parsedNum)) {
      priority = parsedNum;
    } else {
      parseErrors.push(`invalid numeric priority "${String(rawPriority)}"`);
    }
  }

  const triggers = normalizeTriggers(asStringList(pick("triggers")));
  const conflictsWith = asStringList(pick("conflicts_with", "conflictsWith"));
  const supersedes = asStringList(pick("supersedes"));
  const defersTo = asStringList(pick("defers_to", "defersTo"));
  const composesWith = asStringList(pick("composes_with", "composesWith"));
  const exclusiveGroup = asString(pick("exclusive_group", "exclusiveGroup"));
  const license = asString(pick("license"));
  const requiresBackends = asStringList(
    pick("requires_backends", "requiresBackends") ?? pick("requires-backends"),
  );

  return {
    version,
    layer,
    layerInferred,
    domain,
    priority,
    triggers,
    conflictsWith,
    supersedes,
    defersTo,
    composesWith,
    ...(exclusiveGroup ? { exclusiveGroup } : {}),
    ...(license ? { license } : {}),
    ...(requiresBackends.length > 0 ? { requiresBackends } : {}),
  };
}

export async function scanSkills(
  options: ScanSkillsOptions = {},
): Promise<{ scannedRoots: string[]; records: SkillRecord[] }> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  let rootSpecs: SkillRootSpec[];
  if (options.roots && options.roots.length > 0) {
    rootSpecs = options.roots.map((item) =>
      typeof item === "string"
        ? {
            path: resolve(cwd, item),
            origin: inferOriginFromPath(resolve(cwd, item), cwd, env),
          }
        : { path: resolve(cwd, item.path), origin: item.origin },
    );
  } else {
    rootSpecs = await discoverDefaultRoots(cwd, env);
  }

  const scannedRoots: string[] = [];
  const records: SkillRecord[] = [];
  let recordIdx = 0;

  for (const rootSpec of rootSpecs) {
    scannedRoots.push(rootSpec.path);
    if (!existsSync(rootSpec.path)) continue;
    let rootStat;
    try {
      rootStat = await stat(rootSpec.path);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory()) continue;

    const entries = await readdir(rootSpec.path, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name === ".git") continue;

      const dirPath = join(rootSpec.path, entry.name);
      const skillFilePath = join(dirPath, "SKILL.md");
      if (!existsSync(skillFilePath)) continue;

      const rawBuffer = await readFile(skillFilePath);
      const rawText = rawBuffer.toString("utf8");
      const parsed = parseSkillDocument(rawText);
      const parseErrors = [...parsed.parseErrors];

      const rawName = asString(parsed.data.name);
      const rawDesc = asString(parsed.data.description);
      const name = rawName ?? basename(dirPath);
      if (!rawName) {
        parseErrors.push("missing required frontmatter field 'name'");
      }
      if (!rawDesc) {
        parseErrors.push("missing required frontmatter field 'description'");
      }
      const description = rawDesc ?? "";

      const refFiles = await collectReferenceFiles(dirPath);
      const hash = createHash("sha256");
      hash.update("SKILL.md\0");
      hash.update(rawBuffer);
      for (const refFile of refFiles) {
        hash.update(`\0${refFile.relPath}\0`);
        hash.update(refFile.raw);
      }
      const sha256 = hash.digest("hex");

      const references: SkillReferenceEntry[] = refFiles.map((ref) => ({
        relPath: ref.relPath,
        bytes: ref.raw.byteLength,
        estTokens: estimateTokens(ref.raw.toString("utf8")),
      }));

      const brokenReferences: string[] = [];
      for (const relLink of parsed.referenceLinks) {
        const resolvedRef = resolve(dirPath, relLink);
        const insideDir =
          resolvedRef.startsWith(`${resolve(dirPath)}/`) ||
          resolvedRef.startsWith(`${resolve(dirPath)}\\`);
        if (!insideDir || !existsSync(resolvedRef)) {
          brokenReferences.push(relLink);
        }
      }

      const meta = buildGovernanceMeta(
        parsed.data,
        name,
        description,
        rootSpec.origin,
        parseErrors,
      );

      const bodyBytes = Buffer.byteLength(parsed.body, "utf8");
      const estTokens = estimateTokens(rawText);
      const id = `${name}@${sha256.slice(0, 12)}#${recordIdx++}`;

      let securityVerdict: SupplyChainVerdict;
      let securityFindings: SecurityFinding[];
      try {
        const secReport = await auditSkillDirectory(dirPath, name);
        securityVerdict = secReport.verdict;
        securityFindings = secReport.findings;
      } catch (error: unknown) {
        securityVerdict = "BLOCK";
        securityFindings = [
          {
            code: "SECURITY_AUDIT_ERROR",
            verdict: "BLOCK",
            targetKind: "skill",
            targetId: name,
            filePath: dirPath,
            message: error instanceof Error ? error.message : String(error),
          },
        ];
      }
      const securityBlocked =
        securityVerdict === "BLOCK" || securityVerdict === "QUARANTINE";

      records.push({
        id,
        name,
        description,
        origin: rootSpec.origin,
        rootPath: rootSpec.path,
        dirPath: dirname(skillFilePath),
        skillFilePath,
        sha256,
        meta,
        references,
        headings: parsed.headings,
        bodyBytes,
        estTokens,
        parseErrors,
        brokenReferences,
        ...(meta.requiresBackends
          ? { requiresBackends: meta.requiresBackends }
          : {}),
        securityVerdict,
        securityFindings,
        securityBlocked,
      });
    }
  }

  return { scannedRoots, records };
}
