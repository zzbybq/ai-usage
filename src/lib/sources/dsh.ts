import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { costFor } from "../pricing";
import type { UsageEvent } from "../types";
import { positiveNumber, record, timestampToIso, walkFiles } from "./shared";

const UNKNOWN_MODEL = "dsh-unknown";
const ZSTD_MAGIC = 0xFD2FB528;
const SESSION_BASENAMES = new Set(["session.jsonl", "session.jsonl.zstd"]);

type SessionParseState = {
  sessionId: string;
  project?: string;
  model: string;
  steps: Map<string, UsageEvent>;
};

type CachedSessionFile = {
  size: number;
  mtimeMs: number;
  events: UsageEvent[];
};

const fileCache = new Map<string, CachedSessionFile>();

function dshHome(): string {
  const fromEnv = process.env.DSH_HOME;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return path.join(os.homedir(), ".dsh");
}

function dshSessionsDir(): string {
  return path.join(dshHome(), "sessions");
}

function decodeProjectKey(slug: string): string | undefined {
  if (!slug || slug === "_no-cwd") return undefined;
  const inner = slug.replace(/^--+/, "").replace(/--+$/, "");
  if (!inner) return undefined;
  return inner.replace(/-/g, "/").replace(/^([A-Za-z])\//, "$1:/");
}

function isPackedChunkLine(line: string): boolean {
  return (
    line.startsWith('{"type":"text-chunks"')
    || line.startsWith('{"type":"reasoning-chunks"')
    || line.startsWith('{"type":"tool-call-chunks"')
  );
}

function looksRelevant(line: string): boolean {
  return (
    line.includes('"type":"session"')
    || line.includes('"request/header"')
    || line.includes('"request/context"')
    || line.includes('"assistant/message"')
    || (line.includes('"assistant/chunk"') && line.includes('"type":"usage"'))
  );
}

function decompressZstdFrame(frame: Buffer): Buffer | null {
  const decompress = (zlib as unknown as {
    zstdDecompressSync?: (value: Buffer) => Buffer;
  }).zstdDecompressSync;
  if (!decompress) return null;
  try {
    return decompress(frame);
  } catch {
    return null;
  }
}

function scanZstdFrames(buffer: Buffer): Array<{ start: number; end: number }> {
  const frames: Array<{ start: number; end: number }> = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) break;
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    if (offset >= buffer.length) break;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeader = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeader) break;
    offset += remainingHeader;
    let complete = false;
    while (buffer.length - offset >= 3) {
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const payloadBytes = blockType === 0x01 ? 1 : blockHeader >>> 3;
      if (buffer.length - offset < payloadBytes) {
        complete = false;
        break;
      }
      offset += payloadBytes;
      if (lastBlock) {
        complete = true;
        break;
      }
    }
    if (!complete) break;
    if (checksum) {
      if (buffer.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

function applyRow(state: SessionParseState, row: Record<string, unknown>, fallbackTimestamp: number): void {
  if (row.type === "session") {
    if (typeof row.id === "string" && row.id) state.sessionId = row.id;
    if (typeof row.cwd === "string" && row.cwd) state.project = row.cwd;
    return;
  }

  const data = record(row.data);
  if (row.type === "request/header") {
    const model = record(record(data?.header)?.config)?.model;
    if (typeof model === "string" && model) state.model = model;
    return;
  }
  if (row.type === "request/context") {
    if (typeof data?.model === "string" && data.model) state.model = data.model;
    return;
  }

  if (!data) return;
  let usage: Record<string, unknown> | null = null;
  let model = state.model;
  if (row.type === "assistant/message") {
    usage = record(data.usage);
    const sourceModel = record(record(data.message)?.source)?.model;
    if (typeof sourceModel === "string" && sourceModel) model = sourceModel;
  } else if (row.type === "assistant/chunk") {
    const chunk = record(data.chunk);
    if (chunk?.type === "usage") usage = record(chunk.usage);
  }
  if (!usage) return;

  const input = positiveNumber(usage.inputTokens);
  const output = positiveNumber(usage.outputTokens);
  const cacheRead = positiveNumber(usage.cacheReadTokens);
  const cacheWrite = positiveNumber(usage.cacheWriteTokens);
  if (input + output + cacheRead + cacheWrite === 0) return;
  const timestamp = timestampToIso(row.time, fallbackTimestamp);
  if (!timestamp) return;

  const turn = Number(data.turn);
  const step = Number(data.step);
  const key = `${state.sessionId}:${Number.isFinite(turn) ? turn : 0}:${Number.isFinite(step) ? step : 0}`;
  const resolvedModel = model || UNKNOWN_MODEL;
  state.steps.set(key, {
    source: "dsh",
    timestamp,
    model: resolvedModel,
    inputTokens: input,
    outputTokens: output,
    cacheCreateTokens: cacheWrite,
    cacheReadTokens: cacheRead,
    project: state.project,
    sessionId: state.sessionId,
    messageId: key,
    costUSD: costFor(resolvedModel, {
      input,
      output,
      cacheCreate: cacheWrite,
      cacheRead,
    }),
  });
}

function consumePlaintext(text: string, state: SessionParseState, fallbackTimestamp: number): void {
  for (const line of text.split(/\r?\n/)) {
    if (!line || isPackedChunkLine(line) || !looksRelevant(line)) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    applyRow(state, row, fallbackTimestamp);
  }
}

function consumeZstd(buffer: Buffer, state: SessionParseState, fallbackTimestamp: number): void {
  for (const frame of scanZstdFrames(buffer)) {
    const plaintext = decompressZstdFrame(buffer.subarray(frame.start, frame.end));
    if (!plaintext) continue;
    consumePlaintext(plaintext.toString("utf8"), state, fallbackTimestamp);
  }
}

async function readSessionFile(file: string, root: string, since: number): Promise<UsageEvent[]> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat || stat.mtimeMs < since) return [];

  const cached = fileCache.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.events.filter((event) => new Date(event.timestamp).getTime() >= since);
  }

  const rel = path.relative(root, file).split(path.sep);
  const state: SessionParseState = {
    sessionId: rel[1] ?? path.basename(path.dirname(file)),
    project: decodeProjectKey(rel[0] ?? ""),
    model: UNKNOWN_MODEL,
    steps: new Map(),
  };

  if (file.endsWith(".zstd")) {
    consumeZstd(await fs.readFile(file), state, stat.mtimeMs);
  } else {
    consumePlaintext(await fs.readFile(file, "utf8"), state, stat.mtimeMs);
  }

  const events = [...state.steps.values()];
  fileCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, events });
  return events.filter((event) => new Date(event.timestamp).getTime() >= since);
}

/**
 * Read per-step usage from DeepSeek Harness session logs.
 * Each session lives at `~/.dsh/sessions/<project>/<session-id>/session.jsonl[.zstd]`.
 * Provider-reported `assistant/message` usage wins over an earlier usage chunk
 * for the same turn/step so a failed stream is not double-counted.
 */
export async function readDshUsageFromRoots(roots: string[], sinceDate: string): Promise<UsageEvent[]> {
  const since = new Date(`${sinceDate}T00:00:00.000Z`).getTime();
  const files: Array<{ file: string; root: string }> = [];
  for (const root of roots) {
    for (const file of await walkFiles(root, (candidate) => SESSION_BASENAMES.has(path.basename(candidate)))) {
      files.push({ file, root });
    }
  }

  const events: UsageEvent[] = [];
  for (const { file, root } of files) {
    events.push(...await readSessionFile(file, root, since));
  }
  return events;
}

export function readDshUsage(sinceDate: string): Promise<UsageEvent[]> {
  return readDshUsageFromRoots([dshSessionsDir()], sinceDate);
}
