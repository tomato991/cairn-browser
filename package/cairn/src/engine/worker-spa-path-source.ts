// Static guest code only. It shares the bootstrap closure, not host objects.
export const GUEST_CSS_PATH_SOURCE = String.raw`
  // The first lookup under a parent indexes all its element children, including
  // those with ids. Each ordinal shares the final total for its own sibling tag.
  function indexSiblingTags(parent, cur, index) {
    const groups = new _Map();
    const children = parent.childNodes;
    let match;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.nodeType !== 1) continue;
      const tag = nodeMeta.get(child).lowerTag;
      let group = groups.get(tag);
      if (!group) {
        group = { total: 0 };
        groups.set(tag, group);
      }
      const slot = { group, ordinal: ++group.total };
      index.set(child, slot);
      if (child === cur) match = slot;
    }
    // Preserve the old indexOf(cur) + 1 for a stale parent link.
    if (match) return match;
    const group = groups.get(nodeMeta.get(cur).lowerTag);
    return group && { group, ordinal: 0 };
  }

  // Full and layout exports each own an index. One-off dirty paths retain none.
  function computeCssPathFor(el, index = new _WeakMap()) {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      let seg = nodeMeta.get(cur).lowerTag;
      if (cur.id) {
        parts.unshift(seg + "#" + cur.id);
        break;
      }
      const parent = cur.parentElement;
      if (parent && parent.childNodes.length > 1) {
        const slot = index.get(cur) || indexSiblingTags(parent, cur, index);
        if (slot && slot.group.total > 1) {
          seg += ":nth-of-type(" + slot.ordinal + ")";
        }
      }
      parts.unshift(seg);
      cur = parent;
    }
    return parts.join(" > ");
  }`;
