import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodePiProjectSlug, readPiUsageFromRoots } from "./pi";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe("Pi project slugs", () => {
  it("decodes drive-and-path session folders", () => {
    expect(decodePiProjectSlug("--D--projects-ai-usage--")).toBe("D:/projects-ai-usage");
    expect(decodePiProjectSlug("--D--ai_work--")).toBe("D:/ai_work");
  });
});

describe("Pi usage", () => {
  it("reads assistant message usage from session jsonl", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ai-usage-pi-"));
    roots.push(root);
    const sessionDir = path.join(root, "--D--projects-ai-usage--");
    await mkdir(sessionDir, { recursive: true });
    const file = path.join(sessionDir, "2026-08-18T08-35-35-280Z_01a01402-fcf0-7970-a300-7bfed92368d0.jsonl");
    await writeFile(file, [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "01a01402-fcf0-7970-a300-7bfed92368d0",
        timestamp: "2026-08-18T08:35:35.280Z",
        cwd: "D:\\projects\\ai-usage",
      }),
      JSON.stringify({
        type: "message",
        id: "45c78e1b",
        timestamp: "2026-08-18T08:37:55.077Z",
        message: {
          role: "assistant",
          model: "gpt-5.6-sol",
          usage: {
            input: 2738,
            output: 279,
            cacheRead: 2560,
            cacheWrite: 12,
            totalTokens: 5590,
            cost: { total: 0.02206 },
          },
        },
      }),
      JSON.stringify({
        type: "message",
        id: "tool-1",
        timestamp: "2026-08-18T08:38:00.000Z",
        message: { role: "toolResult" },
      }),
    ].join("\n") + "\n");

    const [event] = await readPiUsageFromRoots([root], "2026-08-18");
    expect(event).toMatchObject({
      source: "pi",
      sessionId: "01a01402-fcf0-7970-a300-7bfed92368d0",
      project: "D:\\projects\\ai-usage",
      model: "gpt-5.6-sol",
      inputTokens: 2738,
      outputTokens: 279,
      cacheReadTokens: 2560,
      cacheCreateTokens: 12,
      messageId: "45c78e1b",
    });
    expect(event.costUSD).toBeCloseTo(0.02206, 8);
  });

  it("skips assistant rows without usage", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ai-usage-pi-empty-"));
    roots.push(root);
    const sessionDir = path.join(root, "--D--ai_work--");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "empty.jsonl"),
      JSON.stringify({
        type: "message",
        timestamp: "2026-08-18T09:00:00.000Z",
        message: { role: "assistant", model: "gpt-5.6-sol" },
      }) + "\n"
    );
    expect(await readPiUsageFromRoots([root], "2026-08-18")).toEqual([]);
  });
});
