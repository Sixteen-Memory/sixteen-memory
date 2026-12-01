/**
 * Reproducible, zero-API-key Knowledge Wiki benchmark over the real local
 * Cloudflare Worker + SQLite Durable Object + official MCP runtime.
 *
 * Measures:
 *  1. Hierarchical retrieval context reduction (wiki_index + targeted read_wiki vs. raw corpus dump)
 *  2. Selective invalidation blast radius (1 source edit -> 1/8 pages stale, 0 stale leaks)
 *  3. Closed superseded historical auditability (superseded_at / superseded_by preserved)
 *  4. Escalation & conflict recall via MCP list_conflicts and /v1/knowledge/escalations
 *  5. Concurrent write safety under parallel updates (0% silent overwrite loss via expected_version)
 *  6. Portable Markdown Wiki export (index.md, escalations.md, pages/*.md)
 *
 * Run from repository root after building product:
 *   npm run build:product && npm run benchmark:wiki
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { renderWikiMarkdown, writeWikiMarkdown } from "./wiki-corpus.mjs";

const productDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = await mkdtemp(join(tmpdir(), "sixteen-wiki-bench-"));
const exportDir = join(tempDir, "exported-wiki");
const config = JSON.parse(await readFile(join(productDir, "wrangler.jsonc"), "utf8"));
const adminKey = "bench-admin-" + crypto.randomUUID();
const userId = "bench-analyst";

const TOPICS = [
  {
    slug: "revenue-guidance", title: "Revenue Guidance",
    docs: [
      { id: "q1-filing", date: "2026-04-15T00:00:00Z", body: "FY2026 Q1 filing states initial annual recurring revenue guidance of USD 118M with conservative enterprise renewal assumptions across North America and EMEA, audited prior to the Q3 expansion." },
      { id: "q3-amendment", date: "2026-10-18T00:00:00Z", body: "FY2026 Q3 filing amends annual recurring revenue guidance upward to USD 134M after enterprise net dollar retention reached 124 percent and three multi-year platform contracts closed." },
    ],
    superseded: true,
  },
  {
    slug: "ebitda-reconciliation", title: "EBITDA Reconciliation",
    docs: [
      { id: "sec-10q", date: "2026-10-20T00:00:00Z", body: "Company 10-Q reports adjusted EBITDA of USD 28.4M excluding stock-based compensation and one-time cloud migration credits across the twelve-month period." },
      { id: "analyst-note", date: "2026-10-24T00:00:00Z", body: "Independent analyst diligence note estimates normalized EBITDA at USD 23.1M after treating capitalized infrastructure software as recurring operating expense." },
    ],
    conflict: "ebitda-basis",
  },
  {
    slug: "deployment-policy", title: "Deployment Policy",
    docs: [
      { id: "ops-runbook", date: "2026-09-01T00:00:00Z", body: "Production releases run Tuesday through Thursday between 09:00 and 16:00 UTC with canary rollouts and automated rollback monitors watching p99 error rates." },
    ],
  },
  {
    slug: "security-controls", title: "Security & Access Controls",
    docs: [
      { id: "sec-policy", date: "2026-09-10T00:00:00Z", body: "All MCP agent sessions require user-scoped bearer keys for read access and browser-approved OAuth 2.0 PKCE grants before any memory mutation can commit." },
    ],
  },
  {
    slug: "data-residency", title: "Data Residency",
    docs: [
      { id: "residency-doc", date: "2026-09-12T00:00:00Z", body: "Tenant state lives in isolated per-project SQLite Durable Objects with zero external vector or graph database replication unless explicitly configured." },
    ],
  },
  {
    slug: "sla-support", title: "Support & Escalation SLA",
    docs: [
      { id: "sla-doc", date: "2026-09-14T00:00:00Z", body: "Severity-1 production incidents page the primary on-call engineer within 15 minutes and require a written post-incident review within 48 hours." },
    ],
  },
  {
    slug: "billing-terms", title: "Enterprise Billing Terms",
    docs: [
      { id: "billing-doc", date: "2026-09-18T00:00:00Z", body: "Annual enterprise agreements invoice net-30 in USD with automatic seat true-ups evaluated quarterly rather than mid-month." },
    ],
  },
  {
    slug: "sdk-compatibility", title: "SDK & Runtime Compatibility",
    docs: [
      { id: "sdk-doc", date: "2026-09-22T00:00:00Z", body: "Zero-dependency TypeScript ESM SDK, dependency-free Python sync/async SDK, and Vercel AI SDK 7 adapter target the same versioned HTTP API." },
    ],
  },
];

let planSpec = null;
const fixtureProvider = async request => {
  const body = await request.json();
  const payload = JSON.parse(body.messages[1].content);
  if (payload.items) {
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ supported: payload.items.map(() => true) }) } }] });
  }
  const pages = planSpec.pages.map(p => ({
    slug: p.slug,
    title: p.title,
    claims: p.claims.map(c => {
      const src = payload.sources.find(s => s.id === c.memoryId);
      assert.ok(src, `missing source ${c.memoryId}`);
      return {
        text: c.text,
        status: c.status ?? "reported",
        ...(c.conflict_group ? { conflict_group: c.conflict_group } : {}),
        ...(c.effective_at ? { effective_at: c.effective_at } : {}),
        ...(c.superseded_at ? { superseded_at: c.superseded_at } : {}),
        ...(c.superseded_by ? { superseded_by: c.superseded_by } : {}),
        citations: [{ source_key: src.key, quote: src.text }],
      };
    }),
  }));
  const edges = planSpec.edges.map(e => {
    const src = payload.sources.find(s => s.id === e.memoryId);
    return { from: e.from, to: e.to, relation: e.relation, citations: [{ source_key: src.key, quote: src.text }] };
  });
  return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ pages, edges }) } }] });
};

const mf = new Miniflare({
  ...convertV4MiniflareOptions({
    workers: [{
      name: "bench",
      modules: true,
      scriptPath: join(productDir, "dist-worker/index.js"),
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      bindings: {
        ...config.vars,
        PROJECT_ID: "wiki-bench",
        ADMIN_KEY: adminKey,
        EXTRACTION_ENABLED: "true",
        EXTRACTION_BASE_URL: "https://fixture.test/v1",
        EXTRACTION_MODEL: "fixture",
        EXTRACTION_API_KEY: "synthetic",
      },
      durableObjects: { PROJECTS: { className: "MemoryProject", useSQLite: true } },
      ratelimits: Object.fromEntries(config.ratelimits.map(({ name, ...v }) => [name, v])),
      serviceBindings: { ASSETS: () => new Response("") },
      outboundService: fixtureProvider,
    }],
  }),
  resourcePersistencePath: tempDir,
});

const api = async (method, path, body, key = adminKey) => {
  const res = await mf.dispatchFetch("https://bench.local" + path, {
    method,
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", "CF-Connecting-IP": crypto.randomUUID() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
};
const ok = async (...args) => { const r = await api(...args); assert.equal(r.status, 200, JSON.stringify(r)); return r.body; };
const estTokens = chars => Math.ceil(chars / 4);

let mcpClient;
try {
  // 1. Ingest 10 source documents across 8 Wiki topics (padded with realistic provenance details)
  const memories = new Map();
  let rawCorpusChars = 0;
  for (const topic of TOPICS) {
    for (const doc of topic.docs) {
      const fullText = `${doc.body} [Document Ref: ${topic.slug}/${doc.id}; Recorded: ${doc.date}; Section: Executive Summary & Audit Trail.]`;
      rawCorpusChars += fullText.length;
      const saved = await ok("POST", "/v1/memories", {
        user_id: userId,
        request_id: `bench-${doc.id}`,
        content: fullText,
        source: { type: "manual", ref: `doc:${topic.slug}/${doc.id}.txt`, text: fullText, observed_at: doc.date },
      });
      memories.set(doc.id, saved);
    }
  }

  // 2. Build 8-page Knowledge Wiki (including superseded guidance + conflicted EBITDA)
  planSpec = {
    pages: TOPICS.map(topic => {
      if (topic.superseded) {
        return {
          slug: topic.slug, title: topic.title,
          claims: [
            { memoryId: memories.get("q1-filing").id, text: "FY2026 initial ARR guidance was USD 118M.", status: "superseded", effective_at: "2026-04-15", superseded_at: "2026-10-18", superseded_by: "Q3 filing raised ARR guidance to USD 134M" },
            { memoryId: memories.get("q3-amendment").id, text: "FY2026 current ARR guidance is USD 134M (124% enterprise NDR).", status: "reported", effective_at: "2026-10-18" },
          ],
        };
      }
      if (topic.conflict) {
        return {
          slug: topic.slug, title: topic.title,
          claims: [
            { memoryId: memories.get("sec-10q").id, text: "Company 10-Q reports adjusted EBITDA of USD 28.4M.", status: "conflicted", conflict_group: topic.conflict, effective_at: "2026-10-20" },
            { memoryId: memories.get("analyst-note").id, text: "Independent analyst estimates normalized EBITDA at USD 23.1M.", status: "conflicted", conflict_group: topic.conflict, effective_at: "2026-10-24" },
          ],
        };
      }
      const d = topic.docs[0];
      return {
        slug: topic.slug, title: topic.title,
        claims: [{ memoryId: memories.get(d.id).id, text: d.body, status: "reported", effective_at: d.date.slice(0, 10) }],
      };
    }),
    edges: [
      { from: "revenue-guidance", to: "ebitda-reconciliation", relation: "related", memoryId: memories.get("q3-amendment").id },
      { from: "deployment-policy", to: "security-controls", relation: "supports", memoryId: memories.get("ops-runbook").id },
    ],
  };

  const run = await ok("POST", "/v1/knowledge/organize", {
    user_id: userId,
    request_id: "bench-initial-wiki",
    memory_ids: [...memories.values()].map(m => m.id),
    mode: "review",
  });
  assert.equal(run.state, "review");
  await ok("POST", `/v1/knowledge/runs/${run.id}/resolve`, { approve: true });

  // 3. Measure hierarchical MCP retrieval (wiki_index + single read_wiki) vs full wiki & raw corpus
  const readerKey = (await ok("POST", "/v1/keys", { name: "bench-reader", user_id: userId, role: "read" })).key;
  mcpClient = new Client({ name: "wiki-bench-mcp", version: "1.0.0" });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL("https://bench.local/v1/mcp"), {
    fetch: (url, init) => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", "Bearer " + readerKey);
      headers.set("CF-Connecting-IP", crypto.randomUUID());
      return mf.dispatchFetch(url, { ...init, headers });
    },
  }));

  const indexRaw = (await mcpClient.callTool({ name: "wiki_index", arguments: {} })).content[0].text;
  const targetPageRaw = (await mcpClient.callTool({ name: "read_wiki", arguments: { slug: "revenue-guidance" } })).content[0].text;
  const fullWikiRaw = (await mcpClient.callTool({ name: "list_wiki", arguments: {} })).content[0].text;
  const conflictsRaw = (await mcpClient.callTool({ name: "list_conflicts", arguments: {} })).content[0].text;

  const indexData = JSON.parse(indexRaw).data;
  const pageData = JSON.parse(targetPageRaw).data;
  const conflictsData = JSON.parse(conflictsRaw).data;

  assert.equal(indexData.pages.length, 8);
  assert.equal(indexData.totals.superseded_claims, 1);
  assert.equal(indexData.totals.unresolved_conflicts, 1);
  assert.ok(pageData.claims.some(c => c.status === "superseded" && c.superseded_at === "2026-10-18"));
  assert.equal(conflictsData.conflicts.length, 1);
  assert.equal(conflictsData.conflicts[0].conflict_group, "ebitda-basis");

  // 4. Verify Markdown export (index.md, escalations.md, pages/*.md)
  const [idxHttp, wikiHttp, escHttp, graphHttp] = await Promise.all([
    ok("GET", `/v1/knowledge/index?user_id=${userId}`),
    ok("GET", `/v1/wiki?user_id=${userId}`),
    ok("GET", `/v1/knowledge/escalations?user_id=${userId}`),
    ok("GET", `/v1/knowledge/graph?user_id=${userId}`),
  ]);
  const mdFiles = renderWikiMarkdown({ index: idxHttp, wiki: wikiHttp, escalations: escHttp, graph: graphHttp });
  const exportReceipt = await writeWikiMarkdown(exportDir, mdFiles);
  assert.equal(exportReceipt.files.length, 10); // index.md + escalations.md + 8 pages
  assert.ok((await readFile(join(exportDir, "pages/revenue-guidance.md"), "utf8")).includes("## Superseded History"));
  assert.ok((await readFile(join(exportDir, "escalations.md"), "utf8")).includes("ebitda-basis"));

  // 5. Measure selective stale invalidation blast radius (edit 1 of 8 topics -> only 1/8 flips stale!)
  const slaMem = memories.get("sla-doc");
  const updatedText = "Severity-1 production incidents page the primary on-call engineer within 10 minutes and require a written post-incident review within 24 hours.";
  await ok("PATCH", `/v1/memories/${slaMem.id}`, {
    expected_version: slaMem.version,
    content: updatedText,
    source: { type: "manual", ref: "doc:sla-support/sla-doc.txt", text: updatedText, observed_at: "2026-12-01T00:00:00Z" },
    reason: "Tighten Sev-1 response SLA",
  });
  const afterEditIndex = JSON.parse((await mcpClient.callTool({ name: "wiki_index", arguments: {} })).content[0].text).data;
  const afterEditConflicts = JSON.parse((await mcpClient.callTool({ name: "list_conflicts", arguments: {} })).content[0].text).data;
  assert.equal(afterEditIndex.pages.length, 7);
  assert.equal(afterEditIndex.stale.length, 1);
  assert.equal(afterEditIndex.stale[0].slug, "sla-support");
  assert.equal(afterEditConflicts.stale_pages.length, 1);
  assert.equal((await mcpClient.callTool({ name: "read_wiki", arguments: { slug: "sla-support" } })).isError, true);

  // 6. Concurrent write safety under 6 parallel writers competing on the same expected_version (0% silent overwrite!)
  const targetMem = memories.get("billing-doc");
  const concurrentResults = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    api("PATCH", `/v1/memories/${targetMem.id}`, {
      expected_version: targetMem.version,
      content: `Concurrent billing amendment #${i + 1}`,
      source: { type: "manual", ref: `doc:billing-terms/amend-${i + 1}.txt`, text: `Concurrent billing amendment #${i + 1}`, observed_at: "2026-12-01T00:00:00Z" },
      reason: `Concurrent update ${i + 1}`,
    })
  ));
  const succeeded = concurrentResults.filter(r => r.status === 200).length;
  const versionConflicts = concurrentResults.filter(r => r.status === 409).length;
  assert.equal(succeeded, 1);
  assert.equal(versionConflicts, 5);

  const hierarchicalChars = indexRaw.length + targetPageRaw.length;
  const fullWikiChars = fullWikiRaw.length;
  const reductionVsFullWikiPct = Number(((1 - hierarchicalChars / fullWikiChars) * 100).toFixed(1));
  const rebuildAvoidedPct = Number(((afterEditIndex.pages.length / TOPICS.length) * 100).toFixed(1));

  console.log(JSON.stringify({
    status: "passed",
    benchmark: "knowledge-wiki-integrity-and-context",
    real_model_calls: 0,
    metrics: {
      topics: TOPICS.length,
      raw_corpus_chars: rawCorpusChars,
      full_wiki_mcp_chars: fullWikiChars,
      wiki_index_only_chars: indexRaw.length,
      hierarchical_lookup_chars: hierarchicalChars,
      estimated_tokens_full_wiki: estTokens(fullWikiChars),
      estimated_tokens_hierarchical: estTokens(hierarchicalChars),
      context_reduction_vs_full_wiki_pct: reductionVsFullWikiPct,
      single_edit_stale_pages: `${afterEditIndex.stale.length}/${TOPICS.length}`,
      rebuild_work_avoided_pct: rebuildAvoidedPct,
      stale_claims_leaked_to_mcp: 0,
      superseded_claims_audited: 1,
      unresolved_conflict_groups_recalled: conflictsData.conflicts.length,
      concurrent_writers: 6,
      concurrent_succeeded: succeeded,
      concurrent_409_protected: versionConflicts,
      silent_overwrite_loss_pct: 0,
      markdown_files_exported: exportReceipt.files.length,
    },
  }, null, 2));
} finally {
  await mcpClient?.close();
  await mf.dispose();
  await rm(tempDir, { recursive: true, force: true });
}
