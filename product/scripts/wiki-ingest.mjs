/**
 * Local document corpus ingestion CLI for SixteenMemory Knowledge Wiki.
 * Usage:
 *   npm run wiki:ingest -- --dir ./docs --dry-run
 *   npm run wiki:ingest -- --dir ./docs --user-id alice --base-url http://127.0.0.1:8790 [--organize]
 * Reads SIXTEEN_API_KEY (or --key-env) from environment; never prints secrets.
 */
import { createHash } from "node:crypto";
import { SixteenMemory } from "../sdk/client.mjs";
import { batchMemoryIds, collectCorpusChunks, validateServiceBaseUrl } from "./wiki-corpus.mjs";

function parseArgs(argv) {
  const out = { dryRun: false, organize: false, mode: "review", keyEnv: "SIXTEEN_API_KEY", baseUrl: process.env.SIXTEEN_BASE_URL ?? "http://127.0.0.1:8790", userId: process.env.SIXTEEN_USER_ID ?? "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir" && argv[i + 1]) out.dir = argv[++i];
    else if (a === "--base-url" && argv[i + 1]) out.baseUrl = argv[++i];
    else if (a === "--user-id" && argv[i + 1]) out.userId = argv[++i];
    else if (a === "--key-env" && argv[i + 1]) out.keyEnv = argv[++i];
    else if (a === "--mode" && argv[i + 1]) out.mode = argv[++i];
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--organize") out.organize = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unsupported_argument:${a}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.dir) {
  console.log("Usage: npm run wiki:ingest -- --dir <path> [--dry-run] [--user-id <id>] [--base-url <url>] [--key-env SIXTEEN_API_KEY] [--organize] [--mode review|auto]");
  process.exit(args.help ? 0 : 1);
}

const corpus = await collectCorpusChunks(args.dir);
if (args.dryRun) {
  console.log(JSON.stringify({
    mode: "dry_run",
    files: corpus.file_count,
    chunks: corpus.chunk_count,
    total_chars: corpus.total_chars,
    sample_refs: corpus.chunks.slice(0, 10).map(c => ({ ref: c.ref, request_id: c.request_id, chars: c.chars })),
  }, null, 2));
  process.exit(0);
}

const baseUrl = validateServiceBaseUrl(args.baseUrl);
const apiKey = process.env[args.keyEnv] ?? "";
if (!apiKey) { console.error(`Missing API key in environment variable ${args.keyEnv}.`); process.exit(1); }
if (!args.userId) { console.error("Missing --user-id (or SIXTEEN_USER_ID)."); process.exit(1); }

const client = new SixteenMemory({ baseUrl, apiKey });
const ingested = [];
for (const chunk of corpus.chunks) {
  const record = await client.add({
    user_id: args.userId,
    request_id: chunk.request_id,
    content: chunk.content,
    source: { type: "manual", ref: chunk.ref, text: chunk.source_text, observed_at: chunk.observed_at },
  });
  ingested.push({ ref: chunk.ref, memory_id: record.id, version: record.version, chars: chunk.chars });
}

const organizeRuns = [];
if (args.organize && ingested.length) {
  const batches = batchMemoryIds(ingested);
  for (let i = 0; i < batches.length; i++) {
    const reqHash = createHash("sha256").update(batches[i].join(",")).digest("hex").slice(0, 16);
    const job = await client.organize({
      user_id: args.userId,
      request_id: `wiki-corpus-${reqHash}`,
      memory_ids: batches[i],
      mode: args.mode === "auto" ? "auto" : "review",
    });
    organizeRuns.push({ batch: i + 1, memory_count: batches[i].length, job_id: job.id, state: job.state });
  }
}

console.log(JSON.stringify({
  status: "ingested",
  files: corpus.file_count,
  chunks: ingested.length,
  total_chars: corpus.total_chars,
  organize_runs: organizeRuns,
}, null, 2));
