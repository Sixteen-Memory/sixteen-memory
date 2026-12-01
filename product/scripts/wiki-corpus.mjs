/**
 * Pure local helpers for provenance-stamped document corpus ingestion
 * and portable Markdown Knowledge Wiki export (index.md, escalations.md, pages/*.md).
 * Zero external runtime dependencies.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve, sep } from "node:path";

export const ALLOWED_EXTENSIONS = new Set([".md", ".txt", ".csv", ".tsv", ".json", ".yaml", ".yml", ".rst"]);
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "dist-worker", "dist-pages", ".wrangler", ".local", ".agent", "__pycache__"]);
const SECRET_BASENAME_RE = /^(?:\.env(?:\..+)?|\.dev\.vars(?:\..+)?|.*\.(?:key|pem|p12|pfx))$/i;

export function validateServiceBaseUrl(raw) {
  let url;
  try { url = new URL(String(raw || "").trim()); } catch { throw new Error("invalid_base_url"); }
  if (url.username || url.password || url.search || url.hash) throw new Error("unsafe_base_url");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("https_required");
  return url.origin;
}

export function splitDocumentChunks(rawText, maxChars = 6400) {
  const normalized = String(rawText).replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];
  const chunks = [];
  const paragraphs = normalized.split(/\n{2,}/);
  let current = "";
  const flush = () => { if (current.trim()) { chunks.push(current.trim()); current = ""; } };
  for (const para of paragraphs) {
    if (para.length > maxChars) {
      flush();
      for (let i = 0; i < para.length; i += maxChars) {
        const slice = para.slice(i, i + maxChars).trim();
        if (slice) chunks.push(slice);
      }
      continue;
    }
    const next = current ? `${current}\n\n${para}` : para;
    if (next.length > maxChars) { flush(); current = para; }
    else current = next;
  }
  flush();
  return chunks;
}

export async function collectCorpusChunks(targetPath, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? 256 * 1024;
  const maxChunkChars = Math.min(options.maxChunkChars ?? 6400, 7200);
  const rootPath = resolve(targetPath);
  const rootInfo = await lstat(rootPath);
  if (rootInfo.isSymbolicLink()) throw new Error("symlink_root_refused");

  const files = [];
  async function walk(entryPath) {
    const info = await lstat(entryPath);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      for (const child of await readdir(entryPath, { withFileTypes: true })) {
        if (SKIP_DIRS.has(child.name) || child.name.startsWith(".")) continue;
        await walk(resolve(entryPath, child.name));
      }
      return;
    }
    if (!info.isFile()) return;
    const name = basename(entryPath);
    if (SECRET_BASENAME_RE.test(name)) return;
    if (!ALLOWED_EXTENSIONS.has(extname(name).toLowerCase())) return;
    if (info.size === 0 || info.size > maxFileBytes) return;
    files.push(entryPath);
  }
  await walk(rootPath);
  files.sort();

  const chunks = [];
  for (const filePath of files) {
    const info = await stat(filePath);
    const rel = rootInfo.isFile() ? basename(filePath) : relative(rootPath, filePath).split(sep).join("/");
    const text = await readFile(filePath, "utf8");
    const parts = splitDocumentChunks(text, maxChunkChars);
    const observedAt = info.mtime.toISOString();
    for (let i = 0; i < parts.length; i++) {
      const ref = `doc:${rel}#chunk-${i + 1}`;
      const sha256 = createHash("sha256").update(`${ref}\n${parts[i]}`).digest("hex");
      const content = `[${rel} #${i + 1}/${parts.length}]\n${parts[i]}`.slice(0, 7900);
      chunks.push({
        file: rel,
        chunk_index: i + 1,
        chunk_count: parts.length,
        ref,
        sha256,
        request_id: `doc-${sha256.slice(0, 20)}`,
        observed_at: observedAt,
        content,
        source_text: parts[i],
        chars: parts[i].length,
      });
    }
  }
  return { root: rootPath, file_count: files.length, chunk_count: chunks.length, total_chars: chunks.reduce((n, c) => n + c.chars, 0), chunks };
}

export function batchMemoryIds(items, maxItems = 24, maxChars = 34000) {
  const batches = [];
  let ids = [], chars = 0;
  for (const item of items) {
    const cost = (item.chars ?? 0) + 250;
    if (ids.length && (ids.length >= maxItems || chars + cost > maxChars)) {
      batches.push(ids);
      ids = []; chars = 0;
    }
    ids.push(item.memory_id);
    chars += cost;
  }
  if (ids.length) batches.push(ids);
  return batches;
}

function safeSlug(slug) {
  if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) throw new Error(`invalid_slug:${slug}`);
  return slug;
}

function escapeCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function quoteLines(text) {
  return String(text ?? "").split(/\r?\n/).map(line => `> ${line}`).join("\n");
}

export function renderWikiMarkdown({ index, wiki, escalations, graph }) {
  const files = new Map();
  const pages = wiki?.data ?? [];
  const stale = wiki?.stale ?? index?.stale ?? [];
  const edges = graph?.edges ?? [];
  const indexEntries = index?.pages ?? [];
  const whereToStart = index?.where_to_start ?? [];

  // 1. index.md — Hierarchical "Where to start" navigation map
  const idxLines = [
    "# Knowledge Wiki Index",
    "",
    "> Generated from SixteenMemory source-linked SQLite state. Read this index first, then inspect individual pages under `pages/`.",
    "",
    "## Where to start",
    "",
  ];
  if (whereToStart.length) {
    for (const slug of whereToStart) {
      const entry = indexEntries.find(e => e.slug === slug);
      idxLines.push(`- [[pages/${slug}|${entry?.title ?? slug}]] — ${entry?.summary ?? "Active page"}`);
    }
  } else {
    idxLines.push("- No active Wiki pages yet.");
  }
  idxLines.push("", "## Active pages", "");
  if (indexEntries.length) {
    idxLines.push("| Page | Summary | Current | Conflicts | Superseded | Sources |");
    idxLines.push("| :--- | :--- | :---: | :---: | :---: | :---: |");
    for (const entry of indexEntries) {
      idxLines.push(`| [[pages/${entry.slug}\\|${escapeCell(entry.title)}]] | ${escapeCell(entry.summary)} | ${entry.claim_counts.reported} | ${entry.claim_counts.conflicted} | ${entry.claim_counts.superseded} | ${entry.source_count} |`);
    }
  } else {
    idxLines.push("_None._");
  }
  idxLines.push("", "## Escalations & stale pages", "");
  idxLines.push(`- Unresolved conflicts: **${escalations?.totals?.conflict_groups ?? 0}** groups, **${escalations?.totals?.conflict_edges ?? 0}** cross-page conflict edges — see [escalations.md](escalations.md).`);
  idxLines.push(`- Stale pages awaiting rebuild: **${stale.length}**${stale.length ? ` (${stale.map(s => `\`${s.slug}\``).join(", ")})` : ""}.`);
  files.set("index.md", idxLines.join("\n") + "\n");

  // 2. escalations.md — Global conflicts & stale review queue
  const escLines = [
    "# Escalations & Unresolved Conflicts",
    "",
    "> Conflicting reports backed by distinct sources remain visible here until explicitly resolved.",
    "",
    "## Conflict groups",
    "",
  ];
  const conflictGroups = escalations?.conflicts ?? [];
  if (conflictGroups.length) {
    for (const group of conflictGroups) {
      escLines.push(`### ${group.page_title} (\`${group.page_slug}\`) — group \`${group.conflict_group}\``, "");
      for (const claim of group.claims) {
        escLines.push(`- **Report:** ${claim.text}`);
        for (const c of claim.citations) {
          escLines.push("", quoteLines(c.quote), `  — \`${c.source_key}\``);
        }
      }
      escLines.push("");
    }
  } else {
    escLines.push("_No unresolved in-page conflict groups._", "");
  }
  escLines.push("## Cross-page conflict edges", "");
  const conflictEdges = escalations?.conflict_edges ?? [];
  if (conflictEdges.length) {
    for (const edge of conflictEdges) {
      escLines.push(`- [[pages/${edge.from}]] conflicts with [[pages/${edge.to}]]`);
      for (const c of edge.citations) escLines.push("", quoteLines(c.quote), `  — \`${c.source_key}\``);
    }
    escLines.push("");
  } else {
    escLines.push("_No cross-page conflict edges._", "");
  }
  escLines.push("## Stale pages awaiting rebuild", "");
  if (stale.length) {
    for (const page of stale) {
      escLines.push(`- \`${page.slug}\` (${page.title}) — stale since \`${page.stale_at}\` (${page.reason}; ${page.sources?.length ?? 0} tracked sources)`);
    }
  } else {
    escLines.push("_All pages are fresh._");
  }
  files.set("escalations.md", escLines.join("\n") + "\n");

  // 3. pages/<slug>.md — Individual source-linked Wiki pages
  for (const page of pages) {
    const slug = safeSlug(page.slug);
    const current = page.claims.filter(c => (c.status ?? "reported") === "reported");
    const conflicted = page.claims.filter(c => c.status === "conflicted");
    const superseded = page.claims.filter(c => c.status === "superseded");
    const related = edges.filter(e => e.from === slug || e.to === slug);

    const lines = [
      `# ${page.title}`,
      "",
      `- **Slug:** \`${slug}\``,
      `- **State:** \`${page.state}\``,
      `- **Cited sources:** ${page.sources.length}`,
      `- **Back to index:** [[../index|Knowledge Wiki Index]]`,
      "",
      "## Current Claims",
      "",
    ];
    if (current.length) {
      for (const claim of current) {
        const meta = claim.effective_at ? ` _(effective ${claim.effective_at})_` : "";
        lines.push(`- ${claim.text}${meta}`);
        for (const c of claim.citations) lines.push("", quoteLines(c.quote), `  — \`${c.source_key}\``);
        lines.push("");
      }
    } else {
      lines.push("_No current reported claims._", "");
    }
    if (conflicted.length) {
      lines.push("## Unresolved Conflicts", "");
      for (const claim of conflicted) {
        lines.push(`- **[CONFLICT · \`${claim.conflict_group}\`]** ${claim.text}`);
        for (const c of claim.citations) lines.push("", quoteLines(c.quote), `  — \`${c.source_key}\``);
        lines.push("");
      }
    }
    if (superseded.length) {
      lines.push("## Superseded History", "");
      for (const claim of superseded) {
        const detail = [
          claim.effective_at ? `effective ${claim.effective_at}` : "",
          claim.superseded_at ? `superseded ${claim.superseded_at}` : "",
          claim.superseded_by ? `replaced by: ${claim.superseded_by}` : "",
        ].filter(Boolean).join("; ");
        lines.push(`- ~~${claim.text}~~ _(${detail})_`);
        for (const c of claim.citations) lines.push("", quoteLines(c.quote), `  — \`${c.source_key}\``);
        lines.push("");
      }
    }
    if (related.length) {
      lines.push("## Related Pages", "");
      for (const edge of related) {
        const target = edge.from === slug ? edge.to : edge.from;
        lines.push(`- \`${edge.relation}\` → [[${target}]]`);
      }
      lines.push("");
    }
    files.set(`pages/${slug}.md`, lines.join("\n"));
  }
  return files;
}

export async function writeWikiMarkdown(outDir, files) {
  const root = resolve(outDir);
  await mkdir(root, { recursive: true });
  const written = [];
  for (const [relPath, content] of files.entries()) {
    const dest = resolve(root, relPath);
    if (!dest.startsWith(root + sep)) throw new Error(`path_escape:${relPath}`);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, "utf8");
    written.push(relPath);
  }
  return { out_dir: root, files: written.sort() };
}
