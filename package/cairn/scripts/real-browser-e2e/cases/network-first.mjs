export function networkFirstResponseCase() {
  return `
    const page = await task.newPage();
    await page.goto(baseUrl + "/network-first");

    const pending = page.waitForNetworkResponse("/api/json");
    await page.click("#load-json");
    const result = await pending;
    assertEqual(result.entry.status, 200, "the matching response finished");
    assertEqual(
      JSON.stringify(result.json),
      JSON.stringify({ ok: true, value: "json fixture" }),
      "waitForNetworkResponse parses the JSON body"
    );
    assertIncludes(
      result.text,
      "json fixture",
      "the untrusted text is still available"
    );

    await assertRejects(
      () => page.waitForNetworkResponse("/api/missing", { timeout: 300 }),
      "timed out",
      "an unmatched network wait times out"
    );

    await page.close();
  `;
}
