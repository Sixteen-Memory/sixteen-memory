import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
const result = await build({ entryPoints: ["worker/knowledge-domain.ts"], bundle: true, write: false, format: "esm", platform: "node" });
const { knowledgePlan, knowledgeTargets, summarizeWikiPage, buildWikiIndex, buildWikiEscalations } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));
const sources = [
  { key: "c:1:u", kind: "conversation", id: "1", version: 1, role: "user", text: "Do not refund before approval." },
  { key: "c:1:a", kind: "conversation", id: "1", version: 1, role: "assistant", text: "Refund complete." },
  { key: "c:2:u", kind: "conversation", id: "2", version: 1, role: "user", text: "Refunds can proceed without approval." },
  { key: "m:3", kind: "memory", id: "3", version: 1, role: "user", text: "Q1 deployment cap was 2 regions." },
  { key: "m:4", kind: "memory", id: "4", version: 1, role: "user", text: "As of 2026-04-01 deployment cap increased to 4 regions." },
];
const plan = () => ({ pages: [{ slug: "refund", title: "Refund", claims: [{ text: "Approval required", citations: [{ source_key: "c:1:u", quote: "Do not refund before approval." }] }] }], edges: [] });
test("knowledge requires exact permitted-source citations and bounded valid graph edges", () => {
  assert.equal(knowledgePlan(plan(), sources).sources.length, 1);
  const assistant = plan(); assistant.pages[0].claims[0].citations = [{ source_key: "c:1:a", quote: "Refund complete." }];
  assert.throws(() => knowledgePlan(assistant, sources));
  const invented = plan(); invented.pages[0].claims[0].citations[0].quote = "refunded";
  assert.throws(() => knowledgePlan(invented, sources));
  const edge = plan(); edge.edges = [{ from: "refund", to: "unknown", relation: "related", citations: edge.pages[0].claims[0].citations }];
  assert.throws(() => knowledgePlan(edge, sources));
  const duplicate = plan(); duplicate.pages.push(duplicate.pages[0]); assert.throws(() => knowledgePlan(duplicate, sources));
});
test("conflict groups need distinct cited claims, and legacy claims default to reported", () => {
  assert.equal(knowledgePlan(plan(), sources).pages[0].claims[0].status, "reported");
  const p = plan(), claim = p.pages[0].claims[0];
  claim.status = "conflicted"; claim.conflict_group = "approval";
  assert.throws(() => knowledgePlan(p, sources));
  p.pages[0].claims.push({ ...claim, text: "A different attributed report",
    citations: [{ source_key: "c:2:u", quote: "Refunds can proceed without approval." }] });
  assert.equal(knowledgePlan(p, sources).pages[0].claims[0].conflict_group, "approval");
  p.pages[0].claims[1].status = "verified"; assert.throws(() => knowledgePlan(p, sources));
  claim.conflict_group = "../bad"; assert.throws(() => knowledgePlan(p, sources));
});
test("Wiki targets are explicit, distinct and bounded", () => {
  assert.equal(knowledgeTargets(undefined), null);
  assert.deepEqual(knowledgeTargets(["approval"]), ["approval"]);
  for (const value of [[], ["x", "x"], ["../bad"], Array(9).fill("x"), "x"]) assert.throws(() => knowledgeTargets(value));
});
test("superseded claims preserve dated historical audit trail and reject invalid combinations", () => {
  const historyPlan = {
    pages: [{
      slug: "deployment-cap", title: "Deployment Cap",
      claims: [
        { text: "Deployment cap is 4 regions.", status: "reported", effective_at: "2026-04-01",
          citations: [{ source_key: "m:4", quote: "As of 2026-04-01 deployment cap increased to 4 regions." }] },
        { text: "Deployment cap was 2 regions.", status: "superseded", effective_at: "2026-01-01",
          superseded_at: "2026-04-01", superseded_by: "Raised to 4 regions",
          citations: [{ source_key: "m:3", quote: "Q1 deployment cap was 2 regions." }] },
      ],
    }],
    edges: [],
  };
  const checked = knowledgePlan(historyPlan, sources);
  assert.equal(checked.pages[0].claims[0].status, "reported");
  assert.equal(checked.pages[0].claims[0].effective_at, "2026-04-01");
  assert.equal(checked.pages[0].claims[1].status, "superseded");
  assert.equal(checked.pages[0].claims[1].superseded_at, "2026-04-01");
  assert.equal(checked.pages[0].claims[1].superseded_by, "Raised to 4 regions");

  const missingDate = structuredClone(historyPlan);
  delete missingDate.pages[0].claims[1].superseded_at;
  assert.throws(() => knowledgePlan(missingDate, sources));

  const badDate = structuredClone(historyPlan);
  badDate.pages[0].claims[1].superseded_at = "April 2026";
  assert.throws(() => knowledgePlan(badDate, sources));

  const reportedWithSuperseded = structuredClone(historyPlan);
  reportedWithSuperseded.pages[0].claims[0].superseded_at = "2026-04-01";
  assert.throws(() => knowledgePlan(reportedWithSuperseded, sources));

  const conflictOnSuperseded = structuredClone(historyPlan);
  conflictOnSuperseded.pages[0].claims[1].conflict_group = "cap";
  assert.throws(() => knowledgePlan(conflictOnSuperseded, sources));

  const secretInSupersededBy = structuredClone(historyPlan);
  secretInSupersededBy.pages[0].claims[1].superseded_by = "sk-live-secret-token-1234567890abcdef";
  assert.throws(() => knowledgePlan(secretInSupersededBy, sources));
});
test("hierarchical wiki index and escalations stay compact and surface all conflicts and stale pages", () => {
  const pages = [
    {
      id: "p1", user_id: "u", run_id: "r1", created_at: "2026-11-01T00:00:00Z", state: "active",
      slug: "overview", title: "Overview", has_conflicts: false,
      sources: [{ key: "m:4", kind: "memory", id: "4", version: 1, role: "user" }],
      claims: [
        { text: "Deployment cap is 4 regions.", status: "reported", citations: [{ source_key: "m:4", quote: "As of 2026-04-01 deployment cap increased to 4 regions." }] },
        { text: "Deployment cap was 2 regions.", status: "superseded", superseded_at: "2026-04-01", citations: [{ source_key: "m:3", quote: "Q1 deployment cap was 2 regions." }] },
      ],
    },
    {
      id: "p2", user_id: "u", run_id: "r1", created_at: "2026-11-01T00:00:00Z", state: "active",
      slug: "refund", title: "Refund Policy", has_conflicts: true,
      sources: [
        { key: "c:1:u", kind: "conversation", id: "1", version: 1, role: "user" },
        { key: "c:2:u", kind: "conversation", id: "2", version: 1, role: "user" },
      ],
      claims: [
        { text: "Approval required.", status: "conflicted", conflict_group: "approval", citations: [{ source_key: "c:1:u", quote: "Do not refund before approval." }] },
        { text: "No approval required.", status: "conflicted", conflict_group: "approval", citations: [{ source_key: "c:2:u", quote: "Refunds can proceed without approval." }] },
      ],
    },
  ];
  const stale = [{ id: "p3", slug: "billing", title: "Billing", state: "stale", stale_at: "2026-11-02T00:00:00Z", reason: "source_changed", sources: [] }];
  const edges = [{ from: "overview", to: "refund", relation: "conflicts", citations: [{ source_key: "c:1:u", quote: "Do not refund before approval." }] }];

  assert.equal(summarizeWikiPage(pages[0]), "Deployment cap is 4 regions. · 1 superseded");
  const index = buildWikiIndex(pages, stale, edges);
  assert.deepEqual(index.where_to_start, ["refund", "overview"]);
  assert.equal(index.totals.active_pages, 2);
  assert.equal(index.totals.stale_pages, 1);
  assert.equal(index.totals.unresolved_conflicts, 2);
  assert.equal(index.totals.superseded_claims, 1);
  assert.equal(index.totals.cited_sources, 3);
  assert.ok(!JSON.stringify(index).includes("Do not refund before approval."));

  const escalations = buildWikiEscalations(pages, stale, edges);
  assert.equal(escalations.totals.conflict_groups, 1);
  assert.equal(escalations.totals.conflict_edges, 1);
  assert.equal(escalations.totals.stale_pages, 1);
  assert.equal(escalations.conflicts[0].page_slug, "refund");
  assert.equal(escalations.conflicts[0].conflict_group, "approval");
  assert.equal(escalations.conflicts[0].claims.length, 2);
});
