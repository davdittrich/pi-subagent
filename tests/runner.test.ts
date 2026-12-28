// pi_run through the built server against tests/fake-pi.mjs. Cases that the installed pi can show are in pi.real.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { alive, fails, fakePiCmd, ok, until, withMcpClient, withTmpDir, type Args, type Failed, type Success } from "./mcp-helper.js";
import { PiRunner } from "../src/runner.js";

type LogLine = { event: string; session_id: string | null; pid: number | null; error_code: string | null };

interface World {
  dir: string;
  client: Client;
  serverPid: number;
  stderr: () => string;
  ok: (args: Args) => Promise<Success>;
  fails: (args: Args, code: string, signal?: AbortSignal) => Promise<Failed>;
  /** One entry per pi process that the server started. */
  starts: () => FakeStart[];
  /** The types of the commands that one pi process got. */
  commands: (pid: number) => string[];
  /** The prompts that all pi processes got. */
  prompts: () => string[];
  log: () => LogLine[];
}

type FakeStart = { pid: number; args: string[] };
type FakeCommand = { pid: number; command: { type: string; message: string } };
// The writer can be in the middle of the last line.
const records = <T>(file: string): T[] =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as T) : [];

async function serve(dir: string, env: Record<string, string>, fn: (w: World) => Promise<void>, clientName?: string): Promise<void> {
  const fakeLog = path.join(dir, "fake.log");
  const logFile = path.join(dir, "server.log");
  const fakeEnv = { FAKE_PI_LOG: fakeLog, FAKE_PI_SESSIONS: dir, PI_SUBAGENT_LOG_FILE: logFile };
  const fakeRecords = () => records<FakeStart | FakeCommand>(fakeLog);
  const starts = () => fakeRecords().filter((r) => "args" in r);
  const sent = () => fakeRecords().filter((r) => "command" in r);
  try {
    await withMcpClient({ ...fakeEnv, ...env }, async (client, transport) => {
      let stderr = "";
      transport.stderr!.on("data", (chunk) => (stderr += chunk));
      await fn({
        dir,
        client,
        serverPid: transport.pid!,
        stderr: () => stderr,
        ok: (args) => ok(client, { prompt: "hi", ...args }),
        fails: (args, code, signal) => fails(client, { prompt: "hi", ...args }, code, signal),
        starts,
        commands: (pid) => sent().filter((r) => r.pid === pid).map((r) => r.command.type),
        prompts: () => sent().filter((r) => r.command.type === "prompt").map((r) => r.command.message),
        log: () => records<LogLine>(logFile),
      });
    }, clientName);
  } finally {
    // A failed test must leave no process behind.
    for (const { pid } of starts()) if (alive(pid)) process.kill(pid, "SIGKILL");
  }
}

const withServer = (env: Record<string, string>, fn: (w: World) => Promise<void>, clientName?: string): Promise<void> =>
  withTmpDir("pi-run-", (dir) => serve(dir, env, fn, clientName));

async function progress(client: Client, prompt: string): Promise<string[]> {
  const messages: string[] = [];
  // Not `onprogress`: the SDK client drops a progress message that it reads together with the result.
  client.setNotificationHandler(ProgressNotificationSchema, ({ params }) => {
    if (params.progressToken === prompt) messages.push(params.message!);
  });
  await client.callTool({ name: "pi_run", arguments: { prompt }, _meta: { progressToken: prompt } });
  return messages;
}

const flag = (args: string[], name: string): string | undefined => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const READ_ONLY = "mcp__*__pi_run,bash,powershell,edit,write";
const NO_SHELL = "mcp__*__pi_run,bash,powershell";
const READ_WRITE = "mcp__*__pi_run";
const excluded = (w: World): Array<string | undefined> => w.starts().map((s) => flag(s.args, "--exclude-tools"));
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;
const TEST = { timeout: 30_000 };
const SCHEMA = { type: "object", properties: { cancelled: { type: "boolean" } }, required: ["cancelled"] };

describe("contract", { concurrency: 4 }, () => {
  it("lists one tool in less than 3300 bytes", TEST, () =>
    withServer({}, async ({ client }) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name), ["pi_run"]);
      const bytes = Buffer.byteLength(JSON.stringify(tools[0]));
      assert.ok(bytes < 3300, `${bytes} bytes`);
    }));

  it("sends progress messages for text and tools", TEST, () =>
    withServer({}, async ({ client }) => {
      const tools = await progress(client, "[[fake:tool_fail]]");
      assert.deepEqual(tools.slice(0, 4), ["bash (running)", "bash (failed)", "bash (running)", "bash (failed)"]);
      assert.deepEqual(await progress(client, "text"), ["Receiving response (10 bytes)"]);
    }));

  it("reports a failed tool once with its count, and tool_calls only with verbose", TEST, () =>
    withServer({}, async ({ ok }) => {
      const quiet = await ok({ prompt: "[[fake:tool_fail]]" });
      assert.deepEqual(quiet.tool_errors, [{ tool: "bash", error: "fake tool error", count: 2 }]);
      assert.equal(quiet.tool_calls_count, 2);
      assert.equal(quiet.tool_calls, undefined);
      const loud = await ok({ prompt: "[[fake:tool_fail]]", verbose: true });
      assert.deepEqual(loud.tool_calls[0], { kind: "bash", title: '{"command":"false"}', status: "failed" });
    }));

  it("keeps the first 1000 tool calls and says so", TEST, () =>
    withServer({}, async ({ ok }) => {
      const result = await ok({ prompt: "[[fake:many_tools]]", verbose: true });
      assert.equal(result.tool_calls_count, 1001);
      assert.equal(result.tool_calls.length, 1000);
      assert.equal(result.tool_errors, undefined);
      assert.match(result.warnings[0]!, /only the first 1000 tool calls/);
      assert.match(result.warnings[1]!, /^Several tools ended the run/);
    }));

  it("adds the hints in the first turn only, and the contracts in each turn that asks", TEST, () =>
    withServer({}, async ({ ok, fails, prompts }) => {
      const { session_id } = await ok({ prompt: "one" });
      await ok({ prompt: "two", session_id });
      await ok({ prompt: "three", session_id, digest: true });
      await fails({ prompt: "four", session_id, json_schema: SCHEMA }, "schema_mismatch");
      const [one, two, three, four] = prompts();
      assert.match(one!, /^one\n\nReturn concise findings/);
      assert.equal(two, "two");
      assert.match(three!, /^three\n\n---\nOUTPUT CONTRACT \(digest\)/);
      assert.match(four!, /^four\n\n---\nOUTPUT CONTRACT \(json\)/);
    }));

  const loaded = (prompt: string): string[] => [...prompt.matchAll(/^<skill name="(.*?)"/gm)].map((m) => m[1]!);

  it("loads a skill that pi lists, and the review_skill for a review call only", TEST, () =>
    withServer({ PI_SUBAGENT_REVIEW_SKILL: "fake-skill, p:demo" }, async ({ dir, ok, prompts }) => {
      const { session_id } = await ok({ prompt: "one", task_type: "review" });
      await ok({ prompt: "two", session_id });
      assert.deepEqual(loaded(prompts()[0]!), ["fake-skill", "demo"]);
      assert.match(prompts()[0]!, /<\/skill>\n\none\n/);
      assert.equal(prompts()[1], "two");
      await ok({ prompt: "three", session_id, skill: "c++" });
      const skillDir = path.join(dir, "skills", "c++");
      assert.equal(
        prompts()[2],
        `<skill name="c++" location="${path.join(skillDir, "SKILL.md")}">\nReferences are relative to ${skillDir}.\n\n` +
          "Body of c++.\n</skill>\n\nthree",
      );
      await ok({ prompt: "four", session_id, skill: "c++ fake-skill" });
      assert.deepEqual(loaded(prompts()[3]!), ["c++", "fake-skill"]);
    }));

  it("refuses a skill or review_skill that pi cannot load, and leaves other calls alone", TEST, () =>
    withServer({ PI_SUBAGENT_REVIEW_SKILL: "nope,other" }, async ({ ok, fails, prompts }) => {
      const start = `SKILL_NOT_FOUND: pi cannot load "nope", "other". Available skills: `;
      for (const args of [{ task_type: "review" }, { skill: "nope fake-skill other" }]) {
        const error = await fails(args, "invalid_request");
        assert.ok(error.message.startsWith(start), error.message);
      }
      const unreadable = await fails({ skill: "gone" }, "invalid_request");
      assert.match(unreadable.message, /^Cannot read the skill file .*gone/);
      assert.deepEqual(prompts(), []);
      await ok({ task_type: "review", skill: "fake-skill" });
      for (const args of [{ task_type: "search" }, { task_type: "code" }, {}]) await ok(args);
      assert.deepEqual(prompts().map(loaded), [["fake-skill"], [], [], []]);
    }));

  it("never approves project folders for pi", TEST, () =>
    withServer({}, async ({ ok, starts }) => {
      await ok({});
      assert.deepEqual(starts()[0]!.args, ["--mode", "rpc", "-e", path.resolve("src/one-session.js"), "--exclude-tools", READ_WRITE]);
    }));
});

describe("results", { concurrency: 4 }, () => {
  it("returns every field of a plain success", TEST, () =>
    withServer({}, async ({ ok }) => {
      const { session_id, duration_ms, ...rest } = await ok({});
      assert.match(session_id, UUID);
      assert.equal(typeof duration_ms, "number");
      assert.deepEqual(rest, {
        model: "fake/model",
        thought_level: "medium",
        auth_method: "configured",
        response: "fake reply",
        tool_calls_count: 0,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0.25, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 0.75 },
        },
        stop_reason: "stop",
      });
    }));

  for (const [marker, stopReason, warning] of [
    ["length", "length", /cut off/],
    ["tool_use", "toolUse", /^The tool bash ended the run/],
    ["no_call", "toolUse", /sent none/],
    ["tool_no_call", "toolUse", /sent none/],
    ["empty", "stop", /no text/],
    ["handled", "handled", /handled/],
    ["dialog", "stop", /Fake question\?/],
  ] as const) {
    it(`returns ${marker} as a success with a warning`, TEST, () =>
      withServer({}, async ({ ok }) => {
        const result = await ok({ prompt: `[[fake:${marker}]]` });
        assert.equal(result.stop_reason, stopReason);
        assert.equal(result.warnings.length, 1, JSON.stringify(result.warnings));
        assert.match(result.warnings[0]!, warning);
      }));
  }

  for (const [marker, message] of [
    ["aborted", /"aborted"/],
    ["deferred", /"deferred"/],
    ["odd", /"mystery"/],
    ["none", /without a message/],
  ] as const) {
    it(`returns ${marker} as a protocol_error that names the reason, and keeps pi`, TEST, () =>
      withServer({}, async ({ ok, fails, starts }) => {
        const error = await fails({ prompt: `[[fake:${marker}]]` }, "protocol_error");
        assert.match(error.message, message);
        assert.equal(error.partial_response, undefined);
        await ok({ session_id: error.session_id });
        assert.equal(starts().length, 1);
      }));
  }

  it("returns a model error with the partial text and the usage", TEST, () =>
    withServer({}, async ({ fails }) => {
      const error = await fails({ prompt: "[[fake:error]]" }, "protocol_error");
      assert.equal(error.message, "fake model error");
      assert.equal(error.partial_response, "fake reply");
      assert.equal(error.usage.totalTokens, 15);
      assert.match(error.session_id, UUID);
    }));

  it("checks the reply against json_schema, also after a cut-off, empty or handled one", TEST, () =>
    withServer({}, async ({ ok, fails }) => {
      const good = await ok({ prompt: "[[fake:dialog]]", json_schema: SCHEMA });
      assert.deepEqual(good.structured_output, { type: "extension_ui_response", id: "dialog-1", cancelled: true });
      for (const [marker, reply] of [["length", "fake reply"], ["empty"], ["handled"]]) {
        const error = await fails({ prompt: `[[fake:${marker}]]`, json_schema: SCHEMA }, "schema_mismatch");
        assert.equal(error.message, "reply is not JSON");
        assert.equal(error.partial_response, reply);
        assert.equal(error.warnings.length, 1);
      }
      const endless = await fails({ prompt: "[[fake:dialog]]", json_schema: { $ref: "#" } }, "schema_mismatch");
      assert.match(endless.message, /^json_schema could not be checked: /);
      assert.deepEqual(JSON.parse(endless.partial_response), good.structured_output);
    }));

  it("stops a json_schema check that takes too long, and answers the next call", TEST, () =>
    withServer({}, async ({ ok, fails }) => {
      // The reply of the dialog has the type "extension_ui_response", which lacks only the last character.
      const slow = { properties: { type: { pattern: "^(\\w+|\\w+)+!$" } } };
      const error = await fails({ prompt: "[[fake:dialog]]", json_schema: slow }, "schema_mismatch");
      assert.match(error.message, /^json_schema could not be checked: .*timed out/);
      assert.equal(JSON.parse(error.partial_response).cancelled, true);
      await ok({ session_id: error.session_id, prompt: "[[fake:dialog]]", json_schema: SCHEMA });
    }));

  it("refuses a reply with a number that JSON cannot hold", TEST, () =>
    withServer({}, async ({ fails }) => {
      const error = await fails({ prompt: "[[fake:infinite]]", json_schema: { type: "object" } }, "schema_mismatch");
      assert.equal(error.partial_response, '{"a":[1e309]}');
    }));

  it("answers later calls after a usage with a field named __proto__", TEST, () =>
    withServer({}, async ({ ok }) => {
      const { session_id, usage } = await ok({ prompt: "[[fake:odd_usage]]" });
      assert.equal(usage?.totalTokens, 15);
      const next = await ok({ session_id });
      assert.equal(next.response, "fake reply");
    }));

  it("names the session when a reply is nested too deep to return", TEST, () =>
    withServer({}, async ({ ok, fails }) => {
      const error = await fails({ prompt: "[[fake:deep]]", json_schema: {} }, "protocol_error");
      assert.match(error.message, /^pi_run failed: /);
      assert.equal(error.usage?.totalTokens, 15);
      const next = await ok({ session_id: error.session_id! });
      assert.equal(next.response, "fake reply");
    }));
});

describe("modes", { concurrency: 4 }, () => {
  it("keeps a session read-only until a call changes it", TEST, () =>
    withServer({ PI_SUBAGENT_IDLE_PROCESSES: "0" }, async (w) => {
      const { session_id } = await w.ok({ task_type: "search" });
      await w.ok({ session_id });
      await w.ok({ session_id, model: "other", thought_level: "low" });
      await w.ok({ session_id, read_only: false });
      await w.ok({ session_id });
      assert.deepEqual(excluded(w), [READ_ONLY, READ_ONLY, READ_ONLY, READ_WRITE, READ_WRITE]);
      assert.equal(flag(w.starts()[1]!.args, "--tools"), "+read,+grep,+find,+ls");
    }));

  it("runs a session that the server does not know read-only, unless the call says otherwise", TEST, () =>
    withServer({}, async (w) => {
      for (const id of ["old-1", "old-2"]) fs.writeFileSync(path.join(w.dir, `${id}.jsonl`), "{}\n");
      assert.equal((await w.ok({ session_id: "old-1" })).session_id, "old-1");
      await w.ok({ session_id: "old-1", prompt: "again" });
      await w.ok({ session_id: "old-2", task_type: "code" });
      assert.deepEqual(excluded(w), [READ_ONLY, READ_WRITE]);
      assert.equal(flag(w.starts()[0]!.args, "--session"), "old-1");
      assert.equal(flag(w.starts()[1]!.args, "--tools"), "+edit,+write,+bash");
    }));

  it("warns once if a session is read-only only because the server does not know it", TEST, () =>
    withServer({}, async (w) => {
      for (const id of ["old-1", "old-2", "old-3"]) fs.writeFileSync(path.join(w.dir, `${id}.jsonl`), "{}\n");
      const [warning, ...others] = (await w.ok({ session_id: "old-1" })).warnings ?? [];
      assert.match(warning ?? "", /read-only.*read_only: false/s);
      assert.deepEqual(others, []);
      assert.equal((await w.ok({ session_id: "old-1" })).warnings, undefined);
      assert.equal((await w.ok({ session_id: "old-2", read_only: true })).warnings, undefined);
      assert.equal((await w.ok({ session_id: "old-3", task_type: "review" })).warnings, undefined);
      assert.equal((await w.ok({})).warnings, undefined);
    }));

  it("does not store the mode of a call whose setup fails", TEST, () =>
    withServer({}, async (w) => {
      const { session_id } = await w.ok({ read_only: true });
      const error = await w.fails({ session_id, read_only: false, thought_level: "nope" }, "invalid_request");
      assert.equal(error.session_id, session_id);
      await w.ok({ session_id });
      assert.deepEqual(excluded(w), [READ_ONLY, READ_WRITE, READ_ONLY]);
    }));

  it("applies deny_exec to one call only", TEST, () =>
    withServer({}, async (w) => {
      const { session_id } = await w.ok({ deny_exec: true });
      await w.ok({ session_id });
      assert.deepEqual(excluded(w), [NO_SHELL, READ_WRITE]);
      assert.ok(!alive(w.starts()[0]!.pid));
    }));

  it("gives a session back only the tools that are removed now", TEST, () =>
    withServer({ PI_SUBAGENT_IDLE_PROCESSES: "0" }, async ({ ok, starts }) => {
      let session_id: string | undefined;
      // pi stores the tools only with a run, so a handled prompt gives nothing back.
      const handled = { prompt: "[[fake:handled]]" };
      for (const args of [{ deny_exec: true }, { read_only: true }, { deny_exec: true, read_only: false }, handled, {}, {}]) {
        ({ session_id } = await ok({ session_id, ...args }));
      }
      const readTools = "+read,+grep,+find,+ls";
      assert.deepEqual(
        starts().map((s) => flag(s.args, "--tools")),
        [readTools, readTools, `${readTools},+edit,+write`, "+bash", "+bash", undefined],
      );
    }));

  it("restarts a session with the flags of its last start", TEST, () =>
    withServer({ PI_SUBAGENT_IDLE_PROCESSES: "0" }, async ({ dir, ok, starts }) => {
      for (const limit of [{}, { deny_exec: true }, { read_only: true }]) {
        const { session_id } = await ok(limit);
        await ok({ session_id, ...limit });
        const [first, second] = starts().slice(-2);
        assert.deepEqual(second!.args, [...first!.args, "--session", path.join(dir, `${session_id}.jsonl`)]);
      }
    }));
});

describe("idle pool", { concurrency: 4 }, () => {
  it("answers a follow-up on the live process without a setup command", TEST, () =>
    withServer({}, async ({ ok, starts, commands }) => {
      const { session_id } = await ok({ prompt: "one" });
      const pid = starts()[0]!.pid;
      const before = commands(pid).length;
      await ok({ prompt: "two", session_id });
      assert.equal(starts().length, 1);
      assert.deepEqual(commands(pid).slice(before), ["prompt"]);
      assert.ok(!commands(pid).includes("set_model"));
      await ok({ prompt: "three", session_id, model: "other" });
      assert.ok(commands(pid).includes("set_model"));
    }));

  it("stops the longest idle process when a second one becomes idle, and restarts it with the same flags", TEST, () =>
    withServer({}, async ({ dir, ok, starts }) => {
      const a = await ok({ prompt: "a", task_type: "review" });
      const b = await ok({ prompt: "b" });
      const [pidA, pidB] = starts().map((s) => s.pid);
      await until("the stop of the first process", () => !alive(pidA!));
      assert.ok(alive(pidB!));
      await ok({ prompt: "b2", session_id: b.session_id });
      assert.equal(starts().length, 2);
      await ok({ prompt: "a2", session_id: a.session_id });
      assert.deepEqual(starts()[2]!.args, [...starts()[0]!.args, "--session", path.join(dir, `${a.session_id}.jsonl`)]);
    }));

  it("keeps as many idle processes as idle_processes says", TEST, () =>
    withServer({ PI_SUBAGENT_IDLE_PROCESSES: "2" }, async ({ ok, starts }) => {
      for (const prompt of ["a", "b", "c"]) await ok({ prompt });
      const [a, b, c] = starts().map((s) => s.pid);
      await until("the stop of the first process", () => !alive(a!));
      assert.ok(alive(b!) && alive(c!));
    }));

  it("never stops a running process for space, also with idle_processes 0", TEST, () =>
    withServer({ PI_SUBAGENT_IDLE_PROCESSES: "0" }, async ({ ok, fails, starts }) => {
      const slow = fails({ prompt: "[[fake:hang]]", timeout_ms: 1500 }, "timeout");
      await until("the start of pi", () => starts().length === 1);
      for (const prompt of ["a", "b"]) await ok({ prompt });
      const [busy, ...idle] = starts().map((s) => s.pid);
      await until("the stop of the others", () => !idle.some(alive));
      assert.ok(alive(busy!));
      assert.equal((await slow).partial_response, "partial text");
      await until("the stop of the last one", () => !alive(busy!));
    }));

  it("stops an idle process after idle_ms, not a running one", TEST, () =>
    withServer({ PI_SUBAGENT_IDLE_MS: "300" }, async ({ ok, fails, starts, log }) => {
      const { session_id } = await ok({});
      const pid = starts()[0]!.pid;
      await fails({ session_id, prompt: "[[fake:hang]]", timeout_ms: 700 }, "timeout");
      assert.ok(alive(pid));
      assert.equal(starts().length, 1);
      await until("the idle stop", () => !alive(pid));
      await until("its log line", () => log().some((l) => l.event === "stop" && l.pid === pid && l.error_code === null));
      await ok({ session_id });
      assert.equal(starts().length, 2);
    }));

  it("warns once on stderr about a malformed number setting and uses the default", TEST, () =>
    withServer({ PI_SUBAGENT_IDLE_PROCESSES: "many", PI_SUBAGENT_IDLE_MS: "0" }, async ({ ok, starts, stderr }) => {
      const { session_id } = await ok({});
      await ok({ session_id });
      assert.equal(starts().length, 1);
      assert.equal(stderr().match(/idle_processes: "many" is not an integer/g)?.length, 1, stderr());
      assert.equal(stderr().match(/idle_ms: "0" is not an integer/g)?.length, 1, stderr());
    }));

  it("warns once on stderr about a log file that it cannot write", TEST, () =>
    withServer({ PI_SUBAGENT_LOG_FILE: "/dev/null/server.log" }, async ({ ok, stderr }) => {
      const { session_id } = await ok({});
      await ok({ session_id });
      assert.equal(stderr().match(/log_file: ENOTDIR/g)?.length, 1, stderr());
    }));

  it("answers a client that closed stderr", TEST, () =>
    withMcpClient({ PI_SUBAGENT_LOG_FILE: "/dev/null/server.log" }, async (client, transport) => {
      // transport.stderr is only a copy of the pipe.
      (transport as unknown as { _process: ChildProcess })._process.stderr!.destroy();
      await ok(client, { prompt: "hi" });
    }));

  it("drops an idle process that ends by itself and restarts the session", TEST, () =>
    withServer({}, async ({ ok, starts, log }) => {
      const { session_id } = await ok({});
      const pid = starts()[0]!.pid;
      process.kill(pid, "SIGKILL");
      const stops = () => log().filter((l) => l.event === "stop" && l.pid === pid);
      await until("the log line of the exit", () => stops().length > 0);
      assert.equal((await ok({ session_id })).session_id, session_id);
      assert.equal(starts().length, 2);
      assert.deepEqual(stops().map((l) => [l.session_id, l.error_code]), [[session_id, "protocol_error"]]);
    }));

  it("restarts the session of a process that ended while its output is still open", TEST, () =>
    withServer({ FAKE_PI: "hold_stdout" }, async ({ dir, ok, starts }) => {
      const { session_id } = await ok({});
      const pid = starts()[0]!.pid;
      const { child } = records<{ child: number }>(path.join(dir, "fake.log")).find((r) => r.child)!;
      process.kill(pid, "SIGKILL");
      // A zombie does not count: the server must have collected the process.
      await until("the end of pi", () => !fs.existsSync(`/proc/${pid}`));
      assert.ok(alive(child));
      assert.equal((await ok({ session_id })).session_id, session_id);
      assert.equal(starts().length, 2);
      await until("the end of the child", () => !alive(child));
    }));
});

describe("sessions", { concurrency: 4 }, () => {
  it("reloads a session whose file changed after the turn", TEST, () =>
    withServer({}, async ({ dir, ok, starts }) => {
      const { session_id } = await ok({ prompt: "[[fake:touch_file]]" });
      const file = path.join(dir, `${session_id}.jsonl`);
      await until("the change of the file", () => fs.readFileSync(file, "utf8").includes("touched"));
      await ok({ session_id });
      const [first, second] = starts();
      assert.ok(second, "the live process was reused");
      assert.ok(!alive(first!.pid));
      assert.equal(flag(second.args, "--session"), file);
    }));

  it("ends the old process before it starts the next one on the same session", TEST, () =>
    withServer({ FAKE_PI: "ignore_term" }, async ({ ok, fails, starts, log }) => {
      const { session_id } = await ok({});
      const before = Date.now();
      // A call that ends while it waits must not hide the old process from the next one.
      await fails({ session_id, deny_exec: true, timeout_ms: 300 }, "timeout");
      await ok({ session_id, deny_exec: true });
      assert.ok(Date.now() - before > 3000, "the next process did not wait");
      const [first, second] = starts().map((s) => s.pid);
      const at = (event: string, pid: number) => log().findIndex((l) => l.event === event && l.pid === pid);
      assert.ok(at("stop", first!) >= 0 && at("stop", first!) < at("start", second!), JSON.stringify(log()));
    }));

  it("refuses a second call on a running session, known or not", TEST, () =>
    withServer({}, async ({ dir, ok, fails, prompts }) => {
      fs.writeFileSync(path.join(dir, "old-1.jsonl"), "{}\n");
      const slow = fails({ session_id: "old-1", prompt: "[[fake:hang]]", timeout_ms: 1000 }, "timeout");
      const error = await fails({ session_id: "old-1" }, "session_busy");
      assert.equal(error.session_id, "old-1");
      await slow;
      const running = fails({ session_id: "old-1", prompt: "[[fake:hang]]", timeout_ms: 1000 }, "timeout");
      await until("the second turn", () => prompts().length === 2);
      await fails({ session_id: "old-1" }, "session_busy");
      await running;
      await ok({ session_id: "old-1" });
      assert.equal(prompts().length, 3);
    }));

  it("refuses a call on a new session whose first turn runs", TEST, () =>
    withServer({}, async ({ fails, log }) => {
      const slow = fails({ prompt: "[[fake:hang]]", timeout_ms: 1000 }, "timeout");
      await until("the turn", () => log().some((l) => l.event === "turn_start"));
      const session_id = log().find((l) => l.event === "turn_start")!.session_id;
      await fails({ session_id }, "session_busy");
      assert.equal((await slow).session_id, session_id);
    }));

  it("keeps the directory of a known session", TEST, () =>
    withServer({}, async ({ dir, ok, fails }) => {
      const { session_id } = await ok({ cwd: dir });
      const error = await fails({ session_id, cwd: path.dirname(dir) }, "invalid_request");
      assert.match(error.message, /cwd/);
      assert.equal(error.session_id, session_id);
      await ok({ session_id, cwd: dir });
      await ok({ session_id });
    }));

  it("returns the partial text of a crash without a second prompt, and reloads the session", TEST, () =>
    withServer({}, async ({ ok, fails, starts, prompts }) => {
      const { session_id } = await ok({ prompt: "one" });
      const error = await fails({ session_id, prompt: "[[fake:exit]]" }, "protocol_error");
      assert.match(error.message, /exited with code 1.*fake crash/s);
      assert.equal(error.partial_response, "partial text");
      assert.equal(error.session_id, session_id);
      assert.equal(prompts().length, 2);
      await ok({ session_id });
      assert.equal(starts().length, 2);
    }));

  it("names the session that a command moved pi to, and stops that pi", TEST, () =>
    withServer({}, async ({ ok, starts }) => {
      const { session_id } = await ok({ prompt: "one" });
      const result = await ok({ session_id, prompt: "[[fake:moved]]" });
      assert.equal(result.stop_reason, "handled");
      assert.equal(result.session_id, session_id);
      const named = result.warnings.join("\n").match(UUID)?.[0];
      assert.ok(named && named !== session_id, JSON.stringify(result.warnings));
      assert.ok(!alive(starts()[0]!.pid));
      assert.equal((await ok({ session_id })).session_id, session_id);
      assert.equal(starts().length, 2);
    }));

  it("returns no session_id if pi stored no session, and stops that pi", TEST, () =>
    withServer({ FAKE_PI: "no_file" }, async ({ ok, starts }) => {
      assert.equal((await ok({})).session_id, null);
      assert.ok(!alive(starts()[0]!.pid));
    }));

  it("returns pi's message for an unknown session, and for one whose file is gone until it is back", TEST, () =>
    withServer({}, async (w) => {
      const { dir, ok, fails, prompts } = w;
      const unknown = await fails({ session_id: "nobody" }, "invalid_request");
      assert.match(unknown.message, /^No session found matching/);
      assert.equal(unknown.session_id, null);
      const { session_id } = await ok({ cwd: dir });
      const file = path.join(dir, `${session_id}.jsonl`);
      fs.renameSync(file, `${file}.away`);
      const gone = await fails({ session_id }, "invalid_request");
      assert.match(gone.message, /^No session found matching/);
      assert.equal(gone.session_id, session_id);
      fs.renameSync(`${file}.away`, file);
      const running = fails({ session_id, prompt: "[[fake:slow_command]]", timeout_ms: 1000 }, "timeout");
      await until("the prompt", () => prompts().length === 2);
      fs.renameSync(file, `${file}.away`);
      assert.equal((await running).session_id, session_id);
      fs.renameSync(`${file}.away`, file);
      await ok({ session_id });
      assert.equal(excluded(w).at(-1), READ_WRITE);
      assert.match((await fails({ session_id, cwd: "/" }, "invalid_request")).message, /is not the directory of the session/);
    }));
});

describe("cancel and shutdown", { concurrency: 4 }, () => {
  it("stops pi when the client cancels during its start, and accepts the next call", TEST, () =>
    withServer({ FAKE_PI: "slow_start" }, async ({ dir, ok, starts, prompts, client, log }) => {
      fs.writeFileSync(path.join(dir, "old-1.jsonl"), "{}\n");
      const abort = new AbortController();
      const call = client.callTool({ name: "pi_run", arguments: { prompt: "one", session_id: "old-1" } }, undefined, { signal: abort.signal });
      call.catch(() => {});
      await until("the start of pi", () => starts().length === 1);
      abort.abort();
      await assert.rejects(call);
      await until("the end of pi", () => !alive(starts()[0]!.pid), 1000);
      await until("the end of the call", () => log().some((l) => l.event === "turn_end" && l.error_code === "cancelled"));
      await ok({ prompt: "two", session_id: "old-1" });
      assert.deepEqual(prompts(), ["two"]);
    }));

  it("returns timeout for a pi that starts too slowly", TEST, () =>
    withServer({ FAKE_PI: "slow_start" }, async ({ fails, starts }) => {
      const error = await fails({ timeout_ms: 500 }, "timeout");
      assert.equal(error.session_id, null);
      assert.equal(error.partial_response, undefined);
      assert.ok(!alive(starts()[0]!.pid));
    }));

  it("logs a cancel by the client and keeps the process", TEST, () =>
    withServer({}, async ({ client, ok, starts, log, prompts }) => {
      const { session_id } = await ok({});
      const abort = new AbortController();
      const call = client.callTool({ name: "pi_run", arguments: { prompt: "[[fake:hang]]", session_id } }, undefined, { signal: abort.signal });
      call.catch(() => {});
      await until("the turn", () => prompts().length === 2);
      abort.abort();
      await until("the end of the turn", () => log().filter((l) => l.event === "turn_end").length === 2);
      assert.deepEqual(log().slice(-3).map((l) => [l.event, l.error_code]), [
        ["turn_start", null],
        ["cancel", "cancelled"],
        ["turn_end", "cancelled"],
      ]);
      await ok({ session_id });
      assert.equal(starts().length, 1);
    }));

  it("leaves no pi within 4 s of a disconnect, although each ignores SIGTERM", TEST, () =>
    withServer({ FAKE_PI: "ignore_term" }, async ({ client, ok, starts, prompts }) => {
      await ok({});
      client.callTool({ name: "pi_run", arguments: { prompt: "[[fake:hang]]" } }).catch(() => {});
      await until("the second turn", () => prompts().length === 2);
      const pids = starts().map((s) => s.pid);
      assert.ok(pids.length === 2 && pids.every(alive));
      const closed = client.close();
      await until("the end of both", () => !pids.some(alive), 4000);
      await closed;
    }));

  it("leaves no pi after a disconnect during its start", TEST, () =>
    withServer({ FAKE_PI: "slow_start,ignore_term" }, async ({ client, starts }) => {
      client.callTool({ name: "pi_run", arguments: { prompt: "hi" } }).catch(() => {});
      await until("the start of pi", () => starts().length === 1);
      const closed = client.close();
      await until("the end of pi", () => !alive(starts()[0]!.pid), 4000);
      await closed;
    }));

  it("starts no pi after the shutdown began", TEST, () =>
    withServer({ FAKE_PI: "ignore_term" }, async ({ serverPid, ok, fails, starts }) => {
      const { session_id } = await ok({});
      // The other flags make the call wait for the end of the first process.
      const waiting = fails({ session_id, deny_exec: true }, "protocol_error");
      await sleep(200);
      process.kill(serverPid, "SIGTERM");
      assert.match((await waiting).message, /shutting down/);
      await until("the end of the server", () => !alive(serverPid));
      assert.equal(starts().length, 1);
    }));

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`answers a running call with protocol_error when ${signal} ends the server`, TEST, () =>
      withServer({}, async ({ serverPid, fails, prompts, starts, log }) => {
        const running = fails({ prompt: "[[fake:hang]]" }, "protocol_error");
        await until("the turn", () => prompts().length === 1);
        process.kill(serverPid, signal);
        assert.match((await running).message, /shutting down/);
        assert.ok(!alive(starts()[0]!.pid));
        assert.ok(log().some((l) => l.event === "shutdown"));
      }));
  }
});

describe("a large result at the shutdown", { concurrency: true }, () => {
  const bigTurn = async ({ client, starts, commands }: World) => {
    const running = fails(client, { prompt: "[[fake:big_hang]]" }, "protocol_error");
    await until("the big reply", () => commands(starts()[0]?.pid ?? 0).includes("sent"));
    await sleep(100);
    return { running };
  };

  it("reaches the client whole", TEST, () =>
    withServer({}, async (w) => {
      const { running } = await bigTurn(w);
      process.kill(w.serverPid, "SIGTERM");
      assert.equal((await running).partial_response.length, 2 * 1024 * 1024);
    }));

  it("does not hold a server whose client reads nothing", TEST, () =>
    withServer({}, async (w) => {
      const { running } = await bigTurn(w);
      const lost = assert.rejects(running);
      const { stdout } = (w.client.transport as unknown as { _process: ChildProcess })._process;
      stdout!.pause();
      process.kill(w.serverPid, "SIGTERM");
      await until("the end of the server", () => !alive(w.serverPid), 4000);
      stdout!.resume();
      await lost;
    }));
});

describe("errors", { concurrency: 4 }, () => {
  it("rejects bad input and a missing directory before pi starts", TEST, () =>
    withServer({}, async ({ dir, fails, starts }) => {
      await fails({ prompt: " " }, "invalid_request");
      const missing = path.join(dir, "missing");
      assert.ok((await fails({ cwd: missing }, "invalid_request")).message.includes(missing));
      const file = path.join(dir, "file");
      fs.writeFileSync(file, "");
      await fails({ cwd: file }, "invalid_request");
      assert.equal(starts().length, 0);
    }));

  it("refuses an unknown key and a wrong type before pi starts", TEST, () =>
    withServer({}, async ({ client, starts }) => {
      const text = ["prompt", "session_id", "task_type", "model", "thought_level", "cwd", "skill"];
      const other = ["verbose", "read_only", "deny_exec", "digest", "timeout_ms"];
      const rows: Array<[Args, RegExp]> = [
        [{ readOnly: true }, /Unrecognized key.*readOnly/],
        [{ sessionId: "zz" }, /Unrecognized key.*sessionId/],
        ...text.map((name): [Args, RegExp] => [{ [name]: 1 }, new RegExp(`\\b${name}\\b`)]),
        ...other.map((name): [Args, RegExp] => [{ [name]: "true" }, new RegExp(`\\b${name}\\b`)]),
        [{ json_schema: [1] }, /\bjson_schema\b/],
      ];
      for (const [args, names] of rows) {
        const res = await client.callTool({ name: "pi_run", arguments: { prompt: "hi", ...args } });
        const message = (res.content as Array<{ text: string }>)[0]!.text;
        assert.ok(res.isError, `${JSON.stringify(args)} was accepted: ${message}`);
        assert.ok(message.startsWith("MCP error -32602: Input validation error:"), message);
        assert.match(message, names);
      }
      assert.equal(starts().length, 0);
    }));

  for (const idle of ["0", "1"]) {
    it(`rejects a follow-up whose directory is gone, with idle_processes ${idle}`, TEST, () =>
      withServer({ PI_SUBAGENT_IDLE_PROCESSES: idle }, async ({ dir, ok, fails, starts }) => {
        const cwd = path.join(dir, "wd");
        fs.mkdirSync(cwd);
        const { session_id } = await ok({ cwd });
        fs.rmdirSync(cwd);
        await fails({ session_id }, "invalid_request");
        assert.equal(starts().length, 1);
        assert.ok(!alive(starts()[0]!.pid));
      }));
  }

  for (const [caller, env, clientName] of [
    ["pi itself", {}, "pi"],
    ["a server inside a delegated pi", { PI_SUBAGENT_DEPTH: "1" }, undefined],
  ] as const) {
    it(`hides pi_run from ${caller}`, TEST, () =>
      withServer(env, async ({ client, stderr, starts }) => {
        assert.deepEqual((await client.listTools()).tools, []);
        const res = await client.callTool({ name: "pi_run", arguments: { prompt: "hi" } });
        assert.equal(res.isError, true);
        assert.match((res.content as Array<{ text: string }>)[0]!.text, /Tool pi_run disabled/);
        assert.equal(starts().length, 0);
        await until("the reason on stderr", () => stderr().includes("pi_run is hidden"));
      }, clientName));
  }

  for (const [caller, env, clientName] of [
    ["an empty PI_SUBAGENT_DEPTH", { PI_SUBAGENT_DEPTH: "" }, undefined],
    ["a client whose name only starts with pi", {}, "pipeline"],
  ] as const) {
    it(`shows pi_run with ${caller}`, TEST, () =>
      withServer(env, async ({ client }) => {
        assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["pi_run"]);
      }, clientName));
  }

  it("returns pi_missing for a command that does not exist", TEST, () =>
    withServer({ PI_SUBAGENT_PI_CMD: '["/nonexistent/pi"]' }, async ({ fails }) => {
      assert.match((await fails({}, "pi_missing")).message, /ENOENT/);
    }));

  it("returns protocol_error for a malformed pi_cmd", TEST, () =>
    withServer({ PI_SUBAGENT_PI_CMD: "pi" }, async ({ fails }) => {
      assert.match((await fails({}, "protocol_error")).message, /PI_CMD/);
    }));

  it("sends no prompt without a model, and runs once a call names one", TEST, () =>
    withServer({ FAKE_PI: "no_model" }, async ({ ok, fails, prompts, starts }) => {
      const error = await fails({}, "model_not_found");
      assert.match(error.message, /fake\/model, fake\/other/);
      assert.equal(prompts().length, 0);
      assert.ok(!alive(starts()[0]!.pid));
      assert.equal((await ok({ model: "other" })).model, "fake/other");
    }));

  it("names a dialog that ends pi during its start", TEST, () =>
    withServer({ FAKE_PI: "start_dialog" }, async ({ fails }) => {
      assert.match((await fails({}, "protocol_error")).message, /Fake start question\?/);
    }));

  for (const marker of ["reject", "big_reply", "big_record"]) {
    it(`returns protocol_error for ${marker}, stops pi and reloads the session`, TEST, () =>
      withServer({}, async ({ ok, fails, starts }) => {
        const { session_id } = await ok({});
        const error = await fails({ session_id, prompt: `[[fake:${marker}]]` }, "protocol_error");
        assert.equal(error.session_id, session_id);
        assert.equal(error.partial_response, undefined);
        assert.ok(!alive(starts()[0]!.pid));
        await ok({ session_id });
        assert.equal(starts().length, 2);
      }));
  }
});

describe("secrets", { concurrency: 4 }, () => {
  const KEY = "QZXJ-9182.secret_value";
  // No part of the key that a cut could leave.
  const assertClean = (w: World, ...results: unknown[]) => {
    const text = JSON.stringify(results) + JSON.stringify(w.log()) + w.stderr();
    assert.ok(!text.includes(KEY.slice(0, 4)), text);
    assert.match(text, /\[redacted\]/);
  };

  it("keeps a key out of the reply, tool errors, tool arguments and the log", TEST, () =>
    withServer({ FAKE_PI_API_KEY: KEY }, async (w) => {
      const result = await w.ok({ prompt: "[[fake:leak]]", verbose: true });
      assert.equal(result.response, "the key is [redacted]");
      assert.equal(result.tool_errors.length, 1);
      assert.equal(result.tool_calls.length, 1);
      const named = await w.ok({ prompt: "[[fake:leak_name]]", json_schema: {} });
      assert.deepEqual(named.structured_output, [{ list: [{ "[redacted]": 1 }] }]);
      assertClean(w, result, named, await w.fails({ prompt: "[[fake:leak]]", json_schema: SCHEMA }, "schema_mismatch"));
    }));

  it("keeps a key out of the field names in usage", TEST, () =>
    withServer({ FAKE_PI_API_KEY: KEY }, async (w) => {
      const result = await w.ok({ prompt: "[[fake:leak_usage]]" });
      assert.deepEqual(result.usage.extra, { "[redacted]": 1 });
      assertClean(w, result);
    }));

  it("keeps a key out of progress messages", TEST, () =>
    withServer({ FAKE_PI_API_KEY: KEY }, async ({ client }) => {
      const messages = await progress(client, "[[fake:leak_tool]]");
      const ends = ["running", "completed", "running", "failed"];
      assert.deepEqual(messages.slice(0, 4), ends.map((end) => `[redacted] (${end})`));
    }));

  it("keeps a key out of error messages, session IDs and the log", TEST, () =>
    withServer({ FAKE_PI_API_KEY: KEY }, async (w) => {
      fs.writeFileSync(path.join(w.dir, `${KEY}.jsonl`), "{}\n");
      const good = await w.ok({ session_id: KEY });
      const known = await w.fails({ session_id: KEY, thought_level: KEY }, "invalid_request");
      const cwd = await w.fails({ cwd: `/${KEY}` }, "invalid_request");
      const input = await w.fails({ json_schema: { type: KEY } }, "invalid_request");
      assertClean(w, good, known, cwd, input);
    }));

  it("keeps ordinary sk- names in a message and removes a key next to them", TEST, () =>
    withServer({}, async ({ fails }) => {
      const error = await fails({ model: "sk-fading-circle sk-0a1b2c3d" }, "model_not_found");
      assert.ok(error.message.includes("sk-fading-circle [redacted]"), error.message);
    }));

  it("leaves every field name of the server alone, also one that a key equals", TEST, async () => {
    const names = (value: unknown): string[] => {
      if (Array.isArray(value)) return value.flatMap(names);
      if (value === null || typeof value !== "object") return [];
      // The server does not define the names inside these two.
      return Object.entries(value).flatMap(([name, item]) => [name, ...(["structured_output", "usage"].includes(name) ? [] : names(item))]);
    };
    const collect = async (env: Record<string, string>) => {
      let found: string[] = [];
      await withServer(env, async (w) => {
        const good = await w.ok({ prompt: "[[fake:tool_fail]]", verbose: true });
        const dialog = await w.ok({ prompt: "[[fake:dialog]]", json_schema: { type: "object" } });
        const bad = await w.fails({ prompt: "[[fake:error]]" }, "protocol_error");
        found = names([good, dialog, bad, w.log()]);
      });
      return found;
    };
    const all = await collect({});
    const long = [...new Set(all)].filter((name) => name.length >= 8);
    for (const name of ["error_code", "session_id", "tool_calls", "structured_output"]) assert.ok(long.includes(name), name);
    assert.deepEqual(await collect(Object.fromEntries(long.map((name, i) => [`N${i}_KEY`, name]))), all);
  });

  it("keeps a key out of warnings, the partial text and structured_output", TEST, () =>
    withServer({ A_TOKEN: "Fake question?", b_secret: "partial text", C_KEY: "dialog-1", D_PASSWORD: "cancelled" }, async (w) => {
      const result = await w.ok({ prompt: "[[fake:dialog]]", json_schema: { type: "object" } });
      assert.match(result.warnings[0]!, /\[redacted\]/);
      assert.doesNotMatch(result.warnings[0]!, /Fake question/);
      assert.deepEqual(result.structured_output, { type: "extension_ui_response", id: "[redacted]", "[redacted]": true });
      const error = await w.fails({ prompt: "[[fake:hang]]", timeout_ms: 1000 }, "timeout");
      assert.equal(error.partial_response, "[redacted]");
    }));
});

// Outside the groups: it replaces the environment of this process, which tests running at the same time read.
it("reads the environment as often for a result with more strings", TEST, async () => {
  const { env } = process;
  let reads = 0;
  process.env = new Proxy(
    { PI_SUBAGENT_PI_CMD: JSON.stringify(fakePiCmd()) },
    { ownKeys: (target) => (reads++, Reflect.ownKeys(target)) },
  );
  try {
    const runner = new PiRunner();
    const count = async (args: Args) => {
      reads = 0;
      const result = await runner.run({ prompt: "[[fake:dialog]]", ...args }, { signal: new AbortController().signal });
      assert.ok(result.ok, JSON.stringify(result));
      return { reads, structured: result.data.structured_output };
    };
    const few = await count({});
    const more = await count({ json_schema: {} });
    // Three more field names and two more values.
    assert.deepEqual(more.structured, { type: "extension_ui_response", id: "dialog-1", cancelled: true });
    assert.equal(more.reads, few.reads);
  } finally {
    process.env = env;
  }
});
