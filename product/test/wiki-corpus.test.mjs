import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  batchMemoryIds,
  collectCorpusChunks,
  renderWikiMarkdown,
  splitDocumentChunks,
  validateServiceBaseUrl,
  writeWikiMarkdown,
} from "../scripts/wiki-corpus.mjs";

test("validateServiceBaseUrl allows https and loopback http, rejects insecure hosts and credentials", () => {
  assert.equal(validateServiceBaseUrl("https://memory.example/path"), "https://memory.example");
  assert.equal(validateServiceBaseUrl("http://127.0.0.1:8788"), "http://127.0.0.1:8788");
  assert.equal(validateServiceBaseUrl("http://localhost:8788/"), "http://localhost:8788");
  assert.throws(() => validateServiceBaseUrl("http://memory.example"), /https_required/);
  assert.throws(() => validateServiceBaseUrl("https://user:pass@memory.example"), /unsafe_base_url/);
  assert.throws(() => validateServiceBaseUrl("not-a-url"), /invalid_base_url/);
});

test("splitDocumentChunks splits paragraphs cleanly and bounds oversized sections", () => {
  assert.deepEqual(splitDocumentChunks("   "), []);
  assert.deepEqual(splitDocumentChunks("Short note."), ["Short note."]);
  const multi = splitDocumentChunks("Para one.\n\nPara two.\n\nPara three.", 20);
  assert.equal(multi.length, 2);
  assert.equal(multi[0], "Para one.\n\nPara two.");
  assert.equal(multi[1], "Para three.");
  const huge = splitDocumentChunks("A".repeat(250), 100);
  assert.deepEqual(huge.map(c => c.length), [100, 100, 50]);
});

test("collectCorpusChunks stamps provenance, skips secret/dot/binary/symlink files, and produces deterministic request_id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sixteen-corpus-test-"));
  try {
    await mkdir(join(dir, "docs"), { recursive: true });
    await mkdir(join(dir, ".git"), { recursive: true });
    await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(dir, "docs", "policy.md"), "Refunds need approval.\n\nUpdated April 2026.");
    await writeFile(join(dir, "notes.txt"), "Runbook checklist.");
    await writeFile(join(dir, ".env"), "API_KEY=secret");
    await writeFile(join(dir, ".dev.vars"), "ADMIN_KEY=secret");
    await writeFile(join(dir, "private.key"), "-----BEGIN KEY-----");
    await writeFile(join(dir, "image.png"), "not-text");
    await writeFile(join(dir, ".git", "config.md"), "ignored");
    await writeFile(join(dir, "node_modules", "pkg", "readme.md"), "ignored");
    await symlink(join(dir, "notes.txt"), join(dir, "alias.md"));

    const first = await collectCorpusChunks(dir, { maxChunkChars: 30 });
    assert.equal(first.file_count, 2);
    assert.deepEqual(first.chunks.map(c => c.ref), [
      "doc:docs/policy.md#chunk-1",
      "doc:docs/policy.md#chunk-2",
      "doc:notes.txt#chunk-1",
    ]);
    assert.ok(first.chunks.every(c => /^doc-[0-9a-f]{20}$/.test(c.request_id)));

    const second = await collectCorpusChunks(dir, { maxChunkChars: 30 });
    assert.deepEqual(second.chunks.map(c => c.request_id), first.chunks.map(c => c.request_id));

    await writeFile(join(dir, "notes.txt"), "Runbook checklist v2.");
    const third = await collectCorpusChunks(dir, { maxChunkChars: 30 });
    assert.notEqual(third.chunks[2].request_id, first.chunks[2].request_id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("batchMemoryIds respects both item count and character budgets", () => {
  const items = Array.from({ length: 5 }, (_, i) => ({ memory_id: `m${i}`, chars: 1000 }));
  assert.deepEqual(batchMemoryIds(items, 2, 10000), [["m0", "m1"], ["m2", "m3"], ["m4"]]);
  assert.deepEqual(batchMemoryIds(items, 10, 2600), [["m0", "m1"], ["m2", "m3"], ["m4"]]);
});

test("renderWikiMarkdown and writeWikiMarkdown export index, escalations, and pages safely", async () => {
  const files = renderWikiMarkdown({
    index: {
      where_to_start: ["policy"],
      pages: [{
        id: "p1", slug: "policy", title: "Refund Policy", state: "active", summary: "Approval required.",
        claim_counts: { reported: 1, conflicted: 1, superseded: 1 }, source_count: 3, has_conflicts: true,
        related_slugs: ["billing"], updated_at: "2026-11-01T00:00:00Z",
      }],
      stale: [{ id: "p2", slug: "billing", title: "Billing", state: "stale", stale_at: "2026-11-02T00:00:00Z", reason: "source_changed", sources: [] }],
      totals: { active_pages: 1, stale_pages: 1, unresolved_conflicts: 1, superseded_claims: 1, cited_sources: 3 },
    },
    wiki: {
      data: [{
        id: "p1", user_id: "u", run_id: "r1", created_at: "2026-11-01T00:00:00Z", state: "active",
        slug: "policy", title: "Refund Policy", has_conflicts: true,
        sources: [{ key: "m:1", kind: "memory", id: "1", version: 1, role: "user" }],
        claims: [
          { text: "Approval required.", status: "reported", effective_at: "2026-04-01", citations: [{ source_key: "m:1", quote: "Approval required." }] },
          { text: "Auto-approve under $50.", status: "conflicted", conflict_group: "threshold", citations: [{ source_key: "m:2", quote: "Auto-approve under $50." }] },
          { text: "Old threshold was $10.", status: "superseded", effective_at: "2026-01-01", superseded_at: "2026-04-01", superseded_by: "Raised policy", citations: [{ source_key: "m:3", quote: "Old threshold was $10." }] },
        ],
      }],
      stale: [{ id: "p2", slug: "billing", title: "Billing", state: "stale", stale_at: "2026-11-02T00:00:00Z", reason: "source_changed", sources: [] }],
    },
    escalations: {
      conflicts: [{
        page_slug: "policy", page_title: "Refund Policy", conflict_group: "threshold",
        claims: [{ text: "Auto-approve under $50.", status: "conflicted", conflict_group: "threshold", citations: [{ source_key: "m:2", quote: "Auto-approve under $50." }] }],
      }],
      conflict_edges: [{ from: "policy", to: "billing", relation: "conflicts", citations: [{ source_key: "m:2", quote: "Auto-approve under $50." }] }],
      stale_pages: [{ id: "p2", slug: "billing", title: "Billing", state: "stale", stale_at: "2026-11-02T00:00:00Z", reason: "source_changed", sources: [] }],
      totals: { conflict_groups: 1, conflict_edges: 1, stale_pages: 1 },
    },
    graph: {
      nodes: [{ id: "p1", slug: "policy", title: "Refund Policy" }],
      edges: [{ from: "policy", to: "billing", relation: "conflicts", citations: [{ source_key: "m:2", quote: "Auto-approve under $50." }] }],
    },
  });

  assert.deepEqual([...files.keys()].sort(), ["escalations.md", "index.md", "pages/policy.md"]);
  assert.match(files.get("index.md"), /## Where to start/);
  assert.match(files.get("index.md"), /\[\[pages\/policy\|Refund Policy\]\]/);
  assert.match(files.get("escalations.md"), /group `threshold`/);
  assert.match(files.get("escalations.md"), /`billing`/);
  assert.match(files.get("pages/policy.md"), /## Current Claims/);
  assert.match(files.get("pages/policy.md"), /## Unresolved Conflicts/);
  assert.match(files.get("pages/policy.md"), /## Superseded History/);
  assert.match(files.get("pages/policy.md"), /~~Old threshold was \$10\.~~/);

  const outDir = await mkdtemp(join(tmpdir(), "sixteen-export-test-"));
  try {
    const written = await writeWikiMarkdown(outDir, files);
    assert.deepEqual(written.files, ["escalations.md", "index.md", "pages/policy.md"]);
    const pageContent = await readFile(join(outDir, "pages", "policy.md"), "utf8");
    assert.match(pageContent, /Refund Policy/);
    await assert.rejects(() => writeWikiMarkdown(outDir, new Map([["../escape.md", "bad"]])), /path_escape/);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
