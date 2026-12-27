import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { KEY_NAME, type PiRunError, type PiRunSuccess } from "../src/routing.js";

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
  clientName = "e2e-test-client",
): Promise<T> {
  const client = new Client({ name: clientName, version: "0.1.0" });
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

export type Args = Record<string, unknown>;
// A test reads an optional field only where it expects one, so none of them counts as missing.
type Shown<T> = { [K in keyof T]-?: NonNullable<T[K]> };
export type Success = Shown<PiRunSuccess>;
export type Failed = Shown<PiRunError>;

// A thrown error of the server is plain text, so the failure shows it.
export async function call(client: Client, args: Args, signal?: AbortSignal): Promise<{ isError: boolean; result: Success | Failed }> {
  const res = await client.callTool({ name: "pi_run", arguments: args }, undefined, { signal });
  const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
  assert.ok(text.startsWith("{"), `pi_run did not return a result: ${text}`);
  return { isError: res.isError === true, result: JSON.parse(text) as Success | Failed };
}

export async function ok(client: Client, args: Args): Promise<Success> {
  const { isError, result } = await call(client, args);
  assert.ok(!isError, JSON.stringify(result));
  return result as Success;
}

export async function fails(client: Client, args: Args, code: string, signal?: AbortSignal): Promise<Failed> {
  const { isError, result } = await call(client, args, signal);
  assert.ok(isError, `expected ${code}: ${JSON.stringify(result)}`);
  const error = result as Failed;
  assert.equal(error.error_code, code, JSON.stringify(result));
  for (const field of ["message", "hint"] as const) assert.ok(error[field], `no ${field}`);
  return error;
}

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
