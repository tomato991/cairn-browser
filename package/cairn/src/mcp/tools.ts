// MCP tool surface. Schemas stay deliberately narrow: no tier, force, bypass,
// evaluate, cdp, upload or site-tool escape hatches.

export type McpToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
};
export type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
};

const CANCEL_NOTE =
  "Cancellation discards the response but does not roll back side effects.";
const locator = {
  space: {
    type: ["string", "number"],
    description: "Task-space id or name; defaults to the current space.",
  },
  page: {
    type: "string",
    description: "Managed Page label; defaults to the current Page.",
  },
};
const statusSchema = {
  anyOf: [
    { type: "number", minimum: 0 },
    { type: "string", enum: ["ok", "error"] },
  ],
  description: "Exact status, ok (2xx) or error (4xx/5xx/failed).",
};
const ENGINE_PREFERENCE_ENUM = [
  "auto",
  "fast-http",
  "worker-spa",
  "chrome-cdp",
  "firefox-bidi",
  "remote-cdp",
  "external-proc",
] as const;
const enginePreferenceSchema = {
  type: "string",
  enum: [...ENGINE_PREFERENCE_ENUM],
  description: "Preferred browser kernel.",
};
const verifySchema = {
  type: "object",
  properties: {
    urlIncludes: { type: "string" },
    urlChanged: { type: "boolean" },
    textAppears: { type: "string" },
    textGone: { type: "string" },
    elementGone: { type: "string" },
    networkMatches: { type: "string" },
    domChanged: { type: "boolean" },
    timeoutMs: { type: "integer", minimum: 1, maximum: 30000 },
  },
  additionalProperties: false,
  description: "Post-condition checks to verify after the action.",
};

export const TOOLS: McpTool[] = [
  {
    name: "browser",
    description: `Start or inspect the browser; close stops an owned host or detaches a borrowed connection. ${CANCEL_NOTE} Profile management (profile_create/profile_delete/profile_list) requires host support.`,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "open",
            "status",
            "close",
            "profile_create",
            "profile_delete",
            "profile_list",
          ],
        },
        url: { type: "string", description: "URL to show when starting." },
        name: {
          type: "string",
          description:
            "Profile name for profile_create (requires host support).",
        },
        profileId: {
          type: "string",
          description: "Profile id for profile_delete (requires host support).",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "task_space",
    description: `Manage browser task spaces: list, use, finish, hand off, claim or take over. Claim and takeover report host ownership/control transitions, not separate human approval. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "use",
            "finish",
            "handoff",
            "claim",
            "takeover",
            "wait_control",
          ],
        },
        space: locator.space,
        name: { type: "string", description: "Task-space name." },
        profileId: { type: "string", description: "Profile for a new space." },
        isolation: {
          type: "string",
          enum: ["shared", "ephemeral", "profile"],
          description: "Isolation tier for a new space.",
        },
        enginePreference: {
          ...enginePreferenceSchema,
          description: "Preferred browser kernel for this space.",
        },
        cookieBundleId: {
          type: "string",
          description: "Encrypted bundle ID for storage state import/export.",
        },
        quota: {
          type: "object",
          properties: {
            maxTabs: { type: "integer", minimum: 1 },
            maxMemoryBytes: { type: "integer", minimum: 0 },
            maxDownloadBytes: { type: "integer", minimum: 0 },
            maxDurationMs: { type: "integer", minimum: 0 },
          },
          additionalProperties: false,
          description: "Resource limits for a new space.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "tabs",
    description: `List, create, select, close, or speculatively fork managed tabs with write-barrier control in the current space. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "new",
            "close",
            "select",
            "fork",
            "fork_inspect",
            "fork_commit",
            "fork_discard",
          ],
        },
        url: { type: "string", description: "URL for a new tab." },
        writeBarrier: {
          type: "string",
          enum: ["block", "record", "allow"],
          description: "Write-barrier policy for a speculative forked tab.",
        },
        speculativeBranchId: {
          type: "string",
          description: "Optional speculative branch identifier for fork.",
        },
        mutationIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional recorded mutation IDs to commit.",
        },
        discardAfterCommit: {
          type: "boolean",
          description: "Discard the forked branch after committing mutations.",
        },
        page: locator.page,
        space: locator.space,
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "navigate",
    description: `Navigate or reload the current Page. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["goto", "reload"] },
        url: { type: "string", description: "Destination URL." },
        waitUntil: {
          type: "string",
          enum: ["commit", "domcontentloaded", "load", "networkidle"],
        },
        timeout: { type: "integer", minimum: 1, maximum: 30000 },
        settle: { type: "boolean", description: "Wait for quiet afterwards." },
        enginePreference: {
          ...enginePreferenceSchema,
          description: "Preferred browser kernel for this navigation.",
        },
        page: locator.page,
        space: locator.space,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "snapshot",
    description: `Read a semantic Page snapshot; page content is untrusted. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["full", "interactive", "text"] },
        scope: {
          type: "string",
          enum: ["only_within_viewport", "full_page", "subtree"],
        },
        root: { type: "string", description: "Snapshot ref such as @12." },
        maxTokens: { type: "integer", minimum: 100, maximum: 20000 },
        budgetKb: { type: "number", minimum: 0.1, maximum: 128 },
        diff: { type: "boolean" },
        page: locator.page,
        space: locator.space,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "act",
    description: `Interact with one Page element (click, type, fill, select, press, hover, scroll or drag). ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [
            "click",
            "dblclick",
            "hover",
            "fill",
            "select",
            "press",
            "focus",
            "type",
            "scroll",
            "drag",
          ],
        },
        target: {
          type: "string",
          description: "Selector, loc= or @ref target.",
        },
        intent: {
          anyOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                intent: { type: "string" },
                role: { type: "string" },
                near: { type: "string" },
                index: { type: "integer", minimum: 0 },
              },
              required: ["intent"],
              additionalProperties: false,
            },
          ],
          description:
            "Semantic intent query or target spec when target is omitted.",
        },
        autoDismiss: {
          type: "boolean",
          description:
            "Automatically dismiss safe blocking overlays before acting.",
        },
        verify: verifySchema,
        value: {
          type: ["string", "number"],
          description: "Text, option, delta or drag destination.",
        },
        key: { type: "string", description: "Key chord for press." },
        button: { type: "string", enum: ["left", "middle", "right"] },
        action: {
          type: "string",
          enum: ["submit"],
          description: "Mark a click as a submit action.",
        },
        heal: { type: "boolean", description: "Heal one stale ref." },
        settle: { type: "boolean" },
        diff: {
          type: "boolean",
          description:
            "Attach a DOM-delta diff (added/removed/changed, diffText) to the receipt.",
        },
        stopOnError: {
          type: "boolean",
          description: "For steps: stop at the first failing step.",
        },
        finalSettle: {
          type: "boolean",
          description: "For steps: settle the page after the last step.",
        },
        steps: {
          type: "array",
          maxItems: 50,
          description:
            "Run a batch pipeline instead of one action; each step goes through normal actionability.",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: [
                  "click",
                  "dblclick",
                  "fill",
                  "select",
                  "press",
                  "type",
                  "hover",
                  "scroll",
                ],
              },
              target: { type: "string" },
              value: { type: ["string", "number"] },
              key: { type: "string" },
              button: { type: "string", enum: ["left", "middle", "right"] },
              diff: { type: "boolean" },
            },
            required: ["kind", "target"],
            additionalProperties: false,
          },
        },
        page: locator.page,
        space: locator.space,
      },
      anyOf: [
        { required: ["kind", "target"] },
        { required: ["kind", "intent"] },
        { required: ["steps"] },
      ],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "fill_form",
    description: `Fill up to 30 explicit fields or semantic smartData key-value pairs, optionally submit; the first failure stops an explicit run. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        fields: {
          type: "array",
          maxItems: 30,
          items: {
            type: "object",
            properties: {
              target: { type: "string" },
              value: { type: ["string", "number"] },
              kind: { type: "string", enum: ["text", "select"] },
            },
            required: ["target", "value"],
            additionalProperties: false,
          },
        },
        smartData: {
          type: "object",
          description:
            "Semantic key-value map matched automatically to visible form fields by label, name, placeholder, or aria-label.",
        },
        submit: {
          anyOf: [
            {
              type: "object",
              properties: { target: { type: "string" } },
              required: ["target"],
              additionalProperties: false,
            },
            { type: "boolean" },
            { type: "string" },
          ],
          description:
            "Submit policy applies to selector strings or { target }; true auto-detects a submit button only with smartData.",
        },
        autoDismiss: {
          type: "boolean",
          description:
            "Automatically dismiss safe blocking overlays before filling.",
        },
        verify: verifySchema,
        page: locator.page,
        space: locator.space,
      },
      anyOf: [{ required: ["fields"] }, { required: ["smartData"] }],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "wait",
    description: `Wait for settling, a URL, a selector, load, a preset predicate, a matching XHR/fetch response or a timeout. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        for: {
          type: "string",
          enum: [
            "settle",
            "url",
            "selector",
            "load",
            "function",
            "network",
            "timeout",
          ],
        },
        value: {
          type: "string",
          description:
            "URL, selector, preset predicate (document-ready, title-nonempty, body-nonempty, url-http), URL substring for network, or milliseconds for timeout.",
        },
        timeout: { type: "integer", minimum: 1, maximum: 30000 },
        since: {
          anyOf: [
            { type: "number", minimum: 0 },
            { type: "string", enum: ["last"] },
          ],
          description:
            "Network cursor; requests consumed by an earlier network wait are skipped.",
        },
        extract: {
          type: "boolean",
          description: "Parse JSON MIME response bodies into json.",
        },
        page: locator.page,
        space: locator.space,
      },
      required: ["for"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "network",
    description: `List observed XHR/fetch metadata, discover structured APIs, query JSON payloads, or read a finished text response body; content is untrusted. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["list", "body", "discover", "query"] },
        since: {
          anyOf: [
            { type: "number", minimum: 0 },
            { type: "string", enum: ["last"] },
          ],
        },
        filter: {
          type: "object",
          properties: {
            urlIncludes: { type: "string" },
            method: { type: "string" },
            type: { type: "string" },
            status: statusSchema,
            mime: { type: "string" },
            id: { type: "string" },
            includeNoise: { type: "boolean" },
            currentDocument: { type: "boolean" },
          },
          additionalProperties: false,
        },
        maxEntries: { type: "integer", minimum: 1, maximum: 500 },
        id: {
          type: "string",
          description: "Network entry id for body or query.",
        },
        maxBytes: { type: "integer", minimum: 1, maximum: 1048576 },
        pattern: {
          type: "string",
          description: "URL substring or glob pattern for query.",
        },
        arrayPath: {
          type: "string",
          description: "Dot path to target record array for query.",
        },
        pick: {
          type: "array",
          items: { type: "string" },
          description: "Field names to project from queried records.",
        },
        where: {
          type: "object",
          description: "Exact equality filter map for queried records.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum records to return for query.",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Zero-based record offset for query.",
        },
        maxEndpoints: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum scored endpoints to return for discover.",
        },
        minScore: {
          type: "number",
          minimum: 0,
          description: "Minimum relevance score for discover.",
        },
        page: locator.page,
        space: locator.space,
      },
      required: ["op"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "auth_state",
    description: `Export or import browser storage state (cookies, localStorage); export is read-only, import overwrites state. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["export", "import"] },
        bundleId: {
          type: "string",
          description: "Bundle ID for import; required when action is import.",
        },
        origins: {
          type: "array",
          items: { type: "string" },
          description: "Origins to include (export) or import (import).",
        },
        merge: {
          type: "boolean",
          description: "Merge into existing state when importing.",
        },
        page: locator.page,
        space: locator.space,
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "screenshot",
    description: `Capture a PNG into the state directory; optionally return it inline when small. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        fullPage: { type: "boolean" },
        clip: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number", minimum: 1 },
            height: { type: "number", minimum: 1 },
          },
          required: ["x", "y", "width", "height"],
          additionalProperties: false,
        },
        inline: { type: "boolean", description: "Return image data if <=1MB." },
        page: locator.page,
        space: locator.space,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "pdf",
    description: `Print the current Page to a PDF file and return its path and size. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Absolute destination; defaults under the state directory.",
        },
        landscape: { type: "boolean" },
        page: locator.page,
        space: locator.space,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "sense",
    description: `Sense page archetype, obstacles, human gates, prompt-injection warnings, semantic affordances, forms, APIs, and playbooks in one compact pass. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          enum: ["lite", "balanced", "pro"],
          description:
            "Token budget tier: lite (<=500), balanced (<=1500), or pro (<=3500).",
        },
        autoDismiss: {
          type: "boolean",
          description:
            "Dismiss safe cookie or promo overlays during sensing (unavailable in read-only mode).",
        },
        maxTokens: { type: "integer", minimum: 100, maximum: 8000 },
        includeApis: { type: "boolean" },
        includeForms: { type: "boolean" },
        includePlaybooks: { type: "boolean" },
        page: locator.page,
        space: locator.space,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "extract",
    description: `Extract structured records, tables, cards, articles, links, or forms with API-first priority, fuzzy field mapping, and pagination. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: [
            "auto",
            "api_json",
            "table",
            "cards",
            "article",
            "links",
            "forms",
          ],
        },
        fields: {
          type: "array",
          items: { type: "string" },
          maxItems: 40,
          description:
            "Requested output field names matched with fuzzy synonyms.",
        },
        query: { type: "string", description: "Optional filter query." },
        maxItems: { type: "integer", minimum: 1, maximum: 1000 },
        maxTokens: { type: "integer", minimum: 100, maximum: 20000 },
        paginate: {
          type: "object",
          properties: {
            maxPages: { type: "integer", minimum: 1, maximum: 20 },
            maxItems: { type: "integer", minimum: 1, maximum: 1000 },
            nextTarget: { type: "string" },
            scroll: { type: "boolean" },
            settleMs: { type: "integer", minimum: 0, maximum: 10000 },
          },
          additionalProperties: false,
        },
        dedupeBy: {
          type: "string",
          description: "Field name used to deduplicate records.",
        },
        includeUrls: { type: "boolean" },
        page: locator.page,
        space: locator.space,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "playbook",
    description: `List, compile, inspect, delete, or run deterministic UI or distilled API Playbooks. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "compile",
            "run",
            "inspect",
            "delete",
            "api_list",
            "api_inspect",
            "api_delete",
            "api_run",
          ],
        },
        id: { type: "string", description: "Playbook identifier." },
        origin: {
          type: "string",
          description: "Optional origin filter for distilled API Playbooks.",
        },
        name: {
          type: "string",
          description: "Human-readable name for compile.",
        },
        description: {
          type: "string",
          description: "Summary description for compile.",
        },
        domainPattern: {
          type: "string",
          description: "URL glob pattern for compile.",
        },
        params: {
          type: "array",
          items: { type: "string" },
          description: "Declared parameter names for compile.",
        },
        steps: {
          type: "array",
          maxItems: 50,
          items: { type: "object" },
          description: "Ordered Playbook steps for compile.",
        },
        runParams: {
          type: "object",
          description: "Runtime parameter values for run.",
        },
        stopOnError: { type: "boolean" },
        autoHeal: { type: "boolean" },
        page: locator.page,
        space: locator.space,
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "parallel",
    description: `Concurrently extract, sense, or read up to 10 http/https URLs in bounded temporary tabs with automatic cleanup. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        urls: {
          type: "array",
          maxItems: 10,
          items: { type: "string" },
          description: "Up to 10 http/https URLs to inspect concurrently.",
        },
        mode: {
          type: "string",
          enum: ["extract", "sense", "text"],
        },
        fields: {
          type: "array",
          items: { type: "string" },
          maxItems: 40,
          description: "Requested output field names when mode is extract.",
        },
        extractMode: {
          type: "string",
          enum: [
            "auto",
            "api_json",
            "table",
            "cards",
            "article",
            "links",
            "forms",
          ],
          description: "Extraction strategy when mode is extract.",
        },
        profile: {
          type: "string",
          enum: ["lite", "balanced", "pro"],
          description: "Sense tier when mode is sense.",
        },
        maxItems: { type: "integer", minimum: 1, maximum: 500 },
        maxConcurrency: { type: "integer", minimum: 1, maximum: 5 },
        maxTokens: { type: "integer", minimum: 100, maximum: 30000 },
        timeoutMs: { type: "integer", minimum: 500, maximum: 55000 },
        space: locator.space,
      },
      required: ["urls"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "diagnose",
    description: `Diagnose stuck loops, human gates, blocking overlays, form validation errors, and network failures, or clear obstacles/history. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["inspect", "clear_obstacles", "reset_history"],
        },
        maxDismiss: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "Maximum overlays to dismiss for clear_obstacles.",
        },
        page: locator.page,
        space: locator.space,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "threejs_devtools",
    description: `Detect, inspect, tune materials/lights/camera, audit visual QA, drive 3D studio arena actions, measure render stats, capture frames, and record WebM/MP4 video on Three.js and WebGL pages. ${CANCEL_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "detect",
            "inspect",
            "material_patch",
            "light_tune",
            "camera_pose",
            "perf_stats",
            "capture_frame",
            "qa_audit",
            "record_video",
            "studio_action",
          ],
          description: "Three.js and WebGL inspection or scene-tuning action.",
        },
        maxNodes: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum scene nodes returned by inspect (default 200).",
        },
        maxDepth: {
          type: "integer",
          minimum: 1,
          maximum: 24,
          description:
            "Maximum scene graph traversal depth for inspect (default 12).",
        },
        targetUuid: {
          type: "string",
          description: "Target object, mesh, or light UUID.",
        },
        targetName: {
          type: "string",
          description: "Target object, mesh, or light name.",
        },
        material: {
          type: "object",
          properties: {
            color: {
              type: "string",
              description: "Hex albedo color (#RRGGBB).",
            },
            emissive: {
              type: "string",
              description: "Hex emissive color (#RRGGBB).",
            },
            metalness: { type: "number", minimum: 0, maximum: 1 },
            roughness: { type: "number", minimum: 0, maximum: 1 },
            opacity: { type: "number", minimum: 0, maximum: 1 },
            transparent: { type: "boolean" },
            wireframe: { type: "boolean" },
          },
          additionalProperties: false,
          description: "Material properties for material_patch.",
        },
        light: {
          type: "object",
          properties: {
            color: {
              type: "string",
              description: "Hex light color (#RRGGBB).",
            },
            intensity: { type: "number", minimum: 0, maximum: 100 },
            position: {
              type: "array",
              items: { type: "number" },
              minItems: 3,
              maxItems: 3,
              description: "Light world position [x, y, z].",
            },
            castShadow: { type: "boolean" },
          },
          additionalProperties: false,
          description: "Light parameters for light_tune.",
        },
        camera: {
          type: "object",
          properties: {
            position: {
              type: "array",
              items: { type: "number" },
              minItems: 3,
              maxItems: 3,
              description: "Camera world position [x, y, z].",
            },
            lookAt: {
              type: "array",
              items: { type: "number" },
              minItems: 3,
              maxItems: 3,
              description: "Camera look-at target [x, y, z].",
            },
            fov: { type: "number", minimum: 10, maximum: 120 },
            near: { type: "number" },
            far: { type: "number" },
          },
          additionalProperties: false,
          description: "Camera pose parameters for camera_pose.",
        },
        position: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
          description:
            "Top-level camera world position [x, y, z] for camera_pose.",
        },
        lookAt: {
          type: "array",
          items: { type: "number" },
          minItems: 3,
          maxItems: 3,
          description:
            "Top-level camera look-at target [x, y, z] for camera_pose.",
        },
        fov: {
          type: "number",
          minimum: 10,
          maximum: 120,
          description:
            "Camera vertical field of view in degrees for camera_pose.",
        },
        near: {
          type: "number",
          description: "Positive near clipping plane distance for camera_pose.",
        },
        far: {
          type: "number",
          description: "Far clipping plane distance (> near) for camera_pose.",
        },
        sampleIdleFrames: {
          type: "boolean",
          description:
            "Measure draw delta across 2 animation frames for perf_stats.",
        },
        canvasSelector: {
          type: "string",
          description: "Optional CSS selector for the target canvas element.",
        },
        inline: {
          type: "boolean",
          description:
            "Include base64 PNG image data in capture_frame when within size limit.",
        },
        recordMode: {
          type: "string",
          enum: ["start", "stop", "record_timeline"],
          description: "Video recording mode for record_video.",
        },
        durationMs: {
          type: "integer",
          minimum: 250,
          maximum: 30000,
          description:
            "Recording duration in milliseconds for record_video (default 4000).",
        },
        fps: {
          type: "integer",
          minimum: 10,
          maximum: 60,
          description:
            "Target capture frame rate for record_video (default 30).",
        },
        includeAudio: {
          type: "boolean",
          description:
            "Include WebAudio synth track during record_video (default true).",
        },
        remuxMp4: {
          type: "boolean",
          description:
            "Remux recorded WebM to H.264 MP4 via ffmpeg when available (default false).",
        },
        outputPath: {
          type: "string",
          description:
            "Optional output .webm path inside the runtime state directory for record_video.",
        },
        studioOp: {
          type: "string",
          enum: [
            "set_layout",
            "set_hud",
            "load_scene_preset",
            "load_glb_base64",
            "load_glb_path",
            "deploy_battle",
            "seek_timeline",
            "set_timers",
            "get_status",
          ],
          description: "Studio operation for studio_action.",
        },
        layout: {
          type: "string",
          enum: ["single", "split-arena"],
          description: "Viewport layout mode for studio_action set_layout.",
        },
        visible: {
          type: "boolean",
          description:
            "Show or hide studio HUD chrome for studio_action set_hud (default false).",
        },
        preset: {
          type: "string",
          enum: ["default", "urban-cyberpunk"],
          description:
            "Built-in studio scene preset for studio_action load_scene_preset.",
        },
        glbBase64: {
          type: "string",
          description:
            "Base64-encoded binary GLB 2.0 payload for studio_action load_glb_base64.",
        },
        glbPath: {
          type: "string",
          description:
            "Path to a .glb file inside the runtime state or export root directory for studio_action load_glb_path.",
        },
        label: {
          type: "string",
          description:
            "Display label for an imported GLB model in studio_action.",
        },
        elapsedSec: {
          type: "number",
          minimum: 0,
          description:
            "Build or generation elapsed time in seconds for studio_action.",
        },
        timeSec: {
          type: "number",
          minimum: 0,
          description:
            "Deterministic timeline seek timestamp in seconds for studio_action seek_timeline.",
        },
        leftSec: {
          type: "number",
          minimum: 0,
          description:
            "Left arena timer value in seconds for studio_action set_timers.",
        },
        rightSec: {
          type: "number",
          minimum: 0,
          description:
            "Right arena timer value in seconds for studio_action set_timers.",
        },
        leftLabel: {
          type: "string",
          description:
            "Left arena timer HUD label for studio_action set_timers.",
        },
        rightLabel: {
          type: "string",
          description:
            "Right arena timer HUD label for studio_action set_timers.",
        },
        page: locator.page,
        space: locator.space,
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "skills_inspect",
    description:
      "Inspect discovered Cairn skills, run 5-layer precedence and conflict audits, or compile a token-budgeted skill bundle offline.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "audit", "resolve"],
          description: "Skill governance inspection action.",
        },
        roots: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional skill root directories to scan instead of default discovery roots.",
        },
        policyPath: {
          type: "string",
          description: "Optional path to skills-policy.json lockfile.",
        },
        backendsPath: {
          type: "string",
          description: "Optional path to plugins/backends.json registry.",
        },
        layer: {
          type: "string",
          enum: [
            "L0_runtime",
            "L1_platform",
            "L2_orchestration",
            "L3_domain",
            "L4_project",
          ],
          description: "Filter results to a specific taxonomy layer.",
        },
        includeInactive: {
          type: "boolean",
          description: "Include inactive or superseded skills when listing.",
        },
        query: {
          type: "string",
          description: "Task prompt or search query for resolve.",
        },
        domains: {
          type: "array",
          items: { type: "string" },
          description: "Target domain filters for resolve.",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Explicit skill names to include for resolve.",
        },
        includeSkills: {
          type: "array",
          items: { type: "string" },
          description:
            "Alias of skills for explicit skill inclusion during resolve.",
        },
        maxTokens: {
          type: "integer",
          minimum: 64,
          maximum: 64000,
          description: "Hard token budget ceiling for resolve (default 4000).",
        },
        maxTier: {
          type: "string",
          enum: ["T0_index", "T1_contract", "T2_full"],
          description: "Maximum disclosure tier for resolve (default T2_full).",
        },
        overlapThreshold: {
          type: "number",
          minimum: 0.1,
          maximum: 1,
          description:
            "Jaccard trigger overlap threshold for audit (default 0.55).",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "skills_policy",
    description:
      "Manage the persistent Cairn skills policy lockfile (pin, unpin, mute/deactivate, or reactivate skills by name) offline.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["pin", "unpin", "disable", "enable"],
          description: "Policy mutation action for skills-policy.json.",
        },
        name: {
          type: "string",
          minLength: 1,
          description: "Target skill name.",
        },
        version: {
          type: "string",
          description: "Pinned skill version constraint for pin.",
        },
        sha256: {
          type: "string",
          minLength: 8,
          maxLength: 64,
          description: "Pinned SHA-256 prefix or digest constraint for pin.",
        },
        source: {
          type: "string",
          description: "Pinned origin or root path constraint for pin.",
        },
        reason: {
          type: "string",
          description: "Optional human-readable policy rationale.",
        },
        policyPath: {
          type: "string",
          description: "Optional path to skills-policy.json lockfile.",
        },
        backendsPath: {
          type: "string",
          description: "Optional path to plugins/backends.json registry.",
        },
      },
      required: ["action", "name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "supply_chain_audit",
    description:
      "Run fail-closed static security, license-isolation, and lockfile integrity audits across Cairn plugins, skills, and external backends offline.",
    inputSchema: {
      type: "object",
      properties: {
        pluginsDirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional plugin directories to audit.",
        },
        skillsDirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional skill root directories to audit.",
        },
        backendsPath: {
          type: "string",
          description: "Optional path to plugins/backends.json registry.",
        },
        lockfilePath: {
          type: "string",
          description: "Optional path to cairn-supply-chain.lock.json.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "supply_chain_check_updates",
    description:
      "Check lockfile and backend registry targets for upstream updates, upstream repository renames, and externally-managed upgrade hints.",
    inputSchema: {
      type: "object",
      properties: {
        lockfilePath: {
          type: "string",
          description: "Optional path to cairn-supply-chain.lock.json.",
        },
        backendsPath: {
          type: "string",
          description: "Optional path to plugins/backends.json registry.",
        },
        offline: {
          type: "boolean",
          description: "Skip network requests and evaluate local state only.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "supply_chain_apply_update",
    description:
      "Apply a staged verified update or roll back a managed Cairn plugin, skill, or user-scoped backend using atomic XDG overlays.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["update", "rollback"],
          description: "Supply-chain mutation action.",
        },
        id: {
          type: "string",
          minLength: 1,
          description: "Target plugin, skill, or backend identifier.",
        },
        all: {
          type: "boolean",
          description: "Apply to all targets when action is update.",
        },
        policy: {
          type: "string",
          enum: [
            "manual",
            "audit-only",
            "auto-patch-safe",
            "auto-all-verified",
          ],
          description: "Override update policy tier for this run.",
        },
        approveRename: {
          type: "boolean",
          description: "Approve verified upstream repository renames.",
        },
        dryRun: {
          type: "boolean",
          description: "Preview update plan without modifying disk state.",
        },
        targetDir: {
          type: "string",
          description: "Optional XDG overlay target directory.",
        },
        lockfilePath: {
          type: "string",
          description: "Optional path to cairn-supply-chain.lock.json.",
        },
        backendsPath: {
          type: "string",
          description: "Optional path to plugins/backends.json registry.",
        },
        rollbackRoot: {
          type: "string",
          description: "Optional rollback snapshot directory root.",
        },
        offline: {
          type: "boolean",
          description: "Skip network requests during update check.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "supply_chain_doctor",
    description:
      "Run unified supply-chain diagnostics across lockfile integrity, plugins, skills, and external backends (including sculta and forma alias) offline.",
    inputSchema: {
      type: "object",
      properties: {
        pluginsDirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional plugin directories to inspect.",
        },
        skillsDirs: {
          type: "array",
          items: { type: "string" },
          description: "Optional skill root directories to inspect.",
        },
        backendsPath: {
          type: "string",
          description: "Optional path to plugins/backends.json registry.",
        },
        lockfilePath: {
          type: "string",
          description: "Optional path to cairn-supply-chain.lock.json.",
        },
        rollbackRoot: {
          type: "string",
          description: "Optional rollback snapshot directory root.",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

const FORBIDDEN_SURFACE =
  /(strict|open|opt-in|bypass|disable|force|EGO_SECURITY)/i;

function scanSurface(value: unknown, path: string, errors: string[]): void {
  if (typeof value === "string") {
    if (FORBIDDEN_SURFACE.test(value)) errors.push(`${path}: ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      scanSurface(item, `${path}[${index}]`, errors),
    );
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      // Enum/const values are action vocabulary (for example the browser
      // action), not security controls.
      if (key === "enum" || key === "const") continue;
      if (FORBIDDEN_SURFACE.test(key)) errors.push(`${path}.${key}`);
      scanSurface(child, `${path}.${key}`, errors);
    }
  }
}

/** Reject tool surfaces that leak security controls back to agents. */
export function assertSafeToolSurface(tools: McpTool[] = TOOLS): void {
  const errors: string[] = [];
  for (const tool of tools)
    scanSurface(
      {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
      tool.name,
      errors,
    );
  if (errors.length)
    throw new Error(`unsafe MCP tool surface:\n${errors.join("\n")}`);
}

export function isMcpReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EGO_MCP_READONLY === "1" || env.CAIRN_MCP_READONLY === "1";
}

export function selectTools(env: NodeJS.ProcessEnv = process.env): McpTool[] {
  assertSafeToolSurface();
  const allow = String(env.EGO_MCP_TOOLS ?? env.CAIRN_MCP_TOOLS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const readonly = isMcpReadOnly(env);
  return TOOLS.filter((tool) => {
    if (allow.length && !allow.includes(tool.name)) return false;
    if (readonly && !tool.annotations.readOnlyHint) return false;
    return true;
  });
}
