import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeConfig } from "../../src/config";
import { openDatabase } from "../../src/db";

describe("database migrations", () => {
  test("keeps OpenCode providers across reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "wsr-db-"));
    try {
      const config = createRuntimeConfig({ dataDir: dir, port: 0 });
      const first = openDatabase(config);
      first
        .prepare(
          "INSERT INTO providers (id, name, type, base_url) VALUES ('opencode', 'OpenCode', 'opencode', 'https://opencode.ai')",
        )
        .run();
      first.close();

      const second = openDatabase(config);
      const row = second
        .prepare("SELECT id FROM providers WHERE id = 'opencode'")
        .get() as { id: string } | null;
      expect(row?.id).toBe("opencode");
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("normalizes legacy Firecrawl capabilities on open", () => {
    const dir = mkdtempSync(join(tmpdir(), "wsr-db-"));
    try {
      const config = createRuntimeConfig({ dataDir: dir, port: 0 });
      const first = openDatabase(config);
      first
        .prepare(
          "INSERT INTO providers (id, name, type, base_url, capabilities) VALUES ('firecrawl', 'Firecrawl', 'firecrawl', 'https://api.firecrawl.dev', ?)",
        )
        .run(JSON.stringify(["search", "scrape", "crawl", "map", "extract", "batch_scrape", "proxy"]));
      first.close();

      const second = openDatabase(config);
      const row = second
        .prepare("SELECT capabilities FROM providers WHERE id = 'firecrawl'")
        .get() as { capabilities: string } | null;
      expect(row?.capabilities).toBe('["search"]');
      second.close();

      const third = openDatabase(config);
      const again = third
        .prepare("SELECT capabilities FROM providers WHERE id = 'firecrawl'")
        .get() as { capabilities: string } | null;
      expect(again?.capabilities).toBe('["search"]');
      third.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
