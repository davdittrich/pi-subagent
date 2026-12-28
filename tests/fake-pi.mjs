// A scripted stand-in for `pi --mode rpc`. pi.real.test.ts proves what this file only assumes.
//
// FAKE_PI_LOG       file that gets one JSON line {pid, args} per start and one {pid, command} per record on stdin
// FAKE_PI_SESSIONS  directory of the session files <id>.jsonl; without it pi stores no session
// FAKE_PI_API_KEY   the key that the turn `leak` repeats
// --session         a path, whose file name gives the ID, or the ID of a file in FAKE_PI_SESSIONS
//
// FAKE_PI, a comma-separated list for what happens before or outside a turn:
//   slow_start      reads its first command after 2 s
//   start_dialog    opens a dialog at the start, answers no setup command, and exits with code 0 once it is answered
//   mute            does not answer setup commands, only prompt, abort and clear_queue
//   ignore_term     does not end on SIGTERM
//   no_file         names a session file but never writes it
//   no_model        get_state has no model until set_model
//   hold_stdout     in a new session, starts a child, logged as {child}, that keeps stdout open until 1 s after pi ended
//
// A marker [[fake:NAME]] in the prompt selects the turn; without one the reply is "fake reply":
//   length, error, aborted, deferred   one message "fake reply" with this stopReason
//   odd             the same with an unknown stopReason, "mystery"
//   tool_use        "calling a tool", one tool call that succeeds, and no message after it
//   think           thinks, writes a tool call and runs it, then the reply
//   none            a run without a message
//   empty           a reply without text
//   handled         no run
//   compact         no run, but the first two get_state after it report a compaction
//   moved           no run, and get_state then reports another sessionId
//   reject          the prompt is refused
//   ignore_abort    streams "partial text", then neither ends nor answers abort
//   hang            streams "partial text" until abort
//   slow_command    does not answer the prompt, but answers abort at once
//   exit            streams "partial text", then writes "fake crash" to stderr and exits with code 1
//   split           "é😀 ok", with each record cut inside a multibyte character
//   bad_line        lines that are not records of pi before the reply
//   big_record      one record above 64 MiB
//   big_reply       a reply above 4 MiB
//   dialog          a notify and a dialog; the reply is the answer to the dialog
//   tool_fail       the tool "bash" fails twice with the same error, then the reply
//   many_tools      1001 tool calls, of which the last one fails, and no message after them
//   leak            FAKE_PI_API_KEY in the reply, across character 200 of a tool error and character 100 of tool arguments
//   leak_name       FAKE_PI_API_KEY as a nested field name in a JSON reply
//   leak_usage      FAKE_PI_API_KEY as a nested field name in the usage
//   leak_tool       a tool named FAKE_PI_API_KEY that succeeds, then one that fails, then the reply
//   odd_usage       usage fields named like the parts of every object: __proto__ and constructor
//   infinite        the JSON reply {"a":[1e309]}
//   deep            a JSON reply of 5000 nested lists
//   touch_file      the session file changes 100 ms after the turn
//   retry           a message that ends in an error, then the reply
//   handled_run     handled, but the command starts its own run, which replies after 200 ms
//   late_settled    the same, but pi is idle before agent_settled, which arrives only after the next prompt
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const { FAKE_PI_LOG, FAKE_PI_SESSIONS } = process.env;
const flags = new Set((process.env.FAKE_PI ?? "").split(","));
const args = process.argv.slice(2);
const log = (entry) => FAKE_PI_LOG && fs.appendFileSync(FAKE_PI_LOG, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);

// A listed skill, with its file in a folder of this test.
function skillCommand(name, write) {
  const file = path.join(FAKE_PI_SESSIONS ?? ".", "skills", name.replace(":", "_"), "SKILL.md");
  if (write && FAKE_PI_SESSIONS) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\n---\nBody of ${name}.\n`);
  }
  return { name: `skill:${name}`, source: "skill", sourceInfo: { path: file } };
}
const write = (data) => new Promise((r) => process.stdout.write(data, r));
const send = (record) => write(`${JSON.stringify(record)}\n`);

log({ args });
if (flags.has("ignore_term")) process.on("SIGTERM", () => {});

const MODELS = [
  { provider: "fake", id: "model", name: "Fake Model" },
  { provider: "fake", id: "other", name: "Other Model" },
];
const LEVELS = ["off", "low", "medium", "high"];
const SETUP_COMMANDS = {
  get_state: () => ({
    model: model ?? undefined,
    thinkingLevel,
    isStreaming: running,
    isCompacting: compactPolls-- > 0,
    sessionFile: sessionFile ?? undefined,
    sessionId,
  }),
  get_entries: () => ({
    entries: model ? [{ type: "model_change", id: "e1", parentId: null, provider: model.provider, modelId: model.id }] : [],
    leafId: model ? "e1" : null,
  }),
  get_commands: () => ({
    commands: [
      { name: "handled", source: "extension" },
      ...["fake-skill", "c++", "demo", "ns:demo"].map((name) => skillCommand(name, true)),
      // Listed, but its file cannot be read.
      skillCommand("gone", false),
    ],
  }),
  get_available_models: () => ({ models: MODELS }),
  get_available_thinking_levels: () => ({ levels: LEVELS }),
  set_model: ({ provider, modelId }) => {
    const found = MODELS.find((m) => m.provider === provider && m.id === modelId);
    if (!found) throw new Error(`Model not found: ${provider}/${modelId}`);
    return (model = found);
  },
  set_thinking_level: ({ level }) => {
    thinkingLevel = LEVELS.includes(level) ? level : "high";
  },
};

let model = flags.has("no_model") ? null : MODELS[0];
let thinkingLevel = "medium";
let running = false;
let compactPolls = 0;
let endRun = null;
let settleLate = null;
let answerDialog = null;
let sessionId = randomUUID();
let sessionFile = null;

const session = args.includes("--session") ? args[args.indexOf("--session") + 1] : null;
if (session?.includes("/")) {
  sessionId = path.basename(session, ".jsonl");
  sessionFile = session;
} else if (session) {
  if (!FAKE_PI_SESSIONS || !fs.existsSync(path.join(FAKE_PI_SESSIONS, `${session}.jsonl`))) {
    console.error(`No session found matching '${session}'`);
    process.exit(1);
  }
  sessionId = session;
}
if (flags.has("hold_stdout") && !session) {
  const script = 'process.stdin.resume().on("end", () => setTimeout(() => {}, 1000))';
  log({ child: spawn(process.execPath, ["-e", script], { stdio: ["pipe", "inherit", "ignore"] }).pid });
}
if (FAKE_PI_SESSIONS) sessionFile ??= path.join(FAKE_PI_SESSIONS, `${sessionId}.jsonl`);

const store = (entry) => {
  if (sessionFile && !flags.has("no_file")) fs.appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
};

const usage = () => ({
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0.25, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 0.75 },
});
const author = () => ({ role: "assistant", provider: model.provider, model: model.id });
const startMessage = () => send({ type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } });
const delta = (text) =>
  send({ type: "message_update", usage: usage(), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
const silentDelta = (type, delta) => send({ type: "message_update", usage: usage(), assistantMessageEvent: { type, contentIndex: 0, delta } });
const endMessage = (text, stopReason, extra = {}) =>
  send({
    type: "message_end",
    message: { ...author(), content: text ? [{ type: "text", text }] : [], stopReason, usage: usage(), ...extra },
  });

async function message(text, stopReason = "stop", extra = {}) {
  await startMessage();
  if (text) await delta(text);
  await endMessage(text, stopReason, extra);
}

async function tool(toolCallId, toolArgs, text, isError, toolName = "bash") {
  await send({ type: "tool_execution_start", toolCallId, toolName, args: toolArgs });
  await send({ type: "tool_execution_end", toolCallId, toolName, result: { content: [{ type: "text", text }] }, isError });
}

async function streamUntilAbort() {
  await startMessage();
  await delta("partial text");
  await new Promise((resolve) => (endRun = resolve));
  endRun = null;
  await endMessage("partial text", "aborted", { errorMessage: "Request was aborted" });
}

// Writes a record in two parts, with the cut inside the first multibyte character.
async function sendSplit(record) {
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
  const cut = bytes.findIndex((byte) => byte > 0x7f) + 1;
  await write(bytes.subarray(0, cut));
  await sleep(20);
  await write(bytes.subarray(cut));
}

async function dialog(record) {
  const answer = new Promise((resolve) => (answerDialog = resolve));
  await send({ type: "extension_ui_request", id: "dialog-1", ...record });
  return answer;
}

const RUNS = {
  default: () => message("fake reply"),
  length: () => message("fake reply", "length"),
  error: () => message("fake reply", "error", { errorMessage: "fake model error" }),
  aborted: () => message("fake reply", "aborted"),
  deferred: () => message("fake reply", "deferred"),
  odd: () => message("fake reply", "mystery"),
  tool_use: async () => {
    await message("calling a tool", "toolUse");
    await tool("t1", { command: "true" }, "done", false);
  },
  no_call: () => message("fake reply", "toolUse"),
  tool_no_call: async () => {
    await RUNS.tool_use();
    await message("fake reply", "toolUse");
  },
  think: async () => {
    await startMessage();
    for (const part of ["hm, ", "é"]) await silentDelta("thinking_delta", part);
    await silentDelta("toolcall_delta", '{"command"');
    await endMessage("", "toolUse");
    await tool("t1", { command: "true" }, "done", false);
    await message("fake reply");
  },
  none: async () => {},
  text_content: () => endMessage("", "stop", { content: "fake reply" }),
  empty: () => message(""),
  ignore_abort: streamUntilAbort,
  hang: streamUntilAbort,
  big_hang: async () => {
    await startMessage();
    await delta("x".repeat(2 * 1024 * 1024));
    log({ command: { type: "sent" } });
    await new Promise(() => {});
  },
  exit: async () => {
    await startMessage();
    await delta("partial text");
    process.stderr.write("fake crash\n", () => process.exit(1));
    await new Promise(() => {});
  },
  split: async () => {
    const text = "é😀 ok";
    await startMessage();
    await sendSplit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
    await sendSplit({ type: "message_end", message: { ...author(), content: [{ type: "text", text }], stopReason: "stop", usage: usage() } });
  },
  bad_line: async () => {
    await write('this is not JSON\nnull\n{"type":"message_end"}\n\n');
    await message("fake reply");
  },
  big_record: () => send({ type: "agent_end", messages: ["x".repeat(65 * 1024 * 1024)] }),
  big_reply: async () => {
    const part = "x".repeat(1024 * 1024);
    await startMessage();
    for (let i = 0; i < 5; i++) await delta(part);
    await endMessage(part.repeat(5), "stop");
  },
  dialog: async () => {
    await send({ type: "extension_ui_request", id: "notify-1", method: "notify", message: "fake notice" });
    const answer = await dialog({ method: "confirm", title: "Fake question?", message: "Go on?" });
    await message(JSON.stringify(answer));
  },
  dialogs: async () => {
    const record = { type: "extension_ui_request", method: "confirm" };
    for (let i = 0; i < 50; i++) await send({ ...record, id: `d${i}`, title: `t${i} ${"y".repeat(150)}` });
    await message("fake reply");
  },
  tool_fail: async () => {
    await message("", "toolUse");
    await tool("t1", { command: "false" }, "fake tool error", true);
    await tool("t2", { command: "false" }, "fake tool error", true);
    await message("fake reply");
  },
  many_tools: async () => {
    await message("", "toolUse");
    for (let i = 1; i <= 1001; i++) await tool(`t${i}`, {}, "late error", i === 1001);
  },
  leak: async () => {
    const key = process.env.FAKE_PI_API_KEY ?? "";
    await message("", "toolUse");
    // The argument JSON starts with {"command":" (12 characters).
    await tool("t1", { command: `${"a".repeat(84)}${key}` }, `${"e".repeat(196)}${key}`, true);
    await message(`the key is ${key}`);
  },
  leak_name: () => message(JSON.stringify([{ list: [{ [process.env.FAKE_PI_API_KEY]: 1 }] }])),
  leak_usage: () => message("fake reply", "stop", { usage: { ...usage(), extra: { [process.env.FAKE_PI_API_KEY]: 1 } } }),
  // The brackets make an own field; without them, __proto__ sets the prototype.
  odd_usage: () => message("fake reply", "stop", { usage: { ...usage(), ["__proto__"]: { fake: 1 }, constructor: { fake: 1 } } }),
  mixed_usage: async () => {
    await message("one", "stop", { usage: { a: 1, b: { c: 1 } } });
    await message("two", "stop", { usage: { a: { c: 2 }, b: 2 } });
  },
  infinite: () => message('{"a":[1e309]}'),
  deep: () => message("[".repeat(5000) + "]".repeat(5000)),
  leak_tool: async () => {
    await message("", "toolUse");
    for (const isError of [false, true]) await tool("t1", {}, "done", isError, process.env.FAKE_PI_API_KEY);
    await message("fake reply");
  },
  retry: async () => {
    await message("lost text", "error", { errorMessage: "529 overloaded" });
    await send({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: "529 overloaded" });
    await message("fake reply");
  },
  handled_run: async () => {
    await sleep(200);
    await message("fake reply");
  },
  late_settled: async () => {},
};

async function run(name, text) {
  running = true;
  await send({ type: "agent_start" });
  await (RUNS[name] ?? RUNS.default)();
  store({ type: "message", prompt: text });
  running = false;
  if (name === "late_settled") await new Promise((resolve) => (settleLate = resolve));
  await send({ type: "agent_settled", aborted: false });
  if (name === "touch_file") setTimeout(() => store({ type: "touched" }), 100);
}

let mode = "default";

async function prompt({ id, message: text }) {
  const reply = (data) => send({ id, type: "response", command: "prompt", ...data });
  mode = /\[\[fake:(\w+)\]\]/.exec(text)?.[1] ?? "default";
  if (mode === "slow_command") return;
  settleLate?.();
  settleLate = null;
  if (running) return reply({ success: false, error: "Agent is already processing." });
  if (mode === "reject") return reply({ success: false, error: "fake rejection" });
  const handled = ["handled", "compact", "moved", "handled_run", "late_settled"].includes(mode);
  if (mode === "moved") sessionId = randomUUID();
  if (mode === "compact") compactPolls = 2;
  // Set before the answer, as pi does, so that get_state right after it reports the run.
  running = !handled || mode === "handled_run" || mode === "late_settled";
  await reply({ success: true, data: { disposition: handled ? "handled" : "started" } });
  if (running) await run(mode, text);
}

async function abort({ id }) {
  if (mode === "ignore_abort") return;
  endRun?.();
  while (running) await sleep(5);
  await send({ id, type: "response", command: "abort", success: true });
}

async function handle(record) {
  log({ command: record });
  const { id, type } = record;
  if (type === "extension_ui_response") return answerDialog?.(record);
  if (type === "prompt") return prompt(record);
  if (type === "abort") return abort(record);
  if (type === "clear_queue") {
    return send({ id, type: "response", command: type, success: true, data: { steering: [], followUp: [] } });
  }
  if (flags.has("mute") || flags.has("start_dialog")) return;
  try {
    await send({ id, type: "response", command: type, success: true, data: SETUP_COMMANDS[type](record) });
  } catch (err) {
    await send({ id, type: "response", command: type, success: false, error: err.message });
  }
}

if (flags.has("slow_start")) await sleep(2000);
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop();
  for (const line of lines) void handle(JSON.parse(line));
});
process.stdin.on("end", () => process.exit(0));
if (flags.has("start_dialog")) {
  await dialog({ method: "select", title: "Fake start question?", options: ["a", "b"] });
  process.exit(0);
}
