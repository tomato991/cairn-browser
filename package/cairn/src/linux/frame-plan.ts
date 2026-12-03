type FrameTreeNode = {
  frame: {
    id: string;
    parentId?: string;
    url?: string;
    loaderId?: string;
  };
  childFrames?: FrameTreeNode[];
};
type IframeTarget = {
  targetId: string;
  type: string;
  /** Resolved root frame of the target; OOPIF target ids differ from frame ids. */
  frameId?: string;
  parentFrameId?: string;
  url?: string;
};
type PlannedFrame = {
  frameId: string;
  parentFrameId?: string;
  kind: "same-process" | "oopif";
  targetId?: string;
  depth: number;
};

export function planChildFrames(
  tree: FrameTreeNode,
  targets: IframeTarget[],
): {
  frames: PlannedFrame[];
  mainFrameId: string;
  unknownTargets: string[];
  cycles: string[];
} {
  const mainFrameId = tree.frame.id;
  const unknownTargets: string[] = [];
  const cycles: string[] = [];
  const seenIds = new Set<string>();
  const frameMap = new Map<string, FrameTreeNode>();
  const childrenMap = new Map<string, FrameTreeNode[]>();
  const targetMap = new Map<string, IframeTarget>();

  const collectFrames = (node: FrameTreeNode) => {
    if (seenIds.has(node.frame.id)) {
      if (!cycles.includes(node.frame.id)) cycles.push(node.frame.id);
      return;
    }
    seenIds.add(node.frame.id);
    frameMap.set(node.frame.id, node);
    childrenMap.set(node.frame.id, node.childFrames ?? []);
    for (const child of node.childFrames ?? []) collectFrames(child);
  };
  collectFrames(tree);

  for (const target of targets) {
    const key = target.frameId ?? target.targetId;
    if (!targetMap.has(key)) targetMap.set(key, target);
  }

  // Trust a declared parent only when the tree actually contains it; a stale
  // or cross-tree parentId must not detach a frame from its traversal parent.
  const parentOf = (
    childId: string,
    declared: string | undefined,
    fallback: string,
  ) =>
    declared !== undefined && declared !== childId && frameMap.has(declared)
      ? declared
      : fallback;

  const frames: PlannedFrame[] = [];
  const visited = new Set<string>();

  const dfs = (
    frameId: string,
    parentFrameId: string | undefined,
    depth: number,
  ) => {
    if (visited.has(frameId)) {
      if (!cycles.includes(frameId)) cycles.push(frameId);
      return;
    }
    visited.add(frameId);
    if (!frameMap.has(frameId)) return;

    const target = targetMap.get(frameId);
    const isOopif = target?.type === "iframe";
    frames.push({
      frameId,
      parentFrameId,
      kind: isOopif ? "oopif" : "same-process",
      ...(isOopif ? { targetId: target.targetId } : {}),
      depth,
    });

    for (const child of childrenMap.get(frameId) ?? []) {
      dfs(
        child.frame.id,
        parentOf(child.frame.id, child.frame.parentId, frameId),
        depth + 1,
      );
    }
  };

  for (const child of childrenMap.get(mainFrameId) ?? []) {
    dfs(
      child.frame.id,
      parentOf(child.frame.id, child.frame.parentId, mainFrameId),
      1,
    );
  }

  for (const key of targetMap.keys())
    if (!frameMap.has(key)) unknownTargets.push(key);

  return { frames, mainFrameId, unknownTargets, cycles };
}
