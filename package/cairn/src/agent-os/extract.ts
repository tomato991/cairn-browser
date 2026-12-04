import { estimateTokens } from "../snapshot-tokens.js";
import {
  discoverApis,
  isSensitiveApiKey,
  queryApi,
  stripSensitiveFields,
} from "./api-discover.js";
import { scanPromptInjections, sensePage } from "./sense.js";
import type {
  AgentPageBridge,
  DiscoveredApiEndpoint,
  ExtractMode,
  ExtractOptions,
  ExtractResult,
  FormSchema,
} from "./types.js";

const DEFAULT_MAX_TOKENS = 4000;
const DEFAULT_MAX_ITEMS = 200;
const MAX_PAGINATION_PAGES = 20;

const FIELD_SYNONYMS: Record<string, string[]> = {
  title: [
    "name",
    "headline",
    "heading",
    "subject",
    "label",
    "productname",
    "itemname",
  ],
  name: ["title", "label", "fullname", "username", "productname"],
  price: [
    "cost",
    "amount",
    "unitprice",
    "saleprice",
    "rate",
    "fee",
    "value",
    "priceamount",
  ],
  url: ["href", "link", "permalink", "uri", "htmlurl", "canonicalurl"],
  href: ["url", "link", "permalink", "uri"],
  link: ["url", "href", "permalink", "uri"],
  description: [
    "summary",
    "excerpt",
    "desc",
    "body",
    "snippet",
    "details",
    "overview",
  ],
  author: ["creator", "byline", "writer", "owner", "username", "user"],
  date: [
    "createdat",
    "publishedat",
    "updatedat",
    "timestamp",
    "time",
    "published",
    "datepublished",
  ],
  image: ["img", "src", "thumbnail", "avatar", "photo", "picture", "imageurl"],
  rating: ["score", "stars", "rank", "reviewscore", "ratingvalue"],
  id: ["sku", "code", "identifier", "key"],
  category: ["tag", "type", "group", "section"],
  status: ["state", "availability", "instock"],
};

function normalizeKey(key: string): string {
  return String(key ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Resolve a requested field name against candidate keys using exact, normalized,
 * synonym-aware, and substring matching.
 */
export function resolveMatchingKey(
  requestedField: string,
  candidateKeys: string[],
): string | undefined {
  const reqLower = requestedField.toLowerCase();
  const exact = candidateKeys.find((k) => k.toLowerCase() === reqLower);
  if (exact) return exact;

  const reqNorm = normalizeKey(requestedField);
  if (!reqNorm) return undefined;

  const normMatch = candidateKeys.find((k) => normalizeKey(k) === reqNorm);
  if (normMatch) return normMatch;

  const synonyms = FIELD_SYNONYMS[reqNorm] ?? [];
  for (const syn of synonyms) {
    const m = candidateKeys.find((k) => normalizeKey(k) === syn);
    if (m) return m;
  }

  // Reverse synonym lookup: e.g. requested "cost" when candidate is "price"
  for (const [canon, syns] of Object.entries(FIELD_SYNONYMS)) {
    if (syns.includes(reqNorm)) {
      const m = candidateKeys.find((k) => normalizeKey(k) === canon);
      if (m) return m;
    }
  }

  // Substring containment fallback
  const sub = candidateKeys.find((k) => {
    const kn = normalizeKey(k);
    return kn.includes(reqNorm) || reqNorm.includes(kn);
  });
  return sub;
}

function mapRecordFields(
  record: Record<string, unknown>,
  fields?: string[],
  includeUrls?: boolean,
): Record<string, unknown> {
  const sanitized = stripSensitiveFields(record);
  if (!fields || fields.length === 0) {
    if (includeUrls === false) {
      const copy = { ...sanitized };
      delete copy.url;
      delete copy.href;
      return copy;
    }
    return sanitized;
  }

  const candidateKeys = Object.keys(sanitized);
  const mapped: Record<string, unknown> = {};
  for (const field of fields) {
    if (isSensitiveApiKey(field)) continue;
    const matched = resolveMatchingKey(field, candidateKeys);
    if (matched !== undefined && sanitized[matched] !== undefined) {
      mapped[field] = sanitized[matched];
    }
  }
  if (includeUrls && mapped.url === undefined && sanitized.url !== undefined) {
    mapped.url = sanitized.url;
  }
  return mapped;
}

function stableItemKey(
  item: Record<string, unknown>,
  dedupeBy?: string,
): string {
  if (dedupeBy) {
    const candidateKeys = Object.keys(item);
    const key = resolveMatchingKey(dedupeBy, candidateKeys) ?? dedupeBy;
    const val = item[key];
    if (val !== undefined && val !== null && val !== "") {
      return `by:${key}:${String(val).trim().toLowerCase()}`;
    }
  }
  const sortedKeys = Object.keys(item).sort();
  const canonical: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    canonical[k] = item[k];
  }
  return `json:${JSON.stringify(canonical)}`;
}

/**
 * Apply fuzzy field projection, sensitive key stripping, deduplication, and
 * `maxItems` capping to an array of extracted records.
 */
export function projectAndDedupeItems(
  items: Array<Record<string, unknown>>,
  options?: {
    fields?: string[];
    dedupeBy?: string;
    maxItems?: number;
    includeUrls?: boolean;
  },
): { items: Array<Record<string, unknown>>; dedupedCount: number } {
  const seen = new Set<string>();
  const unique: Array<Record<string, unknown>> = [];
  let dedupedCount = 0;

  for (const raw of items) {
    if (!isPlainObject(raw)) continue;
    const projected = mapRecordFields(
      raw,
      options?.fields,
      options?.includeUrls,
    );
    if (Object.keys(projected).length === 0) continue;
    const key = stableItemKey(projected, options?.dedupeBy);
    if (seen.has(key)) {
      dedupedCount += 1;
      continue;
    }
    seen.add(key);
    unique.push(projected);
  }

  const maxItems = options?.maxItems;
  const finalItems =
    maxItems !== undefined && maxItems >= 0
      ? unique.slice(0, maxItems)
      : unique;
  return { items: finalItems, dedupedCount };
}

function flattenJsonLdEntities(rawItems: unknown[]): Record<string, unknown>[] {
  const entities: Record<string, unknown>[] = [];
  const pushEntity = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) pushEntity(item);
      return;
    }
    if (!isPlainObject(node)) return;
    if (Array.isArray(node["@graph"])) {
      pushEntity(node["@graph"]);
      return;
    }
    if (node["@type"] === "ItemList" && Array.isArray(node.itemListElement)) {
      for (const el of node.itemListElement) {
        if (isPlainObject(el) && isPlainObject(el.item)) {
          pushEntity({
            ...(el.position !== undefined ? { position: el.position } : {}),
            ...el.item,
          });
        } else {
          pushEntity(el);
        }
      }
      return;
    }
    entities.push(node);
  };

  for (const raw of rawItems) pushEntity(raw);
  return entities;
}

/**
 * Extract structured records from parsed Schema.org JSON-LD blocks.
 */
export function extractFromJsonLd(
  rawItems: unknown[],
  fields?: string[],
): Array<Record<string, unknown>> {
  const entities = flattenJsonLdEntities(rawItems);
  const normalized: Array<Record<string, unknown>> = [];

  for (const entity of entities) {
    const rec: Record<string, unknown> = {};
    if (entity["@type"]) rec.type = entity["@type"];
    if (entity.name ?? entity.headline) {
      rec.title = entity.name ?? entity.headline;
    }
    if (entity.description) rec.description = entity.description;
    if (entity.url) rec.url = entity.url;
    if (entity.sku) rec.id = entity.sku;
    if (entity.datePublished) rec.date = entity.datePublished;
    if (isPlainObject(entity.author) && entity.author.name) {
      rec.author = entity.author.name;
    } else if (typeof entity.author === "string") {
      rec.author = entity.author;
    }
    if (isPlainObject(entity.offers)) {
      if (entity.offers.price !== undefined) rec.price = entity.offers.price;
      if (entity.offers.priceCurrency) {
        rec.currency = entity.offers.priceCurrency;
      }
      if (entity.offers.availability) {
        rec.status = entity.offers.availability;
      }
    } else if (entity.price !== undefined) {
      rec.price = entity.price;
    }
    if (isPlainObject(entity.aggregateRating)) {
      rec.rating = entity.aggregateRating.ratingValue;
    }
    if (typeof entity.image === "string") {
      rec.image = entity.image;
    } else if (
      Array.isArray(entity.image) &&
      typeof entity.image[0] === "string"
    ) {
      rec.image = entity.image[0];
    } else if (
      isPlainObject(entity.image) &&
      typeof entity.image.url === "string"
    ) {
      rec.image = entity.image.url;
    }

    for (const [k, v] of Object.entries(entity)) {
      if (k.startsWith("@") || k === "offers" || k === "aggregateRating") {
        continue;
      }
      if (rec[k] === undefined && (typeof v !== "object" || v === null)) {
        rec[k] = v;
      }
    }

    if (Object.keys(rec).length >= 2) {
      normalized.push(mapRecordFields(rec, fields));
    }
  }

  return normalized.filter((r) => Object.keys(r).length > 0);
}

/**
 * Extract structured records from HTML table headers & rows, choosing the richest
 * matching table and applying fuzzy field mapping.
 */
export function extractFromTableData(
  tables: Array<{ headers: string[]; rows: string[][] }>,
  fields?: string[],
): Array<Record<string, unknown>> {
  const validTables = tables.filter(
    (t) => Array.isArray(t.rows) && t.rows.length > 0,
  );
  if (validTables.length === 0) return [];

  // Score tables by column & row richness and field overlap.
  const scored = validTables
    .map((table) => {
      const headers =
        table.headers && table.headers.length > 0
          ? table.headers.map((h, i) => h.trim() || `col_${i + 1}`)
          : (table.rows[0] ?? []).map((_, i) => `col_${i + 1}`);
      let fieldOverlap = 0;
      if (fields && fields.length > 0) {
        for (const f of fields) {
          if (resolveMatchingKey(f, headers)) fieldOverlap += 1;
        }
      }
      const score =
        fieldOverlap * 100 + table.rows.length * Math.max(1, headers.length);
      return { table, headers, score };
    })
    .sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (!best) return [];

  const records: Array<Record<string, unknown>> = [];
  for (const row of best.table.rows) {
    if (
      !Array.isArray(row) ||
      row.every((cell) => !String(cell ?? "").trim())
    ) {
      continue;
    }
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < best.headers.length; i += 1) {
      const header = best.headers[i];
      const val = row[i] !== undefined ? String(row[i]).trim() : "";
      if (val !== "") obj[header] = val;
    }
    if (Object.keys(obj).length > 0) {
      const mapped = mapRecordFields(obj, fields);
      if (Object.keys(mapped).length > 0) {
        records.push(mapped);
      }
    }
  }
  return records;
}

/**
 * Extract structured records from repeating DOM card/list groups.
 */
export function extractFromCards(
  cardGroups: Array<Array<Record<string, unknown>>>,
  fields?: string[],
): Array<Record<string, unknown>> {
  const nonEmpty = cardGroups.filter((g) => Array.isArray(g) && g.length >= 2);
  if (nonEmpty.length === 0) return [];

  const scored = nonEmpty
    .map((group) => {
      const sampleKeys = Object.keys(group[0] ?? {});
      let overlap = 0;
      if (fields && fields.length > 0) {
        for (const f of fields) {
          if (resolveMatchingKey(f, sampleKeys)) overlap += 1;
        }
      }
      return { group, score: overlap * 100 + group.length * sampleKeys.length };
    })
    .sort((a, b) => b.score - a.score);

  const bestGroup = scored[0]?.group ?? [];
  return bestGroup
    .map((card) => mapRecordFields(card, fields))
    .filter((item) => Object.keys(item).length > 0);
}

/**
 * Render clean readability Markdown from extracted main-content article blocks,
 * stripping any suspected prompt-injection snippets.
 */
export function extractArticleMarkdown(articleData: {
  title?: string;
  byline?: string;
  excerpt?: string;
  blocks?: Array<{
    tag: string;
    text: string;
    href?: string;
    level?: number;
  }>;
}): {
  title: string;
  byline?: string;
  excerpt?: string;
  markdown: string;
  wordCount: number;
} {
  const title = String(articleData.title ?? "").trim();
  const byline = articleData.byline?.trim() || undefined;
  const excerpt = articleData.excerpt?.trim() || undefined;
  const blocks = articleData.blocks ?? [];

  const lines: string[] = [];
  if (title) {
    lines.push(`# ${title}`);
    lines.push("");
  }
  if (byline) {
    lines.push(`*By ${byline}*`);
    lines.push("");
  }

  for (const block of blocks) {
    const text = String(block.text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const warnings = scanPromptInjections([{ text, hidden: false }]);
    if (warnings.some((w) => w.severity === "high")) {
      continue;
    }

    const tag = (block.tag || "p").toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      const lvl = Math.min(6, Math.max(1, block.level ?? Number(tag[1])));
      lines.push(`${"#".repeat(lvl)} ${text}`);
      lines.push("");
    } else if (tag === "li") {
      lines.push(`- ${text}`);
    } else if (tag === "blockquote") {
      lines.push(`> ${text}`);
      lines.push("");
    } else if (tag === "pre" || tag === "code") {
      lines.push("```");
      lines.push(text);
      lines.push("```");
      lines.push("");
    } else {
      lines.push(text);
      lines.push("");
    }
  }

  const markdown = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const wordCount = markdown ? markdown.split(/\s+/).filter(Boolean).length : 0;

  return {
    title,
    ...(byline ? { byline } : {}),
    ...(excerpt ? { excerpt } : {}),
    markdown,
    wordCount,
  };
}

interface RawDomExtraction {
  url: string;
  title: string;
  jsonLd: unknown[];
  tables: Array<{ headers: string[]; rows: string[][] }>;
  cardGroups: Array<Array<Record<string, unknown>>>;
  article: {
    title: string;
    byline?: string;
    excerpt?: string;
    blocks: Array<{ tag: string; text: string; href?: string; level?: number }>;
  };
  links: Array<{ title: string; url: string; rel?: string }>;
  nextTarget?: string;
}

const DOM_EXTRACT_SCRIPT = `(() => {
  const url = String(window.location?.href || "");
  const title = String(document.title || "");
  const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();
  const isHidden = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return true;
    if (el.hidden) return true;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hidden) return true;
      const st = window.getComputedStyle ? window.getComputedStyle(cur) : null;
      if (st) {
        if (st.display === "none" || st.visibility === "hidden") return true;
        if (parseFloat(st.opacity || "1") === 0) return true;
        if (parseFloat(st.fontSize || "12") === 0) return true;
      }
      cur = cur.parentElement;
    }
    return false;
  };
  const escapeAttr = (v) => String(v || "").replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');
  const validCssId = (id) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id || "");
  const buildTarget = (el) => {
    if (!el || el.nodeType !== 1) return "";
    const tag = (el.tagName || "a").toLowerCase();
    if (el.id && validCssId(el.id)) return "loc=css:#" + el.id;
    const testId = el.getAttribute("data-testid");
    if (testId) return 'loc=css:[data-testid="' + escapeAttr(testId) + '"]';
    const rel = el.getAttribute("rel");
    if (rel) return "loc=css:" + tag + '[rel="' + escapeAttr(rel) + '"]';
    const aria = el.getAttribute("aria-label");
    if (aria) return "loc=css:" + tag + '[aria-label="' + escapeAttr(aria.slice(0, 60)) + '"]';
    const lbl = norm(el.innerText || el.textContent);
    if (lbl && lbl.length <= 40 && !lbl.includes('"')) {
      return "loc=role:" + (tag === "a" ? "link" : "button") + '[name="' + lbl + '"]';
    }
    return "loc=css:" + tag;
  };

  // 1. JSON-LD
  const jsonLd = [];
  for (const s of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    try {
      const parsed = JSON.parse(s.textContent || "");
      jsonLd.push(parsed);
    } catch {}
  }

  // 2. Tables
  const tables = [];
  for (const table of Array.from(document.querySelectorAll("table"))) {
    if (isHidden(table)) continue;
    const allRows = Array.from(table.querySelectorAll("tr")).filter((r) => !isHidden(r));
    if (allRows.length < 2) continue;
    let headers = [];
    const theadThs = Array.from(table.querySelectorAll("thead th"));
    if (theadThs.length > 0) {
      headers = theadThs.map((th) => norm(th.innerText || th.textContent));
    } else {
      const firstCells = Array.from(allRows[0].querySelectorAll("th, td"));
      if (allRows[0].querySelector("th")) {
        headers = firstCells.map((c) => norm(c.innerText || c.textContent));
      }
    }
    const bodyRows = headers.length > 0 && !theadThs.length ? allRows.slice(1) : Array.from(table.querySelectorAll("tbody tr")).filter((r) => !isHidden(r));
    const effectiveRows = (bodyRows.length > 0 ? bodyRows : allRows.slice(1)).map((tr) =>
      Array.from(tr.querySelectorAll("td, th")).map((c) => norm(c.innerText || c.textContent))
    );
    if (effectiveRows.length >= 1 && (headers.length >= 2 || (effectiveRows[0] && effectiveRows[0].length >= 2))) {
      tables.push({ headers, rows: effectiveRows.slice(0, 200) });
    }
  }

  // 3. Repeating Card Groups
  const cardGroups = [];
  const candidateContainers = Array.from(document.querySelectorAll("ul, ol, section, main, div"));
  for (const container of candidateContainers.slice(0, 140)) {
    if (isHidden(container)) continue;
    if (container.closest("nav, header, footer")) continue;
    const kids = Array.from(container.children).filter((c) => !isHidden(c) && norm(c.textContent).length > 10);
    if (kids.length < 2) continue;
    const groupsBySig = new Map();
    for (const kid of kids) {
      const sig = kid.tagName + ":" + Array.from(kid.classList || []).slice(0, 2).join(".");
      if (!groupsBySig.has(sig)) groupsBySig.set(sig, []);
      groupsBySig.get(sig).push(kid);
    }
    for (const group of groupsBySig.values()) {
      if (group.length < 2) continue;
      const cards = group.slice(0, 100).map((el) => {
        const card = {};
        const heading = el.querySelector("h1, h2, h3, h4, h5, [class*='title' i], [class*='name' i]");
        const link = el.querySelector("a[href]") || (el.tagName === "A" ? el : null);
        const img = el.querySelector("img[src]");
        const priceEl = el.querySelector("[class*='price' i], [data-price]");
        const descEl = el.querySelector("p, [class*='desc' i], [class*='summary' i]");
        const headingText = heading ? norm(heading.innerText || heading.textContent) : "";
        const linkText = link ? norm(link.innerText || link.textContent) : "";
        if (headingText) card.title = headingText;
        else if (linkText) card.title = linkText;
        else {
          const firstLine = norm(el.innerText || el.textContent).split(/\\n/)[0];
          if (firstLine) card.title = firstLine.slice(0, 120);
        }
        if (link && link.getAttribute("href")) {
          try {
            card.url = new URL(link.getAttribute("href"), url).href;
          } catch {
            card.url = link.getAttribute("href");
          }
        }
        if (priceEl) {
          card.price = norm(priceEl.getAttribute("data-price") || priceEl.innerText || priceEl.textContent);
        } else {
          const pm = norm(el.innerText || el.textContent).match(/(?:\\$|€|£|¥)\\s*\\d+(?:[.,]\\d{2})?/);
          if (pm) card.price = pm[0];
        }
        if (descEl && norm(descEl.textContent) !== card.title) {
          card.description = norm(descEl.innerText || descEl.textContent).slice(0, 240);
        }
        if (img && img.getAttribute("src")) {
          card.image = img.getAttribute("src");
        }
        // Also extract data-* attributes and labeled spans
        for (const attr of Array.from(el.attributes || [])) {
          if (attr.name.startsWith("data-") && attr.value) {
            const key = attr.name.slice(5);
            if (card[key] === undefined) card[key] = attr.value;
          }
        }
        return card;
      });
      if (cards.some((c) => Object.keys(c).length >= 2)) {
        cardGroups.push(cards);
      }
    }
  }

  // 4. Article readability blocks (stripping nav/header/footer/aside/ads/hidden)
  const articleRoot =
    document.querySelector("article") ||
    document.querySelector("main") ||
    document.querySelector("[role='main']") ||
    document.body;
  const articleBlocks = [];
  if (articleRoot) {
    const els = Array.from(articleRoot.querySelectorAll("h1, h2, h3, h4, p, li, blockquote, pre"));
    for (const el of els.slice(0, 250)) {
      if (isHidden(el)) continue;
      if (el.closest("nav, header, footer, aside, [role='navigation'], [role='banner'], [class*='ad-' i], [id*='cookie' i]")) {
        continue;
      }
      const txt = norm(el.innerText || el.textContent);
      if (txt && txt.length >= 2) {
        articleBlocks.push({ tag: el.tagName.toLowerCase(), text: txt.slice(0, 1500) });
      }
    }
  }
  const h1 = document.querySelector("h1");
  const bylineEl = document.querySelector("[rel='author'], [class*='author' i], [class*='byline' i]");
  const metaDesc = document.querySelector('meta[name="description"]');

  // 5. Links
  const links = [];
  const seenUrls = new Set();
  for (const a of Array.from(document.querySelectorAll("a[href]"))) {
    if (isHidden(a)) continue;
    const href = a.getAttribute("href") || "";
    if (!href || href.startsWith("#") || href.startsWith("javascript:")) continue;
    let abs = href;
    try { abs = new URL(href, url).href; } catch {}
    if (seenUrls.has(abs)) continue;
    seenUrls.add(abs);
    links.push({
      title: norm(a.innerText || a.textContent || a.getAttribute("aria-label") || abs).slice(0, 120),
      url: abs,
      ...(a.getAttribute("rel") ? { rel: a.getAttribute("rel") } : {}),
    });
    if (links.length >= 150) break;
  }

  // 6. Auto-detected pagination-next target
  const nextEl = Array.from(document.querySelectorAll("a[href], button, [role='button']")).find((el) => {
    if (isHidden(el) || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    const rel = (el.getAttribute("rel") || "").toLowerCase();
    const txt = norm(el.innerText || el.textContent || el.getAttribute("aria-label") || "");
    return rel === "next" || /^(?:next|next page|load more|show more|›|»)$/i.test(txt) || /next page/i.test(txt);
  });

  return {
    url,
    title,
    jsonLd,
    tables,
    cardGroups,
    article: {
      title: h1 ? norm(h1.textContent) : title,
      ...(bylineEl ? { byline: norm(bylineEl.textContent) } : {}),
      ...(metaDesc ? { excerpt: norm(metaDesc.getAttribute("content")) } : {}),
      blocks: articleBlocks,
    },
    links,
    ...(nextEl ? { nextTarget: buildTarget(nextEl) } : {}),
  };
})()`;

function apiMatchesFields(
  endpoint: DiscoveredApiEndpoint,
  fields?: string[],
): boolean {
  if (!fields || fields.length === 0) return true;
  const epFieldNames = endpoint.fields.map((f) => f.name);
  if (epFieldNames.length === 0) return false;
  return fields.some(
    (req) => resolveMatchingKey(req, epFieldNames) !== undefined,
  );
}

function enforceTokenBudget(
  result: Omit<ExtractResult, "truncated" | "estimatedTokens">,
  maxTokens: number,
): ExtractResult {
  const measure = (r: Omit<ExtractResult, "truncated" | "estimatedTokens">) =>
    estimateTokens(
      JSON.stringify({
        source: r.source,
        items: r.items,
        article: r.article,
        forms: r.forms,
      }),
    );

  let current = { ...result };
  let tokens = measure(current);
  let truncated = false;

  if (
    tokens > maxTokens &&
    Array.isArray(current.items) &&
    current.items.length > 0
  ) {
    truncated = true;
    const items = [...current.items];
    while (items.length > 1 && tokens > maxTokens) {
      // Drop chunks proportionally for large arrays, 1 by 1 near boundary.
      const drop =
        items.length > 20 ? Math.max(1, Math.floor(items.length * 0.2)) : 1;
      items.splice(items.length - drop, drop);
      current = { ...current, items };
      tokens = measure(current);
    }
    if (tokens > maxTokens && items.length === 1) {
      current = { ...current, items: [] };
      tokens = measure(current);
    }
  }

  if (tokens > maxTokens && current.article?.markdown) {
    truncated = true;
    let md = current.article.markdown;
    while (md.length > 80 && tokens > maxTokens) {
      md = md.slice(0, Math.floor(md.length * 0.75));
      current = {
        ...current,
        article: {
          ...current.article,
          markdown: `${md}…`,
          wordCount: md.split(/\s+/).filter(Boolean).length,
        },
      };
      tokens = measure(current);
    }
  }

  if (
    tokens > maxTokens &&
    Array.isArray(current.forms) &&
    current.forms.length > 0
  ) {
    truncated = true;
    const forms: FormSchema[] = [...current.forms];
    while (forms.length > 1 && tokens > maxTokens) {
      forms.pop();
      current = { ...current, forms };
      tokens = measure(current);
    }
  }

  return {
    ...current,
    truncated,
    estimatedTokens: tokens,
  };
}

/**
 * Deterministic Schema-Driven Structured Extractor supporting API-first
 * extraction, Schema.org JSON-LD, HTML tables, repeating card groups, clean
 * article Markdown, links, forms, fuzzy field mapping, and built-in multi-page
 * pagination + deduplication.
 */
export async function extractStructured(
  bridge: AgentPageBridge,
  options: ExtractOptions = {},
): Promise<ExtractResult> {
  const mode: ExtractMode = options.mode ?? "auto";
  const maxTokens = Math.max(100, options.maxTokens ?? DEFAULT_MAX_TOKENS);
  const maxPages = Math.min(
    MAX_PAGINATION_PAGES,
    Math.max(1, options.paginate?.maxPages ?? 1),
  );
  const maxItems = Math.max(
    1,
    options.paginate?.maxItems ?? options.maxItems ?? DEFAULT_MAX_ITEMS,
  );
  const settleMs = options.paginate?.settleMs ?? 300;

  let currentUrl = await bridge.url().catch(() => "");
  let currentTitle = await bridge.title().catch(() => "");

  if (mode === "forms") {
    const sensed = await sensePage(bridge, {
      includeApis: false,
      includePlaybooks: false,
      includeForms: true,
    });
    const forms = sensed.forms;
    if (forms.length === 0) {
      return enforceTokenBudget(
        {
          ok: false,
          source: "none",
          url: sensed.url || currentUrl,
          title: sensed.title || currentTitle,
          pagesProcessed: 1,
          totalItems: 0,
          dedupedCount: 0,
          forms: [],
          fallbackReason: "No forms found on page",
        },
        maxTokens,
      );
    }
    return enforceTokenBudget(
      {
        ok: true,
        source: "forms",
        url: sensed.url || currentUrl,
        title: sensed.title || currentTitle,
        pagesProcessed: 1,
        totalItems: forms.length,
        dedupedCount: 0,
        forms,
      },
      maxTokens,
    );
  }

  let activeSource: ExtractResult["source"] = "none";
  const accumulatedItems: Array<Record<string, unknown>> = [];
  const seenKeys = new Set<string>();
  let totalDeduped = 0;
  let pagesProcessed = 0;
  let articleOut: ExtractResult["article"] | undefined;
  let fallbackReason: string | undefined;
  const usedApiRequestIds = new Set<string>();

  for (let page = 1; page <= maxPages; page += 1) {
    pagesProcessed = page;
    let pageItems: Array<Record<string, unknown>> = [];
    let pageSource: ExtractResult["source"] = "none";
    let detectedNextTarget: string | undefined;

    // Step A: Try API JSON when mode is "api_json" or (page 1 "auto" / locked onto "api_json").
    const shouldTryApi =
      mode === "api_json" ||
      (mode === "auto" && (page === 1 || activeSource === "api_json"));

    if (shouldTryApi) {
      const discovered = await discoverApis(bridge, { maxEndpoints: 8 });
      const candidates = discovered.endpoints.filter((ep) => {
        if (
          ep.shape !== "array_of_objects" &&
          ep.shape !== "paginated_list" &&
          ep.shape !== "graphql"
        ) {
          return false;
        }
        if ((ep.itemCount ?? 0) < 2 && mode !== "api_json") return false;
        if (mode === "auto" && ep.score < 0.65) return false;
        if (mode === "auto" && !apiMatchesFields(ep, options.fields)) {
          return false;
        }
        return true;
      });

      const unvisited = candidates.find(
        (ep) => !usedApiRequestIds.has(ep.requestId),
      );
      const chosen = unvisited ?? (page === 1 ? candidates[0] : undefined);

      if (chosen) {
        usedApiRequestIds.add(chosen.requestId);
        const qRes = await queryApi(bridge, {
          requestId: chosen.requestId,
          arrayPath: chosen.arrayPath,
          limit: maxItems,
        });
        if (qRes.ok && Array.isArray(qRes.data) && qRes.data.length > 0) {
          const rawRows = qRes.data.filter(isPlainObject);
          const mapped = rawRows
            .map((r) => mapRecordFields(r, options.fields, options.includeUrls))
            .filter((r) => Object.keys(r).length > 0);
          if (mapped.length > 0) {
            pageItems = mapped;
            pageSource = "api_json";
            if (!currentUrl && chosen.url) currentUrl = chosen.url;
          }
        }
      }
    }

    // Step B: DOM probe for json_ld / table / cards / article / links (or nextTarget if paginating API)
    let domData: RawDomExtraction | undefined;
    const needDom =
      pageSource === "none" ||
      (maxPages > 1 &&
        !options.paginate?.nextTarget &&
        !options.paginate?.scroll);

    if (needDom) {
      try {
        domData = await bridge.evaluate<RawDomExtraction>(DOM_EXTRACT_SCRIPT);
        if (domData) {
          currentUrl = domData.url || currentUrl;
          currentTitle = domData.title || currentTitle;
          detectedNextTarget = domData.nextTarget;
        }
      } catch (err) {
        if (pageSource === "none") {
          fallbackReason = `DOM evaluation unavailable (${err instanceof Error ? err.message : String(err)})`;
        }
      }
    }

    if (pageSource === "none" && domData) {
      const targetMode =
        page > 1 && activeSource !== "none" && activeSource !== "json_ld"
          ? activeSource
          : mode;

      if (targetMode === "auto") {
        // Priority: json_ld -> table -> cards -> article
        const ldItems = extractFromJsonLd(domData.jsonLd ?? [], options.fields);
        if (ldItems.length > 0) {
          pageItems = ldItems;
          pageSource = "json_ld";
        } else {
          const tableItems = extractFromTableData(
            domData.tables ?? [],
            options.fields,
          );
          if (tableItems.length > 0) {
            pageItems = tableItems;
            pageSource = "table";
          } else {
            const cardItems = extractFromCards(
              domData.cardGroups ?? [],
              options.fields,
            );
            if (cardItems.length > 0) {
              pageItems = cardItems;
              pageSource = "cards";
            } else if (domData.article?.blocks?.length) {
              articleOut = extractArticleMarkdown(domData.article);
              if (articleOut.markdown) {
                pageSource = "article";
              }
            }
          }
        }
      } else if (targetMode === "table") {
        pageItems = extractFromTableData(domData.tables ?? [], options.fields);
        if (pageItems.length > 0) pageSource = "table";
        else fallbackReason = "No matching data table found on page";
      } else if (targetMode === "cards") {
        pageItems = extractFromCards(domData.cardGroups ?? [], options.fields);
        if (pageItems.length > 0) pageSource = "cards";
        else fallbackReason = "No repeating card groups found on page";
      } else if (targetMode === "article") {
        if (domData.article?.blocks?.length) {
          articleOut = extractArticleMarkdown(domData.article);
          if (articleOut.markdown) pageSource = "article";
        }
        if (pageSource === "none") {
          fallbackReason = "No readable article content found on page";
        }
      } else if (targetMode === "links") {
        const rawLinks = (domData.links ?? []) as Array<
          Record<string, unknown>
        >;
        pageItems = rawLinks
          .map((l) => mapRecordFields(l, options.fields))
          .filter((l) => Object.keys(l).length > 0);
        if (pageItems.length > 0) pageSource = "links";
        else fallbackReason = "No links found on page";
      } else if (targetMode === "api_json") {
        fallbackReason = "No matching JSON API response discovered";
      }
    }

    if (page === 1) {
      activeSource = pageSource;
      if (pageSource === "none" && !fallbackReason) {
        fallbackReason = `No extractable ${mode === "auto" ? "structured" : mode} content found on page`;
      }
    }

    if (pageSource === "article") {
      // Articles do not paginate as item lists.
      break;
    }

    let newOnPage = 0;
    for (const item of pageItems) {
      const key = stableItemKey(item, options.dedupeBy);
      if (seenKeys.has(key)) {
        totalDeduped += 1;
        continue;
      }
      seenKeys.add(key);
      accumulatedItems.push(item);
      newOnPage += 1;
      if (accumulatedItems.length >= maxItems) break;
    }

    if (page >= maxPages || accumulatedItems.length >= maxItems) {
      break;
    }
    if (page > 1 && newOnPage === 0) {
      break;
    }
    if (page === 1 && newOnPage === 0) {
      break;
    }

    // Advance to next page (click nextTarget or scroll)
    if (options.paginate?.scroll) {
      try {
        if (typeof bridge.scroll === "function") {
          await bridge.scroll("window", { direction: "down", amount: 1200 });
        } else {
          await bridge.evaluate("window.scrollBy(0, window.innerHeight * 0.9)");
        }
      } catch {
        break;
      }
    } else {
      const nextTarget = options.paginate?.nextTarget ?? detectedNextTarget;
      if (!nextTarget) break;
      try {
        await bridge.click(nextTarget);
      } catch {
        break;
      }
    }

    if (typeof bridge.waitForSettle === "function") {
      try {
        await bridge.waitForSettle({ quietMs: settleMs });
      } catch {
        // ignore settle errors during pagination
      }
    }
  }

  if (activeSource === "article" && articleOut) {
    return enforceTokenBudget(
      {
        ok: true,
        source: "article",
        url: currentUrl,
        title: currentTitle,
        pagesProcessed,
        totalItems: 1,
        dedupedCount: 0,
        article: articleOut,
      },
      maxTokens,
    );
  }

  if (activeSource === "none" || accumulatedItems.length === 0) {
    return enforceTokenBudget(
      {
        ok: false,
        source: "none",
        url: currentUrl,
        title: currentTitle,
        pagesProcessed,
        totalItems: 0,
        dedupedCount: totalDeduped,
        items: [],
        fallbackReason:
          fallbackReason ?? "No matching structured items extracted",
      },
      maxTokens,
    );
  }

  const finalItems = accumulatedItems.slice(0, maxItems);
  return enforceTokenBudget(
    {
      ok: true,
      source: activeSource,
      url: currentUrl,
      title: currentTitle,
      pagesProcessed,
      totalItems: accumulatedItems.length,
      dedupedCount: totalDeduped,
      items: finalItems,
    },
    maxTokens,
  );
}
