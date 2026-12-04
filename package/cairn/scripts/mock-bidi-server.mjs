// Zero-dependency RFC 6455 W3C WebDriver BiDi test server over `node:http` + `node:crypto`.
// Used by Phase 6C E2E (`scripts/phase6c-e2e.mjs`) and benchmarks (`scripts/bench/corpus-bench.mjs`).

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function parseWsFrames(buffer) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let payloadLen = second & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor);
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    let maskKey = null;
    if (masked) {
      maskKey = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }

    const payload = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    if (maskKey) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] ^= maskKey[i % 4];
      }
    }

    frames.push({ fin, opcode, payload });
    offset = cursor + payloadLen;
  }

  return { frames, remaining: buffer.subarray(offset) };
}

function toBiDiRemoteValue(val, depth = 0) {
  if (val === undefined) return { type: "undefined" };
  if (val === null) return { type: "null" };
  if (typeof val === "boolean") return { type: "boolean", value: val };
  if (typeof val === "number") {
    if (Number.isNaN(val)) return { type: "number", value: "NaN" };
    if (val === Infinity) return { type: "number", value: "Infinity" };
    if (val === -Infinity) return { type: "number", value: "-Infinity" };
    if (Object.is(val, -0)) return { type: "number", value: "-0" };
    return { type: "number", value: val };
  }
  if (typeof val === "string") return { type: "string", value: val };
  if (typeof val === "bigint") return { type: "bigint", value: String(val) };
  if (depth > 8) return { type: "string", value: String(val) };

  if (Array.isArray(val)) {
    return {
      type: "array",
      value: val.map((item) => toBiDiRemoteValue(item, depth + 1)),
    };
  }
  if (typeof val === "object") {
    const entries = [];
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined || typeof v === "function") continue;
      entries.push([k, toBiDiRemoteValue(v, depth + 1)]);
    }
    return { type: "object", value: entries };
  }
  return { type: "string", value: String(val) };
}

function fromBiDiRemoteValue(rv) {
  if (rv === null || rv === undefined || typeof rv !== "object") return rv;
  switch (rv.type) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "boolean":
    case "string":
      return rv.value;
    case "number":
      if (rv.value === "NaN") return NaN;
      if (rv.value === "Infinity") return Infinity;
      if (rv.value === "-Infinity") return -Infinity;
      if (rv.value === "-0") return -0;
      return Number(rv.value);
    case "bigint":
      return BigInt(rv.value);
    case "array":
      return Array.isArray(rv.value) ? rv.value.map(fromBiDiRemoteValue) : [];
    case "object": {
      const obj = {};
      if (Array.isArray(rv.value)) {
        for (const entry of rv.value) {
          if (Array.isArray(entry) && entry.length >= 2) {
            const key =
              typeof entry[0] === "string"
                ? entry[0]
                : String(fromBiDiRemoteValue(entry[0]));
            obj[key] = fromBiDiRemoteValue(entry[1]);
          }
        }
      }
      return obj;
    }
    default:
      return "value" in rv ? rv.value : rv;
  }
}

function decodeEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function parseTagAttrs(raw) {
  const attrs = {};
  const re =
    /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function createMockDomEnvironment(contextState, userContextState) {
  class MockEvent {
    constructor(type, init = {}) {
      this.type = String(type);
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
      this.key = init.key !== undefined ? String(init.key) : undefined;
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
  }
  class MockMouseEvent extends MockEvent {}
  class MockKeyboardEvent extends MockEvent {}
  class MockInputEvent extends MockEvent {}

  function parseInlineStyle(rawStyle) {
    const out = {};
    if (!rawStyle) return out;
    for (const decl of String(rawStyle).split(";")) {
      const colon = decl.indexOf(":");
      if (colon < 0) continue;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      const val = decl.slice(colon + 1).trim();
      if (!prop) continue;
      out[prop] = val;
      const camel = prop.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      out[camel] = val;
    }
    return out;
  }

  class MockElement {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this._attrs = { ...attrs };
      this.id = attrs.id || "";
      this.name = attrs.name || "";
      this.type = attrs.type || "";
      this.href = attrs.href || "";
      this.placeholder = attrs.placeholder || "";
      this.className = attrs.class || "";
      this.style = parseInlineStyle(attrs.style);
      this.children = [];
      this.parentNode = null;
      this._textContent = "";
      this._innerHTML = "";
      this._value = attrs.value ?? "";
      this.defaultValue = this._value;
      this._listeners = new Map();
      this._checked = "checked" in attrs;
      this.defaultChecked = this._checked;
      this._disabled = "disabled" in attrs;
      this._tracked = this._value;
      const self = this;
      this._valueTracker = {
        getValue() {
          return self._tracked;
        },
        setValue(v) {
          self._tracked = String(v);
        },
      };
    }

    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1
        ? this.parentNode
        : null;
    }
    get value() {
      return this._value;
    }
    set value(v) {
      this._value = String(v ?? "");
    }
    get checked() {
      return this._checked;
    }
    set checked(v) {
      this._checked = Boolean(v);
    }
    get disabled() {
      return this._disabled;
    }
    set disabled(v) {
      this._disabled = Boolean(v);
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      const childText = this.children
        .map((c) => c.textContent)
        .filter(Boolean)
        .join(" ")
        .trim();
      if (this._textContent && childText) {
        return `${this._textContent} ${childText}`.trim();
      }
      return childText || this._textContent;
    }
    set textContent(v) {
      this._textContent = String(v ?? "");
      this.children = [];
    }
    get innerText() {
      return this.textContent;
    }
    set innerText(v) {
      this.textContent = v;
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(html) {
      this._innerHTML = String(html ?? "");
      this.children = [];
      this._textContent = "";
      populateChildrenFromHtml(this, this._innerHTML);
    }

    getAttribute(k) {
      const lower = String(k).toLowerCase();
      if (lower === "id") return this.id || null;
      if (lower === "name") return this.name || null;
      if (lower === "type") return this.type || null;
      if (lower === "href") return this.href || null;
      if (lower === "placeholder") return this.placeholder || null;
      if (lower === "class") return this.className || null;
      return lower in this._attrs ? this._attrs[lower] : null;
    }
    setAttribute(k, v) {
      const lower = String(k).toLowerCase();
      const str = String(v);
      this._attrs[lower] = str;
      if (lower === "id") this.id = str;
      if (lower === "name") this.name = str;
      if (lower === "type") this.type = str;
      if (lower === "href") this.href = str;
      if (lower === "placeholder") this.placeholder = str;
      if (lower === "class") this.className = str;
      if (lower === "style") Object.assign(this.style, parseInlineStyle(str));
    }
    removeAttribute(k) {
      const lower = String(k).toLowerCase();
      delete this._attrs[lower];
      if (lower === "id") this.id = "";
      if (lower === "name") this.name = "";
      if (lower === "type") this.type = "";
      if (lower === "href") this.href = "";
      if (lower === "placeholder") this.placeholder = "";
      if (lower === "class") this.className = "";
    }
    hasAttribute(k) {
      return String(k).toLowerCase() in this._attrs;
    }
    appendChild(child) {
      if (child) {
        child.parentNode = this;
        this.children.push(child);
      }
      return child;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter(
          (c) => c !== this,
        );
        this.parentNode = null;
      }
    }
    querySelector(selector) {
      const parts = String(selector).split(",");
      const descendants = collectAllElements(this);
      for (const part of parts) {
        const found = descendants.find((el) => matchesSelector(el, part));
        if (found) return found;
      }
      return null;
    }
    querySelectorAll(selector) {
      const parts = String(selector).split(",");
      const descendants = collectAllElements(this);
      return descendants.filter((el) =>
        parts.some((part) => matchesSelector(el, part)),
      );
    }
    closest(selector) {
      const parts = String(selector).split(",");
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (parts.some((part) => matchesSelector(cur, part))) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    }
    scrollIntoView() {}
    addEventListener(type, fn) {
      const list = this._listeners.get(type) ?? [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    dispatchEvent(evt) {
      const list = this._listeners.get(evt.type) ?? [];
      for (const fn of list) {
        try {
          fn.call(this, evt);
        } catch {
          // ignore listener errors in mock
        }
      }
      if (evt.type === "click" && typeof this.onclick === "function") {
        try {
          this.onclick.call(this, evt);
        } catch {
          // ignore
        }
      }
      return !evt.defaultPrevented;
    }
    click() {
      this.dispatchEvent(
        new MockMouseEvent("click", { bubbles: true, cancelable: true }),
      );
    }
    focus() {
      contextState.focusedElement = this;
    }
    blur() {
      if (contextState.focusedElement === this) {
        contextState.focusedElement = null;
      }
    }
    getBoundingClientRect() {
      if (this.style?.display === "none" || this.hasAttribute("hidden")) {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          width: 0,
          height: 0,
          right: 0,
          bottom: 0,
        };
      }
      const all = collectAllElements(documentElement);
      const idx = Math.max(0, all.indexOf(this));
      const top = 10 + idx * 40;
      const left = 10;
      const width = 120;
      const height = 32;
      return {
        x: left,
        y: top,
        top,
        left,
        width,
        height,
        right: left + width,
        bottom: top + height,
      };
    }
  }

  class MockHTMLInputElement extends MockElement {}
  class MockHTMLTextAreaElement extends MockElement {}
  class MockHTMLSelectElement extends MockElement {
    constructor(tag, attrs = {}) {
      super(tag, attrs);
      this.multiple = "multiple" in attrs;
    }
    get options() {
      return this.querySelectorAll("option");
    }
    get selectedOptions() {
      return this.options.filter((opt) => opt.selected);
    }
    get selectedIndex() {
      const opts = this.options;
      const idx = opts.findIndex((opt) => opt.selected);
      if (idx >= 0) return idx;
      return opts.length > 0 ? 0 : -1;
    }
  }
  class MockHTMLOptionElement extends MockElement {
    constructor(tag, attrs = {}) {
      super(tag, attrs);
      this.selected = "selected" in attrs;
      this.defaultSelected = this.selected;
    }
    get value() {
      return this._attrs.value !== undefined
        ? this._attrs.value
        : this.textContent;
    }
    set value(v) {
      this._attrs.value = String(v ?? "");
    }
  }

  const VOID_TAGS = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
  ]);

  function makeElement(tag, attrs) {
    const lower = tag.toLowerCase();
    if (lower === "input") return new MockHTMLInputElement(lower, attrs);
    if (lower === "textarea") return new MockHTMLTextAreaElement(lower, attrs);
    if (lower === "select") return new MockHTMLSelectElement(lower, attrs);
    if (lower === "option") return new MockHTMLOptionElement(lower, attrs);
    return new MockElement(lower, attrs);
  }

  function populateChildrenFromHtml(rootEl, html) {
    const sanitized = String(html).replace(
      /<(script|style)\b([^>]*)>[\s\S]*?<\/\1>/gi,
      "<$1$2></$1>",
    );
    const stack = [rootEl];
    const tokenRe = /<(\/?)([a-zA-Z0-9_-]+)([^>]*)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(sanitized)) !== null) {
      if (match[4] !== undefined) {
        const txt = decodeEntities(match[4]).replace(/\s+/g, " ");
        if (txt.trim()) {
          const parent = stack[stack.length - 1];
          parent._textContent = parent._textContent
            ? `${parent._textContent} ${txt.trim()}`
            : txt.trim();
        }
        continue;
      }
      const isClose = match[1] === "/";
      const tag = match[2].toLowerCase();
      const attrRaw = match[3] || "";
      if (isClose) {
        for (let i = stack.length - 1; i > 0; i -= 1) {
          if (stack[i].tagName.toLowerCase() === tag) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const attrs = parseTagAttrs(attrRaw);
      const el = makeElement(tag, attrs);
      stack[stack.length - 1].appendChild(el);
      const selfClosing = attrRaw.trim().endsWith("/") || VOID_TAGS.has(tag);
      if (!selfClosing) {
        stack.push(el);
      }
    }
  }

  function collectAllElements(node, out = []) {
    for (const child of node.children) {
      out.push(child);
      collectAllElements(child, out);
    }
    return out;
  }

  function matchesCompoundSelector(el, compound) {
    let rest = compound.trim();
    if (!rest) return false;
    if (rest === "*") return true;

    const tagMatch = /^(\*|[a-zA-Z][a-zA-Z0-9_-]*)/.exec(rest);
    if (tagMatch) {
      if (
        tagMatch[1] !== "*" &&
        el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()
      ) {
        return false;
      }
      rest = rest.slice(tagMatch[0].length);
    }

    while (rest.length > 0) {
      if (rest.startsWith("#")) {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith(".")) {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m) return false;
        const classes = (el.className || "").split(/\s+/).filter(Boolean);
        if (!classes.includes(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith("[")) {
        const m =
          /^\[([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(
            rest,
          );
        if (!m) return false;
        const attrName = m[1].toLowerCase();
        const expected = m[2] ?? m[3] ?? m[4];
        if (expected === undefined) {
          if (!el.hasAttribute(attrName)) return false;
        } else {
          const actual = el.getAttribute(attrName);
          if (actual !== expected) return false;
        }
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith(":nth-of-type(")) {
        const m = /^:nth-of-type\((\d+)\)/.exec(rest);
        if (!m) return false;
        const n = Number(m[1]);
        const parent = el.parentElement;
        if (!parent) {
          if (n !== 1) return false;
        } else {
          const siblings = parent.children.filter(
            (c) => c.tagName === el.tagName,
          );
          if (siblings.indexOf(el) + 1 !== n) return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, sel) {
    const trimmed = String(sel).trim();
    if (!trimmed) return false;
    // Split on child/descendant combinators while keeping quoted attribute values intact
    const tokens = [];
    let current = "";
    let quote = null;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (quote) {
        current += ch;
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
      } else if (ch === ">") {
        if (current.trim()) tokens.push(current.trim());
        tokens.push(">");
        current = "";
      } else if (/\s/.test(ch)) {
        if (current.trim()) {
          tokens.push(current.trim());
          current = "";
        }
      } else {
        current += ch;
      }
    }
    if (current.trim()) tokens.push(current.trim());
    if (tokens.length === 0) return false;

    const lastToken = tokens[tokens.length - 1];
    if (!matchesCompoundSelector(el, lastToken)) return false;
    if (tokens.length === 1) return true;

    let cursorEl = el;
    for (let i = tokens.length - 2; i >= 0; i -= 1) {
      const tok = tokens[i];
      if (tok === ">") {
        const parentToken = tokens[i - 1];
        i -= 1;
        cursorEl = cursorEl.parentElement;
        if (!cursorEl || !matchesCompoundSelector(cursorEl, parentToken)) {
          return false;
        }
      } else {
        let anc = cursorEl.parentElement;
        let matched = false;
        while (anc) {
          if (matchesCompoundSelector(anc, tok)) {
            cursorEl = anc;
            matched = true;
            break;
          }
          anc = anc.parentElement;
        }
        if (!matched) return false;
      }
    }
    return true;
  }

  const getOriginStorage = (type) => {
    let origin = "null";
    try {
      origin = new URL(contextState.url).origin;
    } catch {
      origin = "null";
    }
    let bucket = userContextState.originStorage.get(origin);
    if (!bucket) {
      bucket = { local: new Map(), session: new Map() };
      userContextState.originStorage.set(origin, bucket);
    }
    return type === "session" ? bucket.session : bucket.local;
  };

  class MockStorage {
    constructor(type) {
      this._type = type;
    }
    get length() {
      return getOriginStorage(this._type).size;
    }
    key(idx) {
      return Array.from(getOriginStorage(this._type).keys())[idx] ?? null;
    }
    getItem(k) {
      const map = getOriginStorage(this._type);
      return map.has(String(k)) ? map.get(String(k)) : null;
    }
    setItem(k, v) {
      getOriginStorage(this._type).set(String(k), String(v));
    }
    removeItem(k) {
      getOriginStorage(this._type).delete(String(k));
    }
    clear() {
      getOriginStorage(this._type).clear();
    }
  }

  const body = new MockElement("body");
  const documentElement = new MockElement("html");
  documentElement.appendChild(body);

  const locationObj = {
    get href() {
      return contextState.url;
    },
    set href(v) {
      contextState.url = String(v);
    },
    get origin() {
      try {
        return new URL(contextState.url).origin;
      } catch {
        return "null";
      }
    },
    get pathname() {
      try {
        return new URL(contextState.url).pathname;
      } catch {
        return "/";
      }
    },
    get search() {
      try {
        return new URL(contextState.url).search;
      } catch {
        return "";
      }
    },
  };

  const documentObj = {
    body,
    documentElement,
    referrer: "",
    get activeElement() {
      return contextState.focusedElement ?? body;
    },
    get title() {
      return contextState.title;
    },
    set title(v) {
      contextState.title = String(v ?? "");
    },
    get cookie() {
      try {
        const u = new URL(contextState.url);
        return userContextState.getCookieHeader(u, false);
      } catch {
        return "";
      }
    },
    createElement(tag) {
      return makeElement(tag, {});
    },
    getElementById(id) {
      return (
        collectAllElements(documentElement).find((el) => el.id === id) ?? null
      );
    },
    querySelector(selector) {
      const parts = String(selector).split(",");
      const all = collectAllElements(documentElement);
      for (const part of parts) {
        const found = all.find((el) => matchesSelector(el, part));
        if (found) return found;
      }
      return null;
    },
    querySelectorAll(selector) {
      const parts = String(selector).split(",");
      const all = collectAllElements(documentElement);
      return all.filter((el) =>
        parts.some((part) => matchesSelector(el, part)),
      );
    },
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1,
    navigator: {
      userAgent:
        "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
    },
    Event: MockEvent,
    MouseEvent: MockMouseEvent,
    KeyboardEvent: MockKeyboardEvent,
    InputEvent: MockInputEvent,
    Element: MockElement,
    HTMLElement: MockElement,
    HTMLInputElement: MockHTMLInputElement,
    HTMLTextAreaElement: MockHTMLTextAreaElement,
    HTMLSelectElement: MockHTMLSelectElement,
    HTMLOptionElement: MockHTMLOptionElement,
    Storage: MockStorage,
    localStorage: new MockStorage("local"),
    sessionStorage: new MockStorage("session"),
    location: locationObj,
    document: documentObj,
    history: {
      pushState(_state, _title, nextUrl) {
        if (nextUrl) {
          try {
            contextState.url = new URL(String(nextUrl), contextState.url).href;
          } catch {
            contextState.url = String(nextUrl);
          }
        }
      },
      replaceState(_state, _title, nextUrl) {
        if (nextUrl) {
          try {
            contextState.url = new URL(String(nextUrl), contextState.url).href;
          } catch {
            contextState.url = String(nextUrl);
          }
        }
      },
    },
    getComputedStyle(el) {
      const s = el?.style ?? {};
      return {
        display: s.display || "block",
        visibility: s.visibility || "visible",
        opacity: s.opacity ?? "1",
        fontSize: s.fontSize || s["font-size"] || "16px",
        color: s.color || "rgb(0, 0, 0)",
        backgroundColor:
          s.backgroundColor || s["background-color"] || "transparent",
      };
    },
    scrollTo(x, y) {
      contextState.scrollPosition = { x: Number(x) || 0, y: Number(y) || 0 };
    },
    scrollBy(dx, dy) {
      contextState.scrollPosition = {
        x: contextState.scrollPosition.x + (Number(dx) || 0),
        y: contextState.scrollPosition.y + (Number(dy) || 0),
      };
    },
    get scrollX() {
      return contextState.scrollPosition.x;
    },
    get scrollY() {
      return contextState.scrollPosition.y;
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const vmContext = vm.createContext(sandbox);
  contextState.vmContext = vmContext;
  contextState.sandbox = sandbox;
  contextState.body = body;
  contextState.document = documentObj;
  contextState.MockEvent = MockEvent;
  contextState.collectAllElements = () => collectAllElements(documentElement);
}

class BiDiUserContext {
  constructor(id) {
    this.id = id;
    this.cookies = new Map();
    this.originStorage = new Map();
  }

  applySetCookies(setCookieHeaders, requestUrl) {
    for (const raw of setCookieHeaders) {
      const parts = String(raw).split(";");
      const nv = parts[0]?.trim() ?? "";
      const eq = nv.indexOf("=");
      if (eq <= 0) continue;
      const name = nv.slice(0, eq).trim();
      const value = nv.slice(eq + 1).trim();
      let domain = requestUrl.hostname.toLowerCase();
      let path = "/";
      let httpOnly = false;
      let secure = false;
      let sameSite = "lax";
      let expiry;

      for (let i = 1; i < parts.length; i += 1) {
        const attr = parts[i].trim();
        const aeq = attr.indexOf("=");
        const k = (aeq >= 0 ? attr.slice(0, aeq) : attr).trim().toLowerCase();
        const v = aeq >= 0 ? attr.slice(aeq + 1).trim() : "";
        if (k === "domain" && v) domain = v.replace(/^\./, "").toLowerCase();
        else if (k === "path" && v) path = v;
        else if (k === "httponly") httpOnly = true;
        else if (k === "secure") secure = true;
        else if (k === "samesite" && v) sameSite = v.toLowerCase();
        else if (k === "max-age") {
          const s = Number.parseInt(v, 10);
          if (Number.isFinite(s)) expiry = Math.floor(Date.now() / 1000) + s;
        }
      }
      this.setCookie({
        name,
        value,
        domain,
        path,
        httpOnly,
        secure,
        sameSite,
        expiry,
      });
    }
  }

  setCookie(c) {
    const domain = String(c.domain || "")
      .replace(/^\./, "")
      .toLowerCase();
    const path = String(c.path || "/") || "/";
    const key = `${c.name}\0${domain}\0${path}`;
    this.cookies.set(key, {
      name: c.name,
      value:
        typeof c.value === "object" && c.value !== null
          ? String(c.value.value ?? "")
          : String(c.value ?? ""),
      domain,
      path,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      sameSite: String(c.sameSite || "lax").toLowerCase(),
      ...(c.expiry !== undefined ? { expiry: c.expiry } : {}),
    });
  }

  getCookieHeader(targetUrl, includeHttpOnly = true) {
    const host = targetUrl.hostname.toLowerCase();
    const path = targetUrl.pathname || "/";
    const matched = [];
    for (const c of this.cookies.values()) {
      if (!includeHttpOnly && c.httpOnly) continue;
      if (c.secure && targetUrl.protocol !== "https:") continue;
      if (c.domain && host !== c.domain && !host.endsWith(`.${c.domain}`))
        continue;
      if (!path.startsWith(c.path)) continue;
      matched.push(`${c.name}=${c.value}`);
    }
    return matched.join("; ");
  }

  listBiDiCookies(filter = {}) {
    const out = [];
    for (const c of this.cookies.values()) {
      if (filter.name && c.name !== filter.name) continue;
      if (
        filter.domain &&
        c.domain !== filter.domain.replace(/^\./, "").toLowerCase()
      )
        continue;
      if (filter.path && c.path !== filter.path) continue;
      out.push({
        name: c.name,
        value: { type: "string", value: c.value },
        domain: c.domain,
        path: c.path,
        size: Buffer.byteLength(c.name) + Buffer.byteLength(c.value),
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite,
        ...(c.expiry !== undefined ? { expiry: c.expiry } : {}),
      });
    }
    return out;
  }
}

export async function startMockBiDiServer(options = {}) {
  const port = options.port ?? 0;
  const host = options.host ?? "127.0.0.1";
  const sockets = new Set();
  const userContexts = new Map([["default", new BiDiUserContext("default")]]);
  const browsingContexts = new Map();
  const preloadScripts = new Map();
  const subscribedEvents = new Set();

  let sessionCounter = 0;
  let userCtxCounter = 0;
  let ctxCounter = 0;
  let preloadCounter = 0;
  let navCounter = 0;
  let reqCounter = 0;
  let activeSessionId = null;

  const stats = {
    commandsReceived: 0,
    navigations: 0,
    eventsEmitted: 0,
  };

  function sendWsJson(wsState, payload) {
    if (wsState.closed) return;
    const buf = Buffer.from(JSON.stringify(payload), "utf8");
    wsState.socket.write(encodeWsFrame(0x1, buf));
  }

  function broadcastEvent(method, params) {
    if (!subscribedEvents.has(method)) return;
    stats.eventsEmitted += 1;
    const msg = { type: "event", method, params };
    for (const ws of sockets) {
      sendWsJson(ws, msg);
    }
  }

  function getUserContext(userContextId) {
    const id = userContextId || "default";
    let uc = userContexts.get(id);
    if (!uc) {
      uc = new BiDiUserContext(id);
      userContexts.set(id, uc);
    }
    return uc;
  }

  function getBrowsingContext(contextId) {
    const ctx = browsingContexts.get(contextId);
    if (!ctx) {
      const err = new Error(`no such frame: ${contextId}`);
      err.bidiError = "no such frame";
      throw err;
    }
    return ctx;
  }

  async function handleCommand(method, params = {}) {
    stats.commandsReceived += 1;

    switch (method) {
      case "session.new": {
        sessionCounter += 1;
        activeSessionId = `bidi-session-${sessionCounter}`;
        return {
          sessionId: activeSessionId,
          capabilities: {
            browserName: "firefox",
            browserVersion: "130.0-mock-bidi",
            platformName: "linux",
            acceptInsecureCerts: true,
            proxy: {},
            setWindowRect: true,
          },
        };
      }

      case "session.subscribe": {
        for (const ev of params.events ?? []) {
          subscribedEvents.add(String(ev));
        }
        return {};
      }

      case "session.unsubscribe": {
        for (const ev of params.events ?? []) {
          subscribedEvents.delete(String(ev));
        }
        return {};
      }

      case "session.end": {
        activeSessionId = null;
        return {};
      }

      case "browser.createUserContext": {
        userCtxCounter += 1;
        const id = `user-ctx-${userCtxCounter}`;
        userContexts.set(id, new BiDiUserContext(id));
        return { userContext: id };
      }

      case "browser.removeUserContext": {
        const id = params.userContext;
        if (id && id !== "default") {
          for (const [cid, c] of browsingContexts) {
            if (c.userContext === id) browsingContexts.delete(cid);
          }
          userContexts.delete(id);
        }
        return {};
      }

      case "browsingContext.create": {
        ctxCounter += 1;
        const id = `ctx-${ctxCounter}`;
        const userContext = params.userContext || "default";
        const uc = getUserContext(userContext);
        const state = {
          id,
          userContext,
          realm: `realm-${id}`,
          url: "about:blank",
          title: "",
          scrollPosition: { x: 0, y: 0 },
          focusedElement: null,
          vmContext: null,
          sandbox: null,
          body: null,
          document: null,
          MockEvent: null,
        };
        createMockDomEnvironment(state, uc);
        browsingContexts.set(id, state);
        return { context: id };
      }

      case "browsingContext.close": {
        browsingContexts.delete(params.context);
        return {};
      }

      case "browsingContext.getTree": {
        const list = params.root
          ? browsingContexts.has(params.root)
            ? [browsingContexts.get(params.root)]
            : []
          : Array.from(browsingContexts.values());
        return {
          contexts: list.map((c) => ({
            context: c.id,
            url: c.url,
            userContext: c.userContext,
            children: [],
          })),
        };
      }

      case "browsingContext.captureScreenshot": {
        getBrowsingContext(params.context);
        return { data: "" };
      }

      case "browsingContext.navigate": {
        const ctx = getBrowsingContext(params.context);
        const uc = getUserContext(ctx.userContext);
        const targetUrl = String(params.url || "about:blank");
        navCounter += 1;
        stats.navigations += 1;
        const navigationId = `nav-${navCounter}`;

        if (targetUrl === "about:blank") {
          ctx.url = "about:blank";
          ctx.title = "";
          createMockDomEnvironment(ctx, uc);
          return { navigation: navigationId, url: "about:blank" };
        }

        const parsedUrl = new URL(targetUrl);
        reqCounter += 1;
        const requestId = `net-${reqCounter}`;
        const cookieHeader = uc.getCookieHeader(parsedUrl, true);
        const reqHeaders = cookieHeader ? { cookie: cookieHeader } : {};

        broadcastEvent("network.beforeRequestSent", {
          context: ctx.id,
          navigation: navigationId,
          redirectCount: 0,
          request: {
            request: requestId,
            url: targetUrl,
            method: "GET",
            headers: Object.entries(reqHeaders).map(([name, value]) => ({
              name,
              value: { type: "string", value },
            })),
          },
          timestamp: Date.now(),
        });

        const resp = await fetch(targetUrl, {
          headers: reqHeaders,
          redirect: "follow",
        });
        const finalUrl = resp.url || targetUrl;
        const finalParsed = new URL(finalUrl);
        const setCookies =
          typeof resp.headers.getSetCookie === "function"
            ? resp.headers.getSetCookie()
            : [];
        if (setCookies.length > 0) {
          uc.applySetCookies(setCookies, finalParsed);
        }
        const html = await resp.text();
        const mimeType = (resp.headers.get("content-type") || "text/html")
          .split(";")[0]
          .trim();

        const respHeaders = [];
        resp.headers.forEach((v, k) => {
          respHeaders.push({ name: k, value: { type: "string", value: v } });
        });

        broadcastEvent("network.responseCompleted", {
          context: ctx.id,
          navigation: navigationId,
          redirectCount: 0,
          request: {
            request: requestId,
            url: finalUrl,
            method: "GET",
            headers: [],
          },
          response: {
            url: finalUrl,
            protocol: "http/1.1",
            status: resp.status,
            statusText: resp.statusText,
            fromCache: false,
            headers: respHeaders,
            mimeType,
            bytesReceived: Buffer.byteLength(html, "utf8"),
          },
          timestamp: Date.now(),
        });

        // Reset DOM environment for new document
        ctx.url = finalUrl;
        const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
        ctx.title = titleMatch ? decodeEntities(titleMatch[1]).trim() : "";
        ctx.scrollPosition = { x: 0, y: 0 };
        ctx.focusedElement = null;
        createMockDomEnvironment(ctx, uc);

        // Run preload scripts at t=0 BEFORE page scripts
        for (const ps of preloadScripts.values()) {
          if (ps.contexts && !ps.contexts.includes(ctx.id)) continue;
          if (ps.userContexts && !ps.userContexts.includes(ctx.userContext))
            continue;
          try {
            vm.runInContext(`(${ps.functionDeclaration})();`, ctx.vmContext, {
              timeout: 1000,
            });
          } catch {
            // ignore preload errors
          }
        }

        // Populate body HTML (excluding <script>/<style>/<head>)
        const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
        const bodyHtml = bodyMatch ? bodyMatch[1] : html;
        ctx.body.innerHTML = bodyHtml;

        // Execute inline <script> tags in document order
        const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
        let sm;
        while ((sm = scriptRe.exec(html)) !== null) {
          const attrs = parseTagAttrs(sm[1] || "");
          if (
            attrs.type &&
            attrs.type.toLowerCase() === "application/ld+json"
          ) {
            continue;
          }
          const code = sm[2]?.trim();
          if (!code) continue;
          try {
            vm.runInContext(code, ctx.vmContext, { timeout: 1500 });
          } catch {
            // ignore script runtime error in mock
          }
        }

        broadcastEvent("browsingContext.domContentLoaded", {
          context: ctx.id,
          navigation: navigationId,
          timestamp: Date.now(),
          url: ctx.url,
        });
        broadcastEvent("browsingContext.load", {
          context: ctx.id,
          navigation: navigationId,
          timestamp: Date.now(),
          url: ctx.url,
        });

        return { navigation: navigationId, url: ctx.url };
      }

      case "script.addPreloadScript": {
        preloadCounter += 1;
        const id = `preload-${preloadCounter}`;
        preloadScripts.set(id, {
          id,
          functionDeclaration: String(params.functionDeclaration || "() => {}"),
          contexts: Array.isArray(params.contexts) ? params.contexts : null,
          userContexts: Array.isArray(params.userContexts)
            ? params.userContexts
            : null,
        });
        return { script: id };
      }

      case "script.removePreloadScript": {
        preloadScripts.delete(params.script);
        return {};
      }

      case "script.evaluate": {
        const ctxId = params.target?.context;
        const ctx = getBrowsingContext(ctxId);
        try {
          let val = vm.runInContext(
            String(params.expression || "undefined"),
            ctx.vmContext,
            {
              timeout: 1500,
            },
          );
          if (params.awaitPromise && val && typeof val.then === "function") {
            val = await val;
          }
          return {
            type: "success",
            realm: ctx.realm,
            result: toBiDiRemoteValue(val),
          };
        } catch (err) {
          return {
            type: "exception",
            realm: ctx.realm,
            exceptionDetails: {
              columnNumber: 0,
              lineNumber: 0,
              stackTrace: { callFrames: [] },
              text: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }

      case "script.callFunction": {
        const ctxId = params.target?.context;
        const ctx = getBrowsingContext(ctxId);
        const args = (params.arguments ?? []).map(fromBiDiRemoteValue);
        const thisVal =
          params.this !== undefined
            ? fromBiDiRemoteValue(params.this)
            : undefined;
        try {
          const fn = vm.runInContext(
            `(${params.functionDeclaration})`,
            ctx.vmContext,
            {
              timeout: 1500,
            },
          );
          let val = fn.apply(thisVal, args);
          if (params.awaitPromise && val && typeof val.then === "function") {
            val = await val;
          }
          return {
            type: "success",
            realm: ctx.realm,
            result: toBiDiRemoteValue(val),
          };
        } catch (err) {
          return {
            type: "exception",
            realm: ctx.realm,
            exceptionDetails: {
              columnNumber: 0,
              lineNumber: 0,
              stackTrace: { callFrames: [] },
              text: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }

      case "input.performActions": {
        const ctx = getBrowsingContext(params.context);
        let pointerPos = { x: 0, y: 0 };
        for (const source of params.actions ?? []) {
          if (source.type === "pointer") {
            for (const item of source.actions ?? []) {
              if (item.type === "pointerMove") {
                pointerPos = { x: Number(item.x) || 0, y: Number(item.y) || 0 };
              } else if (item.type === "pointerUp") {
                const all = ctx.collectAllElements?.() ?? [];
                const hit = all.find((el) => {
                  const r = el.getBoundingClientRect();
                  return (
                    r.width > 0 &&
                    r.height > 0 &&
                    pointerPos.x >= r.left &&
                    pointerPos.x <= r.right &&
                    pointerPos.y >= r.top &&
                    pointerPos.y <= r.bottom
                  );
                });
                if (hit) {
                  hit.focus();
                  hit.click();
                }
              }
            }
          } else if (source.type === "key") {
            const target = ctx.focusedElement;
            if (!target) continue;
            let changed = false;
            for (const item of source.actions ?? []) {
              if (item.type === "keyDown" && typeof item.value === "string") {
                if (item.value.length === 1) {
                  target.value = `${target.value}${item.value}`;
                  changed = true;
                } else if (item.value === "\uE007" || item.value === "Enter") {
                  target.dispatchEvent(
                    new ctx.MockEvent("submit", { bubbles: true }),
                  );
                }
              }
            }
            if (changed) {
              target.dispatchEvent(
                new ctx.MockEvent("input", { bubbles: true }),
              );
              target.dispatchEvent(
                new ctx.MockEvent("change", { bubbles: true }),
              );
            }
          }
        }
        return {};
      }

      case "storage.getCookies": {
        const ctxUserContext = params.partition?.context
          ? browsingContexts.get(params.partition.context)?.userContext
          : undefined;
        const ucId =
          params.partition?.userContext || ctxUserContext || "default";
        const uc = getUserContext(ucId);
        let filter = { ...(params.filter ?? {}) };
        if (!filter.domain && params.partition?.sourceOrigin) {
          try {
            filter.domain = new URL(params.partition.sourceOrigin).hostname;
          } catch {
            // ignore
          }
        }
        return {
          cookies: uc.listBiDiCookies(filter),
          partitionKey: {},
        };
      }

      case "storage.setCookie": {
        const ctxUserContext = params.partition?.context
          ? browsingContexts.get(params.partition.context)?.userContext
          : undefined;
        const ucId =
          params.partition?.userContext || ctxUserContext || "default";
        const uc = getUserContext(ucId);
        const cookie = params.cookie ?? {};
        let domain = cookie.domain;
        if (!domain && params.partition?.sourceOrigin) {
          try {
            domain = new URL(params.partition.sourceOrigin).hostname;
          } catch {
            domain = "";
          }
        }
        uc.setCookie({ ...cookie, domain });
        return { partitionKey: {} };
      }

      default: {
        const err = new Error(`unknown command: ${method}`);
        err.bidiError = "unknown command";
        throw err;
      }
    }
  }

  const server = createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/status" || urlPath === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ value: { ready: true, activeSessionId } }));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (
      !key ||
      String(req.headers.upgrade || "").toLowerCase() !== "websocket"
    ) {
      socket.destroy();
      return;
    }

    const accept = createHash("sha1")
      .update(`${key}${WS_MAGIC_GUID}`)
      .digest("base64");

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );

    const wsState = {
      id: randomUUID(),
      socket,
      closed: false,
      buffer: Buffer.alloc(0),
      fragmentChunks: [],
    };
    sockets.add(wsState);

    socket.on("data", (chunk) => {
      wsState.buffer = Buffer.concat([wsState.buffer, chunk]);
      const { frames, remaining } = parseWsFrames(wsState.buffer);
      wsState.buffer = Buffer.from(remaining);

      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          wsState.closed = true;
          try {
            socket.write(encodeWsFrame(0x8, frame.payload));
          } catch {
            // ignore
          }
          socket.end();
          sockets.delete(wsState);
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, frame.payload));
          continue;
        }
        if (frame.opcode === 0xa) continue;

        if (frame.opcode === 0x1 || frame.opcode === 0x0) {
          wsState.fragmentChunks.push(frame.payload);
          if (!frame.fin) continue;
          const text = Buffer.concat(wsState.fragmentChunks).toString("utf8");
          wsState.fragmentChunks = [];

          void (async () => {
            let msg;
            try {
              msg = JSON.parse(text);
            } catch {
              sendWsJson(wsState, {
                type: "error",
                id: null,
                error: "invalid argument",
                message: "Malformed JSON payload",
              });
              return;
            }
            const id = msg.id ?? null;
            try {
              const result = await handleCommand(msg.method, msg.params ?? {});
              sendWsJson(wsState, { type: "success", id, result });
            } catch (err) {
              sendWsJson(wsState, {
                type: "error",
                id,
                error: err?.bidiError || "unknown error",
                message: err instanceof Error ? err.message : String(err),
              });
            }
          })();
        }
      }
    });

    socket.on("close", () => {
      wsState.closed = true;
      sockets.delete(wsState);
    });
    socket.on("error", () => {
      wsState.closed = true;
      sockets.delete(wsState);
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => resolveListen());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const httpUrl = `http://${host}:${actualPort}`;
  const wsUrl = `ws://${host}:${actualPort}/session`;

  return {
    port: actualPort,
    httpUrl,
    wsUrl,
    stats,
    async close() {
      for (const ws of sockets) {
        ws.closed = true;
        try {
          ws.socket.write(encodeWsFrame(0x8));
        } catch {
          // ignore
        }
        ws.socket.destroy();
      }
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((done) => server.close(() => done()));
    },
  };
}

const isDirectCli =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectCli) {
  let port = 0;
  for (let i = 2; i < process.argv.length; i += 1) {
    if (process.argv[i] === "--port" && process.argv[i + 1]) {
      port = Number(process.argv[++i]) || 0;
    }
  }
  const srv = await startMockBiDiServer({ port });
  process.stdout.write(
    `${JSON.stringify({ ok: true, wsUrl: srv.wsUrl, httpUrl: srv.httpUrl })}\n`,
  );
  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
