// Pure Chrome version policy: parse `chrome --version` text, compare versions
// and decide whether a major falls inside the tested range.

export type ChromeVersion = {
  major: number;
  minor: number;
  build: number;
  patch: number;
};

export type ChromeSupportLimits = { min?: number; max?: number };

export type ChromeSupport = {
  supported: boolean;
  reason: string;
  testedRange: string;
};

export const DEFAULT_CHROME_MIN_VERSION = 140;
export const DEFAULT_CHROME_MAX_VERSION = 170;

const VERSION_PATTERN =
  /(?:^|[^\d.])(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?(?![\d.])/;

/** Parse `Google Chrome 158.0.8127.36`, `Chromium 158…`, `HeadlessChrome/158…`. */
export function parseChromeVersion(input: unknown): ChromeVersion | null {
  if (typeof input !== "string") return null;
  const match = VERSION_PATTERN.exec(input);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const build = Number(match[3]);
  const patch = match[4] === undefined ? 0 : Number(match[4]);
  if (![major, minor, build, patch].every(Number.isSafeInteger)) return null;
  if (major <= 0) return null;
  return { major, minor, build, patch };
}

function ordinal(version: ChromeVersion): number[] {
  return [version.major, version.minor, version.build, version.patch];
}

/** Lexicographic comparison; -1 when a < b, 0 when equal, 1 when a > b. */
export function compareChromeVersion(
  a: ChromeVersion,
  b: ChromeVersion,
): number {
  const left = ordinal(a);
  const right = ordinal(b);
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index])
      return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function limit(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 9999
    ? parsed
    : fallback;
}

/** Effective major range: explicit options, then environment, then defaults. */
export function chromeVersionLimits(
  env: NodeJS.ProcessEnv = process.env,
  limits: ChromeSupportLimits = {},
): { min: number; max: number } {
  return {
    min:
      limits.min ??
      limit(env.EGO_CHROME_MIN_VERSION, DEFAULT_CHROME_MIN_VERSION),
    max:
      limits.max ??
      limit(env.EGO_CHROME_MAX_VERSION, DEFAULT_CHROME_MAX_VERSION),
  };
}

export function isSupportedChromeVersion(
  version: ChromeVersion | null | undefined,
  limits: ChromeSupportLimits = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return describeChromeSupport(version, limits, env).supported;
}

export function describeChromeSupport(
  version: ChromeVersion | null | undefined,
  limits: ChromeSupportLimits = {},
  env: NodeJS.ProcessEnv = process.env,
): ChromeSupport {
  const { min, max } = chromeVersionLimits(env, limits);
  const testedRange = `${min}-${max}`;
  if (!version)
    return {
      supported: false,
      reason: "Chrome version could not be parsed",
      testedRange,
    };
  if (version.major < min)
    return {
      supported: false,
      reason: `Chrome ${version.major} is older than the tested minimum ${min}`,
      testedRange,
    };
  if (version.major > max)
    return {
      supported: false,
      reason: `Chrome ${version.major} is newer than the tested maximum ${max}`,
      testedRange,
    };
  return {
    supported: true,
    reason: `Chrome ${version.major} is within the tested range ${testedRange}`,
    testedRange,
  };
}

export function formatChromeVersion(version: ChromeVersion | null): string {
  if (!version) return "unknown";
  return `${version.major}.${version.minor}.${version.build}.${version.patch}`;
}
