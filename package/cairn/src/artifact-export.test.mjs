import assert from "node:assert/strict";
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  EXPORT_FORMATS,
  MAX_EXPORT_INPUT_BYTES,
  MAX_EXPORT_ROWS,
  encodeCsvField,
  escapeHtml,
  exportArtifact,
  neutralizeCsvFormula,
  normalizeExportInput,
  parseExportArgs,
  runExportCli,
  sanitizeSafeUrl,
  writeExportArtifact,
} from "../dist/src/artifact-export.js";

function createSink() {
  let buffer = "";
  return {
    write(chunk) {
      buffer += String(chunk);
    },
    read() {
      return buffer;
    },
  };
}

function createMulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function parseRfc4180(csvText) {
  const text = csvText.startsWith("\uFEFF") ? csvText.slice(1) : csvText;
  if (text.length === 0) return [];
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      assert.equal(
        field.length,
        0,
        "unexpected quote inside unquoted RFC-4180 field",
      );
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      assert.equal(text[i + 1], "\n", "RFC-4180 requires CRLF line endings");
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
    } else {
      assert.notEqual(
        ch,
        "\n",
        "unexpected bare LF outside quotes in RFC-4180",
      );
      field += ch;
    }
  }

  assert.equal(inQuotes, false, "unterminated quoted field in RFC-4180 CSV");
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function countUnescapedPipes(line) {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "\\") {
      i += 1;
      continue;
    }
    if (line[i] === "|") count += 1;
  }
  return count;
}

test("escapeHtml escapes all six HTML/attribute/template metacharacters in one pass", () => {
  assert.equal(
    escapeHtml(`& < > " ' \` <script>alert("xss")</script>`),
    `&amp; &lt; &gt; &quot; &#39; &#96; &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;`,
  );
  assert.equal(escapeHtml("plain_text-123"), "plain_text-123");
});

test("sanitizeSafeUrl strictly allows http/https and rejects control chars and dangerous schemes", () => {
  assert.equal(
    sanitizeSafeUrl("https://example.com/path?a=1&b=2#sec"),
    "https://example.com/path?a=1&b=2#sec",
  );
  assert.equal(
    sanitizeSafeUrl("  http://localhost:3000/items  "),
    "http://localhost:3000/items",
  );

  const unsafe = [
    "",
    "   ",
    " \tJaVaScRiPt:alert(1)",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "chrome-extension://abcdef/popup.html",
    "https://example.com/a\nb",
    "https://example.com/a\tb",
    "https://example.com/a\0b",
    "//evil.example/path",
    "not a url",
  ];
  for (const raw of unsafe) {
    assert.equal(
      sanitizeSafeUrl(raw),
      null,
      `expected null for ${JSON.stringify(raw)}`,
    );
  }

  const quoted = sanitizeSafeUrl('https://example.com/" onmouseover="alert(1)');
  assert.ok(quoted === null || !quoted.includes('"'));
});

test("neutralizeCsvFormula handles raw and padded formula prefixes on strings and strict numbers", () => {
  const payloads = [
    "=1+1",
    " =1+1",
    "\t=CMD|' /C calc'!A0",
    "\r\n+2+3",
    "\uFEFF@SUM(1+1)",
    "\u00A0\uFEFF-1+1",
    '\x01=HYPERLINK("https://evil.test","click")',
    "|calc",
    "-2+3",
    "+42",
    "@IMPORTXML",
    "-42",
  ];
  for (const p of payloads) {
    const res = neutralizeCsvFormula(p);
    assert.equal(
      res.neutralized,
      true,
      `expected neutralized for ${JSON.stringify(p)}`,
    );
    assert.ok(
      res.text.startsWith("'"),
      `expected leading quote for ${JSON.stringify(p)}`,
    );
  }

  // NUL bytes are stripped before checking
  const nulRes = neutralizeCsvFormula("\0=1+1");
  assert.equal(nulRes.neutralized, true);
  assert.equal(nulRes.text, "'=1+1");

  // Finite numbers remain unneutralized by default, neutralized in strict mode
  assert.deepEqual(neutralizeCsvFormula(-42), {
    text: "-42",
    neutralized: false,
  });
  assert.deepEqual(neutralizeCsvFormula(-0), { text: "0", neutralized: false });
  assert.deepEqual(neutralizeCsvFormula(-42, { allowNumericLiterals: false }), {
    text: "'-42",
    neutralized: true,
  });

  // Non-finite numbers and BigInt
  assert.deepEqual(neutralizeCsvFormula(-Infinity), {
    text: "'-Infinity",
    neutralized: true,
  });
  assert.deepEqual(neutralizeCsvFormula(-42n), {
    text: "'-42",
    neutralized: true,
  });
  assert.deepEqual(neutralizeCsvFormula(42n), {
    text: "42",
    neutralized: false,
  });
  assert.deepEqual(neutralizeCsvFormula("safe text"), {
    text: "safe text",
    neutralized: false,
  });
});

test("encodeCsvField follows RFC-4180 quoting and strips NUL", () => {
  assert.equal(encodeCsvField("plain"), "plain");
  assert.equal(encodeCsvField("a,b"), '"a,b"');
  assert.equal(encodeCsvField('say "hi"'), '"say ""hi"""');
  assert.equal(encodeCsvField("line1\r\nline2"), '"line1\r\nline2"');
  assert.equal(encodeCsvField("a\0b"), "ab");
});

test("normalizeExportInput accepts all input shapes, strips prototype keys without mutation, and handles cycles/BigInt/NaN", () => {
  // 1. Array of records
  const arr = normalizeExportInput([{ a: 1 }, { a: 2, b: "x" }]);
  assert.equal(arr.rows.length, 2);

  // 2. Single record
  const single = normalizeExportInput({ name: "cairn", count: 3 });
  assert.deepEqual(single.rows, [{ name: "cairn", count: 3 }]);

  // 3. extractStructured { items } shape
  const itemsShape = normalizeExportInput({
    title: "Items",
    items: [{ id: 1, title: "One" }],
  });
  assert.equal(itemsShape.title, "Items");
  assert.deepEqual(itemsShape.rows, [{ id: 1, title: "One" }]);

  // 4. Prototype pollution & non-mutation + circular + BigInt + NaN
  const parsed = JSON.parse(
    '{"title":"Safe","rows":[{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad2","ok":1,"nested":{"__proto__":{"p":1},"v":2}}]}',
  );
  const circular = { name: "loop", big: 42n, badNum: NaN, inf: Infinity };
  circular.self = circular;
  parsed.rows.push(circular);

  const snapshotKeysBefore = Object.keys(parsed.rows[0]);
  const norm = normalizeExportInput(parsed);
  assert.deepEqual(Object.keys(parsed.rows[0]), snapshotKeysBefore);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.hasOwn(norm.rows[0], "__proto__"), false);
  assert.equal(Object.hasOwn(norm.rows[0], "constructor"), false);
  assert.equal(Object.hasOwn(norm.rows[0], "prototype"), false);
  assert.equal(Object.hasOwn(norm.rows[0].nested, "__proto__"), false);
  assert.equal(norm.rows[1].self, "[Circular]");
  assert.equal(norm.rows[1].big, 42n);
  assert.ok(Number.isNaN(norm.rows[1].badNum));

  // Invalid inputs
  assert.throws(
    () => normalizeExportInput(null),
    (err) => err?.error_code === "EXPORT_INVALID_ARGUMENT",
  );
  assert.throws(
    () => normalizeExportInput({ rows: "not-array" }),
    (err) => err?.error_code === "EXPORT_INVALID_ARGUMENT",
  );
  assert.throws(
    () => normalizeExportInput([123]),
    (err) => err?.error_code === "EXPORT_INVALID_ARGUMENT",
  );
  const tooMany = new Array(MAX_EXPORT_ROWS + 1).fill({ a: 1 });
  assert.throws(
    () => normalizeExportInput(tooMany),
    (err) => err?.error_code === "EXPORT_PAYLOAD_TOO_LARGE",
  );
});

test("exportArtifact renders hardened HTML with CSP, escaping, and safe linkification", () => {
  const res = exportArtifact(
    {
      title: `Report <script>alert(1)</script> "\`test\``,
      metadata: {
        'bad"key': `'><svg onload=alert(1)>`,
      },
      rows: [
        {
          name: `<img src=x onerror=alert(1)>`,
          link: `https://example.com/" onmouseover="alert(1)`,
          badLink: ` \tJaVaScRiPt:alert(1)`,
          goodLink: `https://docs.example.org/a?x=1&y=2`,
        },
      ],
    },
    {
      format: "html",
      linkifyUrls: true,
      exportedAt: "2026-12-06T00:00:00.000Z",
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.mimeType, "text/html; charset=utf-8");
  assert.ok(res.content.includes("script-src 'none'"));
  assert.ok(!/<script/i.test(res.content));
  assert.ok(!/<svg/i.test(res.content));
  assert.ok(!/<img/i.test(res.content));
  assert.ok(!/<a\b[^>]*href\s*=\s*["']\s*javascript:/i.test(res.content));
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(res.content));
  assert.ok(
    res.content.includes(
      '<a href="https://docs.example.org/a?x=1&amp;y=2" rel="noopener noreferrer">https://docs.example.org/a?x=1&amp;y=2</a>',
    ),
  );
});

test("exportArtifact renders CSV with formula neutralization on headers and cells, CRLF, and BOM", () => {
  const res = exportArtifact(
    [
      {
        '=HYPERLINK("https://evil.test","x")': " =1+1",
        safe: -10,
        strNum: "-10",
        padded: "\uFEFF@SUM(1+1)",
      },
    ],
    {
      format: "csv",
      bom: true,
    },
  );
  assert.ok(res.content.startsWith("\uFEFF"));
  assert.equal(res.formulasNeutralized, 4);
  const parsed = parseRfc4180(res.content);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0][0], '\'=HYPERLINK("https://evil.test","x")');
  assert.equal(parsed[1][0], "' =1+1");
  assert.equal(parsed[1][1], "-10");
  assert.equal(parsed[1][2], "'-10");
  assert.equal(parsed[1][3], "'\uFEFF@SUM(1+1)");

  const strictRes = exportArtifact([{ num: -10 }], {
    format: "csv",
    allowNumericLiterals: false,
  });
  assert.equal(strictRes.formulasNeutralized, 1);
  assert.deepEqual(parseRfc4180(strictRes.content), [["num"], ["'-10"]]);
});

test("exportArtifact renders Markdown without raw HTML and JSON with BigInt/NaN/circular/redaction safety", () => {
  const mdRes = exportArtifact(
    {
      title: "MD <script>bad</script> | `x`",
      rows: [
        {
          "col|1": "line1\nline2 | `code` \\ <img src=x>",
          col2: "<a href=x>",
        },
      ],
    },
    { format: "md", exportedAt: "2026-12-06T00:00:00.000Z" },
  );
  assert.ok(!mdRes.content.includes("<"));
  assert.ok(!mdRes.content.includes(">"));
  const tableLines = mdRes.content
    .split("\n")
    .filter((line) => line.startsWith("| "));
  assert.equal(tableLines.length, 3);
  for (const line of tableLines) {
    assert.equal(countUnescapedPipes(line), 3);
  }

  const circ = {
    secret: "Bearer tok_super_secret_987654",
    big: 42n,
    nanVal: NaN,
    infVal: Infinity,
  };
  circ.self = circ;
  const jsonRes = exportArtifact(
    JSON.parse('{"rows":[{"__proto__":{"x":1},"ok":"a"}]}').rows.concat([circ]),
    {
      format: "json",
      pretty: false,
      exportedAt: "2026-12-06T00:00:00.000Z",
      redactSecrets: ["tok_super_secret_987654"],
    },
  );
  const parsed = JSON.parse(jsonRes.content);
  assert.equal(parsed.rowCount, 2);
  assert.equal(parsed.rows[1].big, "42");
  assert.equal(parsed.rows[1].nanVal, null);
  assert.equal(parsed.rows[1].infVal, null);
  assert.equal(parsed.rows[1].self, "[Circular]");
  assert.ok(!jsonRes.content.includes("tok_super_secret_987654"));
  assert.ok(!jsonRes.content.includes('"__proto__"'));

  assert.throws(
    () => exportArtifact([], { format: "xlsx" }),
    (err) => err?.error_code === "EXPORT_INVALID_FORMAT",
  );
});

test("writeExportArtifact writes 0700/0600 atomically and rejects executable paths and symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-export-test-"));
  try {
    const outDir = join(dir, "nested");
    const outPath = join(outDir, "report.html");
    const artifact = exportArtifact([{ a: 1 }], {
      format: "html",
      exportedAt: "2026-12-06T00:00:00.000Z",
    });

    const written = await writeExportArtifact(artifact, outPath);
    assert.equal(written.outPath, outPath);
    assert.equal(written.bytes, artifact.bytes);
    assert.equal(written.sha256, artifact.sha256);

    const dirMode = (await stat(outDir)).mode & 0o777;
    const fileMode = (await stat(outPath)).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);
    const entries = await readdir(outDir);
    assert.deepEqual(entries, ["report.html"]);

    // Rejects executable filenames
    for (const badName of [
      "report.sh",
      "payload.exe",
      "evil.exe.txt",
      "run.js",
    ]) {
      await assert.rejects(
        () => writeExportArtifact(artifact, join(outDir, badName)),
        (err) => err?.error_code === "EXPORT_UNSAFE_PATH",
      );
    }

    // Rejects symlinks without modifying symlink target
    const realTarget = join(outDir, "do-not-touch.txt");
    await writeFile(realTarget, "IMMUTABLE", "utf8");
    const linkPath = join(outDir, "report-link.csv");
    await symlink(realTarget, linkPath);
    await assert.rejects(
      () => writeExportArtifact(artifact, linkPath),
      (err) => err?.error_code === "EXPORT_UNSAFE_PATH",
    );
    assert.equal(await readFile(realTarget, "utf8"), "IMMUTABLE");
    assert.equal((await lstat(linkPath)).isSymbolicLink(), true);

    // Rejects existing directory target
    await assert.rejects(
      () => writeExportArtifact(artifact, outDir),
      (err) => err?.error_code === "EXPORT_UNSAFE_PATH",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseExportArgs and runExportCli cover piping, --out, --json, stdin stream, and error exit codes", async () => {
  // Help
  {
    const stdout = createSink();
    const stderr = createSink();
    const code = await runExportCli({ argv: ["--help"], stdout, stderr });
    assert.equal(code, 0);
    assert.ok(stdout.read().includes("cairn export --format"));
    assert.equal(stderr.read(), "");
  }

  // Missing format / invalid format
  {
    const stdout = createSink();
    const stderr = createSink();
    const code = await runExportCli({ argv: ["--json"], stdout, stderr });
    assert.equal(code, 2);
    const errObj = JSON.parse(stderr.read());
    assert.equal(errObj.ok, false);
    assert.equal(errObj.error_code, "EXPORT_INVALID_ARGUMENT");
  }
  {
    const stdout = createSink();
    const stderr = createSink();
    const code = await runExportCli({
      argv: ["--format", "pdf", "--json"],
      stdout,
      stderr,
    });
    assert.equal(code, 2);
    const errObj = JSON.parse(stderr.read());
    assert.equal(errObj.error_code, "EXPORT_INVALID_FORMAT");
  }

  // Raw piping to stdout (no --out, no --json)
  {
    const stdout = createSink();
    const stderr = createSink();
    const code = await runExportCli({
      argv: ["--format", "csv", "--columns", "b,a", "--strict-csv-numbers"],
      stdinText: JSON.stringify([{ a: -1, b: "=1+1" }]),
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    assert.equal(stderr.read(), "");
    assert.deepEqual(parseRfc4180(stdout.read()), [
      ["b", "a"],
      ["'=1+1", "'-1"],
    ]);
  }

  // Stream stdin + --out + --json metadata receipt + file I/O
  const dir = await mkdtemp(join(tmpdir(), "cairn-export-cli-"));
  try {
    const outFile = join(dir, "out.md");
    const inFile = join(dir, "in.json");
    await writeFile(
      inFile,
      JSON.stringify({ items: [{ name: "Alice", score: 10 }] }),
      "utf8",
    );

    const stdout = createSink();
    const stderr = createSink();
    const code = await runExportCli({
      argv: [
        "--format=md",
        `--from-json=${inFile}`,
        `--out=${outFile}`,
        "--title",
        "Leaderboard",
        "--json",
      ],
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    const receipt = JSON.parse(stdout.read());
    assert.equal(receipt.ok, true);
    assert.equal(receipt.format, "md");
    assert.equal(receipt.rowCount, 1);
    assert.equal(receipt.outPath, outFile);
    assert.equal(receipt.content, undefined);
    const written = await readFile(outFile, "utf8");
    assert.ok(written.includes("# Leaderboard"));

    // Stream stdin via ReadableLike
    const stream = new EventEmitter();
    stream.setEncoding = () => {};
    const sOut = createSink();
    const sErr = createSink();
    const p = runExportCli({
      argv: ["--format", "json", "--compact", "--json"],
      stdin: stream,
      stdout: sOut,
      stderr: sErr,
    });
    stream.emit("data", '[{"k":');
    stream.emit("data", '"v"}]');
    stream.emit("end");
    assert.equal(await p, 0);
    const jsonReceipt = JSON.parse(sOut.read());
    assert.equal(jsonReceipt.ok, true);
    assert.equal(JSON.parse(jsonReceipt.content).rows[0].k, "v");

    // Oversized stdin -> exit 2
    const bigOut = createSink();
    const bigErr = createSink();
    const bigCode = await runExportCli({
      argv: ["--format", "json", "--json"],
      stdinText: "x".repeat(MAX_EXPORT_INPUT_BYTES + 1),
      stdout: bigOut,
      stderr: bigErr,
    });
    assert.equal(bigCode, 2);
    assert.equal(
      JSON.parse(bigErr.read()).error_code,
      "EXPORT_PAYLOAD_TOO_LARGE",
    );

    // Missing input file -> exit 1
    const missOut = createSink();
    const missErr = createSink();
    const missCode = await runExportCli({
      argv: [
        "--format",
        "csv",
        "--from-json",
        join(dir, "missing.json"),
        "--json",
      ],
      stdout: missOut,
      stderr: missErr,
    });
    assert.equal(missCode, 1);
    assert.equal(JSON.parse(missErr.read()).error_code, "EXPORT_FAILED");

    // Unsafe --out -> exit 2
    const badOut = createSink();
    const badErr = createSink();
    const badCode = await runExportCli({
      argv: ["--format", "csv", "--out", join(dir, "report.sh"), "--json"],
      stdinText: '[{"a":1}]',
      stdout: badOut,
      stderr: badErr,
    });
    assert.equal(badCode, 2);
    assert.equal(JSON.parse(badErr.read()).error_code, "EXPORT_UNSAFE_PATH");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // parseExportArgs sanity check
  const parsed = parseExportArgs(["--format", "html", "--linkify"]);
  assert.equal(parsed.kind, "command");
  assert.equal(parsed.format, "html");
  assert.equal(parsed.linkifyUrls, true);
});

test("property: HTML export enforces CSP script-src 'none' and zero XSS vectors across arbitrary payloads", () => {
  const rng = createMulberry32(0x1700a11ce);
  const xssPayloads = [
    "<script>alert(1)</script>",
    "</script><script>alert(2)</script>",
    '"><svg onload=alert(3)>',
    "' onclick='alert(4)'",
    "`${alert(5)}`",
    "javascript:alert(6)",
    " \tJaVaScRiPt:alert(7)",
    "data:text/html,<script>alert(8)</script>",
    'https://example.com/" onmouseover="alert(9)',
    "https://safe.example.org/docs?q=1&v=2",
  ];

  for (let trial = 0; trial < 60; trial += 1) {
    const colCount = 2 + Math.floor(rng() * 4);
    const columns = [];
    for (let c = 0; c < colCount; c += 1) {
      columns.push(`col_${c}_${pick(rng, xssPayloads)}`);
    }
    const rowCount = 1 + Math.floor(rng() * 6);
    const rows = [];
    for (let r = 0; r < rowCount; r += 1) {
      const row = {};
      for (const col of columns) {
        row[col] = pick(rng, xssPayloads);
      }
      rows.push(row);
    }

    const res = exportArtifact(
      {
        title: pick(rng, xssPayloads),
        metadata: { [pick(rng, xssPayloads)]: pick(rng, xssPayloads) },
        columns,
        rows,
      },
      {
        format: "html",
        linkifyUrls: rng() > 0.3,
        exportedAt: "2026-12-06T12:00:00.000Z",
      },
    );

    assert.ok(res.content.includes("script-src 'none'"));
    assert.ok(!/<script/i.test(res.content), "unescaped <script found");
    assert.ok(!/<svg/i.test(res.content), "unescaped <svg found");
    assert.ok(
      !/<[^>]*\son[a-z]+\s*=/i.test(res.content),
      "active on* attribute found in HTML tag",
    );
    assert.ok(
      !/href\s*=\s*["']\s*(javascript|data|vbscript):/i.test(res.content),
      "unsafe href scheme found",
    );
  }
});

test("property: CSV RFC-4180 round-trip and universal formula neutralization on headers & cells", () => {
  const rng = createMulberry32(0x1700c51);
  const formulaStarters = ["=", "+", "-", "@", "\t", "\r", "\n", "|"];
  const pads = [
    "",
    " ",
    "  ",
    "\t",
    "\r\n",
    "\u00A0",
    "\uFEFF",
    "\x01",
    " \t\uFEFF",
  ];
  const safeSnippets = [
    "plain",
    "hello, world",
    'quote "inside"',
    "multi\r\nline",
    "中文内容",
    "café",
    "",
  ];

  for (let trial = 0; trial < 60; trial += 1) {
    const colCount = 2 + Math.floor(rng() * 4);
    const columns = [];
    let expectedNeutralized = 0;

    for (let c = 0; c < colCount; c += 1) {
      let header;
      if (rng() < 0.5) {
        header = `${pick(rng, pads)}${pick(rng, formulaStarters)}HDR_${c}_${pick(rng, safeSnippets)}`;
        expectedNeutralized += 1;
      } else {
        header = `h_${c}_${pick(rng, safeSnippets)}`;
      }
      if (!columns.includes(header)) {
        columns.push(header);
      } else {
        // Deduped column won't appear twice; recompute cleanly below
        columns.push(`uniq_${c}_${header}`);
      }
    }

    // Recompute exact expected neutralized header count
    expectedNeutralized = 0;
    for (const h of columns) {
      if (
        neutralizeCsvFormula(h, { allowNumericLiterals: false }).neutralized
      ) {
        expectedNeutralized += 1;
      }
    }

    const rowCount = 1 + Math.floor(rng() * 8);
    const rows = [];
    const allowNumericLiterals = rng() > 0.3;

    for (let r = 0; r < rowCount; r += 1) {
      const row = {};
      for (const col of columns) {
        let val;
        const kind = rng();
        if (kind < 0.45) {
          val = `${pick(rng, pads)}${pick(rng, formulaStarters)}${pick(rng, safeSnippets)}`;
        } else if (kind < 0.65) {
          val = Math.floor((rng() - 0.5) * 1000);
        } else {
          val = pick(rng, safeSnippets);
        }
        row[col] = val;
        if (neutralizeCsvFormula(val, { allowNumericLiterals }).neutralized) {
          expectedNeutralized += 1;
        }
      }
      rows.push(row);
    }

    const res = exportArtifact(
      { columns, rows },
      { format: "csv", allowNumericLiterals, bom: rng() > 0.5 },
    );

    assert.equal(res.formulasNeutralized, expectedNeutralized);
    const matrix = parseRfc4180(res.content);
    assert.equal(matrix.length, rowCount + 1);
    for (let r = 0; r < matrix.length; r += 1) {
      const row = matrix[r];
      assert.equal(row.length, columns.length);
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c];
        const origVal = r === 0 ? columns[c] : rows[r - 1][columns[c]];
        if (
          r > 0 &&
          allowNumericLiterals &&
          typeof origVal === "number" &&
          Number.isFinite(origVal)
        ) {
          assert.equal(cell, Object.is(origVal, -0) ? "0" : String(origVal));
          continue;
        }
        const trimmed = cell.replace(/^[\s\x00-\x20\u00A0\uFEFF]+/, "");
        assert.equal(
          /^[=+\-@\t\r\n|]/.test(cell) || /^[=+\-@\t\r\n|]/.test(trimmed),
          false,
          `unneutralized formula cell survived: ${JSON.stringify(cell)}`,
        );
      }
    }
  }
});

test("property: determinism across fixed exportedAt, Markdown pipe invariants, and prototype safety", () => {
  const rng = createMulberry32(0x1700d37);
  const tokens = [
    "a|b",
    "x\\y",
    "`code`",
    "<tag>",
    "line1\nline2",
    "中文",
    "=SUM(A1:A2)",
  ];

  for (let trial = 0; trial < 40; trial += 1) {
    const cols = ["k1", "k2|pipe", "k3<tag>"];
    const rows = [];
    for (let r = 0; r < 4; r += 1) {
      const obj = JSON.parse(
        '{"__proto__":{"pwn":true},"constructor":"x","prototype":"y"}',
      );
      obj["k1"] = pick(rng, tokens);
      obj["k2|pipe"] = pick(rng, tokens);
      obj["k3<tag>"] = r % 2 === 0 ? 42n : pick(rng, tokens);
      rows.push(obj);
    }

    for (const fmt of EXPORT_FORMATS) {
      const opts = {
        format: fmt,
        title: `Title ${pick(rng, tokens)}`,
        columns: cols,
        exportedAt: "2026-12-06T01:02:03.000Z",
      };
      const a = exportArtifact(rows, opts);
      const b = exportArtifact(rows, opts);
      assert.equal(a.content, b.content);
      assert.equal(a.sha256, b.sha256);
      assert.equal({}.pwn, undefined);

      if (fmt === "md") {
        assert.ok(!a.content.includes("<") && !a.content.includes(">"));
        const lines = a.content.split("\n").filter((l) => l.startsWith("| "));
        assert.equal(lines.length, rows.length + 2);
        for (const l of lines) {
          assert.equal(countUnescapedPipes(l), cols.length + 1);
        }
      }
      if (fmt === "json") {
        assert.ok(!a.content.includes('"__proto__"'));
        assert.ok(!a.content.includes('"constructor"'));
        assert.ok(!a.content.includes('"prototype"'));
      }
    }
  }
});
