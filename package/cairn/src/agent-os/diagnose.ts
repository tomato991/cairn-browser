import { isDangerousObstacleText, probeObstacles } from "./intent-act.js";
import type {
  AgentPageBridge,
  DiagnoseResult,
  HumanGateInfo,
  ObstacleInfo,
  RecommendedCall,
  StepRecord,
} from "./types.js";

const DEFAULT_HISTORY_CAP = 50;

export class SpaceActionHistory {
  private readonly capacity: number;
  private readonly spaces = new Map<
    string,
    { slots: StepRecord[]; head: number }
  >();

  constructor(capacity = DEFAULT_HISTORY_CAP) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  record(spaceKey: string, step: StepRecord): void {
    const key = String(spaceKey || "default");
    const ring = this.spaces.get(key);
    const copy = { ...step };
    if (!ring) {
      this.spaces.set(key, { slots: [copy], head: 0 });
    } else if (ring.slots.length === this.capacity) {
      ring.slots[ring.head] = copy;
      ring.head = (ring.head + 1) % this.capacity;
    } else {
      ring.slots.push(copy);
    }
  }

  recent(spaceKey: string, limit?: number): StepRecord[] {
    const key = String(spaceKey || "default");
    const ring = this.spaces.get(key);
    if (!ring) return [];
    const { slots, head } = ring;
    const start =
      limit !== undefined && limit >= 0
        ? Math.floor(Math.max(0, slots.length - limit))
        : 0;
    const result = new Array<StepRecord>(slots.length - start);
    for (let i = start; i < slots.length; i++) {
      result[i - start] = slots[(head + i) % slots.length];
    }
    return result;
  }

  clear(spaceKey: string): void {
    this.spaces.delete(String(spaceKey || "default"));
  }
}

interface ProbedDiagnosticSignals {
  bodyText: string;
  iframeSrcs: string[];
  hasCaptchaElement: boolean;
  hasPasswordField: boolean;
  hasOtpInput: boolean;
  hasCardInput: boolean;
  validationErrors: string[];
  invalidFieldNames: string[];
}

const PROBE_DIAGNOSE_SCRIPT = `(() => {
  const isVisible = (el) => {
    const s = window.getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const bodyText = (document.body ? (document.body.innerText || document.body.textContent || "") : "").replace(/\\s+/g, " ").trim().slice(0, 6000);
  const iframeSrcs = Array.from(document.querySelectorAll("iframe")).map((f) => (f.getAttribute("src") || "") + " " + (f.getAttribute("title") || "")).filter(Boolean);
  const hasCaptchaElement = Boolean(
    document.querySelector('.g-recaptcha, #recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], [id*="captcha" i], [class*="captcha" i]')
  );
  const inputs = Array.from(document.querySelectorAll("input, select, textarea"));
  const hasPasswordField = inputs.some((el) => isVisible(el) && (el.getAttribute("type") || "").toLowerCase() === "password");
  const hasOtpInput = inputs.some((el) => {
    if (!isVisible(el)) return false;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    const nm = (el.getAttribute("name") || "") + " " + (el.id || "") + " " + (el.getAttribute("placeholder") || "");
    return ac === "one-time-code" || /\\b(otp|2fa|mfa|totp|verification.?code|pin)\\b/i.test(nm);
  });
  const hasCardInput = inputs.some((el) => {
    if (!isVisible(el)) return false;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    const nm = (el.getAttribute("name") || "") + " " + (el.id || "") + " " + (el.getAttribute("placeholder") || "");
    return ac.startsWith("cc-") || /\\b(card.?number|cvv|cvc|expir|credit.?card)\\b/i.test(nm);
  });

  const validationErrors = [];
  const invalidFieldNames = [];
  for (const el of Array.from(document.querySelectorAll('[aria-invalid="true"], .error, .invalid-feedback, [role="alert"]'))) {
    if (!isVisible(el)) continue;
    const msg = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (msg && !validationErrors.includes(msg)) validationErrors.push(msg);
    const name = el.getAttribute("name") || el.id || el.getAttribute("aria-label") || "";
    if (name && !invalidFieldNames.includes(name)) invalidFieldNames.push(name);
  }
  for (const el of inputs) {
    if (typeof el.validationMessage === "string" && el.validationMessage.trim()) {
      const name = el.getAttribute("name") || el.id || el.getAttribute("aria-label") || "field";
      const entry = name + ": " + el.validationMessage.trim();
      if (!validationErrors.includes(entry)) validationErrors.push(entry);
      if (!invalidFieldNames.includes(name)) invalidFieldNames.push(name);
    }
  }
  return { bodyText, iframeSrcs, hasCaptchaElement, hasPasswordField, hasOtpInput, hasCardInput, validationErrors, invalidFieldNames };
})()`;

export function detectHumanGateFromSignals(
  signals: ProbedDiagnosticSignals,
  title: string,
  url: string,
): HumanGateInfo | undefined {
  const combined = `${title} ${signals.bodyText}`.slice(0, 6000);
  const iframeJoined = signals.iframeSrcs.join(" ");

  if (
    signals.hasCaptchaElement ||
    /recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com|arkoselabs|funcaptcha/i.test(
      iframeJoined,
    ) ||
    /\b(verify you are human|are you a robot|i am not a robot|complete the captcha|security challenge|checking your browser|cloudflare turnstile|hcaptcha|recaptcha)\b/i.test(
      combined,
    )
  ) {
    return {
      detected: true,
      kind: "captcha",
      reason:
        "CAPTCHA or human verification challenge detected; hand off to a human operator to complete verification.",
      recommendedAction: "handoff",
    };
  }

  if (
    signals.hasOtpInput ||
    /\b(two[- ]factor|2fa|multi[- ]factor|mfa|enter (the )?(6-digit )?verification code|authenticator code|one[- ]time password|enter otp|sms code)\b/i.test(
      combined,
    )
  ) {
    return {
      detected: true,
      kind: "mfa",
      reason:
        "Multi-factor / one-time verification code challenge requires human input.",
      recommendedAction: "handoff",
    };
  }

  if (
    /\b(authorize application|grant access|oauth|allow .+ to access your account|consent screen)\b/i.test(
      combined,
    )
  ) {
    return {
      detected: true,
      kind: "oauth_consent",
      reason: "OAuth consent approval requires explicit human authorization.",
      recommendedAction: "handoff",
    };
  }

  if (
    signals.hasCardInput ||
    (/\b(confirm purchase|complete payment|pay now|place order|billing details|credit card)\b/i.test(
      combined,
    ) &&
      /checkout|pay|billing|order/i.test(`${url} ${title} ${combined}`))
  ) {
    return {
      detected: true,
      kind: "payment",
      reason:
        "Payment or purchase confirmation gate requires explicit human review and completion.",
      recommendedAction: "handoff",
    };
  }

  if (
    signals.hasPasswordField &&
    /\b(sign in to continue|log in to continue|session expired|authentication required|please sign in)\b/i.test(
      combined,
    )
  ) {
    return {
      detected: true,
      kind: "login_required",
      reason:
        "Authentication wall requires human sign-in or configured credential handoff.",
      recommendedAction: "handoff",
    };
  }

  return undefined;
}

export function detectStuckLoop(
  records: StepRecord[],
  currentUrl: string,
): { loopDetected: boolean; loopSummary?: string } {
  if (records.length < 2) {
    return { loopDetected: false };
  }

  const last = records[records.length - 1];
  const prev = records[records.length - 2];

  // Rule 1: >= 2 identical consecutive failed actions
  if (
    !last.ok &&
    !prev.ok &&
    last.action === prev.action &&
    (last.target || "") === (prev.target || "")
  ) {
    let streak = 2;
    for (let i = records.length - 3; i >= 0; i -= 1) {
      const r = records[i];
      if (
        !r.ok &&
        r.action === last.action &&
        (r.target || "") === (last.target || "")
      ) {
        streak += 1;
      } else {
        break;
      }
    }
    return {
      loopDetected: true,
      loopSummary: `${streak} consecutive failed "${last.action}" calls on ${last.target || "(no target)"} (${last.error || last.errorCode || "error"})`,
    };
  }

  // Rule 2: >= 3 repeated calls to the same target/action on the same URL without URL change
  if (records.length >= 3) {
    const tail = records.slice(-5);
    const sameUrl = tail.filter((r) => r.url === currentUrl);
    const counts = new Map<string, number>();
    for (const r of sameUrl) {
      const sig = `${r.action}::${r.target || ""}`;
      counts.set(sig, (counts.get(sig) || 0) + 1);
    }
    for (const [sig, count] of counts.entries()) {
      if (count >= 3) {
        const [action, target] = sig.split("::");
        return {
          loopDetected: true,
          loopSummary: `${count} repeated "${action}" calls on ${target || "(no target)"} without leaving ${currentUrl}`,
        };
      }
    }
  }

  return { loopDetected: false };
}

export async function diagnosePage(
  bridge: AgentPageBridge,
  options: { spaceKey?: string; history?: SpaceActionHistory } = {},
): Promise<DiagnoseResult> {
  const [url, title] = await Promise.all([
    bridge.url().catch(() => ""),
    bridge.title().catch(() => ""),
  ]);

  let signals: ProbedDiagnosticSignals = {
    bodyText: "",
    iframeSrcs: [],
    hasCaptchaElement: false,
    hasPasswordField: false,
    hasOtpInput: false,
    hasCardInput: false,
    validationErrors: [],
    invalidFieldNames: [],
  };

  try {
    const probed = await bridge.evaluate<ProbedDiagnosticSignals>(
      PROBE_DIAGNOSE_SCRIPT,
    );
    if (probed && typeof probed === "object") {
      signals = {
        ...signals,
        ...probed,
        iframeSrcs: Array.isArray(probed.iframeSrcs) ? probed.iframeSrcs : [],
        validationErrors: Array.isArray(probed.validationErrors)
          ? probed.validationErrors
          : [],
        invalidFieldNames: Array.isArray(probed.invalidFieldNames)
          ? probed.invalidFieldNames
          : [],
      };
    }
  } catch {
    try {
      const snap = await bridge.snapshot({ mode: "compact" });
      signals.bodyText =
        typeof snap === "string" ? snap : JSON.stringify(snap ?? "");
    } catch {
      signals.bodyText = "";
    }
  }

  const probedObstacles = await probeObstacles(bridge);
  const obstacles: ObstacleInfo[] = probedObstacles.map((o) => ({
    id: o.id,
    kind: o.kind,
    label: o.label,
    ...(o.dismissTarget ? { dismissTarget: o.dismissTarget } : {}),
    ...(o.dismissLabel ? { dismissLabel: o.dismissLabel } : {}),
    safeToAutoDismiss:
      !isDangerousObstacleText(`${o.label} ${o.text || ""}`) &&
      Boolean(o.dismissTarget),
    confidence: o.confidence,
    ...(o.bounds ? { bounds: o.bounds } : {}),
  }));

  const networkErrors: Array<{ url: string; status: number; method: string }> =
    [];
  if (bridge.network) {
    try {
      const log = await bridge.network();
      for (const entry of log?.entries || []) {
        if (typeof entry.status === "number" && entry.status >= 400) {
          networkErrors.push({
            url: entry.url,
            status: entry.status,
            method: entry.method,
          });
        }
      }
    } catch {
      // ignore network inspection errors
    }
  }

  const historyRecords =
    options.history && options.spaceKey
      ? options.history.recent(options.spaceKey)
      : options.history
        ? options.history.recent("default")
        : [];
  const recentFailures = historyRecords.filter((r) => !r.ok).slice(-10);
  const loop = detectStuckLoop(historyRecords, url);
  const humanGate = detectHumanGateFromSignals(signals, title, url);

  const recommendedNextCalls: RecommendedCall[] = [];
  let status: DiagnoseResult["status"] = "healthy";
  let rootCause =
    "Page appears healthy with no detected blockers, loops, or validation errors.";

  const hasSafeObstacles = obstacles.some((o) => o.safeToAutoDismiss);
  const hasAuthHttpError = networkErrors.some(
    (e) => e.status === 401 || e.status === 403,
  );
  const hasRateLimitError = networkErrors.some((e) => e.status === 429);
  const hasServerError = networkErrors.some((e) => e.status >= 500);

  if (humanGate?.detected) {
    status = "human_gate";
    rootCause = humanGate.reason;
    recommendedNextCalls.push({
      tool: "task_space",
      arguments: {
        action: "handoff",
        ...(options.spaceKey ? { space: options.spaceKey } : {}),
        reason: humanGate.reason,
      },
      reason: `Escalate ${humanGate.kind} challenge to the user via handoff`,
    });
  } else if (loop.loopDetected) {
    status = "stuck";
    rootCause =
      loop.loopSummary || "Repeated actions without progress detected.";
    if (hasSafeObstacles) {
      recommendedNextCalls.push({
        tool: "diagnose",
        arguments: { action: "clear_obstacles" },
        reason: "Clear blocking overlays before retrying the stalled action",
      });
    }
    recommendedNextCalls.push({
      tool: "sense_page",
      arguments: { profile: "balanced", autoDismiss: true },
      reason: "Re-orient on current DOM state and refresh semantic targets",
    });
    if (recentFailures.length >= 2) {
      recommendedNextCalls.push({
        tool: "task_space",
        arguments: {
          action: "handoff",
          reason: `Automation stuck: ${rootCause}`,
        },
        reason: "Hand off to human operator if page remains unresponsive",
      });
    }
  } else if (obstacles.length > 0) {
    status = "blocked";
    rootCause = `Detected ${obstacles.length} blocking overlay(s) (${obstacles[0].kind}: "${obstacles[0].label.slice(0, 60)}").`;
    if (hasSafeObstacles) {
      recommendedNextCalls.push({
        tool: "diagnose",
        arguments: { action: "clear_obstacles" },
        reason: "Safely dismiss non-destructive cookie/promo overlays",
      });
      recommendedNextCalls.push({
        tool: "act",
        arguments: { kind: "click", intent: "primary CTA", autoDismiss: true },
        reason: "Retry intended interaction with autoDismiss enabled",
      });
    } else {
      recommendedNextCalls.push({
        tool: "task_space",
        arguments: {
          action: "handoff",
          reason: "Safety-gated modal overlay requires human decision",
        },
        reason: "Overlay contains sensitive terms and was not auto-dismissed",
      });
    }
  } else if (signals.validationErrors.length > 0 || networkErrors.length > 0) {
    status = hasAuthHttpError ? "blocked" : "degraded";
    const causes: string[] = [];
    if (signals.validationErrors.length > 0) {
      causes.push(
        `${signals.validationErrors.length} form validation error(s): ${signals.validationErrors[0]}`,
      );
      const fixFields: Record<string, string> = {};
      for (const name of signals.invalidFieldNames.slice(0, 5)) {
        fixFields[name] = "<corrected_value>";
      }
      recommendedNextCalls.push({
        tool: "fill_form",
        arguments: {
          data:
            Object.keys(fixFields).length > 0
              ? fixFields
              : { field: "<corrected_value>" },
          submit: true,
        },
        reason: `Correct validation errors (${signals.validationErrors.join("; ")})`,
      });
    }
    if (hasAuthHttpError) {
      causes.push("HTTP 401/403 authentication/authorization error");
      recommendedNextCalls.push({
        tool: "task_space",
        arguments: {
          action: "handoff",
          reason:
            "HTTP 401/403 received; user sign-in or re-authorization required",
        },
        reason: "Hand off to user for authentication",
      });
    }
    if (hasRateLimitError) {
      causes.push("HTTP 429 rate-limit response");
      recommendedNextCalls.push({
        tool: "wait",
        arguments: { for: "timeout", value: 5000 },
        reason: "Back off briefly before retrying rate-limited requests",
      });
    }
    if (hasServerError) {
      causes.push("HTTP 5xx upstream server error");
      recommendedNextCalls.push({
        tool: "wait",
        arguments: { for: "settle", timeout: 3000 },
        reason: "Wait and retry or check upstream page state after 5xx error",
      });
    }
    rootCause = causes.join("; ");
  } else {
    recommendedNextCalls.push({
      tool: "sense_page",
      arguments: { profile: "lite" },
      reason: "Page is healthy; inspect semantic affordances for the next step",
    });
  }

  return {
    status,
    url,
    title,
    loopDetected: loop.loopDetected,
    ...(loop.loopSummary ? { loopSummary: loop.loopSummary } : {}),
    ...(humanGate ? { humanGate } : {}),
    obstacles,
    validationErrors: signals.validationErrors,
    networkErrors: networkErrors.slice(-10),
    recentFailures,
    rootCause,
    recommendedNextCalls,
  };
}
