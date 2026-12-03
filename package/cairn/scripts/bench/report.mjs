// JSON report -> Markdown. Three tables: latency, tokens, workflows.

function cell(value) {
  return value === undefined || value === null ? "" : String(value);
}

function latencyTable(report) {
  const rows = Object.entries(report.metrics ?? {})
    .filter(([, value]) => value && !value.skipped)
    .sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length) return "_No latency metrics._";
  const lines = [
    "| Metric | n | median (ms) | p95 (ms) | max (ms) | noise | unstable |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const [key, value] of rows)
    lines.push(
      `| ${key} | ${cell(value.n)} | ${cell(value.median)} | ${cell(value.p95)} | ${cell(value.max)} | ${cell(value.noise)} | ${value.unstable ? "yes" : ""} |`,
    );
  return lines.join("\n");
}

function tokenTable(report) {
  const names = Object.keys(report.tokens ?? {});
  if (!names.length) return "_No token metrics._";
  const lines = [
    "| Fixture | Scope | Mode | chars | refs | tokens_v1 | tokens_b4 | external |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const fixture of names)
    for (const scope of ["full_page", "only_within_viewport"]) {
      const entry = report.tokens[fixture][scope];
      if (!entry) continue;
      if (entry.tokens_v1 !== undefined) {
        lines.push(
          `| ${fixture} | ${scope} | legacy | ${cell(entry.chars)} | ${cell(entry.refs)} | ${cell(entry.tokens_v1)} | ${cell(entry.tokens_b4)} | ${cell(entry.tokens_external)} |`,
        );
        continue;
      }
      for (const [mode, stats] of Object.entries(entry))
        lines.push(
          `| ${fixture} | ${scope} | ${mode} | ${cell(stats.chars)} | ${cell(stats.refs)} | ${cell(stats.tokens_v1)} | ${cell(stats.tokens_b4)} | ${cell(stats.tokens_external)} |`,
        );
    }
  return lines.join("\n");
}

function diffTable(report) {
  const entries = Object.entries(report.diffs ?? {});
  if (!entries.length) return "_No diff measurements._";
  const lines = [
    "| Fixture | full tokens | diff tokens | saved | fallback | reason |",
    "| --- | ---: | ---: | ---: | --- | --- |",
  ];
  for (const [name, item] of entries)
    lines.push(
      `| ${name} | ${cell(item.fullTokens)} | ${cell(item.diffTokens)} | ${(item.saved * 100).toFixed(1)}% | ${item.fallback ? "yes" : ""} | ${cell(item.reason)} |`,
    );
  return lines.join("\n");
}

function qualityTable(report) {
  const quality = report.quality ?? {};
  const keys = [
    "settleCount",
    "settleTimeout",
    "blocked",
    "healAttempt",
    "healSuccess",
    "healAmbiguous",
    "healMiss",
    "healWrongClick",
    "policyCdpDenied",
    "downloadTotal",
    "downloadDenied",
    "networkEntries",
    "networkListTokens",
    "networkBodyMs",
    "networkBodyBytes",
    "networkBodyJson",
    "networkError",
  ];
  const entries = keys.filter((key) => quality[key] !== undefined);
  if (!entries.length) return "_No quality scenarios._";
  return [
    "| Counter | Value |",
    "| --- | ---: |",
    ...entries.map((key) => `| ${key} | ${quality[key]} |`),
  ].join("\n");
}

function workflowTable(report) {
  const entries = Object.values(report.workflows ?? {});
  if (!entries.length) return "_No workflows._";
  const lines = [
    "| Workflow | steps | naive tokens | ideal tokens | diff potential |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const workflow of entries)
    lines.push(
      `| ${workflow.name} | ${cell(workflow.steps)} | ${cell(workflow.naive_total)} | ${cell(workflow.ideal_total)} | ${(workflow.diff_potential * 100).toFixed(1)}% |`,
    );
  return lines.join("\n");
}

export function renderMarkdown(report) {
  const header = [
    `# ego-bench ${report.runId}`,
    "",
    `- status: ${report.status}`,
    `- git: ${report.git?.branch} ${report.git?.sha?.slice(0, 7)}${report.git?.dirty ? " (dirty)" : ""}`,
    `- machine: ${report.machineId}`,
    `- node: ${report.versions?.node} | chrome: ${report.versions?.chrome}`,
    `- headless: ${report.env?.headless} | proxy: ${report.env?.proxy} | egress blocked: ${report.env?.egressBlocked}`,
    `- tokenizer: ${report.env?.tokenizer ?? "heuristic-v1"}`,
    `- fixtures: ${Object.keys(report.fixtures ?? {}).length} | duration: ${report.durationMs}ms`,
    "",
    "## Latency",
    "",
    latencyTable(report),
    "",
    "## Tokens",
    "",
    tokenTable(report),
    "",
    "## Workflows",
    "",
    workflowTable(report),
    "",
    "## Diffs",
    "",
    diffTable(report),
    "",
    "## Quality",
    "",
    qualityTable(report),
    "",
    `## Errors (${report.errors?.length ?? 0})`,
    "",
    report.errors?.length
      ? report.errors
          .map((error) => `- ${error.stage}: ${error.message}`)
          .join("\n")
      : "_none_",
  ];
  return header.join("\n");
}
