import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filterStorageState,
  mergeStorageState,
  originKey,
  redactStorageStateForAudit,
  validateStorageState,
} from "../../dist/src/security/storage-state.js";

const st = (...origins) => ({ version: 1, origins });
const og = (origin, local = [], session) => ({
  origin,
  localStorage: local.map(([name, value]) => ({ name, value })),
  ...(session
    ? { sessionStorage: session.map(([name, value]) => ({ name, value })) }
    : {}),
});

test("accepts valid http/https origins and normalizes them", () => {
  const { state, errors } = validateStorageState(
    st(
      og("HTTPS://Example.COM", [["a", "1"]]),
      og("http://localhost:3000", [["b", "2"]]),
      og("http://127.0.0.1", [["c", "3"]]),
    ),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(
    state.origins.map((o) => o.origin),
    ["https://example.com", "http://localhost:3000", "http://127.0.0.1"],
  );
  assert.deepEqual(state.origins[0].localStorage, [{ name: "a", value: "1" }]);
});

test("rejects invalid origins and forbidden schemes, keeping valid ones", () => {
  const bad = [
    "javascript:alert(1)",
    "data:text/html,x",
    "file:///etc/passwd",
    "chrome-extension://abc",
    "about:blank",
    "ftp://example.com",
    "https://example.com/path",
    "https://example.com/",
    "https://example.com?x=1",
    "https://example.com#h",
    "https://user:pw@example.com",
    "https://example.com:",
    "https://exa mple.com",
    "example.com",
    "",
    42,
    null,
  ];
  const { state, errors } = validateStorageState(
    st(
      ...bad.map((o) => og(o, [["k", "v"]])),
      og("https://ok.test", [["k", "v"]]),
    ),
  );
  assert.deepEqual(
    state.origins.map((o) => o.origin),
    ["https://ok.test"],
  );
  assert.equal(errors.length, bad.length);
  assert.ok(errors.every((e) => !e.includes("alert") && !e.includes("passwd")));
});

test("default ports are dropped and non-default ports kept", () => {
  assert.equal(originKey("http://a.com:80"), "http://a.com");
  assert.equal(originKey("https://a.com:443"), "https://a.com");
  assert.equal(originKey("https://a.com:80"), "https://a.com:80");
  assert.equal(originKey("http://a.com:8080"), "http://a.com:8080");
  assert.throws(() => originKey("http://a.com:99999"), TypeError);
});

test("IPv6 origins are bracketed and normalized", () => {
  assert.equal(originKey("http://[::1]:8080"), "http://[::1]:8080");
  assert.equal(
    originKey("HTTPS://[2001:DB8:0:0:0:0:0:1]:443"),
    "https://[2001:db8::1]",
  );
  const { state } = validateStorageState(st(og("http://[::1]", [["a", "b"]])));
  assert.equal(state.origins[0].origin, "http://[::1]");
});

test("IDN hosts convert to ASCII punycode", () => {
  assert.equal(originKey("https://münchen.de"), "https://xn--mnchen-3ya.de");
  assert.equal(
    originKey("https://MÜNCHEN.de:8443"),
    "https://xn--mnchen-3ya.de:8443",
  );
});

test("duplicate origins merge by canonical key and later entries win", () => {
  const { state, errors } = validateStorageState(
    st(
      og("https://a.com", [
        ["x", "1"],
        ["y", "1"],
      ]),
      og("https://A.com:443", [
        ["x", "2"],
        ["z", "3"],
      ]),
    ),
  );
  assert.deepEqual(errors, []);
  assert.equal(state.origins.length, 1);
  assert.deepEqual(state.origins[0].localStorage, [
    { name: "x", value: "2" },
    { name: "y", value: "1" },
    { name: "z", value: "3" },
  ]);
});

test("value, name, per-origin item and origin-count limits", () => {
  const big = validateStorageState(
    st(
      og("https://a.com", [
        ["ok", "x".repeat(65536)],
        ["big", "x".repeat(65537)],
      ]),
    ),
  );
  assert.deepEqual(
    big.state.origins[0].localStorage.map((i) => i.name),
    ["ok"],
  );
  assert.equal(big.errors.length, 1);

  const longName = validateStorageState(
    st(
      og("https://a.com", [
        ["n".repeat(256), "v"],
        ["n".repeat(257), "v"],
      ]),
    ),
  );
  assert.equal(longName.state.origins[0].localStorage.length, 1);
  assert.equal(longName.errors.length, 1);

  // multibyte: 22000 x 3 bytes > 64KB although string length is small
  const multi = validateStorageState(
    st(og("https://a.com", [["m", "€".repeat(22000)]])),
  );
  assert.equal(multi.state.origins[0].localStorage.length, 0);

  const items = Array.from({ length: 501 }, (_, i) => [`k${i}`, "v"]);
  const many = validateStorageState(st(og("https://a.com", items)));
  assert.equal(many.state.origins[0].localStorage.length, 500);
  assert.equal(many.errors.length, 1);
  // overriding an existing key at the cap is still allowed
  const over = validateStorageState(
    st(
      og("https://a.com", items.slice(0, 500)),
      og("https://a.com", [["k0", "new"]]),
    ),
  );
  assert.deepEqual(over.errors, []);
  assert.equal(over.state.origins[0].localStorage[0].value, "new");

  const origins = Array.from({ length: 51 }, (_, i) =>
    og(`https://h${i}.test`, [["a", "b"]]),
  );
  const lots = validateStorageState(st(...origins));
  assert.equal(lots.state.origins.length, 50);
  assert.equal(lots.errors.length, 1);
});

test("total size limit is exactly 5MB", () => {
  const mk = (n, valueLen) =>
    Array.from({ length: n }, (_, i) => [
      String(i).padStart(2, "0"),
      "v".repeat(valueLen),
    ]);
  // 80 * (2 + 65534) = 5242880 = 5MB exactly
  const exact = validateStorageState(st(og("https://a.com", mk(80, 65534))));
  assert.deepEqual(exact.errors, []);
  assert.equal(redactStorageStateForAudit(exact.state).bytes, 5 * 1024 * 1024);

  const over = validateStorageState(
    st(og("https://a.com", [...mk(80, 65534), ["zz", ""]])),
  );
  assert.equal(over.state.origins[0].localStorage.length, 80);
  assert.equal(over.errors.length, 1);

  // total spans origins
  const across = validateStorageState(
    st(og("https://a.com", mk(80, 65534)), og("https://b.com", [["a", "b"]])),
  );
  assert.equal(across.state.origins[1].localStorage.length, 0);
  assert.equal(across.errors.length, 1);
});

test("__proto__, constructor and prototype keys are rejected without pollution", () => {
  const input = JSON.parse(
    '{"version":1,"origins":[{"origin":"https://a.com","localStorage":[' +
      '{"name":"__proto__","value":"x"},{"name":"constructor","value":"x"},' +
      '{"name":"prototype","value":"x"},{"name":"safe","value":"ok"}],' +
      '"__proto__":{"polluted":true}}]}',
  );
  const { state, errors } = validateStorageState(input);
  assert.equal(errors.length, 3);
  assert.deepEqual(state.origins[0].localStorage, [
    { name: "safe", value: "ok" },
  ]);
  assert.equal({}.polluted, undefined);
  assert.equal(state.origins[0].polluted, undefined);
  const merged = mergeStorageState(
    state,
    JSON.parse(
      '{"version":1,"origins":[{"origin":"https://a.com","localStorage":[{"name":"__proto__","value":"x"}]}]}',
    ),
  );
  assert.deepEqual(merged.origins[0].localStorage, [
    { name: "safe", value: "ok" },
  ]);
});

test("sessionStorage is validated and kept only when provided", () => {
  const { state, errors } = validateStorageState(
    st(
      og(
        "https://a.com",
        [["l", "1"]],
        [
          ["s", "2"],
          ["s", "3"],
        ],
      ),
      og("https://b.com", [["l", "1"]]),
    ),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(state.origins[0].sessionStorage, [
    { name: "s", value: "3" },
  ]);
  assert.equal("sessionStorage" in state.origins[1], false);
  const bad = validateStorageState(
    st({ origin: "https://a.com", localStorage: [], sessionStorage: "x" }),
  );
  assert.equal(bad.errors.length, 1);
});

test("non-string and malformed values are skipped with errors", () => {
  const { state, errors } = validateStorageState(
    st({
      origin: "https://a.com",
      localStorage: [
        { name: "n", value: 1 },
        { name: 2, value: "v" },
        { name: "o", value: { x: 1 } },
        null,
        "str",
        { name: "lone", value: "\ud800" },
        { name: "good", value: "" },
      ],
    }),
  );
  assert.deepEqual(state.origins[0].localStorage, [
    { name: "good", value: "" },
  ]);
  assert.equal(errors.length, 6);
  assert.deepEqual(validateStorageState(null).state, null);
  assert.deepEqual(
    validateStorageState({ version: 2, origins: [] }).state,
    null,
  );
  assert.deepEqual(
    validateStorageState({ version: 1, origins: {} }).state,
    null,
  );
  assert.deepEqual(validateStorageState([]).state, null);
});

test("merge: b overrides a, order is stable, inputs untouched", () => {
  const a = st(
    og(
      "https://a.com",
      [
        ["x", "1"],
        ["y", "1"],
      ],
      [["s", "1"]],
    ),
    og("https://b.com", [["k", "1"]]),
  );
  const b = st(
    og("https://c.com", [["q", "1"]]),
    og("https://A.com:443", [
      ["y", "2"],
      ["z", "2"],
    ]),
  );
  const snapshot = JSON.stringify([a, b]);
  const m = mergeStorageState(a, b);
  assert.equal(JSON.stringify([a, b]), snapshot);
  assert.deepEqual(
    m.origins.map((o) => o.origin),
    ["https://a.com", "https://b.com", "https://c.com"],
  );
  assert.deepEqual(m.origins[0].localStorage, [
    { name: "x", value: "1" },
    { name: "y", value: "2" },
    { name: "z", value: "2" },
  ]);
  assert.deepEqual(m.origins[0].sessionStorage, [{ name: "s", value: "1" }]);
  assert.deepEqual(mergeStorageState(st(), st()), st());
});

test("filter keeps only requested origins after normalization", () => {
  const s = st(
    og("https://a.com", [["x", "1"]]),
    og("http://localhost:3000", [["y", "1"]], [["s", "1"]]),
    og("https://b.com", [["z", "1"]]),
  );
  const f = filterStorageState(s, [
    "HTTP://LOCALHOST:3000",
    "https://a.com:443",
    "not an origin",
  ]);
  assert.deepEqual(
    f.origins.map((o) => o.origin),
    ["https://a.com", "http://localhost:3000"],
  );
  assert.deepEqual(f.origins[1].sessionStorage, [{ name: "s", value: "1" }]);
  assert.deepEqual(filterStorageState(s, []), st());
});

test("audit redaction returns counts only, never values", () => {
  const s = st(
    og("https://a.com", [["tok", "SECRET-VALUE"]], [["sid", "SECRET-2"]]),
  );
  const r = redactStorageStateForAudit(s);
  assert.deepEqual(r, { origins: 1, keys: 2, bytes: 3 + 12 + 3 + 8 });
  assert.deepEqual(Object.keys(r).sort(), ["bytes", "keys", "origins"]);
  assert.ok(!JSON.stringify(r).includes("SECRET"));
  assert.deepEqual(redactStorageStateForAudit(st()), {
    origins: 0,
    keys: 0,
    bytes: 0,
  });
});

test("validation is deterministic and idempotent", () => {
  const input = st(
    og("https://B.com", [
      ["b", "2"],
      ["a", "1"],
    ]),
    og("https://a.com:443", [["a", "1"]], [["s", "é"]]),
    og("bad", [["a", "1"]]),
  );
  const first = validateStorageState(input);
  const second = validateStorageState(input);
  assert.deepEqual(first, second);
  assert.deepEqual(validateStorageState(first.state), {
    state: first.state,
    errors: [],
  });
  assert.deepEqual(
    first.state.origins[0].localStorage.map((i) => i.name),
    ["b", "a"],
  );
});

test("error list is capped", () => {
  const { errors } = validateStorageState(
    st(...Array.from({ length: 500 }, () => og("bad"))),
  );
  assert.equal(errors.length, 101);
  assert.match(errors[100], /400 more errors suppressed/);
});
