// In its own file, because the test counts every child process object of its process.
import { it } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { queryObjects } from "node:v8";
import { fakePiCmd, until, withTmpDir } from "./mcp-helper.js";
import { PiRunner } from "../src/runner.js";

it("keeps the record of a session but no process that has ended", { timeout: 30_000 }, () =>
  withTmpDir("pi-memory-", async (dir) => {
    const env = { PI_CMD: JSON.stringify(fakePiCmd()), IDLE_PROCESSES: "1", IDLE_MS: "300" };
    for (const [name, value] of Object.entries(env)) process.env[`PI_SUBAGENT_${name}`] = value;
    process.env.FAKE_PI_SESSIONS = dir;
    const runner = new PiRunner();
    const run = async (prompt: string, args = {}) => {
      const result = await runner.run({ prompt, ...args }, { signal: new AbortController().signal });
      return result.ok ? result.data : result.error;
    };
    // The pool stops the process of the first session for space, and that of the second after the idle time.
    const sessions = [await run("one", { cwd: dir }), await run("two", { cwd: dir })];
    const crash = await run("[[fake:exit]]", { session_id: sessions[0]!.session_id! });
    assert.match("message" in crash ? crash.message : "", /fake crash/);
    // queryObjects collects the garbage before it counts.
    await until("the release of every process", () => queryObjects(ChildProcess, { format: "count" }) === 0);
    for (const { session_id } of sessions) {
      const other = await run("hi", { session_id: session_id!, cwd: "/" });
      assert.match("message" in other ? other.message : "", /is not the directory of the session/);
    }
  }));
