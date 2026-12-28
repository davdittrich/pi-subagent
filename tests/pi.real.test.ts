// The installed pi against tests/mock-openai.mjs on 127.0.0.1: no key, no network, no cost.
// pi gets a throwaway HOME and configuration. Skipped without pi, unless PI_SUBAGENT_REQUIRE_PI=1 is set.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import * as helper from "./mcp-helper.js";
import { alive, until, withMcpClient, withTmpDir, type Args } from "./mcp-helper.js";
// @ts-expect-error plain .mjs without types
import { startMock } from "./mock-openai.mjs";

const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;
const skip = !hasPi && process.env.PI_SUBAGENT_REQUIRE_PI !== "1" && "pi is not on PATH";

// --- fixtures ---

// A model whose key comes from a variable that nobody sets, which is how a lost key looks.
const NO_KEY = "$PI_REAL_TEST_UNSET";

const providers = (url: string, goneKey = "dummy"): Record<string, unknown> => {
  const api = "openai-completions";
  const thinks = { reasoning: true };
  return {
    mock: {
      baseUrl: url,
      api,
      apiKey: "dummy",
      models: [
        { id: "mock-model" },
        { id: "think-model", name: "Deep Thinker", ...thinks },
        // Without "low", so pi changes that level when it switches to this model.
        { id: "think-b", ...thinks, thinkingLevelMap: { low: null, max: "max" } },
      ],
    },
    twin: { baseUrl: url, api, apiKey: "dummy", models: [{ id: "mock-model" }] },
    gone: { baseUrl: url, api, apiKey: goneKey, models: [{ id: "g-model" }] },
    // Nothing listens on port 1.
    down: { baseUrl: "http://127.0.0.1:1/v1", api, apiKey: "dummy", models: [{ id: "d-model" }] },
  };
};

const EXTENSION = `export default function (pi) {
  pi.registerTool({ name: "fin", label: "fin", description: "finish", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "done" }], details: undefined, terminate: true }) });
  pi.registerCommand("indep", { description: "starts a run", handler: async () => { pi.sendUserMessage("from the command"); } });
  pi.registerCommand("move", { description: "leaves the session", handler: async (args, ctx) => {
    if (args === "new") await ctx.newSession();
    else if (args === "fork") await ctx.fork(ctx.sessionManager.getEntries().find((e) => e.message?.role === "user").id);
    else await ctx.switchSession(args);
    moved();
  } });
  let moved = () => {};
  const move = () => pi.sendUserMessage("/move new", { expandPromptTemplates: true });
  // pi waits for this handler before it reads its input.
  if (process.env.PROBE_MOVE === "start") pi.on("session_start", ({ reason }) => reason === "startup" && new Promise((resolve) => { moved = resolve; move(); }));
  if (process.env.PROBE_MOVE === "late") pi.on("agent_settled", move);
  const swap = async (ctx) => { await pi.setModel(ctx.modelRegistry.find("mock", "think-model")); pi.setThinkingLevel("high"); };
  pi.registerCommand("swap", { description: "changes the model", handler: async (_args, ctx) => swap(ctx) });
  pi.on("tool_execution_end", async (event, ctx) => { if (event.toolName === "read") await swap(ctx); });
}
`;

const STUCK_EXTENSION = 'export default function (pi) { pi.on("session_shutdown", () => new Promise(() => {})); }\n';

// An MCP server with a tool named pi_run and another one. "stubborn" ignores SIGTERM and the end of its input.
const MCP_SERVER = `import fs from "node:fs";
import readline from "node:readline";
const [, , pidFile, stubborn] = process.argv;
fs.appendFileSync(pidFile, process.pid + "\\n");
if (stubborn) { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); }
const tool = (name) => ({ name, description: name, inputSchema: { type: "object", properties: { value: { type: "string" } } } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result =
    method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1" } }
    : method === "tools/list" ? { tools: [tool("pi_run"), tool("echo")] }
    : method === "tools/call" ? { content: [{ type: "text", text: "echo:" + params.arguments.value }] }
    : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

interface MockRequest {
  name: string;
  tools: string[];
  lastText: string;
  closed: boolean;
  body: { model: string; reasoning_effort?: string; messages: Array<Record<string, unknown>> };
}

interface World {
  dir: string;
  cwd: string;
  agentDir: string;
  env: Record<string, string>;
  mock: { url: string; requests: MockRequest[] };
  /** Writes a file under the agent directory; an object is written as JSON. */
  agentFile: (name: string, content: unknown) => void;
  /** One entry per pi process that the server started: its ID and its arguments. */
  starts: () => Array<{ pid: number; args: string }>;
}

const lines = (file: string): string[] => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

async function inWorld(
  opts: { settings?: Record<string, unknown>; onRequest?: (r: MockRequest) => unknown },
  fn: (w: World) => Promise<void>,
): Promise<void> {
  await withTmpDir("pi-real-", async (tmp) => {
    const dir = fs.realpathSync(tmp);
    const agentDir = path.join(dir, "agent");
    const cwd = path.join(dir, "wd");
    fs.mkdirSync(agentDir);
    fs.mkdirSync(cwd);
    const agentFile = (name: string, content: unknown) => {
      fs.mkdirSync(path.dirname(path.join(agentDir, name)), { recursive: true });
      fs.writeFileSync(path.join(agentDir, name), typeof content === "string" ? content : JSON.stringify(content));
    };
    const mock = await startMock({ onRequest: opts.onRequest });
    agentFile("models.json", { providers: providers(mock.url) });
    agentFile("settings.json", {
      defaultProvider: "mock",
      defaultModel: "mock-model",
      retry: { maxRetries: 1, baseDelayMs: 10 },
      ...opts.settings,
    });
    const startLog = path.join(dir, "pi-starts.log");
    const env = {
      HOME: dir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      // The installed pi behind a wrapper that records each start; `exec` keeps the process ID.
      PI_SUBAGENT_PI_CMD: JSON.stringify(["sh", "-c", 'echo "$$ $*" >> "$0"; exec pi "$@"', startLog]),
    };
    const starts = () => lines(startLog).map((l) => ({ pid: Number(l.split(" ")[0]), args: l.slice(l.indexOf(" ") + 1) }));
    try {
      await fn({ dir, cwd, agentDir, env, mock, agentFile, starts });
    } finally {
      // A failed test must leave no process behind.
      const pids = [...starts().map((s) => s.pid), ...lines(path.join(dir, "mcp.pids")).map(Number), ...lines(path.join(cwd, "mock-sleep.pid")).map(Number)];
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
      await mock.close();
    }
  });
}

const call = (client: Client, w: World, args: Args, signal?: AbortSignal) => helper.call(client, { cwd: w.cwd, ...args }, signal);
const ok = (client: Client, w: World, args: Args) => helper.ok(client, { cwd: w.cwd, ...args });
const fails = (client: Client, w: World, args: Args, code: string) => helper.fails(client, { cwd: w.cwd, ...args }, code);

// Waits for a state that only a running call can reach, and fails with the call's result if it ends first.
async function whileRunning(running: Promise<unknown>, what: string, check: () => boolean): Promise<void> {
  let ended: string | undefined;
  running.then(
    (r) => (ended = JSON.stringify(r)),
    (e) => (ended = String(e)),
  );
  await until(what, () => check() || ended !== undefined, 10_000);
  assert.ok(check(), `the call ended before ${what}: ${ended}`);
}

const connect = (w: World, fn: (client: Client) => Promise<void>, extra: Record<string, string> = {}) =>
  withMcpClient({ ...w.env, ...extra }, fn);

const mcpServer = (w: World, ...flags: string[]) => {
  w.agentFile("probe-mcp.mjs", MCP_SERVER);
  w.agentFile("mcp.json", {
    mcpServers: {
      probe: {
        command: process.execPath,
        args: [path.join(w.agentDir, "probe-mcp.mjs"), path.join(w.dir, "mcp.pids"), ...flags],
        exposure: "direct",
      },
    },
  });
};

const READ_ONLY_TOOLS = ["find", "grep", "ls", "read"];
const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const sessionFile = (w: World, id: string): string => {
  const root = path.join(w.agentDir, "sessions");
  const file = (fs.readdirSync(root, { recursive: true }) as string[]).find((f) => f.endsWith(`${id}.jsonl`));
  assert.ok(file, `no session file for ${id}`);
  return path.join(root, file);
};
// Without a key, pi does not list the model, and it continues a stored session with another one.
const loseKey = (w: World) => w.agentFile("models.json", { providers: providers(w.mock.url, NO_KEY) });
// Every call starts a new pi.
const NO_POOL = { PI_SUBAGENT_IDLE_PROCESSES: "0" };
const TEST = { timeout: 60_000 };

// --- tests ---

describe("pi_run against the real pi", { skip, concurrency: 4 }, () => {
  // Contract

  it("returns the reply of the model with a session_id", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const result = await ok(client, w, { prompt: "What is in this folder?" });
        assert.equal(result.response, "mock-text-reply");
        assert.equal(result.model, "mock/mock-model");
        assert.equal(result.thought_level, "off");
        assert.equal(result.auth_method, "configured");
        assert.equal(result.stop_reason, "stop");
        assert.equal(result.tool_calls_count, 0);
        assert.equal(result.usage.totalTokens, 16);
        assert.equal(typeof result.duration_ms, "number");
        sessionFile(w, result.session_id);
        assert.equal(w.mock.requests.length, 1);
        assert.match(w.mock.requests[0]!.lastText, /What is in this folder\?/);
        assert.ok(w.mock.requests[0]!.tools.includes("bash"));
      }),
    ));

  it("returns tool_calls only with verbose", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        fs.writeFileSync(path.join(w.cwd, "mock-in.txt"), "alpha\n");
        const quiet = await ok(client, w, { prompt: "[[mock:read]]" });
        assert.equal(quiet.response, "mock-final-after-tool");
        assert.equal(quiet.tool_calls_count, 1);
        assert.equal(quiet.tool_calls, undefined);
        const loud = await ok(client, w, { prompt: "[[mock:read]]", verbose: true });
        assert.deepEqual(loud.tool_calls, [{ kind: "read", title: '{"path":"mock-in.txt"}', status: "completed" }]);
      }),
    ));

  it("asks for a digest only when the call does", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        await ok(client, w, { prompt: "plain" });
        await ok(client, w, { prompt: "short", digest: true });
        const [plain, digest] = w.mock.requests.map((r) => JSON.stringify(r.body.messages));
        assert.doesNotMatch(plain!, /OUTPUT CONTRACT \(digest\)/);
        assert.match(digest!, /OUTPUT CONTRACT \(digest\)/);
      }),
    ));

  it("checks the reply against json_schema", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const good = await ok(client, w, { prompt: "[[mock:json_ok]]", json_schema: SCHEMA });
        assert.deepEqual(good.structured_output, { answer: "yes" });
        assert.match(JSON.stringify(w.mock.requests[0]!.body.messages), /OUTPUT CONTRACT \(json\)/);
        const bad = await fails(client, w, { prompt: "[[mock:json_bad]]", json_schema: SCHEMA }, "schema_mismatch");
        assert.ok(bad.session_id);
      }),
    ));

  // Models

  it("restores the model and its level after an unsupported level", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const first = await ok(client, w, { prompt: "one", model: "mock/think-model", thought_level: "low" });
        assert.equal(first.thought_level, "low");
        const session_id = first.session_id;
        await fails(client, w, { prompt: "two", session_id, model: "mock/think-b", thought_level: "low" }, "invalid_request");
        assert.equal(w.mock.requests.length, 1);
        const after = await ok(client, w, { prompt: "three", session_id });
        assert.equal(after.model, "mock/think-model");
        assert.equal(after.thought_level, "low");
        assert.equal(w.mock.requests[1]!.body.model, "think-model");
        assert.equal(w.mock.requests[1]!.body.reasoning_effort, "low");
      }),
    ));

  it("sends no prompt for a session whose model lost its key, until a call names a model", TEST, () =>
    inWorld({}, (w) =>
      connect(
        w,
        async (client) => {
          const { session_id } = await ok(client, w, { prompt: "one", model: "gone/g-model" });
          const kept = await ok(client, w, { prompt: "two", session_id });
          assert.equal(kept.model, "gone/g-model");
          loseKey(w);
          await fails(client, w, { prompt: "three", session_id }, "model_not_found");
          assert.equal(w.mock.requests.length, 2);
          // No usable earlier model: the failed level leaves the session on the named one.
          await fails(client, w, { prompt: "four", session_id, model: "mock/think-model", thought_level: "xhigh" }, "invalid_request");
          assert.equal(w.mock.requests.length, 2);
          const after = await ok(client, w, { prompt: "five", session_id });
          assert.equal(after.model, "mock/think-model");
          assert.equal(w.mock.requests[2]!.body.model, "think-model");
        },
        NO_POOL,
      ),
    ));

  it("takes the model of the active branch, not the last one in the session file", TEST, () =>
    inWorld({}, (w) =>
      connect(
        w,
        async (client) => {
          const { session_id } = await ok(client, w, { prompt: "one" });
          const file = sessionFile(w, session_id);
          const leaf = JSON.parse(lines(file).at(-1)!).id as string;
          await ok(client, w, { prompt: "MARKER_TWO", session_id, model: "gone/g-model" });
          loseKey(w);
          await fails(client, w, { prompt: "three", session_id }, "model_not_found");
          // What `/tree` leaves: a new entry that hangs on the end of the first turn.
          const entry = { type: "thinking_level_change", id: "aaaaaaa1", parentId: leaf, timestamp: new Date().toISOString(), thinkingLevel: "off" };
          fs.appendFileSync(file, JSON.stringify(entry) + "\n");
          const after = await ok(client, w, { prompt: "four", session_id });
          assert.equal(after.model, "mock/mock-model");
          const sent = JSON.stringify(w.mock.requests.at(-1)!.body.messages);
          assert.doesNotMatch(sent, /MARKER_TWO/);
        },
        NO_POOL,
      ),
    ));

  it("reports the level of a new model that a call names alone, and warns if the model has none", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const first = await ok(client, w, { prompt: "one", model: "mock/think-model", thought_level: "high" });
        assert.equal(first.thought_level, "high");
        const second = await ok(client, w, { prompt: "two", session_id: first.session_id, model: "mock/mock-model" });
        assert.equal(second.model, "mock/mock-model");
        assert.equal(second.thought_level, "off");
        const third = await ok(client, w, { prompt: "three", session_id: first.session_id, thought_level: "high" });
        assert.equal(third.thought_level, "off");
        assert.match(third.warnings.join(), /^thought_level "high" was ignored/);
      }),
    ));

  it("matches a model by ID, name or part, rejects an ambiguous one and keeps pi's defaults", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const settings = () => fs.readFileSync(path.join(w.agentDir, "settings.json"), "utf8");
        const before = settings();
        for (const [model, expected] of [
          ["twin/mock-model", "twin/mock-model"],
          ["think-b", "mock/think-b"],
          ["Deep Thinker", "mock/think-model"],
          ["eep think", "mock/think-model"],
        ]) {
          const result = await ok(client, w, { prompt: "hi", model, thought_level: "off" });
          assert.equal(result.model, expected, model);
        }
        const sent = w.mock.requests.length;
        for (const model of ["mock-model", "no-such-model"]) {
          const error = await fails(client, w, { prompt: "hi", model }, "model_not_found");
          assert.match(error.message, /mock\/mock-model/);
          assert.match(error.message, /twin\/mock-model/);
        }
        assert.equal(w.mock.requests.length, sent);
        assert.equal(settings(), before);
      }),
    ));

  // Setup

  it("gives a read-only session only read, grep, find and ls", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const out = path.join(w.cwd, "mock-out.txt");
        await ok(client, w, { prompt: "[[mock:write]]" });
        assert.equal(fs.readFileSync(out, "utf8"), "mock-written\n");
        fs.rmSync(out);
        await ok(client, w, { prompt: "[[mock:write]]", read_only: true });
        assert.ok(!fs.existsSync(out));

        // Also when the user's settings enable nothing but the shell.
        w.agentFile("settings.json", { defaultProvider: "mock", defaultModel: "mock-model", defaultTools: ["bash"] });
        await ok(client, w, { prompt: "write access" });
        assert.deepEqual(w.mock.requests.at(-1)!.tools, ["bash"]);
        await ok(client, w, { prompt: "read only", read_only: true });
        assert.deepEqual([...w.mock.requests.at(-1)!.tools].sort(), READ_ONLY_TOOLS);
      }),
    ));

  it("gives a session its tools back when a later call allows them", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const offered = async (args: Args) => {
          const { session_id } = await ok(client, w, { prompt: "[[mock:ok]]", ...args });
          return { session_id, tools: w.mock.requests.at(-1)!.tools };
        };
        for (const limit of [{ deny_exec: true }, { read_only: true }]) {
          const limited = await offered(limit);
          assert.ok(!limited.tools.includes("bash"), `${limited.tools}`);
          const { tools } = await offered({ session_id: limited.session_id, read_only: false });
          for (const name of ["bash", "edit", "write"]) assert.ok(tools.includes(name), `${JSON.stringify(limit)}: ${tools}`);
        }
        // Without a limit, the tools stay those of the user's settings.
        w.agentFile("settings.json", { defaultProvider: "mock", defaultModel: "mock-model", defaultTools: ["read"] });
        const { session_id } = await offered({});
        const { pid } = w.starts().at(-1)!;
        process.kill(pid);
        // A zombie does not count: the server must have collected the process.
        await until("the end of pi", () => !fs.existsSync(`/proc/${pid}`), 10_000);
        assert.deepEqual((await offered({ session_id })).tools, ["read"]);
      }),
    ));

  it("sends the user's AGENTS.md and the named skills to the model", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        w.agentFile("AGENTS.md", "MARKER_USER_CONTEXT\n");
        w.agentFile("skills/marky/SKILL.md", "---\nname: marky\ndescription: Test skill\n---\nMARKER_SKILL_BODY\n");
        w.agentFile("skills/second/SKILL.md", "---\nname: second\ndescription: Test skill\n---\nMARKER_SECOND_BODY\n");
        await ok(client, w, { prompt: "without" });
        await ok(client, w, { prompt: "with", skill: "marky, plugin:second" });
        const [without, with_] = w.mock.requests.map((r) => JSON.stringify(r.body.messages));
        assert.match(without!, /MARKER_USER_CONTEXT/);
        assert.doesNotMatch(without!, /MARKER_SKILL_BODY/);
        assert.match(with_!, /MARKER_USER_CONTEXT/);
        assert.match(with_!, /MARKER_SKILL_BODY.*MARKER_SECOND_BODY/);
      }),
    ));

  it("rejects an unknown skill before the model call and keeps the session's model", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const { session_id } = await ok(client, w, { prompt: "one" });
        const error = await fails(client, w, { prompt: "two", session_id, skill: "nope", model: "mock/think-model" }, "invalid_request");
        assert.match(error.message, /^SKILL_NOT_FOUND/);
        assert.equal(w.mock.requests.length, 1);
        const after = await ok(client, w, { prompt: "three", session_id });
        assert.equal(after.model, "mock/mock-model");
      }),
    ));

  // Resources and speed

  it("leaves no pi process after the client disconnects", TEST, () =>
    inWorld({}, async (w) => {
      await connect(w, async (client) => {
        const { session_id } = await ok(client, w, { prompt: "one" });
        await ok(client, w, { prompt: "two", session_id });
        assert.equal(w.starts().length, 1);
        assert.ok(alive(w.starts()[0]!.pid), "the idle process is gone before the disconnect");
      });
      await until("the end of pi", () => !alive(w.starts()[0]!.pid), 4000);
    }));

  it("keeps the model and the thinking level over a restart of pi", TEST, () =>
    inWorld({}, (w) =>
      connect(
        w,
        async (client) => {
          const { session_id } = await ok(client, w, { prompt: "one", model: "mock/think-model", thought_level: "high" });
          const after = await ok(client, w, { prompt: "two", session_id });
          assert.equal(w.starts().length, 2);
          assert.equal(after.model, "mock/think-model");
          assert.equal(after.thought_level, "high");
          assert.equal(w.mock.requests[1]!.body.reasoning_effort, "high");
        },
        NO_POOL,
      ),
    ));

  it("sends the same prompt start in a follow-up on the live process", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const { session_id } = await ok(client, w, { prompt: "one" });
        await ok(client, w, { prompt: "two", session_id });
        assert.equal(w.starts().length, 1);
        const [first, second] = w.mock.requests;
        assert.deepEqual(second!.body.messages.slice(0, first!.body.messages.length), first!.body.messages);
        assert.deepEqual(second!.tools, first!.tools);
      }),
    ));

  // Sessions

  it("resumes a session after an idle stop", TEST, () =>
    inWorld({}, (w) =>
      connect(
        w,
        async (client) => {
          const { session_id } = await ok(client, w, { prompt: "remember MARKER_ONE" });
          await until("the idle stop", () => !alive(w.starts()[0]!.pid), 10_000);
          const after = await ok(client, w, { prompt: "two", session_id });
          assert.equal(after.session_id, session_id);
          assert.equal(w.starts().length, 2);
          assert.match(w.starts()[1]!.args, /--session /);
          assert.match(JSON.stringify(w.mock.requests[1]!.body.messages), /MARKER_ONE/);
        },
        { PI_SUBAGENT_IDLE_MS: "200" },
      ),
    ));

  it("resumes a session read-only after a server restart", TEST, () =>
    inWorld({}, async (w) => {
      let session_id = "";
      await connect(w, async (client) => {
        session_id = (await ok(client, w, { prompt: "remember MARKER_ONE" })).session_id;
      });
      await connect(w, async (client) => {
        const after = await ok(client, w, { prompt: "two", session_id });
        assert.equal(after.session_id, session_id);
        assert.match(JSON.stringify(w.mock.requests[1]!.body.messages), /MARKER_ONE/);
        assert.deepEqual([...w.mock.requests[1]!.tools].sort(), READ_ONLY_TOOLS);
      });
    }));

  it("returns pi's session message for an unknown ID and for another directory, and refuses a part or a path of an ID", TEST, () =>
    inWorld({}, async (w) => {
      let session_id = "";
      await connect(w, async (client) => {
        session_id = (await ok(client, w, { prompt: "one" })).session_id;
      });
      const other = path.join(w.dir, "other");
      fs.mkdirSync(other);
      await connect(w, async (client) => {
        const unknown = await fails(client, w, { prompt: "x", session_id: "0000dead-beef" }, "invalid_request");
        assert.match(unknown.message, /No session found matching/);
        const moved = await fails(client, w, { prompt: "x", session_id, cwd: other }, "invalid_request");
        assert.match(moved.message, /Session found in different project/);
        assert.match(moved.hint, /as cwd/);
        // pi itself accepts the first characters of an ID.
        await fails(client, w, { prompt: "x", session_id: session_id.slice(0, 8) }, "invalid_request");
        const started = w.starts().length;
        await fails(client, w, { prompt: "x", session_id: sessionFile(w, session_id) }, "invalid_request");
        assert.equal(w.starts().length, started, "a path as ID started pi");
        assert.equal(w.mock.requests.length, 1);
      });
    }));

  it("runs two sessions at once", TEST, () => {
    // Neither reply is sent before both requests have arrived.
    let arrived = 0;
    let release = () => {};
    const both = new Promise<void>((r) => (release = r));
    return inWorld(
      {
        onRequest: () => {
          if (++arrived === 2) release();
          return both;
        },
      },
      (w) =>
        connect(w, async (client) => {
          const [a, b] = await Promise.all([ok(client, w, { prompt: "alpha" }), ok(client, w, { prompt: "beta" })]);
          assert.notEqual(a.session_id, b.session_id);
          assert.equal(w.starts().length, 2);
        }),
    );
  });

  // Cancel

  it("aborts a cancelled turn and keeps the process for the next one", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const { session_id } = await ok(client, w, { prompt: "one" });
        const abort = new AbortController();
        const running = call(client, w, { prompt: "[[mock:stall]]", session_id }, abort.signal);
        await whileRunning(running, "the model request", () => w.mock.requests.length === 2);
        assert.equal(w.mock.requests[1]!.closed, false);
        abort.abort();
        await assert.rejects(running);
        await until("the end of the model request", () => w.mock.requests[1]!.closed, 10_000);
        // The server can still be finishing the cancelled turn.
        let next = await call(client, w, { prompt: "three", session_id });
        for (let i = 0; i < 100 && "error_code" in next.result && next.result.error_code === "session_busy"; i++) {
          await sleep(50);
          next = await call(client, w, { prompt: "three", session_id });
        }
        assert.ok(!next.isError, JSON.stringify(next.result));
        assert.equal(w.starts().length, 1);
      }),
    ));

  it("returns the partial text on a timeout and accepts the next prompt", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const error = await fails(client, w, { prompt: "[[mock:stall]]", timeout_ms: 3000 }, "timeout");
        assert.equal(error.partial_response, "mock-partial-text");
        const after = await ok(client, w, { prompt: "two", session_id: error.session_id });
        assert.equal(after.response, "mock-text-reply");
      }),
    ));

  it("stops the shell command of a turn that it aborts", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        const pidFile = path.join(w.cwd, "mock-sleep.pid");
        const running = fails(client, w, { prompt: "[[mock:sleep]]", timeout_ms: 4000 }, "timeout");
        await whileRunning(running, "the shell command", () => lines(pidFile).length === 1);
        const shell = Number(lines(pidFile)[0]);
        assert.ok(alive(shell));
        await running;
        await until("the end of the shell command", () => !alive(shell), 1000);
        assert.ok(alive(w.starts()[0]!.pid), "pi was stopped instead of aborted");
      }),
    ));

  // Each set-up makes pi outlive the first SIGTERM: a stubborn MCP server for 2.5 s, a stuck extension until the second one.
  for (const [what, setUp] of [
    ["an MCP server that ignores SIGTERM", (w: World) => mcpServer(w, "stubborn")],
    ["an extension that needs a second SIGTERM", (w: World) => w.agentFile("extensions/stuck.ts", STUCK_EXTENSION)],
  ] as const) {
    it(`ends pi and its shell within 3.5 s of a disconnect, with ${what}`, TEST, () =>
      inWorld({}, (w) =>
        connect(w, async (client) => {
          const { session_id } = await ok(client, w, { prompt: "one", read_only: true });
          // The change to read-write restarts pi, which then loads the set-up.
          setUp(w);
          const pidFile = path.join(w.cwd, "mock-sleep.pid");
          const running = ok(client, w, { prompt: "[[mock:sleep]]", session_id, read_only: false });
          await whileRunning(running, "the shell command", () => lines(pidFile).length === 1);
          running.catch(() => {});
          const shell = Number(lines(pidFile)[0]);
          const pi = w.starts().at(-1)!.pid;
          assert.ok(alive(shell) && alive(pi));
          const closed = client.close();
          // 3.5 s by the design, and 0.2 s for the server to see the disconnect and for this test to see the end.
          await until("the end of pi and of the shell command", () => !alive(pi) && !alive(shell), 3700);
          await closed;
        }),
      ));
  }

  // Errors

  for (const [name, code] of [
    ["e401", "auth_required"],
    ["e429", "quota_exhausted"],
  ] as const) {
    it(`maps the model error of ${name} to ${code}`, TEST, () =>
      inWorld({}, (w) =>
        connect(w, async (client) => {
          const error = await fails(client, w, { prompt: `[[mock:${name}]]` }, code);
          assert.match(error.message, new RegExp(name.slice(1)));
          assert.ok(error.session_id);
          // pi retries a rate limit once, by the settings of this test, and a refused key not at all.
          assert.equal(w.mock.requests.length, name === "e429" ? 2 : 1);
        }),
      ));
  }

  it("names the model server when it is down", TEST, () =>
    inWorld({ settings: { defaultProvider: "down", defaultModel: "d-model" } }, (w) =>
      connect(w, async (client) => {
        const error = await fails(client, w, { prompt: "hi" }, "protocol_error");
        assert.equal(error.hint, "Check that the model server runs.");
        assert.equal(w.mock.requests.length, 0);
      }),
    ));

  it("returns model_not_found when pi has no model", TEST, () =>
    inWorld({ settings: { defaultProvider: undefined, defaultModel: undefined } }, (w) =>
      connect(w, async (client) => {
        w.agentFile("models.json", { providers: {} });
        await fails(client, w, { prompt: "hi" }, "model_not_found");
        assert.equal(w.mock.requests.length, 0);
      }),
    ));

  it("returns protocol_error for a broken extension", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        w.agentFile("extensions/broken.ts", "export default function (pi) {\n");
        const error = await fails(client, w, { prompt: "hi" }, "protocol_error");
        assert.match(error.message, /broken\.ts/);
        assert.equal(w.mock.requests.length, 0);
      }),
    ));

  it("succeeds with a warning when a tool ends the run", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        w.agentFile("extensions/probe.ts", EXTENSION);
        const result = await ok(client, w, { prompt: "[[mock:fin]]" });
        assert.equal(result.stop_reason, "toolUse");
        assert.equal(result.tool_calls_count, 1);
        assert.match(result.warnings.join("\n"), /\bfin\b/);
        assert.equal(w.mock.requests.length, 1);
      }),
    ));

  // pi runs a command only if the prompt is one, and the first turn adds hints. So both commands run in a follow-up.
  it("returns the reply of a run that an extension command starts", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        w.agentFile("extensions/probe.ts", EXTENSION);
        const { session_id } = await ok(client, w, { prompt: "one" });
        const result = await ok(client, w, { prompt: "/indep", session_id });
        assert.equal(result.response, "mock-text-reply");
        assert.equal(result.stop_reason, "stop");
        assert.equal(w.mock.requests[1]!.lastText, "from the command");
      }),
    ));

  it("keeps pi on its session when an extension command would move it", TEST, () =>
    inWorld({}, (w) =>
      connect(
        w,
        async (client) => {
          w.agentFile("extensions/probe.ts", EXTENSION);
          const other = await ok(client, w, { prompt: "other" });
          const { session_id } = await ok(client, w, { prompt: "one" });
          for (const to of ["new", "fork", sessionFile(w, other.session_id)]) {
            const result = await ok(client, w, { prompt: `/move ${to}`, session_id });
            assert.equal(result.stop_reason, "handled");
            assert.match(result.warnings.join("\n"), /refused to leave this session/);
          }
          await ok(client, w, { prompt: "two", session_id });
          assert.match(fs.readFileSync(sessionFile(w, session_id), "utf8"), /"two"/);
          assert.equal(w.starts().length, 2);
        },
        { PI_SUBAGENT_IDLE_PROCESSES: "2" },
      ),
    ));

  it("keeps pi on its session when an extension would move it after the turn", TEST, () =>
    inWorld({}, (w) =>
      connect(
        w,
        async (client) => {
          w.agentFile("extensions/probe.ts", EXTENSION);
          const first = await ok(client, w, { prompt: "one" });
          const { session_id } = first;
          // The move comes after the turn. Without the refusal, it took less than 0.5 s.
          await sleep(1000);
          const second = await ok(client, w, { prompt: "two", session_id });
          assert.match(fs.readFileSync(sessionFile(w, session_id), "utf8"), /"two"/);
          // The refusal can still arrive before the first result leaves.
          assert.match([first, second].flatMap((r) => r.warnings ?? []).join("\n"), /refused to leave this session/);
        },
        { PROBE_MOVE: "late" },
      ),
    ));

  it("starts pi when an extension would move it at the start", TEST, () =>
    inWorld({}, (w) =>
      connect(
        w,
        async (client) => {
          w.agentFile("extensions/probe.ts", EXTENSION);
          const result = await ok(client, w, { prompt: "one" });
          assert.match(result.warnings.join("\n"), /refused to leave this session/);
          assert.match(fs.readFileSync(sessionFile(w, result.session_id), "utf8"), /one/);
        },
        { PROBE_MOVE: "start" },
      ),
    ));

  for (const [what, prompt] of [
    ["a command", "/swap"],
    ["an event handler", "[[mock:read]]"],
  ] as const) {
    it(`reports the model and the level that ${what} of an extension sets, also in the next call`, TEST, () =>
      inWorld({}, (w) =>
        connect(w, async (client) => {
          w.agentFile("extensions/probe.ts", EXTENSION);
          const { session_id, model } = await ok(client, w, { prompt: "one" });
          assert.equal(model, "mock/mock-model");
          for (const next of [prompt, "three"]) {
            const result = await ok(client, w, { prompt: next, session_id });
            assert.equal(result.model, "mock/think-model", next);
            assert.equal(result.thought_level, "high", next);
          }
          assert.equal(w.mock.requests.at(-1)!.body.model, "think-model");
          // The rollback of a refused call returns to them too.
          await fails(client, w, { prompt: "four", session_id, model: "mock/think-b", thought_level: "xhigh" }, "invalid_request");
          const last = await ok(client, w, { prompt: "five", session_id });
          assert.deepEqual([last.model, last.thought_level], ["mock/think-model", "high"]);
        }),
      ));
  }

  // Loop

  it("offers the other tools of an MCP server but not its pi_run", TEST, () =>
    inWorld({}, (w) =>
      connect(w, async (client) => {
        mcpServer(w);
        for (const read_only of [false, true]) {
          await ok(client, w, { prompt: "[[mock:mcp]]", read_only });
          const [offer, final] = w.mock.requests.slice(-2);
          assert.ok(offer!.tools.includes("mcp__probe__echo"), `${offer!.tools}`);
          assert.ok(!offer!.tools.includes("mcp__probe__pi_run"), `${offer!.tools}`);
          assert.match(final!.lastText, /echo:mock-mcp-value/);
        }
      }),
    ));
});

// Outside the group above, so that no other pi starts at the same time.
it("answers after a restart of pi without a wait for the old one, with the same prompt start", { ...TEST, skip }, () =>
  inWorld({}, (w) =>
    connect(
      w,
      async (client) => {
        const { session_id } = await ok(client, w, { prompt: "one" });
        const after = await ok(client, w, { prompt: "two", session_id });
        assert.equal(w.starts().length, 2);
        // It takes about 0.2 s. A wait for a pi that does not end would add 3 s.
        assert.ok(after.duration_ms < 3000, `${after.duration_ms} ms`);
        const [first, second] = w.mock.requests;
        assert.deepEqual(second!.body.messages.slice(0, first!.body.messages.length), first!.body.messages);
        assert.deepEqual(second!.tools, first!.tools);
      },
      NO_POOL,
    ),
  ));
