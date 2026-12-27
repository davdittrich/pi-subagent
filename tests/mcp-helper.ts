import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { KEY_NAME } from "../src/routing.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverCjsPath = path.join(repoRoot, "dist", "server.cjs");
export const fakePiPath = path.join(repoRoot, "tests", "fake-pi.mjs");

// The fake replaces the `pi` executable only: the server adds the shipped flags itself.
export const fakePiCmd = (): string[] => [process.execPath, fakePiPath];

// The developer's environment is copied without its settings and credentials, so no test depends on the machine.
// The server starts the fake pi, unless a test sets its own PI_SUBAGENT_PI_CMD, as the tests of the installed pi do.
export async function withMcpClient<T>(
  extraEnv: Record<string, string>,
  fn: (client: Client, transport: StdioClientTransport) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "e2e-test-client", version: "0.1.0" });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("PI_SUBAGENT_") || KEY_NAME.test(k)) continue;
    env[k] = v;
  }
  env.PI_SUBAGENT_PI_CMD = JSON.stringify(fakePiCmd());
  Object.assign(env, extraEnv);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverCjsPath],
    env,
    stderr: "pipe",
  });
  await client.connect(transport);
  try {
    return await fn(client, transport);
  } finally {
    await client.close();
  }
}

export function parseToolJson(
  res: Awaited<ReturnType<Client["callTool"]>>,
): Record<string, unknown> {
  const content = res.content as Array<{ type: string; text: string }>;
  assert.ok(Array.isArray(content) && content.length > 0);
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function alive(pid: number): boolean {
  try {
    // A zombie has ended: only its parent has not collected it yet.
    return !/^\d+ \(.*\) Z/s.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

export async function until(what: string, check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < end, `${what} did not happen within ${ms} ms`);
    await sleep(10);
  }
}

// A fresh temp directory for fn, removed when fn settles.
export async function withTmpDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
