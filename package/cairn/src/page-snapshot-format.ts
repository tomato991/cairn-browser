/**
 * Describe scrollable content outside the viewport, or return "" when the
 * viewport already shows the whole document. Sub-pixel differences from
 * fractional layout are ignored so a page that fits never gets a hint.
 */
export function offscreenViewportHint(
  offscreen: unknown,
  metrics?: unknown,
): string {
  if (!offscreen || typeof offscreen !== "object") return "";
  const value = offscreen as Record<string, any>;
  const below = value.below;
  const above = value.above;
  const pick =
    below && Number(below.nodes) > 0
      ? { bucket: below, direction: "below" }
      : above && Number(above.nodes) > 0
        ? { bucket: above, direction: "above" }
        : undefined;
  if (!pick) return "";
  const bucket = pick.bucket;
  const nodes = Math.max(0, Math.round(Number(bucket.nodes) || 0));
  const interactive = Math.max(0, Math.round(Number(bucket.interactive) || 0));
  const headings = Array.isArray(bucket.headings)
    ? bucket.headings.filter((item: unknown) => typeof item === "string")
    : [];
  const label =
    pick.direction === "below" ? "next heading" : "previous heading";
  const parts = [
    `[offscreen ${pick.direction}: ${nodes} nodes, ${interactive} interactive`,
    ...(headings.length ? [`; ${label} ${JSON.stringify(headings[0])}`] : []),
    ...(metrics && Number.isFinite((metrics as any).scrollY)
      ? [`; scrollY=${Math.round((metrics as any).scrollY)}`]
      : []),
    "]",
  ];
  return parts.join("");
}

export function viewportOverflowHint(metrics: unknown): string {
  if (!metrics || typeof metrics !== "object") return "";
  const { viewportHeight, scrollY, pageHeight } = metrics as Record<
    string,
    unknown
  >;
  if (
    !Number.isFinite(viewportHeight) ||
    !Number.isFinite(scrollY) ||
    !Number.isFinite(pageHeight)
  ) {
    return "";
  }
  const top = Math.round(scrollY as number);
  const viewport = Math.round(viewportHeight as number);
  const page = Math.round(pageHeight as number);
  const above = top > 1;
  const below = page - (top + viewport) > 1;
  if (!above && !below) return "";
  const where = above && below ? "above and below" : above ? "above" : "below";
  return `[more content ${where} the viewport: scrollY=${top}, viewport ${viewport} / page ${page} px; scroll or use snapshot({ scope: "full_page" })]`;
}

export function clampBudgetKbToTokens(budgetKb: number): number {
  return Math.min(32000, Math.max(200, Math.floor(budgetKb * 250)));
}

// Snapshot diffs expose a node role but not aria-live attributes. Live-region
// logs are the only noisy role that is identifiable, so filter role="log"
// entries and their rendered diff lines. alert/status stay visible because
// their content is usually the action outcome.
export function filterActionDiffNoise(
  diff: any,
  diffText?: string,
): { diff: any; diffText?: string } {
  const noisy = (entry: any) => String(entry?.role ?? "") === "log";
  const filter = (items: any) =>
    Array.isArray(items) ? items.filter((entry) => !noisy(entry)) : items;
  const filtered = {
    ...diff,
    added: filter(diff?.added),
    removed: filter(diff?.removed),
    changed: filter(diff?.changed),
  };
  if (typeof diffText !== "string") return { diff: filtered };
  const lines = diffText
    .split("\n")
    .filter((line) => !/^\s*[+~-]\s+log(?:\s|$)/.test(line));
  return { diff: filtered, diffText: lines.join("\n") };
}

export function rewriteDiffRefs(diff: any, refs: Array<any>, diffText: string) {
  const map = new Map<string, string>();
  for (const ref of refs)
    if (ref?.backendNodeId !== undefined && ref?.refId !== undefined)
      map.set(String(ref.backendNodeId), String(ref.refId));
  const rewriteRef = (value: unknown) =>
    typeof value === "string" && /^@\d+$/.test(value)
      ? `@${map.get(value.slice(1)) ?? value.slice(1)}`
      : value;
  const rewriteEntry = (entry: any) => {
    const { backendNodeId: _backendNodeId, ...rest } = entry ?? {};
    return { ...rest, ref: rewriteRef(entry?.ref) };
  };
  const text = String(diffText ?? "").replace(
    /@(\d+)/g,
    (match, id) => `@${map.get(id) ?? id}`,
  );
  return {
    diffText: text,
    diff: {
      ...diff,
      added: (diff?.added ?? []).map(rewriteEntry),
      removed: (diff?.removed ?? []).map(rewriteEntry),
      changed: (diff?.changed ?? []).map(rewriteEntry),
    },
  };
}
