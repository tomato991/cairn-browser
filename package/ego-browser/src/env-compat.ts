// CAIRN_* is the primary environment prefix. EGO_* stays readable so existing
// scripts keep working, but a user-facing EGO_* key is deprecated.

export type EnvLike = Record<string, string | undefined>;
export type EnvWarn = (message: string) => void;

const CAIRN_PREFIX = "CAIRN_";
const EGO_PREFIX = "EGO_";

// Warnings are emitted once per environment object and key, so the alias pass
// can run from every entry point without repeating itself.
const CONFLICT_WARNED = new WeakMap<object, Set<string>>();
const DEPRECATED_WARNED = new WeakMap<object, Set<string>>();

function setFor(map: WeakMap<object, Set<string>>, env: object): Set<string> {
  let set = map.get(env);
  if (!set) {
    set = new Set();
    map.set(env, set);
  }
  return set;
}

const defaultWarn: EnvWarn = (message) => {
  process.stderr.write(`cairn: ${message}\n`);
};

/**
 * Map every CAIRN_X variable to EGO_X before the harness reads configuration.
 * An existing EGO_X is overridden by CAIRN_X (with a one-time warning); an
 * EGO_X with no CAIRN_ counterpart still works but warns once as deprecated.
 * Idempotent, and safe to call from every entry point.
 */
export function applyCairnEnvAliases(
  env: EnvLike = process.env as EnvLike,
  warn: EnvWarn = defaultWarn,
): void {
  const conflictWarned = setFor(CONFLICT_WARNED, env);

  for (const key of Object.keys(env)) {
    if (!key.startsWith(CAIRN_PREFIX)) continue;
    const value = env[key];
    if (value === undefined) continue;
    const target = `${EGO_PREFIX}${key.slice(CAIRN_PREFIX.length)}`;
    const existing = env[target];
    if (existing === undefined) {
      env[target] = value;
      continue;
    }
    // The alias wrote this value earlier; nothing to do on a repeat pass.
    if (existing === value) continue;
    env[target] = value;
    if (!conflictWarned.has(target)) {
      conflictWarned.add(target);
      warn(`${key} overrides ${target}`);
    }
  }

  const deprecatedWarned = setFor(DEPRECATED_WARNED, env);
  for (const key of Object.keys(env)) {
    if (!key.startsWith(EGO_PREFIX)) continue;
    const suffix = key.slice(EGO_PREFIX.length);
    const cairnKey = `${CAIRN_PREFIX}${suffix}`;
    if (env[key] === undefined) continue;
    if (cairnKey in env) continue;
    if (deprecatedWarned.has(key)) continue;
    deprecatedWarned.add(key);
    warn(
      `${key} is deprecated for user-facing config; use ${cairnKey}`,
    );
  }
}
