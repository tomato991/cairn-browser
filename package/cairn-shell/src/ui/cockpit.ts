import { type CairnShellAPI, type ShellState, type TabSummary, el, shellApi } from "./shared";

type CockpitMode = "offline" | "loopback" | "blocked";
interface CockpitStatus {
  mode: CockpitMode;
  endpoint: string | null;
  reason: string;
}
interface CockpitQueryResponse {
  ok: boolean;
  mode: CockpitMode;
  reply: string;
  error?: string;
}
interface CockpitShellApi extends CairnShellAPI {
  toggleCockpit?: (open?: boolean) => Promise<boolean>;
  cockpitStatus?: () => Promise<CockpitStatus>;
  cockpitQuery?: (prompt: string) => Promise<CockpitQueryResponse>;
}

const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing cockpit element #${id}`);
  return node as T;
};

const modeBadge = byId<HTMLSpanElement>("cockpit-mode-badge");
const closeBtn = byId<HTMLButtonElement>("cockpit-close-btn");
const openStudioBtn = document.getElementById("open-3d-studio") as HTMLButtonElement | null;
const originChip = byId<HTMLSpanElement>("cockpit-origin-chip");
const tabMeta = byId<HTMLSpanElement>("cockpit-tab-meta");
const transcriptEl = byId<HTMLElement>("cockpit-transcript");
const formEl = byId<HTMLFormElement>("cockpit-form");
const inputEl = byId<HTMLTextAreaElement>("cockpit-input");
const sendBtn = byId<HTMLButtonElement>("cockpit-send-btn");

const MODE_LABELS: Record<CockpitMode, string> = {
  offline: "Offline",
  loopback: "Loopback",
  blocked: "Blocked",
};

const MAX_TRANSCRIPT_MESSAGES = 200;

let latestTheme = "";
let requestSeq = 0;
let inFlightSeq = 0;
let welcomeShown = false;

function api(): CockpitShellApi | undefined {
  return shellApi() as CockpitShellApi | undefined;
}

function sanitizeOrigin(rawUrl: string | undefined): string {
  const url = (rawUrl || "").trim();
  if (!url || url === "about:blank" || url.startsWith("cairn://") || url.startsWith("cairn-ui://") || url.includes("/assets/home.html")) {
    return "Cairn Home";
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") return "Local File";
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : "<invalid-url>";
  } catch {
    return "<invalid-url>";
  }
}

function findActiveTab(state: ShellState): TabSummary | undefined {
  const winId = (state as ShellState & { windowId?: number }).windowId;
  const winTabs = typeof winId === "number"
    ? state.tabs.filter((t) => (t as TabSummary & { windowId?: number }).windowId === winId)
    : state.tabs;
  return winTabs.find((t) => t.tabId === state.activeTabId) ?? winTabs.find((t) => t.active);
}

function renderStatus(status: CockpitStatus): void {
  const mode = status?.mode ?? "offline";
  modeBadge.dataset.mode = mode;
  modeBadge.textContent = MODE_LABELS[mode] ?? "Offline";
  modeBadge.title = status?.reason || MODE_LABELS[mode] || "Offline";
}

function renderState(state: ShellState): void {
  const resolved = state.resolvedTheme || "dark";
  if (latestTheme !== resolved) {
    latestTheme = resolved;
    document.documentElement.setAttribute("data-theme", resolved);
  }
  const winId = (state as ShellState & { windowId?: number }).windowId;
  const winTabs = typeof winId === "number"
    ? state.tabs.filter((t) => (t as TabSummary & { windowId?: number }).windowId === winId)
    : state.tabs;
  const activeTab = findActiveTab(state);
  const origin = sanitizeOrigin(activeTab?.url);
  originChip.textContent = origin;
  originChip.title = origin;
  const tCount = winTabs.length;
  const sCount = state.spaces.length;
  tabMeta.textContent = `${tCount} ${tCount === 1 ? "tab" : "tabs"} · ${sCount} ${sCount === 1 ? "space" : "spaces"}`;
}

function appendMessage(role: "user" | "assistant" | "error", text: string, meta?: string): void {
  while (transcriptEl.children.length >= MAX_TRANSCRIPT_MESSAGES) {
    const oldest = transcriptEl.firstElementChild ?? transcriptEl.children[0];
    if (!oldest) break;
    oldest.remove();
  }
  const card = el("article", "cockpit-msg", undefined, { "data-role": role });
  const head = el("div", "cockpit-msg-head");
  const roleEl = el("span", "cockpit-msg-role", role === "user" ? "You" : role === "error" ? "Blocked" : "Cockpit");
  head.appendChild(roleEl);
  if (meta) {
    head.appendChild(el("span", "cockpit-msg-meta", meta));
  }
  const body = el("p", "cockpit-msg-body", text);
  card.append(head, body);
  transcriptEl.appendChild(card);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

function showWelcome(status: CockpitStatus): void {
  if (welcomeShown) return;
  welcomeShown = true;
  const modeLabel = MODE_LABELS[status.mode] ?? "Offline";
  const intro = status.mode === "loopback"
    ? `Connected to loopback bridge (${status.endpoint ?? "local"}). Only sanitized tab origin and title are shared.`
    : status.mode === "blocked"
      ? `Loopback bridge blocked (${status.reason}). Local slash commands remain available with zero network I/O.`
      : "Offline local mode active (zero network I/O). Use /help, /status, /tabs, /spaces, or /theme <name>.";
  appendMessage("assistant", intro, modeLabel);
}

async function submitPrompt(rawPrompt: string): Promise<void> {
  const prompt = rawPrompt.trim();
  if (!prompt) return;
  const bridge = api();
  if (!bridge?.cockpitQuery) return;

  const seq = ++requestSeq;
  inFlightSeq = seq;
  sendBtn.disabled = true;
  transcriptEl.setAttribute("aria-busy", "true");
  appendMessage("user", prompt);

  try {
    const res = await bridge.cockpitQuery(prompt);
    if (seq !== requestSeq) return;
    const modeTag = MODE_LABELS[res?.mode ?? "offline"] ?? "Offline";
    appendMessage(res?.ok ? "assistant" : "error", res?.reply || "No response.", modeTag);
    if (bridge.cockpitStatus) {
      try {
        const nextStatus = await bridge.cockpitStatus();
        if (seq === requestSeq) renderStatus(nextStatus);
      } catch { /* Keep existing status badge. */ }
    }
  } catch (err) {
    if (seq !== requestSeq) return;
    const msg = err instanceof Error ? err.message : String(err);
    appendMessage("error", `Cockpit error: ${msg}`, "Error");
  } finally {
    if (seq === inFlightSeq) {
      inFlightSeq = 0;
      sendBtn.disabled = false;
      transcriptEl.setAttribute("aria-busy", "false");
      inputEl.focus();
    }
  }
}

closeBtn.addEventListener("click", () => {
  void api()?.toggleCockpit?.(false);
});

openStudioBtn?.addEventListener("click", () => {
  void api()?.newTab?.("cairn://3d");
});

for (const id of ["cmd-status", "cmd-tabs", "cmd-spaces", "cmd-help"]) {
  const btn = document.getElementById(id);
  btn?.addEventListener("click", () => {
    const cmd = btn.getAttribute("data-cmd") || btn.textContent || "";
    if (cmd) void submitPrompt(cmd);
  });
}

formEl.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const prompt = inputEl.value;
  if (!prompt.trim()) return;
  inputEl.value = "";
  void submitPrompt(prompt);
});

inputEl.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    const prompt = inputEl.value;
    if (!prompt.trim()) return;
    inputEl.value = "";
    void submitPrompt(prompt);
  } else if (ev.key === "Escape") {
    ev.preventDefault();
    void api()?.toggleCockpit?.(false);
  }
});

window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    ev.preventDefault();
    void api()?.toggleCockpit?.(false);
  }
});

async function init(): Promise<void> {
  const bridge = api();
  if (!bridge) return;
  bridge.onState?.(renderState);
  try {
    const [state, status] = await Promise.all([
      bridge.getState(),
      bridge.cockpitStatus ? bridge.cockpitStatus() : Promise.resolve<CockpitStatus>({ mode: "offline", endpoint: null, reason: "Offline local mode" }),
    ]);
    renderState(state);
    if (requestSeq === 0) {
      renderStatus(status);
      showWelcome(status);
    }
  } catch {
    renderStatus({ mode: "offline", endpoint: null, reason: "Offline local mode" });
  }
}

void init();
