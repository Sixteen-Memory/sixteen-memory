/**
 * Export a SixteenMemory Knowledge Wiki to a portable Markdown folder
 * (index.md, escalations.md, pages/<slug>.md) compatible with Obsidian & Claude Code.
 * Usage:
 *   npm run wiki:export -- --out ./wiki-out --user-id alice --base-url http://127.0.0.1:8790
 *   npm run wiki:export -- --out ./wiki-out --from-json ./snapshot.json
 */
import { readFile } from "node:fs/promises";
import { SixteenMemory } from "../sdk/client.mjs";
import { renderWikiMarkdown, validateServiceBaseUrl, writeWikiMarkdown } from "./wiki-corpus.mjs";

function parseArgs(argv) {
  const out = { keyEnv: "SIXTEEN_API_KEY", baseUrl: process.env.SIXTEEN_BASE_URL ?? "http://127.0.0.1:8790", userId: process.env.SIXTEEN_USER_ID ?? "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out" && argv[i + 1]) out.out = argv[++i];
    else if (a === "--from-json" && argv[i + 1]) out.fromJson = argv[++i];
    else if (a === "--base-url" && argv[i + 1]) out.baseUrl = argv[++i];
    else if (a === "--user-id" && argv[i + 1]) out.userId = argv[++i];
    else if (a === "--key-env" && argv[i + 1]) out.keyEnv = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unsupported_argument:${a}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.out) {
  console.log("Usage: npm run wiki:export -- --out <dir> [--from-json <snapshot.json>] [--user-id <id>] [--base-url <url>] [--key-env SIXTEEN_API_KEY]");
  process.exit(args.help ? 0 : 1);
}

let bundle;
if (args.fromJson) {
  bundle = JSON.parse(await readFile(args.fromJson, "utf8"));
} else {
  const baseUrl = validateServiceBaseUrl(args.baseUrl);
  const apiKey = process.env[args.keyEnv] ?? "";
  if (!apiKey) { console.error(`Missing API key in environment variable ${args.keyEnv}.`); process.exit(1); }
  if (!args.userId) { console.error("Missing --user-id (or SIXTEEN_USER_ID)."); process.exit(1); }
  const client = new SixteenMemory({ baseUrl, apiKey });
  const [index, wiki, escalations, graph] = await Promise.all([
    client.wikiIndex(args.userId),
    client.wiki(args.userId),
    client.knowledgeEscalations(args.userId),
    client.graph(args.userId),
  ]);
  bundle = { index, wiki, escalations, graph };
}

const files = renderWikiMarkdown(bundle);
const receipt = await writeWikiMarkdown(args.out, files);
console.log(JSON.stringify({ status: "exported", ...receipt }, null, 2));
