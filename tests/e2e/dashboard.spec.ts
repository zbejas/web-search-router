import { expect, test } from "@playwright/test";

test.describe.configure({ mode: "serial" });

test("overview shows the live route chain and provider health", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.goto("/#/overview");
  await expect(page.getByRole("heading", { name: "The next request has a path." })).toBeVisible();
  await expect(page.getByText("Primary Firecrawl", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Secondary Firecrawl", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Disabled fallback", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("2/2")).toBeVisible();
  await expect(page.getByText("live", { exact: true })).toBeVisible();
  await expect(page.getByText("1,000 credits", { exact: true }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("the rail spans the full page height on long pages", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 560 });
  await page.goto("/#/overview");
  await expect(page.getByRole("heading", { name: "The next request has a path." })).toBeVisible();
  await expect(page.getByText("Primary Firecrawl", { exact: true }).first()).toBeVisible();

  const rail = page.locator("#primary-navigation");
  const railBox = await rail.boundingBox();
  const shellBox = await page.locator(".app-shell").boundingBox();
  const footerBox = await page.locator(".rail-footer").boundingBox();
  const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);

  expect(pageHeight).toBeGreaterThan(560);
  expect(railBox).not.toBeNull();
  expect(shellBox).not.toBeNull();
  expect(footerBox).not.toBeNull();
  expect(railBox!.height).toBeGreaterThanOrEqual(pageHeight - 1);
  expect(Math.abs(railBox!.height - shellBox!.height)).toBeLessThanOrEqual(1);
  // The footer is anchored to the bottom of the rail, not to the viewport.
  expect(Math.abs(railBox!.y + railBox!.height - (footerBox!.y + footerBox!.height))).toBeLessThanOrEqual(1);

  // The navigation block stays pinned while the page scrolls.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(100);
  const railTop = await page.locator(".rail-top").evaluate((element) => element.getBoundingClientRect().top);
  expect(railTop).toBeGreaterThanOrEqual(0);
  expect(railTop).toBeLessThan(1);
});

test("provider CRUD, test, disable, and delete work from the dashboard", async ({ page }) => {
  await page.goto("/#/providers");
  await expect(page.getByText(/1,000 credits/).first()).toBeVisible();
  await page.getByRole("button", { name: "Add provider" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add a provider" })).toBeVisible();

  await dialog.getByLabel(/Provider ID/).fill("e2e-added");
  await dialog.getByLabel(/Display name/).fill("E2E added");
  await dialog.getByLabel(/Base URL/).fill("http://127.0.0.1:4311");
  await dialog.getByLabel(/Priority/).fill("5");
  await dialog.getByRole("button", { name: "Add provider" }).click();

  await expect(page.getByText("E2E added", { exact: true })).toBeVisible();
  await expect(page.getByText("e2e-added", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Edit E2E added" }).click();
  const editDialog = page.getByRole("dialog");
  await editDialog.getByLabel(/Display name/).fill("E2E edited");
  await editDialog.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("E2E edited", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Disable E2E edited" }).click();
  await expect(page.getByText("E2E edited", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Enable E2E edited" }).click();
  await page.getByRole("button", { name: "Test E2E edited" }).click();
  await expect(page.getByRole("heading", { name: "Probe: e2e-added" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).last().click();

  await page.getByRole("button", { name: "Delete E2E edited" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete provider" }).click();
  await expect(page.getByText("E2E edited", { exact: true })).toHaveCount(0);
});

test("routing policy and settings persist across reloads", async ({ page }) => {
  await page.goto("/#/routing");
  const threshold = page.getByLabel(/Failures before auto-disable/);
  await expect(threshold).toHaveValue("3");
  await threshold.fill("5");
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect(page.getByText("Routing policy saved")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel(/Failures before auto-disable/)).toHaveValue("5");
  await page.getByLabel(/Failures before auto-disable/).fill("3");
  await page.getByRole("button", { name: "Save policy" }).click();

  await page.goto("/#/settings");
  const rpm = page.getByLabel(/Requests per minute/);
  await expect(rpm).toHaveValue("60");
  await rpm.fill("90");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel(/Requests per minute/)).toHaveValue("90");
  await page.getByLabel(/Requests per minute/).fill("60");
  await page.getByRole("button", { name: "Save settings" }).click();
});

test("beta Firecrawl passthrough setting defaults off, persists, and restores off", async ({ page }) => {
  await page.goto("/#/settings");
  const toggle = page.getByRole("switch", { name: "Legacy Firecrawl passthrough" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.getByText("off (default)", { exact: true })).toBeVisible();
  await expect(page.getByText("beta", { exact: true })).toBeVisible();

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("on", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("switch", { name: "Legacy Firecrawl passthrough" })).toHaveAttribute(
    "aria-checked",
    "true",
  );

  const enabled = page.getByRole("switch", { name: "Legacy Firecrawl passthrough" });
  await enabled.click();
  await expect(enabled).toHaveAttribute("aria-checked", "false");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("switch", { name: "Legacy Firecrawl passthrough" })).toHaveAttribute(
    "aria-checked",
    "false",
  );
});

test("provider order can be changed from providers and the route board", async ({ page }) => {
  await page.goto("/#/providers");
  await page.getByRole("button", { name: "Raise Secondary Firecrawl" }).click();
  await page.waitForTimeout(400);
  const firstRow = page.locator("tbody tr").first();
  await expect(firstRow).toContainText("Secondary Firecrawl");
  await page.getByRole("button", { name: "Lower Secondary Firecrawl" }).click();
  await page.waitForTimeout(400);
  await expect(page.locator("tbody tr").first()).toContainText("Primary Firecrawl");

  await page.goto("/#/overview");
  await page.getByRole("button", { name: "Raise Secondary Firecrawl" }).click();
  await page.waitForTimeout(400);
  await expect(page.locator(".route-row").first()).toContainText("Secondary Firecrawl");
  await page.getByRole("button", { name: "Lower Secondary Firecrawl" }).click();
  await page.waitForTimeout(400);
  await expect(page.locator(".route-row").first()).toContainText("Primary Firecrawl");
});

test("search requests appear in the log explorer with an attempt chain", async ({ page }) => {
  const response = await page.request.post("/v2/search", {
    data: { query: "e2e search", limit: 3 },
  });
  expect(response.status()).toBe(200);
  const payload = await response.json();
  expect(payload.success).toBe(true);
  expect(payload.data.web.length).toBeGreaterThan(0);

  await page.goto("/#/logs");
  await expect(page.getByText("/v2/search").first()).toBeVisible();
  await page.locator("tbody tr").first().click();
  await expect(page.getByText("Attempt chain", { exact: true })).toBeVisible();
  await expect(page.getByText("primary", { exact: true }).first()).toBeVisible();
});

test("an exhausted credit balance fails the probe and disables the provider", async ({ page }) => {
  const setCredits = (remaining: number) =>
    page.request.post("http://127.0.0.1:4311/__mock/credits", { data: { remaining } });

  await setCredits(0);
  try {
    await page.goto("/#/providers");
    await page.getByRole("button", { name: "Test Primary Firecrawl" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Probe: primary" })).toBeVisible();
    await expect(dialog.getByText("failed", { exact: true })).toBeVisible();
    await expect(dialog.getByText("quota", { exact: true })).toBeVisible();
    await expect(dialog.getByText("0 remaining", { exact: true })).toBeVisible();
    await expect(
      dialog.getByText(/exhausted balance marks the provider unhealthy right away/),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).last().click();

    const primaryRow = page.getByRole("row", { name: /Primary Firecrawl/ });
    await expect(primaryRow).toContainText("auto-disabled");
    await expect(primaryRow).toContainText("0 credits of 5,000");

    await page.goto("/#/overview");
    const standbyRow = page.locator(".route-row.is-down").filter({ hasText: "Primary Firecrawl" });
    await expect(standbyRow).toContainText("0 credits");
    await expect(standbyRow).toContainText("Credits reset");
  } finally {
    await setCredits(1_000);
  }

  // Restore a healthy provider for the tests that follow.
  await page.goto("/#/providers");
  await page.getByRole("button", { name: "Test Primary Firecrawl" }).click();
  const recovered = page.getByRole("dialog");
  await expect(recovered.getByText("healthy", { exact: true })).toBeVisible();
  await recovered.getByRole("button", { name: "Close" }).last().click();
  await expect(page.getByRole("row", { name: /Primary Firecrawl/ })).toContainText("healthy");
});

test("API keys can be created before authentication is enabled", async ({ page }) => {
  await page.goto("/#/access");
  await page.getByRole("tab", { name: "API keys" }).click();
  await page.getByRole("button", { name: "Generate key" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Generate API key" })).toBeVisible();
  await dialog.getByLabel("Key name").fill("bootstrap");
  await dialog.getByRole("button", { name: "Generate key" }).click();
  await expect(page.getByRole("heading", { name: "API key created" })).toBeVisible();
  await expect(page.getByText("bootstrap", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Owner: system", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("bootstrap", { exact: true })).toBeVisible();
});

test("API key scopes can be edited from access", async ({ page }) => {
  const created = await page.request.post("/api/keys", {
    data: { name: "e2e-scope", scopes: ["search", "scrape"] },
  });
  expect(created.status()).toBe(201);
  const apiKey = (await created.json()) as { id: string; key: string };
  expect(apiKey.key).toBeTruthy();

  await page.goto("/#/access");
  await page.getByRole("tab", { name: "API keys" }).click();
  const row = page.getByRole("row").filter({ hasText: "e2e-scope" });
  await expect(row).toBeVisible();
  await expect(row.getByText("search", { exact: true })).toBeVisible();
  await expect(row.getByText("scrape", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Edit scopes for e2e-scope" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Edit scopes" })).toBeVisible();
  const scrapeScope = dialog.getByRole("button", { name: "scrape", exact: true });
  await expect(scrapeScope).toHaveAttribute("aria-pressed", "true");
  await scrapeScope.click();
  await expect(scrapeScope).toHaveAttribute("aria-pressed", "false");
  await dialog.getByRole("button", { name: "Save scopes" }).click();
  await expect(page.getByText("Scopes updated", { exact: true })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByText("search", { exact: true })).toBeVisible();
  await expect(row.getByText("scrape", { exact: true })).toHaveCount(0);

  const scrape = () =>
    page.request.post("/v1/scrape", {
      headers: { authorization: `Bearer ${apiKey.key}` },
      data: { url: "https://example.com" },
    });
  expect((await scrape()).status()).toBe(403);

  await page.getByRole("button", { name: "Dismiss notification" }).first().click();
  await page.getByRole("button", { name: "Edit scopes for e2e-scope" }).click();
  const reopen = page.getByRole("dialog");
  await expect(reopen.getByRole("heading", { name: "Edit scopes" })).toBeVisible();
  const scrapeAgain = reopen.getByRole("button", { name: "scrape", exact: true });
  await expect(scrapeAgain).toHaveAttribute("aria-pressed", "false");
  await scrapeAgain.click();
  await expect(scrapeAgain).toHaveAttribute("aria-pressed", "true");
  await reopen.getByRole("button", { name: "Save scopes" }).click();
  await expect(page.getByText("Scopes updated", { exact: true })).toBeVisible();
  await expect(reopen).toHaveCount(0);
  await expect(row.getByText("scrape", { exact: true })).toBeVisible();

  expect((await scrape()).status()).toBe(501);
  const search = await page.request.post("/v2/search", {
    headers: { authorization: `Bearer ${apiKey.key}` },
    data: { query: "e2e scope search", limit: 1 },
  });
  expect(search.status()).toBe(200);
});

test("analytics shows per-key usage, breakdowns, chart metrics, and date controls", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  const createKey = async (name: string) => {
    const response = await page.request.post("/api/keys", {
      data: { name, scopes: ["*"] },
    });
    expect(response.status()).toBe(201);
    return (await response.json()) as { id: string; key: string };
  };
  const keyA = await createKey("e2e-analytics-a");
  const keyB = await createKey("e2e-analytics-b");

  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  for (let index = 0; index < 2; index += 1) {
    const response = await page.request.post("/v2/search", {
      headers: auth(keyA.key),
      data: { query: `analytics a ${index}`, limit: 1 },
    });
    expect(response.status()).toBe(200);
  }
  const bSearch = await page.request.post("/v2/search", {
    headers: auth(keyB.key),
    data: { query: "analytics b", limit: 1 },
  });
  expect(bSearch.status()).toBe(200);
  const bSearchTwo = await page.request.post("/v2/search", {
    headers: auth(keyB.key),
    data: { query: "analytics b 2", limit: 1 },
  });
  expect(bSearchTwo.status()).toBe(200);

  await page.goto("/#/analytics");
  await expect(page.getByRole("heading", { name: "Credit analytics", level: 2 })).toBeVisible();
  for (const label of ["Credits", "Spend (USD)", "Requests", "Top key"]) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await expect(page.locator(".mono-label", { hasText: new RegExp(`^${escaped}$`) })).toBeVisible();
  }

  const chartPanel = page.locator("section.panel").filter({ hasText: "Credits over time" });
  await expect(page.locator(".panel-title").filter({ hasText: "Credits over time" })).toBeVisible();
  await expect(chartPanel.locator(".recharts-surface").first()).toBeVisible();
  await expect(chartPanel.getByText("e2e-analytics-a", { exact: true })).toBeVisible();

  const rowA = page.getByRole("row").filter({ hasText: "e2e-analytics-a" });
  const rowB = page.getByRole("row").filter({ hasText: "e2e-analytics-b" });
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();
  await expect(rowA.locator("td").nth(2)).toHaveText("2");
  await expect(rowA.locator("td").nth(3)).toHaveText("4");
  await expect(rowB.locator("td").nth(2)).toHaveText("2");
  await expect(rowB.locator("td").nth(3)).toHaveText("4");

  await page.getByRole("button", { name: "Show breakdown for e2e-analytics-a" }).click();
  const detail = page.locator('td[colspan="8"]');
  await expect(detail).toBeVisible();
  await expect(detail.getByText("Operations", { exact: true })).toBeVisible();
  await expect(detail.getByText("Providers", { exact: true })).toBeVisible();
  await expect(detail.getByText("search", { exact: true })).toBeVisible();
  await expect(detail.getByText("primary", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Hide breakdown for e2e-analytics-a" }).click();
  await expect(detail).toHaveCount(0);

  const metricGroup = page.getByRole("group", { name: "Chart metric" });
  await metricGroup.getByRole("button", { name: "Requests", exact: true }).click();
  await expect(page.locator(".panel-title").filter({ hasText: "Requests over time" })).toBeVisible();
  await metricGroup.getByRole("button", { name: "Credits", exact: true }).click();
  await expect(page.locator(".panel-title").filter({ hasText: "Credits over time" })).toBeVisible();

  const fromDate = page.getByLabel("From date");
  const toDate = page.getByLabel("To date");
  await expect(fromDate).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
  await expect(toDate).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
  const initialFrom = await fromDate.inputValue();

  const preset30 = page.getByRole("button", { name: "30D", exact: true });
  await preset30.click();
  await expect(preset30).toHaveAttribute("aria-pressed", "true");
  await expect(fromDate).not.toHaveValue(initialFrom);
  const preset7 = page.getByRole("button", { name: "7D", exact: true });
  await preset7.click();
  await expect(preset7).toHaveAttribute("aria-pressed", "true");
  await expect(fromDate).toHaveValue(initialFrom);

  const today = await page.evaluate(() => {
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  });
  const hourlyResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/analytics") &&
      new URL(response.url()).searchParams.get("bucket") === "hour",
  );
  await fromDate.fill(today);
  await toDate.fill(today);
  expect((await hourlyResponse).status()).toBe(200);
  await expect(fromDate).toHaveValue(today);
  await expect(toDate).toHaveValue(today);
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();
  await expect(rowA.locator("td").nth(2)).toHaveText("2");
  await expect(rowA.locator("td").nth(3)).toHaveText("4");

  await page.goto("/#/logs");
  await expect(page.getByRole("columnheader", { name: "Key", exact: true })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Credits", exact: true })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: "e2e-analytics-a" }).first()).toBeVisible();

  expect(errors).toEqual([]);
});

test("command palette navigates without a pointer", async ({ page }) => {
  await page.goto("/#/overview");
  await page.keyboard.press("Control+K");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Jump to" })).toBeVisible();
  await dialog.getByRole("button", { name: /Providers/ }).click();
  await expect(page).toHaveURL(/#\/providers/);
  await expect(page.getByRole("heading", { name: "Providers", level: 2 })).toBeVisible();

  await page.keyboard.press("Control+K");
  const analyticsDialog = page.getByRole("dialog");
  await expect(analyticsDialog.getByRole("heading", { name: "Jump to" })).toBeVisible();
  await analyticsDialog.getByRole("button", { name: /Analytics/ }).click();
  await expect(page).toHaveURL(/#\/analytics/);
  await expect(page.getByRole("heading", { name: "Credit analytics", level: 2 })).toBeVisible();
});

test("mobile layout has no horizontal overflow and the nav works", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/overview");
  await expect(page.getByRole("heading", { name: "The next request has a path." })).toBeVisible();
  const rail = page.locator("#primary-navigation");
  await expect(rail).toHaveAttribute("aria-hidden", "true");
  expect(await rail.evaluate((element) => (element as HTMLElement).inert)).toBe(true);

  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByRole("button", { name: "Overview" })).toBeFocused();
  await expect(rail).not.toHaveAttribute("aria-hidden", "true");
  await page.getByRole("button", { name: "Providers" }).click();
  await expect(page.getByRole("heading", { name: "Providers", level: 2 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeFocused();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  await page.getByRole("button", { name: "Open navigation" }).click();
  const analyticsNav = page.getByRole("button", { name: "Analytics", exact: true });
  await expect(analyticsNav).toBeVisible();
  await analyticsNav.click();
  await expect(page.getByRole("heading", { name: "Credit analytics", level: 2 })).toBeVisible();
  await expect(page.locator(".panel-title").filter({ hasText: "Usage by API key" })).toBeVisible();
  await expect(page.getByLabel("From date")).toBeVisible();
  await expect(page.getByLabel("To date")).toBeVisible();
  await expect(page.getByRole("button", { name: "30D", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "7D", exact: true })).toBeVisible();
  await expect(
    page
      .getByRole("group", { name: "Chart metric" })
      .getByRole("button", { name: "Requests", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: "e2e-analytics-a" })).toBeVisible();
  const analyticsOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(analyticsOverflow).toBeLessThanOrEqual(1);
});

test("authentication can be enabled, used to sign in, and disabled", async ({ page }) => {
  await page.goto("/#/settings");
  await page.getByRole("switch", { name: "Require authentication" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Create the first admin" })).toBeVisible();
  await dialog.getByLabel(/username/i).fill("admin");
  await dialog.getByLabel(/^Password/).fill("password123");
  await dialog.getByLabel(/Confirm password/).fill("password123");
  await dialog.getByRole("button", { name: "Create admin and enable" }).click();
  await expect(page.getByText("Admin created and authentication enabled")).toBeVisible();
  await expect(page.getByText("enabled", { exact: true }).first()).toBeVisible();

  await page.goto("/#/access");
  await expect(page.getByText("admin", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.getByLabel(/Username/).fill("admin");
  await page.getByLabel(/Password/).fill("password123");
  await page.getByRole("button", { name: /Enter control plane/ }).click();
  await expect(page.getByRole("heading", { name: "Access", level: 2 })).toBeVisible();
  await page.goto("/#/overview");
  await expect(page.getByRole("heading", { name: "The next request has a path." })).toBeVisible();

  await page.goto("/#/analytics");
  await expect(page.getByRole("heading", { name: "Credit analytics", level: 2 })).toBeVisible();
  await expect(page.locator(".panel-title").filter({ hasText: "Usage by user" })).toBeVisible();

  await page.goto("/#/settings");
  await page.getByRole("switch", { name: "Require authentication" }).click();
  const disableDialog = page.getByRole("dialog");
  await expect(disableDialog.getByRole("heading", { name: "Disable authentication?" })).toBeVisible();
  await disableDialog.getByRole("button", { name: "Disable authentication" }).click();
  await expect(page.getByText("Authentication disabled")).toBeVisible();
});
