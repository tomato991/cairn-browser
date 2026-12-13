import type { ManagedPage, PageLedger } from "./page-ledger.js";

type DiscoveryTab = {
  targetId: string;
  openerId?: string;
  url?: string;
};

type PageNotice = {
  page: ManagedPage;
  openerLabel: string | undefined;
  url: string | undefined;
};

/** Compare two snapshots without retaining indexes beyond this reconciliation. */
export function discoveredPageNotices(
  before: Pick<PageLedger, "pages">,
  after: Pick<PageLedger, "pages">,
  tabs: readonly DiscoveryTab[],
): PageNotice[] {
  const labels = Object.keys(after.pages);
  const ids: string[] = [];
  const notices: PageNotice[] = [];
  let known: Set<string> | undefined;
  for (const label of labels) {
    const entry = after.pages[label];
    const targetId = entry.targetId;
    ids.push(targetId);
    // Most rounds keep every label. Only build a set if a target may
    // have moved to a different label or may be new.
    if (
      Object.hasOwn(before.pages, label) &&
      before.pages[label].targetId === targetId
    ) {
      continue;
    }
    known ??= new Set(Object.values(before.pages).map((page) => page.targetId));
    if (known.has(targetId)) continue;
    const page: ManagedPage = { label, targetId, openedBy: entry.openedBy };
    if ("refs" in entry) page.refs = entry.refs;
    notices.push({ page, openerLabel: undefined, url: undefined });
  }
  if (!notices.length) return notices;

  // A single popup needs only one pass, without allocating two maps.
  if (notices.length === 1) {
    const notice = notices[0];
    for (const tab of tabs) {
      if (tab.targetId !== notice.page.targetId) continue;
      notice.url = tab.url;
      if (typeof tab.openerId === "string") {
        const index = ids.indexOf(tab.openerId);
        if (index !== -1) notice.openerLabel = labels[index];
      }
      break;
    }
    return notices;
  }

  // Keep the first tab and first label, including openers later in the batch.
  const tabByTarget = new Map<string, DiscoveryTab>();
  for (const tab of tabs) {
    const id = tab.targetId;
    if (!tabByTarget.has(id)) tabByTarget.set(id, tab);
  }
  const labelByTarget = new Map<string, string>();
  for (let i = 0; i < ids.length; i++) {
    if (!labelByTarget.has(ids[i])) labelByTarget.set(ids[i], labels[i]);
  }
  for (const notice of notices) {
    const tab = tabByTarget.get(notice.page.targetId);
    notice.url = tab?.url;
    if (typeof tab?.openerId === "string") {
      notice.openerLabel = labelByTarget.get(tab.openerId);
    }
  }
  return notices;
}
