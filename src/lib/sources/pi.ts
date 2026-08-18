import { promises as fs } from "node:fs";
import { createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { costFor } from "../pricing";
import type { UsageEvent } from "../types";
import { positiveNumber, record, timestampToIso, walkFiles } from "./shared";

const UNKNOWN_MODEL = "pi-unknown";

export function piSessionsDir(): string {
  const fromEnv = process.env.PI_HOME?.trim();
  const home = fromEnv || path.join(os.homedir(), ".pi");
  return path.join(home, "agent", "sessions");
}

export function decodePiProjectSlug(slug: string): string {
  const match = slug.match(/^-+([A-Za-z])--(.+?)-*$/);
  if (match) return `${match[1]}:/${match[2]}`;
  const inner = slug.replace(/^-+/, "").replace(/-+$/, "");
  return inner || "unknown";
}

function sessionIdFromFile(file: string): string {
  const stem = path.basename(file, ".jsonl");
  const uuid = stem.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return uuid?.[1] ?? stem;
}

/**
 * Read per-assistant usage from Pi agent JSONL sessions.
 * Each file lives at `~/.pi/agent/sessions/<project-slug>/<time>_<id>.jsonl`.
 * Assistant messages carry incremental `message.usage`.
 */
export async function readPiUsageFromRoots(roots: string[], sinceDate: string): Promise<UsageEvent[]> {
  const since = new Date(`${sinceDate}T00:00:00.000Z`).getTime();
  const files: Array<{ file: string; root: string }> = [];
  for (const root of roots) {
    for (const file of await walkFiles(root, (candidate) => candidate.endsWith(".jsonl"))) {
      files.push({ file, root });
    }
  }

  const events: UsageEvent[] = [];
  for (const { file, root } of files) {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat || stat.mtimeMs < since) continue;

    const rel = path.relative(root, file).split(path.sep);
    let project = decodePiProjectSlug(rel[0] ?? "unknown");
    let sessionId = sessionIdFromFile(file);

    const rl = readline.createInterface({
      input: createReadStream(file, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      if (!line || line.length < 20) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (row.type === "session") {
        if (typeof row.id === "string" && row.id.trim()) sessionId = row.id.trim();
        if (typeof row.cwd === "string" && row.cwd.trim()) project = row.cwd.trim();
        continue;
      }
      if (row.type !== "message") continue;
      const message = record(row.message);
      if (!message || message.role !== "assistant") continue;
      const usage = record(message.usage);
      if (!usage) continue;

      const timestamp = timestampToIso(row.timestamp) ?? timestampToIso(message.timestamp);
      if (!timestamp || new Date(timestamp).getTime() < since) continue;

      const model = typeof message.model === "string" && message.model.trim()
        ? message.model.trim()
        : UNKNOWN_MODEL;
      const input = positiveNumber(usage.input);
      const output = positiveNumber(usage.output);
      const cacheRead = positiveNumber(usage.cacheRead);
      const cacheWrite = positiveNumber(usage.cacheWrite);
      if (input + output + cacheRead + cacheWrite === 0) continue;

      const cost = record(usage.cost);
      const reported = cost ? Number(cost.total) : Number.NaN;
      const costUSD = Number.isFinite(reported) && reported >= 0
        ? reported
        : costFor(model, {
          input,
          output,
          cacheCreate: cacheWrite,
          cacheRead,
        });

      events.push({
        source: "pi",
        timestamp,
        model,
        inputTokens: input,
        outputTokens: output,
        cacheCreateTokens: cacheWrite,
        cacheReadTokens: cacheRead,
        project,
        sessionId,
        messageId: typeof row.id === "string" ? row.id : undefined,
        costUSD,
      });
    }
  }
  return events;
}

export function readPiUsage(sinceDate: string): Promise<UsageEvent[]> {
  return readPiUsageFromRoots([piSessionsDir()], sinceDate);
}
