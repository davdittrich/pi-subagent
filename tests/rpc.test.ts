// PiProcess against tests/fake-pi.mjs, with short limits. Cases that the installed pi can show are in pi.real.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { setTimeout as sleep } from "node:timers/promises";
import { alive, fakePiCmd, until, withTmpDir } from "./mcp-helper.js";
import type { Failure } from "../src/routing.js";
import { start, type Limits, type PiProcess, type ProgressInfo, type State, type TurnResult } from "../src/rpc.js";

const LIMITS: Limits = { commandMs: 5000, settleMs: 300, termMs: 200, killMs: 100 };

interface Fake {
  pi: PiProcess;
  dir: string;
  /** The records that the fake got on stdin. */
  commands: () => Array<Record<string, unknown>>;
}

// `env` runs the fake with its controls, so parallel tests do not share process.env.
async function withFake<T>(
  opts: { env?: Record<string, string>; args?: string[]; limits?: Partial<Limits> },
  fn: (fake: Fake) => Promise<T>,
): Promise<T> {
  return withTmpDir("pi-rpc-", async (dir) => {
    const logFile = path.join(dir, "log");
    const env = Object.entries({ FAKE_PI_LOG: logFile, FAKE_PI_SESSIONS: dir, ...opts.env }).map(([k, v]) => `${k}=${v}`);
    const pi = start(["env", ...env, ...fakePiCmd()], opts.args ?? [], dir, { ...LIMITS, ...opts.limits });
    const commands = () =>
      fs
        .readFileSync(logFile, "utf8")
        .split("\n")
        // The fake can be in the middle of the last line.
        .slice(0, -1)
        .map((line) => (JSON.parse(line) as { command?: Record<string, unknown> }).command)
        .filter((command) => command !== undefined);
    try {
      return await fn({ pi, dir, commands });
    } finally {
      await pi.stop();
    }
  });
}

function assertState(state: State | Failure): asserts state is State {
  assert.ok(!("kind" in state), JSON.stringify(state));
}

async function setUp(pi: PiProcess): Promise<State> {
  const state = await pi.setup({});
  assertState(state);
  return state;
}

// A turn is the only wait without a limit. The time limit here ends one that hangs, and only its test fails.
const turn = async (pi: PiProcess, prompt: string, opts: Partial<Parameters<PiProcess["turn"]>[1]> = {}): Promise<TurnResult> => {
  const limit = AbortSignal.timeout(10_000);
  const result = await pi.turn(prompt, { ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, limit]) : limit });
  assert.ok(!limit.aborted, "The turn did not end within 10 s.");
  return result;
};

/** Runs one turn in a new process. */
const oneTurn = (prompt: string): Promise<TurnResult> =>
  withFake({}, async ({ pi }) => {
    await setUp(pi);
    return turn(pi, prompt);
  });

/** Starts a turn and aborts it once its text streams, or after `afterMs`. */
async function abortedTurn(pi: PiProcess, prompt: string, afterMs?: number): Promise<{ result: TurnResult; ms: number }> {
  const controller = new AbortController();
  let abortedAt = 0;
  const abort = () => {
    abortedAt ||= Date.now();
    controller.abort();
  };
  if (afterMs !== undefined) setTimeout(abort, afterMs);
  const result = await turn(pi, prompt, {
    signal: controller.signal,
    onProgress: afterMs === undefined ? abort : undefined,
  });
  return { result, ms: Date.now() - abortedAt };
}

const USAGE = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0.25, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 0.75 },
};
const USAGE_TWICE = {
  input: 20,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0.5, output: 1, cacheRead: 0, cacheWrite: 0, total: 1.5 },
};

describe("withFake", () => {
  it("reads the log of the fake while the fake writes its last line", () =>
    withFake({}, async ({ pi, dir, commands }) => {
      await setUp(pi);
      const before = commands();
      fs.appendFileSync(path.join(dir, "log"), '{"command":{"ty');
      assert.deepEqual(commands(), before);
    }));
});

describe("start and exit", { concurrency: true }, () => {
  it("gives pi the loop guard and no variable of the plugin that started the server", async () => {
    process.env.CLAUDE_PLUGIN_ROOT = "/x";
    process.env.CLAUDE_PLUGIN_DATA = "/y";
    const script =
      'console.error(process.env.PI_SUBAGENT_DEPTH, Object.keys(process.env).filter((k) => k.startsWith("CLAUDE_PLUGIN_")).length, !!process.env.PATH)';
    const pi = start([process.execPath, "-e", script], [], "/");
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.CLAUDE_PLUGIN_DATA;
    assert.deepEqual(await pi.exited, { error: null, code: 0, output: "1 0 true" });
  });

  for (const [name, exe, code] of [
    ["is missing", "/nonexistent/pi", "ENOENT"],
    ["lies below a file", "/etc/passwd/pi", "ENOTDIR"],
  ] as const) {
    it(`reports a pi command that ${name} as a value`, async () => {
      const pi = start([exe], [], "/");
      const failure = await pi.setup({});
      assert.ok("kind" in failure);
      assert.equal(failure.kind, "spawn");
      assert.match(failure.text, new RegExp(code));
      assert.equal((await pi.exited).error?.code, code);
      await pi.stop();
    });
  }

  it("reports the exit although a child of pi keeps the pipes open", async () => {
    const pi = start(["sh", "-c", "echo last words; sleep 4 & exit 7"], [], "/");
    const begin = Date.now();
    assert.deepEqual(await pi.exited, { error: null, code: 7, output: "last words" });
    assert.ok(Date.now() - begin < 2000, `took ${Date.now() - begin} ms`);
  });

  it("maps an exit during the start to an exit failure with pi's output", async () => {
    const pi = start(["sh", "-c", "echo broken extension >&2; exit 3"], [], "/");
    assert.deepEqual(await pi.setup({}), { kind: "exit", text: "pi exited with code 3: broken extension" });
  });

  for (const [stream, message] of [
    ["1", "Session found in different project: /elsewhere"],
    ["2", "No session found matching 'abc'"],
  ] as const) {
    it(`recognizes the session error on stream ${stream}`, async () => {
      const pi = start(["sh", "-c", `printf %s "noise\n${message}" >&${stream}; exit 1`], [], "/");
      assert.deepEqual(await pi.setup({}), { kind: "session", text: message });
    });
  }

  it("keeps the last 64 KiB of the output and drops the word at the cut", async () => {
    const script = 'console.error("k".repeat(1000) + " " + "word ".repeat(14000) + "end")';
    const { output } = await start([process.execPath, "-e", script], [], "/").exited;
    assert.ok(output.length > 65_000 && output.length <= 65_536, String(output.length));
    assert.match(output, /^word word .* end$/);
  });

  // The second case holds so many keys that the redaction makes the raw output shorter than 64 KiB.
  for (const [name, output, expected] of [
    ["at the cut", '"x".repeat(1000) + key + " word".repeat(13100)', /^word .* word$/],
    ["many times", '(key + " ").repeat(2000) + "end"', /^/],
  ] as const) {
    it(`leaves no part of a key with spaces that pi prints ${name}`, async () => {
      const key = `BEGIN${" part".repeat(40)} END`;
      process.env.RPC_TEST_KEY = key;
      const script = `const key = process.env.RPC_TEST_KEY; process.stderr.write(${output})`;
      const { output: kept } = await start([process.execPath, "-e", script], [], "/").exited;
      assert.match(kept, expected);
      assert.doesNotMatch(kept, /BEGIN|part|END/);
    });
  }

  it("names the dialog that an extension opened during the start", () =>
    withFake({ env: { FAKE_PI: "start_dialog" } }, async ({ pi }) => {
      const failure = await pi.setup({});
      assert.ok("kind" in failure);
      assert.equal(failure.kind, "dialog");
      assert.match(failure.text, /: Fake start question\?\. .*code 0/);
    }));

  it("ends a pi that ignores SIGTERM, and stop can be called twice", () =>
    withFake({ env: { FAKE_PI: "ignore_term" } }, async ({ pi }) => {
      await setUp(pi);
      const begin = Date.now();
      await Promise.all([pi.stop(), pi.stop()]);
      const ms = Date.now() - begin;
      assert.ok(ms >= 300 && ms < 1500, `took ${ms} ms`);
      assert.ok(!alive(pi.pid!));
      assert.equal((await pi.exited).code, null);
    }));

  it("sends no command to a pi that is being stopped", () =>
    withFake({ env: { FAKE_PI: "ignore_term" } }, async ({ pi, commands }) => {
      await setUp(pi);
      const setup = pi.setup({ model: "other" });
      await pi.stop();
      assert.ok("kind" in (await setup));
      assert.deepEqual(commands().map((c) => c.type), ["get_state", "get_available_models"]);
    }));

  it("sends a second SIGTERM before SIGKILL", () =>
    withTmpDir("pi-rpc-", async (dir) => {
      const script = 'let n = 0; process.on("SIGTERM", () => ++n === 2 && process.exit(42)); fs.writeFileSync("up", ""); setInterval(() => {}, 1000)';
      const pi = start([process.execPath, "-e", script], [], dir, { termMs: 200, killMs: 5000 });
      await until("the signal handler", () => fs.existsSync(path.join(dir, "up")));
      await pi.stop();
      assert.equal((await pi.exited).code, 42);
    }));

  it("ends an open setup when it is stopped", () =>
    withFake({ env: { FAKE_PI: "slow_start" } }, async ({ pi }) => {
      const setup = pi.setup({});
      await pi.stop();
      assert.deepEqual(await setup, { kind: "exit", text: "pi was ended by a signal." });
    }));
});

describe("setup", { concurrency: true }, () => {
  it("reads the state once and sends nothing if nothing is requested later", () =>
    withFake({}, async ({ pi, dir, commands }) => {
      const state = await setUp(pi);
      assert.deepEqual(state, {
        sessionId: state.sessionId,
        sessionFile: path.join(dir, `${state.sessionId}.jsonl`),
        model: "fake/model",
        thinkingLevel: "medium",
        warnings: [],
      });
      assert.deepEqual(await pi.setup({ sessionId: state.sessionId }), state);
      assert.deepEqual(commands().map((c) => c.type), ["get_state"]);
    }));

  it("accepts a stored session whose model pi uses", () =>
    withFake({ args: ["--session", "/x/abc-1.jsonl"] }, async ({ pi, commands }) => {
      const state = await pi.setup({ sessionId: "abc-1" });
      assertState(state);
      assert.equal(state.sessionId, "abc-1");
      assert.deepEqual(commands().map((c) => c.type), ["get_state", "get_entries"]);
    }));

  it("refuses another session than the requested one", () =>
    withFake({ args: ["--session", "/x/abc-1.jsonl"] }, async ({ pi }) => {
      const failure = await pi.setup({ sessionId: "abc" });
      assert.ok("kind" in failure);
      assert.equal(failure.kind, "invalid");
      assert.match(failure.text, /"abc".*"abc-1"/);
    }));

  // An endless walk would block this process too, so another one runs it.
  it("ends the walk over entries that name each other as parent", () => {
    const data = {
      model: { provider: "p", id: "m" },
      sessionId: "s",
      entries: [{ id: "a", parentId: "b" }, { id: "b", parentId: "a" }],
      leafId: "a",
      models: [],
    };
    const fake = `process.stdin.on("data", (d) => console.log(JSON.stringify({ type: "response", id: JSON.parse(d).id, success: true, data: ${JSON.stringify(data)} })))`;
    const script = `import { start } from ${JSON.stringify(new URL("../src/rpc.ts", import.meta.url).href)};
      const pi = start([process.execPath, "-e", ${JSON.stringify(fake)}], [], "/");
      console.log((await pi.setup({ sessionId: "s" })).text);
      await pi.stop();`;
    const args = ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script];
    const { stdout, stderr } = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 5000 });
    assert.match(stdout, /^The model of this session is not available/, `no answer within 5 s: ${stderr}`);
  });

  it("lists the live models if pi has none selected", () =>
    withFake({ env: { FAKE_PI: "no_model" } }, async ({ pi }) => {
      assert.deepEqual(await pi.setup({}), {
        kind: "no_model",
        text: "pi has no model selected. Live models: fake/model, fake/other.",
      });
    }));

  it("reads the skills in order, by exact name first, else by the part after the last colon", () =>
    withFake({}, async ({ pi, dir }) => {
      const state = await pi.setup({ skills: ["ns:demo", "x:y:fake-skill", "c++"] });
      assertState(state);
      assert.deepEqual(
        state.skills,
        ["ns:demo", "fake-skill", "c++"].map((name) => ({
          name,
          file: path.join(dir, "skills", name.replace(":", "_"), "SKILL.md"),
          text: `---\nname: ${name}\n---\nBody of ${name}.\n`,
        })),
      );
    }));

  it("names every missing skill and the available ones, before the model changes", () =>
    withFake({}, async ({ pi, commands }) => {
      const failure = await pi.setup({ skills: ["nope", "fake-skill", "p:gone2"], model: "other" });
      assert.ok("kind" in failure);
      assert.equal(failure.kind, "invalid");
      assert.match(
        failure.text,
        /^SKILL_NOT_FOUND: pi cannot load "nope", "p:gone2"\. Available skills: fake-skill, c\+\+, demo, ns:demo, gone\. .*trusted project/,
      );
      assert.deepEqual(commands().map((c) => c.type), ["get_state", "get_commands"]);
    }));

  it("names a skill file that it cannot read", () =>
    withFake({}, async ({ pi, dir }) => {
      const failure = await pi.setup({ skills: ["fake-skill", "gone"] });
      assert.ok("kind" in failure);
      assert.equal(failure.kind, "invalid");
      assert.ok(failure.text.startsWith(`Cannot read the skill file ${path.join(dir, "skills", "gone", "SKILL.md")}: `), failure.text);
    }));

  it("gives up on a pi that does not answer", () =>
    withFake({ env: { FAKE_PI: "mute" }, limits: { commandMs: 300 } }, async ({ pi }) => {
      assert.deepEqual(await pi.setup({}), { kind: "command", text: "pi did not answer get_state within 0.3 s." });
    }));

  it("reports an answer without the expected data as a value", async () => {
    const script = 'process.stdin.on("data", (d) => console.log(JSON.stringify({ type: "response", id: JSON.parse(d).id, success: true, data: { model: { provider: "p", id: "m" }, sessionId: "s" } })))';
    // The script answers get_entries with the data of get_state, which has no entries.
    const pi = start([process.execPath, "-e", script], [], "/");
    const failure = await pi.setup({ sessionId: "s" });
    assert.ok("kind" in failure);
    assert.equal(failure.kind, "command");
    await pi.stop();
  });
});

describe("turn", { concurrency: true }, () => {
  it("returns the reply, its usage and the progress", () =>
    withFake({}, async ({ pi }) => {
      const state = await setUp(pi);
      const progress: ProgressInfo[] = [];
      const result = await turn(pi, "hi", { onProgress: (p) => progress.push(p) });
      assert.deepEqual(result, {
        end: "settled",
        aborted: false,
        handled: false,
        state,
        text: "fake reply",
        lastText: "fake reply",
        partial: "",
        stopReason: "stop",
        usage: USAGE,
        failure: null,
        tools: [],
        toolCount: 0,
        lastTools: [],
        dialogs: [],
      });
      assert.deepEqual(progress, [{ message: "Receiving response (10 bytes)", isToolTransition: false }]);
      assert.equal((await turn(pi, "again")).text, "fake reply");
    }));

  it("reports progress while the model thinks and writes a tool call", () =>
    withFake({}, async ({ pi }) => {
      await setUp(pi);
      const progress: string[] = [];
      const result = await turn(pi, "[[fake:think]]", { onProgress: (p) => progress.push(p.message) });
      assert.deepEqual(progress, [
        "Thinking (4 bytes)",
        "Thinking (6 bytes)",
        "Writing a tool call (16 bytes)",
        "bash (running)",
        "bash (completed)",
        "Receiving response (10 bytes)",
      ]);
      assert.equal(result.text, "fake reply");
    }));

  for (const [name, stopReason, failure] of [
    ["length", "length", null],
    ["empty", "stop", null],
    ["error", "error", { kind: "model", text: "fake model error" }],
    ["aborted", "aborted", { kind: "bad_stop", text: 'pi ended the turn with the stop reason "aborted".' }],
    ["deferred", "deferred", { kind: "bad_stop", text: 'pi ended the turn with the stop reason "deferred".' }],
    ["odd", "mystery", { kind: "bad_stop", text: 'pi ended the turn with the stop reason "mystery".' }],
    ["none", null, { kind: "bad_stop", text: "pi ended the turn without a message of the model." }],
  ] as const) {
    it(`judges the turn "${name}"`, async () => {
      const result = await oneTurn(`[[fake:${name}]]`);
      assert.equal(result.end, "settled");
      assert.equal(result.stopReason, stopReason);
      assert.deepEqual(result.failure, failure);
      assert.equal(result.text, name === "length" ? "fake reply" : "");
      assert.equal(result.partial, failure && name !== "none" ? "fake reply" : "");
      assert.deepEqual(result.usage, name === "none" ? null : USAGE);
    });
  }

  it("keeps the reply if a usage field changes its type", async () => {
    const { text, usage } = await oneTurn("[[fake:mixed_usage]]");
    assert.equal(text, "one\n\ntwo");
    assert.deepEqual(usage, { a: { c: 2 }, b: 2 });
  });

  it("reads content that is text instead of a list", async () => {
    assert.equal((await oneTurn("[[fake:text_content]]")).text, "fake reply");
  });

  it("reports a tool that ends the run", async () => {
    const result = await oneTurn("[[fake:tool_use]]");
    assert.equal(result.failure, null);
    assert.equal(result.stopReason, "toolUse");
    assert.equal(result.text, "calling a tool");
    assert.deepEqual(result.tools, [{ name: "bash", arguments: '{"command":"true"}', status: "completed" }]);
  });

  it("reports failed tools and sums the usage of all messages", () =>
    withFake({}, async ({ pi }) => {
      await setUp(pi);
      const progress: string[] = [];
      const result = await turn(pi, "[[fake:tool_fail]]", {
        onProgress: (p) => p.isToolTransition && progress.push(p.message),
      });
      const call = { name: "bash", arguments: '{"command":"false"}', status: "failed", error: "fake tool error" };
      assert.deepEqual(result.tools, [call, call]);
      assert.equal(result.toolCount, 2);
      assert.equal(result.text, "fake reply");
      assert.deepEqual(result.usage, USAGE_TWICE);
      assert.deepEqual(progress, ["bash (running)", "bash (failed)", "bash (running)", "bash (failed)"]);
    }));

  it("keeps only the redacted start of the arguments and the error text of a tool", () => {
    const key = "planted-value-1234";
    return withFake({ env: { FAKE_PI_API_KEY: key } }, async ({ pi }) => {
      process.env.RPC_TEST_KEY = key;
      try {
        await setUp(pi);
        const { tools } = await turn(pi, "[[fake:leak]]");
        assert.deepEqual([tools[0]!.arguments.length, tools[0]!.error!.length], [100, 200]);
        assert.doesNotMatch(JSON.stringify(tools), /plant/);
      } finally {
        delete process.env.RPC_TEST_KEY;
      }
    });
  });

  it("drops the text of a failed message once pi retries it", async () => {
    const result = await oneTurn("[[fake:retry]]");
    assert.equal(result.text, "fake reply");
    assert.equal(result.partial, "");
    assert.equal(result.failure, null);
    assert.deepEqual(result.usage, USAGE_TWICE);
  });

  it("settles a prompt that pi handled without a run", async () => {
    const result = await oneTurn("[[fake:handled]]");
    assert.equal(result.end, "settled");
    assert.equal(result.handled, true);
    assert.equal(result.stopReason, null);
    assert.equal(result.failure, null);
  });

  it("waits for the end of a compaction that a handled prompt started", () =>
    withFake({}, async ({ pi, commands }) => {
      await setUp(pi);
      assert.equal((await turn(pi, "[[fake:compact]]")).handled, true);
      const types = ["get_state", "prompt", "get_state", "get_state", "get_state"];
      assert.deepEqual(commands().map((c) => c.type), types);
    }));

  it("reads the run that a handled prompt started", async () => {
    const result = await oneTurn("[[fake:handled_run]]");
    assert.equal(result.handled, true);
    assert.equal(result.stopReason, "stop");
    assert.equal(result.text, "fake reply");
  });

  it("does not end a turn on the late agent_settled of an earlier run", () =>
    withFake({}, async ({ pi }) => {
      await setUp(pi);
      assert.equal((await turn(pi, "[[fake:late_settled]]")).handled, true);
      // `split` pauses in its reply. Events that arrive in one read would hide an early end.
      const result = await turn(pi, "[[fake:split]]");
      assert.equal(result.failure, null);
      assert.equal(result.text, "é😀 ok");
    }));

  it("reports that a handled prompt moved pi to another session", () =>
    withFake({}, async ({ pi }) => {
      const { sessionId } = await setUp(pi);
      const result = await turn(pi, "[[fake:moved]]");
      assert.equal(result.end, "settled");
      assert.match(result.state.sessionId, /./);
      assert.notEqual(result.state.sessionId, sessionId);
    }));

  it("reports a rejected prompt", async () => {
    const result = await oneTurn("[[fake:reject]]");
    assert.equal(result.end, "rejected");
    assert.deepEqual(result.failure, { kind: "rejected", text: "pi refused prompt: fake rejection" });
  });

  it("returns the partial text if pi exits, and refuses later calls", () =>
    withFake({}, async ({ pi }) => {
      await setUp(pi);
      const result = await turn(pi, "[[fake:exit]]");
      const failure = { kind: "exit", text: "pi exited with code 1: fake crash" };
      assert.equal(result.end, "exited");
      assert.equal(result.partial, "partial text");
      assert.equal(result.stopReason, null);
      assert.deepEqual(result.failure, failure);
      assert.deepEqual(await pi.setup({}), failure);
      assert.equal((await turn(pi, "hi")).end, "exited");
    }));

  it("joins characters that arrive in two parts", async () => {
    assert.equal((await oneTurn("[[fake:split]]")).text, "é😀 ok");
  });

  it("skips lines that are no records of pi and keeps them for the exit", () =>
    withFake({}, async ({ pi }) => {
      await setUp(pi);
      assert.equal((await turn(pi, "[[fake:bad_line]]")).text, "fake reply");
      const { failure } = await turn(pi, "[[fake:exit]]");
      assert.match(failure!.text, /this is not JSON\nnull\n\{"type":"message_end"\}[^]*fake crash/);
    }));

  it("ends the turn at a record above 64 MiB", () =>
    withFake({}, async ({ pi }) => {
      await setUp(pi);
      const result = await turn(pi, "[[fake:big_record]]");
      const failure = { kind: "too_large", text: "pi sent a record larger than 64 MiB." };
      assert.equal(result.end, "too_large");
      assert.deepEqual(result.failure, failure);
      assert.deepEqual(await pi.setup({}), failure);
    }));

  it("ends the turn at a reply above 4 MiB and keeps the text below it", async () => {
    const result = await oneTurn("[[fake:big_reply]]");
    assert.equal(result.end, "too_large");
    assert.deepEqual(result.failure, { kind: "too_large", text: "The reply is larger than 4 MiB." });
    assert.equal(result.partial.length, 4 * 1024 * 1024);
  });

  it("cancels a dialog, names it once and ignores a notice", () =>
    withFake({}, async ({ pi, commands }) => {
      await setUp(pi);
      const result = await turn(pi, "[[fake:dialog]]");
      assert.deepEqual(JSON.parse(result.text), { type: "extension_ui_response", id: "dialog-1", cancelled: true });
      assert.deepEqual(result.dialogs, ["Fake question?"]);
      assert.equal(commands().filter((c) => c.type === "extension_ui_response").length, 1);
      assert.deepEqual((await turn(pi, "hi")).dialogs, []);
    }));

  it("answers every dialog and keeps the start of the first 11 titles", () =>
    withFake({}, async ({ pi, commands }) => {
      await setUp(pi);
      const { dialogs } = await turn(pi, "[[fake:dialogs]]");
      assert.equal(dialogs.length, 11);
      assert.ok(dialogs.every((title) => title.length === 100));
      await until("50 answers", () => commands().filter((c) => c.type === "extension_ui_response").length === 50);
    }));

  it("throws without a setup", () =>
    withFake({}, async ({ pi }) => {
      await assert.rejects(turn(pi, "hi"), /needs a successful setup/);
    }));
});

describe("cancel", { concurrency: true }, () => {
  it("settles, returns the partial text and leaves a usable pi", () =>
    withFake({}, async ({ pi, commands }) => {
      await setUp(pi);
      const { result } = await abortedTurn(pi, "[[fake:hang]]");
      assert.equal(result.end, "settled");
      assert.equal(result.aborted, true);
      assert.equal(result.partial, "partial text");
      assert.equal(result.failure, null);
      assert.deepEqual(result.usage, USAGE);
      assert.deepEqual(commands().map((c) => c.type), ["get_state", "prompt", "clear_queue", "abort"]);
      const next = await turn(pi, "hi");
      assert.equal(next.aborted, false);
      assert.equal(next.text, "fake reply");
    }));

  it("gives up on a pi that ignores abort", () =>
    withFake({}, async ({ pi }) => {
      await setUp(pi);
      const { result, ms } = await abortedTurn(pi, "[[fake:ignore_abort]]");
      assert.equal(result.end, "unsettled");
      assert.equal(result.aborted, true);
      assert.equal(result.partial, "partial text");
      assert.equal(result.failure?.kind, "unsettled");
      assert.ok(ms >= 290 && ms < 1500, `took ${ms} ms`);
    }));

  it("does not trust the answer to abort while a command still runs", () =>
    withFake({ limits: { settleMs: 4000 } }, async ({ pi }) => {
      await setUp(pi);
      const { result, ms } = await abortedTurn(pi, "[[fake:slow_command]]", 100);
      assert.equal(result.end, "unsettled");
      assert.equal(result.aborted, true);
      assert.ok(ms < 1500, `took ${ms} ms`);
    }));

  it("cancels the run that a handled prompt started", () =>
    withFake({ limits: { settleMs: 2000 } }, async ({ pi }) => {
      await setUp(pi);
      const { result } = await abortedTurn(pi, "[[fake:handled_run]]", 100);
      assert.equal(result.end, "settled");
      assert.equal(result.aborted, true);
      assert.equal(result.handled, true);
    }));

  it("sends pi nothing more once a cancelled compaction has settled", () =>
    withFake({}, async ({ pi, commands }) => {
      await setUp(pi);
      const { result } = await abortedTurn(pi, "[[fake:compact]]", 50);
      assert.equal(result.end, "settled");
      const sent = commands().length;
      await sleep(250);
      assert.equal(commands().length, sent);
    }));

  it("sends no prompt if the signal is already aborted", () =>
    withFake({}, async ({ pi, commands }) => {
      await setUp(pi);
      const result = await turn(pi, "hi", { signal: AbortSignal.abort() });
      assert.equal(result.end, "settled");
      assert.equal(result.aborted, true);
      assert.deepEqual(commands().map((c) => c.type), ["get_state"]);
    }));
});

// Without concurrency: the tests count every Buffer.concat and all buffer memory of this process.
describe("stray output", () => {
  it("copies each stray line a bounded number of times", async (t) => {
    // This count ends shortly after a move of the kept part, so a wrong move shows in the result.
    const lines = 23_000;
    const printed = Array.from({ length: lines }, (_, i) => `stray line number ${i}\n`).join("");
    const concat = Buffer.concat;
    let copied = 0;
    const mock = t.mock.method(Buffer, "concat", (...args: Parameters<typeof concat>) => {
      const result = concat(...args);
      copied += result.length;
      return result;
    });
    const script = `process.stdout.write(Array.from({ length: ${lines} }, (_, i) => "stray line number " + i + "\\n").join(""))`;
    const { output } = await start([process.execPath, "-e", script], [], "/").exited;
    assert.ok(mock.mock.callCount() >= lines, `${mock.mock.callCount()} calls`);
    assert.ok(copied < 2 * printed.length, `copied ${copied} bytes`);
    assert.ok(output.length > 65_000, String(output.length));
    assert.ok(printed.trimEnd().endsWith(output), output.slice(0, 100));
  });

  it("keeps the end of a line that is larger than the kept output", async () => {
    const script = 'console.log("x".repeat(300000) + " end")';
    assert.equal((await start([process.execPath, "-e", script], [], "/").exited).output, "end");
  });

  it("holds no buffer for a process without output", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    gc();
    const before = process.memoryUsage().arrayBuffers;
    const isSmall = () => process.memoryUsage().arrayBuffers - before < 5_000_000;
    const all = Array.from({ length: 100 }, () => start(["echo", "stray"], [], "/"));
    assert.ok(isSmall(), "a process holds a buffer before its first output");
    for (const { exited } of all) assert.equal((await exited).output, "stray");
  });
});
