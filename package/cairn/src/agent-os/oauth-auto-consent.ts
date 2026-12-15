import { homedir } from "node:os";
import { join } from "node:path";
import {
  appendOAuthConsentAudit,
  evaluateOAuthConsentRequest,
  loadOAuthConsentPolicy,
} from "../security/oauth-consent-policy.js";
type Method = "Page.getNavigationHistory" | "Accessibility.getFullAXTree";
type Cdp = (method: Method) => Promise<any>;
type Options = {
  account: string;
  tainted: boolean;
  dedicatedSpace: boolean;
  home?: string;
  auditPath?: string;
  dependencies?: Parameters<typeof evaluateOAuthConsentRequest>[2];
};
type AxValue = { value?: unknown };
type AxNode = {
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  description?: AxValue;
  properties?: { name: string; value?: AxValue }[];
};
type Result = {
  status: "denied" | "handoff";
  reason: string;
  phase?: "account" | "consent";
};
const google = "https://accounts.google.com";
const accountRoles = new Set(["button", "link", "listitem", "option", "radio"]);
const consentLabels = new Set(["Continue", "Allow", "继续", "允许"]);
const email =
  /[a-zA-Z0-9.!#$%&'+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+/g;
const value = (v?: AxValue) => (typeof v?.value === "string" ? v.value : "");
const field = (n: AxNode, k: string, v: unknown) =>
  n.properties?.some((p) => p.name === k && p.value?.value === v);
const visible = (n: AxNode) => n.ignored === false && !field(n, "hidden", true);
const enabled = (n: AxNode) => visible(n) && !field(n, "disabled", true);
const label = (n: AxNode) => value(n.name) + " " + value(n.description);
const hasEmail = (n: AxNode, account: string) =>
  label(n).toLowerCase().match(email)?.includes(account.toLowerCase()) === true;
async function current(cdp: Cdp) {
  const nav = await cdp("Page.getNavigationHistory");
  const entry =
    Number.isInteger(nav?.currentIndex) && nav.entries?.[nav.currentIndex];
  if (
    !Number.isInteger(entry?.id) ||
    typeof entry.url !== "string" ||
    entry.url.length > 16384
  )
    throw new Error("UNVERIFIED_NAVIGATION");
  return { id: entry.id, url: entry.url as string };
}
// O1 grants eligibility, not authority. This preflight never issues a CDP input command.
export async function inspectOAuthConsentHandoff(
  cdp: Cdp,
  options: Options,
): Promise<Result> {
  const home = options.home ?? homedir();
  const { dependencies, tainted, dedicatedSpace, account } = options;
  const auditPath =
    options.auditPath ?? join(home, ".cairn", "oauth-consent-audit.jsonl");
  let clientId = "",
    redirectUri = "",
    scopes: string[] = [];
  const finish = (result: Result, reason: string): Result => {
    try {
      appendOAuthConsentAudit(
        auditPath,
        {
          clientId,
          redirectUri,
          scopes,
          account,
          decision: result.status === "denied" ? "deny" : "handoff",
          reason,
        },
        dependencies,
      );
    } catch {
      return { status: "denied", reason: "AUDIT_UNAVAILABLE" };
    }
    return result;
  };
  let result: Result;
  let auditReason = "HANDOFF_HUMAN_GATE";
  try {
    if (tainted !== false || dedicatedSpace !== true) {
      result = { status: "denied", reason: "DENY_TAINTED_SPACE" };
      auditReason = result.reason;
    } else {
      const policy = loadOAuthConsentPolicy(
        join(home, ".cairn", "oauth-auto-consent.json"),
        {
          home,
          expectedUid: dependencies?.expectedUid,
        },
      );
      if (policy.enabled === false)
        return finish(
          { status: "denied", reason: policy.reason },
          policy.reason,
        );
      const before = await current(cdp);
      let parsed: URL;
      try {
        parsed = new URL(before.url);
      } catch {
        return finish(
          { status: "denied", reason: "DENY_ORIGIN_PATH" },
          "DENY_ORIGIN_PATH",
        );
      }
      const safeOrigin =
        parsed.origin === google && !parsed.username && !parsed.password;
      const nodes: AxNode[] = safeOrigin
        ? (await cdp("Accessibility.getFullAXTree"))?.nodes
        : [];
      if (safeOrigin) {
        const after = await current(cdp);
        if (before.id !== after.id || before.url !== after.url)
          throw new Error("UNVERIFIED_NAVIGATION");
      }
      const wellFormed =
        Array.isArray(nodes) && nodes.length > 0 && nodes.length <= 4096;
      const active = wellFormed ? nodes.filter(visible) : [];
      const some = (re: RegExp) => active.some((node) => re.test(label(node)));
      const signals = {
        password:
          some(/password|密码/i) ||
          active.some((node) => field(node, "protected", true)),
        mfa: some(/2.step verification|multi.factor|authenticator|双重验证/i),
        otp: some(
          /verification code|one.time (?:code|password)|验证码|\botp\b/i,
        ),
        passkey: some(/passkey|security key|通行密钥/i),
        webauthn: some(/webauthn/i),
        captcha: some(/captcha|verify (?:that )?you are human|人机验证/i),
        unexpectedObstacle:
          safeOrigin &&
          (!active.length ||
            active.some(
              (node) =>
                ["alert", "alertdialog", "dialog"].includes(value(node.role)) ||
                field(node, "modal", true),
            )),
      };
      const verdict = evaluateOAuthConsentRequest(
        policy,
        {
          url: safeOrigin ? before.url : "",
          account,
          tainted,
          dedicatedSpace,
          signals,
        },
        dependencies,
      );
      if (verdict.decision !== "allow") {
        result = {
          status: verdict.decision === "deny" ? "denied" : "handoff",
          reason: verdict.reason,
        };
        auditReason = verdict.reason;
      } else {
        clientId = parsed.searchParams.get("client_id") ?? "";
        redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        scopes = (parsed.searchParams.get("scope") ?? "").split(" ");
        const phase = parsed.pathname.endsWith("/oauthchooseaccount")
          ? "account"
          : "consent";
        const accounts = active.filter((n) => hasEmail(n, account));
        const controls = active.filter(
          (n) =>
            enabled(n) &&
            (phase === "account"
              ? accountRoles.has(value(n.role)) && hasEmail(n, account)
              : value(n.role) === "button" &&
                consentLabels.has(value(n.name).trim())),
        );
        const exact =
          controls.length === 1 &&
          (phase === "account" || accounts.length === 1);
        result = {
          status: "handoff",
          phase,
          reason: exact ? "HANDOFF_HUMAN_GATE" : "AMBIGUOUS_CONTROL",
        };
      }
    }
  } catch {
    result = { status: "handoff", reason: "UNVERIFIED_NAVIGATION_OR_AX" };
  }
  return finish(result, auditReason);
}
