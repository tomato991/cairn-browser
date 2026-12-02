import type { CdpCall } from "./bridge.js";
import { egoError, invalid } from "./task-spaces.js";

export interface SnapshotOptions {
  scope?: "only_within_viewport" | "full_page" | "subtree";
  root?: number;
  interactiveOnly?: boolean;
  includeActionMarks?: boolean;
  includeStableLocator?: boolean;
  maxResultLength?: number;
}
const interactiveRoles = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
]);
const probeFunction =
  "function () { const e = this.nodeType === 1 ? this : this.parentElement; if (!e) return { visible: false }; const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return { visible: r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && s.visibility !== 'hidden' && s.display !== 'none', loc: this.id && document.querySelectorAll('#' + CSS.escape(this.id)).length === 1 ? 'css:#' + CSS.escape(this.id) : undefined }; }";
const probeConcurrency = 16;

type Decision = {
  role: string;
  name: string;
  id?: number;
  visible: boolean;
  include: boolean;
  loc?: string;
};

/** Run `task` over `items` with a fixed number of in-flight calls. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export class LinuxSnapshot {
  constructor(private cdp: CdpCall) {}
  async snapshot(opts: SnapshotOptions = {}) {
    if (!opts || typeof opts !== "object")
      invalid("Snapshot options must be an object");
    const scope = opts.scope ?? "full_page";
    if (!["full_page", "subtree", "only_within_viewport"].includes(scope))
      invalid("Invalid snapshot scope");
    if (scope === "subtree" && (!Number.isInteger(opts.root) || opts.root <= 0))
      invalid("Subtree snapshot requires a backend node root");
    if (scope !== "subtree" && opts.root !== undefined)
      invalid("root requires subtree scope");
    if (
      opts.maxResultLength !== undefined &&
      (!Number.isInteger(opts.maxResultLength) || opts.maxResultLength < 0)
    )
      invalid("maxResultLength must be a non-negative integer");
    try {
      await this.cdp("Accessibility.enable");
      const { nodes = [] } = await this.cdp("Accessibility.getFullAXTree");
      const tree = new Map<string, any>(
        nodes.map((node: any) => [node.nodeId, node]),
      );
      const root =
        scope === "subtree"
          ? nodes.find((n: any) => n.backendDOMNodeId === opts.root)
          : nodes[0];
      if (!root)
        throw egoError(
          "EGO_SNAPSHOT_FAILED",
          "Snapshot root is not available in this document",
        );
      const probe =
        scope === "only_within_viewport" || opts.includeStableLocator === true;
      const decisions = new Map<string, Decision>();
      // Decide visibility level by level so a node's geometry probe is batched
      // with its siblings. Children still inherit the final parent visibility,
      // exactly as the per-node depth-first walk did.
      let level: Array<{ node: any; parentVisible: boolean }> = [
        { node: root, parentVisible: true },
      ];
      while (level.length) {
        const current = level;
        level = [];
        const processed: Array<{ node: any; decision: Decision }> = [];
        const pending: Decision[] = [];
        for (const { node, parentVisible } of current) {
          if (!node || decisions.has(node.nodeId)) continue;
          const role = node.role?.value ?? "generic";
          const name = node.name?.value ?? "";
          const id = node.backendDOMNodeId;
          const visible = id ? true : parentVisible;
          const include =
            visible &&
            !node.ignored &&
            (!opts.interactiveOnly || interactiveRoles.has(role));
          const decision: Decision = { role, name, id, visible, include };
          decisions.set(node.nodeId, decision);
          processed.push({ node, decision });
          if (include && id && probe) pending.push(decision);
        }
        const results = pending.length
          ? await mapLimit(pending, probeConcurrency, async (decision) => {
              const { object } = await this.cdp("DOM.resolveNode", {
                backendNodeId: decision.id,
                objectGroup: "ego-snapshot",
              });
              if (!object?.objectId) return undefined;
              const { result } = await this.cdp("Runtime.callFunctionOn", {
                objectId: object.objectId,
                functionDeclaration: probeFunction,
                returnByValue: true,
              });
              return { value: result?.value };
            })
          : [];
        pending.forEach((decision, index) => {
          const probed = results[index];
          if (!probed) {
            if (scope === "only_within_viewport") decision.include = false;
            return;
          }
          if (scope === "only_within_viewport" && !probed.value?.visible) {
            decision.include = false;
            decision.visible = false;
          }
          if (opts.includeStableLocator) decision.loc = probed.value?.loc;
        });
        // Children inherit the parent's final visibility, after its probe.
        for (const { node, decision } of processed)
          for (const child of node.childIds ?? [])
            level.push({
              node: tree.get(child),
              parentVisible: decision.visible,
            });
      }
      const refs: Array<any> = [];
      const lines: string[] = [];
      const emitted = new Set<string>();
      let length = 0;
      const visit = (node: any, depth: number) => {
        if (!node || emitted.has(node.nodeId)) return;
        const decision = decisions.get(node.nodeId);
        if (!decision) return;
        emitted.add(node.nodeId);
        let wrote = false;
        if (decision.include) {
          const line = `${"  ".repeat(depth)}${decision.role}${decision.name ? ` ${JSON.stringify(decision.name)}` : ""}${decision.id ? ` [ref=${decision.id}]` : ""}`;
          const nextLength = length + line.length + (lines.length ? 1 : 0);
          if (!opts.maxResultLength || nextLength <= opts.maxResultLength) {
            lines.push(line);
            length = nextLength;
            wrote = true;
            if (decision.id)
              refs.push({
                backendNodeId: decision.id,
                role: decision.role,
                name: decision.name,
                // Main-document refs must not carry a frameId: the SDK treats
                // that field as an iframe and tries to resolve its frame owner.
                frameProvenance: "page",
                ...(decision.loc ? { loc: decision.loc } : {}),
              });
          }
        }
        for (const child of node.childIds ?? [])
          visit(tree.get(child), depth + (wrote ? 1 : 0));
      };
      visit(root, 0);
      return { content: lines.join("\n"), refs };
    } catch (error) {
      if (error.error_code) throw error;
      throw egoError("EGO_SNAPSHOT_FAILED", error.message ?? String(error));
    } finally {
      await this.cdp("Runtime.releaseObjectGroup", {
        objectGroup: "ego-snapshot",
      }).catch(() => {});
    }
  }
}
