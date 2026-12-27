// Unattended proof (design goal 10): claude -p delegates a file read to a pi model through pi_run.
// Exit 0 = pass, 1 = fail, 77 = skipped. PI_SMOKE_GGUF=<model file> runs the model on llama-server, on the CPU.
// Without it, the user's pi setup is used, but only if its model is on a loopback address.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = "mcp__plugin_pi-subagent_pi-subagent__pi_run";
const children = new Map(); // process -> the signal that ends it
let tmp;

function finish(code, verdict, reason) {
  console.log(`${verdict}: ${reason}`);
  process.exit(code);
}
const pass = (reason) => finish(0, "pass", reason);
const fail = (reason) => finish(1, "fail", reason);
const skip = (reason) => finish(77, "skipped", reason);

// Every way out of the script passes here.
process.on("exit", () => {
  for (const [child, signal] of children) child.kill(signal);
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => fail(`interrupted by ${signal}`));

function start(cmd, args, options, killSignal = "SIGTERM") {
  const child = spawn(cmd, args, options);
  children.set(child, killSignal);
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d) => (stdout += d));
  child.stderr?.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  child.stdin?.on("error", () => {});
  const done = new Promise((resolve) => {
    const end = (code, error) => {
      children.delete(child);
      resolve({ code, error, stdout, stderr });
    };
    child.on("error", (error) => end(null, error));
    child.on("close", (code, signal) => end(code ?? signal));
  });
  return { child, done };
}

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

// Starts llama-server on the CPU and points a temporary pi configuration at it.
async function localModel(gguf, env) {
  if (!fs.existsSync(gguf)) skip(`no model file at ${gguf}`);
  const port = await freePort();
  const { done } = start(
    "llama-server",
    ["-m", gguf, "--alias", "smoke", "--host", "127.0.0.1", "--port", String(port), "-c", "16384",
      "--device", "none", "-ngl", "0", "--no-ui", "--offline"],
    { stdio: ["ignore", "ignore", "pipe"] },
    "SIGKILL",
  );
  let exited;
  done.then((r) => (exited = r));
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (exited?.error?.code === "ENOENT") skip("llama-server is not on PATH");
    if (exited) fail(`llama-server exited: ${exited.error?.message ?? exited.stderr}`);
    const ok = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (Date.now() > deadline) fail("llama-server was not healthy after 60 s");
    await sleep(200);
  }

  const agent = path.join(tmp, "agent");
  fs.mkdirSync(agent);
  const provider = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    api: "openai-completions",
    apiKey: "dummy",
    models: [{ id: "smoke", contextWindow: 16384, maxTokens: 2048 }],
  };
  fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { local: provider } }));
  fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: "smoke" }));
  Object.assign(env, { PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" });
}

// get_state of a fresh pi: the default model, and where pi puts the session file of this cwd.
async function piState(cwd, env) {
  const { child, done } = start("pi", ["--mode", "rpc"], { cwd, env });
  const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  let buffer = "";
  let state;
  child.stdout.on("data", (d) => {
    const lines = (buffer + d).split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === "response" && record.command === "get_state") {
        state = record.data;
        child.stdin.end();
        child.kill();
      }
    }
  });
  child.stdin.write('{"type":"get_state"}\n');
  const result = await done;
  clearTimeout(timer);
  if (result.error?.code === "ENOENT") skip("pi is not on PATH");
  if (!state) skip(`pi did not answer get_state: ${result.stderr.trim()}`);
  return state;
}

// pi's default layout has one folder per cwd under the sessions folder; search all of them.
function hasSessionFile(root, id) {
  if (!fs.existsSync(root)) return false;
  const folders = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  return [root, ...folders.map((e) => path.join(root, e.name))].some((dir) =>
    fs.readdirSync(dir).some((name) => name.endsWith(`_${id}.jsonl`)),
  );
}

// The four conditions, read from tool calls and tool results only, never from Claude's words.
function judge(stream, token, sessions) {
  const blocks = stream.split("\n").flatMap((line) => {
    try {
      const content = JSON.parse(line).message?.content;
      return Array.isArray(content) ? content : [];
    } catch {
      return [];
    }
  });
  const calls = blocks.filter((b) => b.type === "tool_use");
  if (calls.some((b) => JSON.stringify(b.input).includes(token))) fail("Claude's own call contains the value");
  const ids = new Set(calls.filter((b) => b.name === TOOL).map((b) => b.id));
  const results = blocks.filter((b) => b.type === "tool_result" && ids.has(b.tool_use_id));
  if (!results.length) fail("Claude got no pi_run result");

  let reason;
  for (const result of results) {
    const text = [result.content].flat().map((c) => (typeof c === "string" ? c : (c?.text ?? ""))).join("");
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (result.is_error || !body?.response?.includes(token)) reason = `the pi_run result does not have the value: ${text.slice(0, 500)}`;
    else if (!/.\/./.test(body.model ?? "")) reason = "the pi_run result names no pi model";
    else if (!body.session_id || !hasSessionFile(sessions, body.session_id)) reason = `no pi session file for session_id ${body.session_id}`;
    else pass(`pi_run read the value with ${body.model}, session ${body.session_id}`);
  }
  fail(reason);
}

const env = { ...process.env };
// The server and the probe below must start the same pi.
delete env.PI_SUBAGENT_PI_CMD;

const auth = await start("claude", ["auth", "status"], { env, stdio: "ignore" }).done;
if (auth.error?.code === "ENOENT") skip("claude is not on PATH");
if (auth.code !== 0) skip("claude is not signed in (claude auth status)");

tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-smoke-"));
// Claude runs beside the token folder, not in it, so that it cannot read the file without permission.
const wd = path.join(tmp, "wd");
const claudeCwd = path.join(tmp, "claude");
fs.mkdirSync(wd);
fs.mkdirSync(claudeCwd);
const token = `smoke-${randomBytes(8).toString("hex")}`;
fs.writeFileSync(path.join(wd, "token.txt"), `${token}\n`);

const gguf = env.PI_SMOKE_GGUF;
if (gguf) await localModel(gguf, env);
const state = await piState(wd, env);
const baseUrl = state.model?.baseUrl;
const host = URL.canParse(baseUrl) ? new URL(baseUrl).hostname : "";
if (!/^(localhost|127(\.\d+){3}|\[::1\])$/.test(host)) {
  skip(`no local model: pi's default model is at ${baseUrl ?? "no address"}; set PI_SMOKE_GGUF`);
}

const claude = start(
  "claude",
  ["-p", "--model", "haiku", "--plugin-dir", repo, "--allowedTools", TOOL, "--permission-mode", "dontAsk",
    "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
  { cwd: claudeCwd, env },
);
claude.child.stdin.end(
  `Call the pi_run tool once with cwd "${wd}", read_only true and this prompt: ` +
    `"Read the file token.txt and reply with its exact content and nothing else." ` +
    "Set no other parameter. Do not read the file yourself. Then repeat the response of the tool.",
);
setTimeout(() => fail("claude did not finish in 10 minutes"), 600_000).unref();
const run = await claude.done;
if (run.code !== 0) fail(`claude exited with ${run.code}: ${run.stderr}${run.stdout.slice(-2000)}`);
judge(run.stdout, token, path.dirname(path.dirname(state.sessionFile)));
