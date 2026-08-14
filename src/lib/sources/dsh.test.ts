import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { readDshUsageFromRoots } from "./dsh";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

const zstdCompressSync = (zlib as unknown as {
  zstdCompressSync?: (value: Buffer | string) => Buffer;
}).zstdCompressSync;

function sessionHeader(id = "session-demo", cwd = "D:\\projects\\demo") {
  return {
    type: "session",
    version: 0,
    id,
    createdAt: Date.parse("2026-08-13T13:19:03.145Z"),
    cwd,
    delegationDepth: 0,
  };
}

function usageMessage(options: {
  seq: number;
  time: string;
  turn: number;
  step: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  model?: string;
}) {
  return {
    type: "assistant/message",
    seq: options.seq,
    time: Date.parse(options.time),
    data: {
      turn: options.turn,
      step: options.step,
      message: {
        source: { kind: "model", provider: "deepseek-official", model: options.model ?? "deepseek-v4-pro" },
      },
      usage: {
        inputTokens: options.input,
        outputTokens: options.output,
        cacheReadTokens: options.cacheRead ?? 0,
        cacheWriteTokens: options.cacheWrite ?? 0,
      },
    },
  };
}

async function writeSession(root: string, rows: unknown[], compressed = false): Promise<void> {
  const directory = path.join(root, "--D-projects-demo--", "session-demo");
  await mkdir(directory, { recursive: true });
  const body = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const file = path.join(directory, compressed ? "session.jsonl.zstd" : "session.jsonl");
  if (compressed) {
    if (!zstdCompressSync) throw new Error("zstdCompressSync is required for compressed session fixtures");
    await writeFile(file, zstdCompressSync(body));
    return;
  }
  await writeFile(file, body);
}

describe("DeepSeek Harness usage", () => {
  it("reads finalized assistant/message usage and prefers it over a usage chunk", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ai-usage-dsh-"));
    roots.push(root);
    await writeSession(root, [
      sessionHeader(),
      {
        type: "request/header",
        seq: 1,
        time: Date.parse("2026-08-13T13:21:10.000Z"),
        data: { header: { config: { provider: "deepseek-official", model: "deepseek-v4-pro" } } },
      },
      {
        type: "assistant/chunk",
        seq: 2,
        time: Date.parse("2026-08-13T13:21:14.000Z"),
        data: {
          turn: 1,
          step: 1,
          chunk: { type: "usage", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 } },
        },
      },
      usageMessage({
        seq: 3,
        time: "2026-08-13T13:21:14.696Z",
        turn: 1,
        step: 1,
        input: 90,
        output: 25,
        cacheRead: 40,
        cacheWrite: 10,
      }),
    ]);

    const [event] = await readDshUsageFromRoots([root], "2026-08-13");
    expect(event).toMatchObject({
      source: "dsh",
      sessionId: "session-demo",
      project: "D:\\projects\\demo",
      model: "deepseek-v4-pro",
      inputTokens: 90,
      outputTokens: 25,
      cacheCreateTokens: 10,
      cacheReadTokens: 40,
    });
    expect(event.costUSD).toBeGreaterThan(0);
  });

  it("keeps a usage chunk when the step never finalized a message", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ai-usage-dsh-"));
    roots.push(root);
    await writeSession(root, [
      sessionHeader(),
      {
        type: "assistant/chunk",
        seq: 8,
        time: Date.parse("2026-08-13T15:00:00.000Z"),
        data: {
          turn: 2,
          step: 3,
          chunk: {
            type: "usage",
            usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 80, cacheWriteTokens: 0 },
          },
        },
      },
    ]);

    const [event] = await readDshUsageFromRoots([root], "2026-08-13");
    expect(event).toMatchObject({
      source: "dsh",
      messageId: "session-demo:2:3",
      inputTokens: 12,
      outputTokens: 4,
      cacheReadTokens: 80,
    });
  });

  it("reads concatenated zstd session frames", async () => {
    if (!zstdCompressSync) return;
    const root = await mkdtemp(path.join(os.tmpdir(), "ai-usage-dsh-zstd-"));
    roots.push(root);
    await writeSession(root, [
      sessionHeader("session-zstd", "D:\\projects\\gws-ca"),
      usageMessage({
        seq: 10,
        time: "2026-08-13T16:00:00.000Z",
        turn: 3,
        step: 1,
        input: 136,
        output: 177,
        cacheRead: 759040,
        model: "deepseek-v4-flash",
      }),
    ], true);

    const [event] = await readDshUsageFromRoots([root], "2026-08-12");
    expect(event).toMatchObject({
      source: "dsh",
      project: "D:\\projects\\gws-ca",
      model: "deepseek-v4-flash",
      inputTokens: 136,
      outputTokens: 177,
      cacheReadTokens: 759040,
    });
  });
});
