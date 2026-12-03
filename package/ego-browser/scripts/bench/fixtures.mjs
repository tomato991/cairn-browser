// Deterministic benchmark fixtures and their local HTTP servers.

import { createHash } from "node:crypto";
import { createServer } from "node:http";

const SEED = 0x5eed1e55;

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const wordParts = [
  "alpha",
  "budget",
  "cache",
  "delta",
  "engine",
  "fixture",
  "gamma",
  "harbor",
  "index",
  "journal",
  "kernel",
  "ledger",
  "matrix",
  "node",
  "orbit",
  "packet",
  "query",
  "relay",
  "stream",
  "token",
];

function words(random, count) {
  const out = [];
  for (let index = 0; index < count; index++)
    out.push(wordParts[Math.floor(random() * wordParts.length)]);
  return out.join(" ");
}

function page(title, body, head = "") {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<link rel="icon" href="/favicon.ico">
${head}
</head>
<body>
<header><nav><a href="#top">Top</a> <a href="#docs">Docs</a> <a href="#help">Help</a></nav></header>
${body}
<footer><p>Benchmark fixture ${title}</p></footer>
</body>
</html>`;
}

const actionScript = `<script>
let benchAcks = 0;
document.addEventListener("click", (event) => {
  if (event.target && event.target.id === "bench-action") {
    benchAcks += 1;
    const node = document.createElement("span");
    node.className = "bench-ack";
    node.textContent = " ack-" + benchAcks;
    document.getElementById("bench-log").appendChild(node);
  }
});
</script>`;

function actionBlock() {
  return `<button id="bench-action" type="button">Bench action</button>
<div id="bench-log"></div>`;
}

function listPage(random) {
  const links = [];
  for (let index = 1; index <= 200; index++)
    links.push(
      `<li><a href="#item-${index}">${index} ${words(random, 2)}</a><span>${words(random, 4)}</span></li>`,
    );
  const nav = links.slice(0, 12).join("");
  return page(
    "Fixture list",
    `<nav class="side">${nav}</nav>
<main><h1>Link list</h1><ul id="links">${links.join("")}</ul>
<aside>${links.slice(20, 32).join("")}</aside>
${actionBlock()}</main>`,
    actionScript,
  );
}

function formPage() {
  const fields = [
    '<label>Name <input id="f1" name="name" type="text"></label>',
    '<label>Email <input id="f2" name="email" type="email"></label>',
    '<label>Phone <input id="f3" name="phone" type="tel"></label>',
    '<label>Age <input id="f4" name="age" type="number"></label>',
    '<label>Date <input id="f5" name="date" type="date"></label>',
    '<label>Password <input id="f6" name="password" type="password"></label>',
    '<label>Notes <textarea id="f7" name="notes"></textarea></label>',
    '<label>Plan <select id="f8" name="plan"><option value="a">A</option><option value="b">B</option><option value="c">C</option></select></label>',
    '<label>Radio one <input id="f9" name="radio" type="radio" value="1"></label>',
    '<label>Radio two <input id="f10" name="radio" type="radio" value="2"></label>',
    '<label>Check one <input id="f11" name="check" type="checkbox"></label>',
    '<label>Check two <input id="f12" name="check2" type="checkbox"></label>',
  ];
  return page(
    "Fixture form",
    `<main><h1>Form</h1><form id="form">${fields.join("\n")}</form>${actionBlock()}</main>`,
    actionScript,
  );
}

function tablePage(random) {
  const rows = [];
  for (let row = 1; row <= 100; row++) {
    const cells = [];
    for (let cell = 1; cell <= 6; cell++)
      cells.push(`<td>${row}.${cell} ${words(random, 1)}</td>`);
    rows.push(
      `<tr id="row-${row}">${cells.join("")}<td><button id="row-action-${row}" type="button" onclick="this.textContent='done'">Row ${row}</button></td></tr>`,
    );
  }
  return page(
    "Fixture table",
    `<main><h1>Table</h1><table><thead><tr><th>ID</th><th>Area</th><th>Owner</th><th>State</th><th>Score</th><th>Note</th><th>Action</th></tr></thead><tbody>${rows.join("")}</tbody></table>${actionBlock()}</main>`,
    actionScript,
  );
}

function spaPage() {
  const items = [1, 2, 3, 4, 5]
    .map((item) => `<li id="item-${item}">Item ${item}</li>`)
    .join("");
  const script = `<script>
const routes = {
  "/spa/one": ["one", "Item one"],
  "/spa/two": ["two", "Item two"],
  "/spa/three": ["three", "Item three"],
};
const views = document.getElementById("views");
const toast = document.getElementById("toast");
function render() {
  const route = routes[location.pathname] || ["home", "Home"];
  views.innerHTML = "<h2>" + route[1] + "</h2><p>route " + route[0] + "</p><ul id=\\"items\\">" + itemsMarkup + "</ul>";
}
function go(path) {
  history.pushState({}, "", path);
  setTimeout(render, 50);
}
${"const itemsMarkup = " + JSON.stringify(items) + ";"}
document.addEventListener("click", (event) => {
  const target = event.target;
  if (target.dataset && target.dataset.route) {
    event.preventDefault();
    go(target.dataset.route);
  }
  if (target && target.id === "bench-action") {
    const line = document.createElement("p");
    line.className = "appended";
    line.textContent = "appended item";
    document.getElementById("views").appendChild(line);
    toast.textContent = "appended";
    toast.hidden = false;
    setTimeout(() => { toast.hidden = true; }, 300);
  }
});
fetch("/api/items")
  .then((response) => response.json())
  .then((data) => {
    window.__benchItems = data.items.length;
    window.__benchReady = true;
  });
</script>`;
  return page(
    "Fixture spa",
    `<main><h1>SPA</h1>
<nav><a href="/spa/one" data-route="/spa/one" id="route-one">One</a>
<a href="/spa/two" data-route="/spa/two" id="route-two">Two</a>
<a href="/spa/three" data-route="/spa/three" id="route-three">Three</a></nav>
<div id="views"><ul id="items">${items}</ul></div>
<div id="toast" hidden></div>
${actionBlock()}</main>`,
    script,
  );
}

function iframePage() {
  return page(
    "Fixture iframe",
    `<main><h1>Frames</h1>
<iframe id="same-origin" src="/iframe-child" width="420" height="160"></iframe>
<iframe id="cross-origin" src="/cross-origin-frame" width="420" height="160"></iframe>
${actionBlock()}</main>`,
    actionScript,
  );
}

function oopifPage() {
  return page(
    "Fixture OOPIF",
    `<main><h1>OOPIF</h1>
<iframe id="oopif" src="/cross-origin-frame" width="420" height="160"></iframe>
${actionBlock()}</main>`,
    actionScript,
  );
}

function longPage(random) {
  const paragraphs = [];
  for (let index = 1; index <= 3000; index++)
    paragraphs.push(`<p id="p-${index}">${index}: ${words(random, 12)}</p>`);
  const controls = [];
  for (let index = 1; index <= 300; index++)
    controls.push(
      `<button id="control-${index}" type="button" onclick="this.textContent='hit-${index}'">Control ${index}</button>`,
    );
  return page(
    "Fixture long",
    `<main><h1>Long document</h1><section id="controls">${controls.join("")}</section><section id="body">${paragraphs.join("")}</section>${actionBlock()}</main>`,
    actionScript,
  );
}

function noisePage(random) {
  let nested = `<span id="deep">deep text ${words(random, 3)}</span>`;
  for (let index = 0; index < 60; index++)
    nested = `<div class="layer layer-${index}">${nested}</div>`;
  return page(
    "Fixture noise",
    `<div id="cookie-banner"><p>We use cookies.</p><button id="cookie-accept" type="button">Accept</button></div>
<main><h1>Noise</h1>
<p style="display:none">hidden display text</p>
<p style="visibility:hidden">hidden visibility text</p>
<p style="position:absolute;left:-9999px">offscreen hidden text</p>
<p aria-hidden="true">aria hidden text</p>
<div class="ad-slot">Advertisement placeholder 300x250</div>
<div class="ad-slot">Advertisement placeholder 728x90</div>
${nested}
<ul>${Array.from({ length: 40 }, (_, index) => `<li>noise item ${index} ${words(random, 4)}</li>`).join("")}</ul>
${actionBlock()}</main>`,
    actionScript,
  );
}

function spaItemsPage() {
  const script = `<script>
let count = 0;
document.getElementById("add-item").addEventListener("click", () => {
  setTimeout(() => {
    count += 1;
    const item = document.createElement("li");
    item.className = "new-item";
    item.textContent = "New item " + count;
    document.getElementById("items").appendChild(item);
  }, 50);
});
fetch("/api/items").then((response) => response.json()).then((data) => {
  window.__benchItems = data.items.length;
});
</script>`;
  return page(
    "Fixture spa items",
    `<main><h1>SPA items</h1><ul id="items"><li>Item 1</li><li>Item 2</li></ul>
<button id="add-item" type="button">Add item</button>
${actionBlock()}</main>
${script}`,
  );
}

function longpollPage() {
  const script = `<script>
function poll() {
  fetch("/api/short-poll?ts=" + Date.now()).catch(() => {}).finally(() => setTimeout(poll, 50));
}
poll();
</script>`;
  return page(
    "Fixture long poll",
    `<main><h1>Long poll</h1><p>Background polling keeps the page busy.</p>${actionBlock()}</main>`,
    script,
  );
}

function cookieBannerPage() {
  const banner = `<div id="cookie-banner" role="dialog" aria-modal="true" aria-label="Cookies"
  style="position:fixed;bottom:0;left:0;right:0;height:200px;background:#eee;z-index:10">
  <p>We use cookies.</p><button id="cookie-accept" type="button">Accept</button></div>`;
  return page(
    "Fixture cookie banner",
    `${banner}<main><h1>Cookie banner</h1><div style="height:900px"></div>
<button id="covered-button" type="button">Covered action</button>
<div style="height:900px"></div>
${actionBlock()}</main>`,
  );
}

function stickyHeaderPage() {
  const header = `<header style="position:fixed;top:0;left:0;right:0;height:140px;background:#ddd;z-index:10">
  <nav><a href="#x">Sticky</a></nav></header>`;
  const script = `<script>
window.addEventListener("load", () => window.scrollTo(0, 260));
</script>`;
  return page(
    "Fixture sticky header",
    `${header}<main style="padding-top:0"><div style="height:380px"></div>
<button id="sticky-target" type="button">Sticky action</button>
${actionBlock()}</main>`,
    script,
  );
}

function staleRemovedPage() {
  return page(
    "Fixture stale removed",
    `<main><h1>Stale removed</h1><div id="slot"><button id="recover" type="button">Recover action</button></div>
${actionBlock()}</main>`,
    actionScript,
  );
}

function dupButtonsPage() {
  return page(
    "Fixture duplicate buttons",
    `<main><h1>Duplicate buttons</h1>
<button id="dup-1" type="button">Duplicate action</button>
<button id="dup-2" type="button">Duplicate action</button>
<button id="dup-3" type="button">Duplicate action</button>
${actionBlock()}</main>`,
    actionScript,
  );
}

export function buildFixtures(seed = SEED) {
  const random = mulberry32(seed);
  const pages = {
    list: listPage(random),
    form: formPage(),
    table: tablePage(random),
    spa: spaPage(),
    iframe: iframePage(),
    oopif: oopifPage(),
    long: longPage(random),
    noise: noisePage(random),
    "spa-items": spaItemsPage(),
    longpoll: longpollPage(),
    "cookie-banner": cookieBannerPage(),
    "sticky-header": stickyHeaderPage(),
    "stale-removed": staleRemovedPage(),
    "dup-buttons": dupButtonsPage(),
  };
  const fixtures = {};
  for (const [name, html] of Object.entries(pages)) {
    fixtures[name] = {
      name,
      path: `/${name}`,
      html,
      bytes: Buffer.byteLength(html, "utf8"),
      sha256: createHash("sha256").update(html).digest("hex"),
      readySelector: name === "spa" ? "#items" : "#bench-action",
      settleMs:
        name === "iframe" || name === "oopif" ? 300 : name === "spa" ? 100 : 0,
    };
  }
  return fixtures;
}

const apiItems = { items: [1, 2, 3, 4, 5].map((id) => ({ id })) };

function listen(server, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function headers(contentType) {
  return {
    "content-type": contentType,
    "cache-control": "no-store",
  };
}

const noStore = { "cache-control": "no-store" };

export async function startFixtures({ seed = SEED } = {}) {
  const fixtures = buildFixtures(seed);
  const second = createServer((request, response) => {
    if (request.url === "/favicon.ico") {
      response.writeHead(204, noStore).end();
      return;
    }
    if (request.url === "/iframe-child") {
      const html = page(
        "Fixture frame",
        `<main id="frame-main"><h2>Frame child</h2><button id="frame-action" type="button">Frame action</button><p>${"frame text ".repeat(40)}</p></main>`,
      );
      response.writeHead(200, headers("text/html; charset=utf-8"));
      response.end(html);
      return;
    }
    response.writeHead(404, headers("text/plain; charset=utf-8"));
    response.end("not found");
  });
  const secondPort = await listen(second, "localhost");

  const first = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url === "/favicon.ico") {
      response.writeHead(204, noStore).end();
      return;
    }
    if (url === "/api/items") {
      const body = JSON.stringify(apiItems);
      response.writeHead(200, headers("application/json"));
      response.end(body);
      return;
    }
    if (url.startsWith("/api/short-poll")) {
      setTimeout(() => {
        response.writeHead(200, headers("application/json"));
        response.end(JSON.stringify({ ok: true }));
      }, 1400);
      return;
    }
    if (url === "/cross-origin-frame") {
      response.writeHead(302, {
        location: `http://localhost:${secondPort}/iframe-child`,
        "cache-control": "no-store",
      });
      response.end();
      return;
    }
    if (url === "/iframe-child") {
      const html = page(
        "Fixture frame same",
        `<main id="frame-main"><h2>Same-origin child</h2><button id="frame-action" type="button">Frame action</button><p>${"frame text ".repeat(40)}</p></main>`,
      );
      response.writeHead(200, headers("text/html; charset=utf-8"));
      response.end(html);
      return;
    }
    const name = url.replace(/^\//, "").split("?")[0];
    const fixture = fixtures[name];
    if (!fixture) {
      response.writeHead(404, headers("text/plain; charset=utf-8"));
      response.end("not found");
      return;
    }
    response.writeHead(200, headers("text/html; charset=utf-8"));
    response.end(fixture.html);
  });
  const firstPort = await listen(first, "127.0.0.1");

  const urls = {};
  for (const fixture of Object.values(fixtures))
    urls[fixture.name] = `http://127.0.0.1:${firstPort}${fixture.path}`;
  const summaries = {};
  for (const fixture of Object.values(fixtures))
    summaries[fixture.name] = {
      sha256: fixture.sha256,
      bytes: fixture.bytes,
    };

  return {
    urls,
    fixtures: summaries,
    meta: Object.fromEntries(
      Object.values(fixtures).map((fixture) => [
        fixture.name,
        {
          path: fixture.path,
          readySelector: fixture.readySelector,
          settleMs: fixture.settleMs,
        },
      ]),
    ),
    crossOriginFrameUrl: `http://localhost:${secondPort}/iframe-child`,
    async close() {
      await new Promise((resolve) => first.close(resolve));
      await new Promise((resolve) => second.close(resolve));
    },
  };
}
