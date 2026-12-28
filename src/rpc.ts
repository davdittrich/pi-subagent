import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  clip,
  displayModel,
  listTitles,
  liveModelList,
  redactSecrets,
  resolveModel,
  resolveThinking,
  type Failure,
  type LiveModel,
  type Skill,
  type ToolCall,
} from "./routing.js";

/** Only tests pass limits. */
export interface Limits {
  /** Time for the answer to each command except the prompt. */
  commandMs: number;
  /** Time for a cancelled turn to settle. */
  settleMs: number;
  /** Time from the first SIGTERM to the second. */
  termMs: number;
  /** Time from the second SIGTERM to SIGKILL. */
  killMs: number;
}

const DEFAULT_LIMITS: Limits = { commandMs: 60_000, settleMs: 5000, termMs: 3000, killMs: 500 };

export interface ProgressInfo {
  message: string;
  isToolTransition: boolean;
}

/** What a call requests. An absent field changes nothing in pi. */
export interface Setup {
  /** Full ID that a process started with --session must report. */
  sessionId?: string;
  model?: string;
  thinking?: string;
  skills?: readonly string[];
}

export interface State {
  sessionId: string;
  /** pi names the file before it exists; null if pi stores no session. */
  sessionFile: string | null;
  /** provider/id */
  model: string;
  thinkingLevel: string;
  /** Warnings of the current call only. */
  warnings: string[];
}

/** The state after a setup, with the skills that it read. */
export type Ready = State & { skills?: Skill[] };

export interface TurnResult {
  /** Only a settled turn leaves a process that can take another one. */
  end: "settled" | "rejected" | "unsettled" | "exited" | "too_large";
  aborted: boolean;
  /** pi consumed the prompt without a run, for example as an extension command. */
  handled: boolean;
  /** What pi has after the turn, which can have changed it. Another sessionId: a command moved pi. */
  state: State;
  /** Messages that ended with stop, length or toolUse, joined by a blank line. */
  text: string;
  /** The last of these messages. */
  lastText: string;
  /** Text of a last message that ended otherwise or did not end. */
  partial: string;
  /** Of the last assistant message; null without one. */
  stopReason: string | null;
  /** Sum over the assistant messages in pi's field names; null if none finished. */
  usage: Record<string, unknown> | null;
  failure: Failure | null;
  /** At most 1000; toolCount counts all. */
  tools: ToolCall[];
  toolCount: number;
  /** The first 2 tools that started after the last message of the model. */
  lastTools: string[];
  /** The start of the titles of the first 11 dialogs cancelled since the last turn. */
  dialogs: string[];
}

export interface Exit {
  /** Set if the process could not start. */
  error: NodeJS.ErrnoException | null;
  /** null if a signal ended the process. */
  code: number | null;
  /** Kept stderr and stray stdout lines, for error messages. */
  output: string;
}

/** One pi process. Setup and turn return every outcome as a value; they must not overlap. */
export interface PiProcess {
  readonly pid: number | undefined;
  /** False from the end of pi on. `exited` can resolve later, because it first waits for the rest of the output. */
  readonly running: boolean;
  readonly exited: Promise<Exit>;
  /** Sends no command if the state is known and nothing is requested. */
  setup(request: Setup): Promise<Ready | Failure>;
  turn(
    prompt: string,
    opts: { signal: AbortSignal; onProgress?: (info: ProgressInfo) => void },
  ): Promise<TurnResult>;
  /** Resolves when pi is gone. Safe to call twice. */
  stop(): Promise<void>;
}

export function start(cmd: string[], args: string[], cwd: string, limits: Partial<Limits> = {}): PiProcess {
  try {
    return new RpcProcess(cmd, args, cwd, { ...DEFAULT_LIMITS, ...limits });
  } catch (err) {
    // spawn emits ENOENT and EACCES, but throws others, such as ENOTDIR.
    const error = err as NodeJS.ErrnoException;
    return {
      pid: undefined,
      running: false,
      exited: Promise.resolve({ error, code: null, output: "" }),
      setup: async () => ({ kind: "spawn", text: error.message }),
      turn: async () => {
        throw new Error(NO_SETUP);
      },
      stop: async () => {},
    };
  }
}

const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
/** Raw output to keep. One byte more than twice the limit shows that something was cut. */
const RAW_OUTPUT_BYTES = 2 * MAX_OUTPUT_BYTES + 1;
const MAX_TOOL_CALLS = 1000;
/** One more than the messages name, which shows that there were more. */
const MAX_DIALOGS = 11;
/** Time to read what is left in the pipes after pi exited. */
const DRAIN_MS = 250;
const POLL_MS = 100;
const NO_SETUP = "turn needs a successful setup";
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const SESSION_ERROR = /(Session found in different project|No session found matching).*/;

type PiRecord = Record<string, unknown>;
type ModelRef = { provider: string; id: string };

class Failed extends Error {
  constructor(readonly failure: Failure) {
    super(failure.text);
  }
}

function toFailure(err: unknown): Failure {
  if (err instanceof Failed) return err.failure;
  return { kind: "command", text: `Could not use an answer of pi: ${err instanceof Error ? err.message : String(err)}` };
}

/** What pi sends while the reply does not grow, and how the progress names it. */
const SILENT_DELTAS: Record<string, string> = { thinking_delta: "Thinking", toolcall_delta: "Writing a tool call" };

/** An extension can make the content of a message a string. */
const contentText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : (content as Array<{ type: string; text?: string }>).map((part) => (part.type === "text" ? part.text : "")).join("");

function addUsage(sum: PiRecord, usage: PiRecord): PiRecord {
  for (const [key, value] of Object.entries(usage)) {
    // pi names the fields: an inherited one, such as __proto__, would lead to an object that the whole server shares.
    const own = Object.hasOwn(sum, key) ? sum[key] : undefined;
    // A field that changes its type starts again.
    const old = typeof own === typeof value ? own : undefined;
    if (typeof value === "number") sum[key] = ((old as number | undefined) ?? 0) + value;
    else if (value && typeof value === "object") sum[key] = addUsage((old ?? {}) as PiRecord, value as PiRecord);
  }
  return sum;
}

/** Collects the events of one turn. */
class Turn {
  readonly result: TurnResult;
  /** Rejects when nothing more can be expected from the turn. */
  readonly failed: Promise<never>;
  fail!: (failure: Failure) => void;
  private onSettled: () => void = () => {};
  private sawStart = false;
  private readonly runningTools = new Map<string, ToolCall>();
  private textBytes = 0;
  private partialBytes = 0;
  private silentBytes = 0;
  private errorMessage = "";
  /** One copy for all tools, because `process.env` is slow to read. */
  private readonly env = { ...process.env };

  constructor(
    state: State,
    private readonly onProgress?: (info: ProgressInfo) => void,
  ) {
    this.failed = new Promise((_, reject) => {
      this.fail = (failure) => reject(new Failed(failure));
    });
    // The turn can fail while nobody waits, for example between two steps.
    this.failed.catch(() => {});
    this.result = {
      end: "settled",
      aborted: false,
      handled: false,
      state,
      text: "",
      lastText: "",
      partial: "",
      stopReason: null,
      usage: null,
      failure: null,
      tools: [],
      toolCount: 0,
      lastTools: [],
      dialogs: [],
    };
  }

  /** With `ownRun`, only a run that starts from now on counts. */
  nextSettled(ownRun = false): Promise<void> {
    this.sawStart = !ownRun;
    return new Promise((resolve) => {
      this.onSettled = resolve;
    });
  }

  read(event: PiRecord): void {
    switch (event.type) {
      case "agent_start":
        this.sawStart = true;
        return;
      case "agent_settled":
        // pi reports idle before it sends this event, so one of an earlier run can arrive late.
        if (this.sawStart) this.onSettled();
        return;
      case "message_start":
        // A new message after one that failed is pi's retry, so the failed text goes.
        if ((event.message as PiRecord).role === "assistant") this.setPartial("", null);
        return;
      case "message_update":
        return this.readUpdate(event.assistantMessageEvent as { type: string; delta: string });
      case "message_end":
        return this.readMessage(event.message as PiRecord);
      case "tool_execution_start":
        return this.startTool(event);
      case "tool_execution_end":
        return this.endTool(event);
    }
  }

  /** Why a turn that settled by itself has no usable reply. */
  judge(): Failure | null {
    const { stopReason, handled } = this.result;
    switch (stopReason) {
      case "stop":
      case "length":
      case "toolUse":
        return null;
      case "error":
        return { kind: "model", text: this.errorMessage };
      case null:
        return handled ? null : { kind: "bad_stop", text: "pi ended the turn without a message of the model." };
      default:
        return { kind: "bad_stop", text: `pi ended the turn with the stop reason "${stopReason}".` };
    }
  }

  private readUpdate(update: { type: string; delta: string }): void {
    const silent = SILENT_DELTAS[update.type];
    if (!silent && update.type !== "text_delta") return;
    const bytes = Buffer.byteLength(update.delta);
    if (silent) {
      this.silentBytes += bytes;
      this.onProgress?.({ message: `${silent} (${this.silentBytes} bytes)`, isToolTransition: false });
      return;
    }
    if (this.failIfTooLarge(this.partialBytes + bytes)) return;
    this.result.partial += update.delta;
    this.partialBytes += bytes;
    this.onProgress?.({
      message: `Receiving response (${this.textBytes + this.partialBytes} bytes)`,
      isToolTransition: false,
    });
  }

  private readMessage(message: PiRecord): void {
    if (message.role !== "assistant") return;
    const text = contentText(message.content);
    const stopReason = String(message.stopReason);
    const { result } = this;
    result.lastTools = [];
    if (message.usage) result.usage = addUsage(result.usage ?? {}, message.usage as PiRecord);
    if (this.failIfTooLarge(Buffer.byteLength(text))) return;
    this.errorMessage = String(message.errorMessage ?? "The model failed without a message.");
    if (!["stop", "length", "toolUse"].includes(stopReason)) return this.setPartial(text, stopReason);
    this.setPartial("", stopReason);
    this.textBytes += Buffer.byteLength(text);
    if (text) result.text += (result.text && "\n\n") + text;
    result.lastText = text;
  }

  private setPartial(text: string, stopReason: string | null): void {
    this.result.partial = text;
    this.partialBytes = Buffer.byteLength(text);
    this.result.stopReason = stopReason;
  }

  private failIfTooLarge(messageBytes: number): boolean {
    if (this.textBytes + messageBytes <= MAX_REPLY_BYTES) return false;
    this.fail({ kind: "too_large", text: "The reply is larger than 4 MiB." });
    return true;
  }

  private startTool(event: PiRecord): void {
    const name = String(event.toolName);
    this.result.toolCount += 1;
    if (this.result.lastTools.length < 2) this.result.lastTools.push(name);
    if (this.result.tools.length < MAX_TOOL_CALLS) {
      const call: ToolCall = {
        name,
        arguments: clip(JSON.stringify(event.args ?? {}), 100, this.env),
        status: "failed",
        error: "The tool call did not end.",
      };
      this.result.tools.push(call);
      this.runningTools.set(event.toolCallId as string, call);
    }
    this.onProgress?.({ message: `${name} (running)`, isToolTransition: true });
  }

  private endTool(event: PiRecord): void {
    const status = event.isError ? "failed" : "completed";
    const call = this.runningTools.get(event.toolCallId as string);
    this.runningTools.delete(event.toolCallId as string);
    if (call) {
      call.status = status;
      if (event.isError) {
        call.error = clip(contentText((event.result as PiRecord).content), 200, this.env) || "The tool gave no error text.";
      } else delete call.error;
    }
    this.onProgress?.({ message: `${String(event.toolName)} (${status})`, isToolTransition: true });
  }
}

interface Pending {
  type: string;
  resolve: (data: PiRecord) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

class RpcProcess implements PiProcess {
  readonly pid: number | undefined;
  readonly exited: Promise<Exit>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly limits: Limits;
  private lineChunks: Buffer[] = [];
  private lineBytes = 0;
  /** Twice the size to keep, so that only every RAW_OUTPUT_BYTES of output move the kept part. */
  private output: Buffer | null = null;
  private outputBytes = 0;
  private nextId = 1;
  private readonly pending = new Map<string, Pending>();
  private current: Turn | null = null;
  private dialogs: string[] = [];
  /** Why pi can take no more commands. */
  private dead: Failure | null = null;
  private started = false;
  private state: State | null = null;
  private model: ModelRef | null = null;
  /** pi showed that its model or level is no longer the one in `state`. */
  private stale = false;
  /** False if pi has no model or replaced the one that the session chose. */
  private modelUsable = false;
  private stopping: Promise<void> | null = null;

  constructor(cmd: string[], args: string[], cwd: string, limits: Limits) {
    this.limits = limits;
    const [exe, ...cmdArgs] = cmd;
    this.child = spawn(exe!, [...cmdArgs, ...args], {
      cwd,
      env: {
        // Child tooling expands ${CLAUDE_PLUGIN_ROOT} in other plugins' hooks; ours would break them.
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE_PLUGIN_"))),
        PI_SUBAGENT_DEPTH: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pid = this.child.pid;
    this.exited = new Promise((resolve) => {
      const finish = (error: NodeJS.ErrnoException | null, code: number | null) => {
        if (this.lineBytes > 0) this.keepOutput(Buffer.concat(this.lineChunks));
        resolve({ error, code, output: this.outputText() });
      };
      this.child.on("error", (error) => {
        // A failed kill raises this event too, but pi still runs then.
        if (this.pid === undefined) finish(error, null);
      });
      this.child.once("close", (code) => finish(null, code));
      // `close` waits until every process that inherited the pipes ends, which can be long after pi.
      this.child.once("exit", (code) => {
        setTimeout(() => {
          finish(null, code);
          this.child.stdout.destroy();
          this.child.stderr.destroy();
        }, DRAIN_MS).unref();
      });
    });
    void this.exited.then((exit) => this.die(this.exitFailure(exit)));
    // Writing to a process that just exited raises EPIPE; `exited` reports the exit.
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", (chunk: Buffer) => this.keepOutput(chunk));
    this.child.stdout.on("data", (chunk: Buffer) => this.readChunk(chunk));
  }

  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  async setup(request: Setup): Promise<Ready | Failure> {
    try {
      return await this.applySetup(request);
    } catch (err) {
      return toFailure(err);
    }
  }

  async turn(
    prompt: string,
    opts: { signal: AbortSignal; onProgress?: (info: ProgressInfo) => void },
  ): Promise<TurnResult> {
    if (!this.state) throw new Error(NO_SETUP);
    const { signal } = opts;
    const turn = new Turn(this.state, opts.onProgress);
    const { result } = turn;
    let onAbort = () => {};
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
    });
    signal.addEventListener("abort", onAbort, { once: true });
    this.current = turn;
    try {
      // Without a prompt there is nothing to cancel.
      if (!signal.aborted) {
        await Promise.race([this.converse(prompt, turn), aborted, turn.failed]);
        if (signal.aborted) await this.cancel(turn);
      }
      if (!signal.aborted) result.failure = turn.judge();
    } catch (err) {
      result.failure = toFailure(err);
      result.end = endOf(result.failure);
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.current = null;
    }
    result.state = this.state;
    result.aborted = signal.aborted;
    result.dialogs = this.dialogs;
    this.dialogs = [];
    return result;
  }

  stop(): Promise<void> {
    this.stopping ??= this.terminate();
    return this.stopping;
  }

  private async terminate(): Promise<void> {
    const { termMs, killMs } = this.limits;
    // The second SIGTERM makes pi skip its orderly shutdown.
    const second = setTimeout(() => this.child.kill("SIGTERM"), termMs);
    const last = setTimeout(() => this.child.kill("SIGKILL"), termMs + killMs);
    this.child.kill("SIGTERM");
    await this.exited;
    clearTimeout(second);
    clearTimeout(last);
  }

  private async applySetup({ sessionId, model, thinking, skills }: Setup): Promise<Ready> {
    if (this.dead) throw new Failed(this.dead);
    let state = this.state ?? (await this.readState());
    if (sessionId !== undefined && sessionId !== state.sessionId) {
      throw new Failed({
        kind: "invalid",
        text: `session_id "${sessionId}" is not a full session ID; pi opened the session "${state.sessionId}".`,
      });
    }
    if (!this.started) {
      this.modelUsable = this.model !== null && (sessionId === undefined || (await this.isChosenModel(this.model)));
      this.started = true;
    }
    if (model === undefined && !this.modelUsable) throw new Failed(await this.noModel());
    const loaded = skills?.length ? await this.readSkills(skills) : undefined;

    const earlier = this.modelUsable && this.model ? { model: this.model, level: state.thinkingLevel } : null;
    const warnings: string[] = [];
    let changed = false;
    if (model !== undefined) {
      const match = resolveModel(model, await this.liveModels());
      if (!match.ok) throw new Failed({ kind: "no_model", text: match.message });
      await this.setModel(match);
      changed = true;
    }
    if (thinking !== undefined) {
      const { levels } = await this.command("get_available_thinking_levels");
      const match = resolveThinking(thinking, levels as string[]);
      if (!match.ok) {
        // pi stores each change in the session, so a refused call must undo its own.
        if (changed && earlier) {
          await this.setModel(earlier.model);
          await this.command("set_thinking_level", { level: earlier.level });
        }
        throw new Failed({ kind: "invalid", text: match.message });
      }
      if (match.level !== undefined) {
        await this.command("set_thinking_level", { level: match.level });
        changed = true;
      }
      if (match.warning !== undefined) warnings.push(match.warning);
    }
    // pi can lower the level when the model changes.
    if (changed) state = await this.readState();
    this.state = state;
    return { ...state, warnings, ...(loaded && { skills: loaded }) };
  }

  private async readState(): Promise<State> {
    return this.adoptState(await this.command("get_state"));
  }

  /** Takes over an answer to get_state: the model that pi has now, and with it a state that is not stale. */
  private adoptState(s: PiRecord): State {
    this.stale = false;
    const model = s.model as ModelRef | undefined;
    this.model = model && model.provider !== "unknown" ? { provider: model.provider, id: model.id } : null;
    return {
      sessionId: s.sessionId as string,
      sessionFile: (s.sessionFile as string | undefined) ?? null,
      model: this.model ? displayModel(this.model) : "",
      thinkingLevel: s.thinkingLevel as string,
      warnings: [],
    };
  }

  // If the stored model is gone, pi continues with another one and says so only on stderr.
  private async isChosenModel(model: ModelRef): Promise<boolean> {
    const { entries, leafId } = await this.command("get_entries");
    const byId = new Map((entries as PiRecord[]).map((entry) => [entry.id, entry]));
    let entry = byId.get(leafId);
    // The last entry of the file can belong to another branch.
    while (entry && entry.type !== "model_change") {
      // The parents in a damaged file can form a circle.
      byId.delete(entry.id);
      entry = byId.get(entry.parentId);
    }
    return entry?.provider === model.provider && entry.modelId === model.id;
  }

  private async liveModels(): Promise<LiveModel[]> {
    return (await this.command("get_available_models")).models as LiveModel[];
  }

  private async noModel(): Promise<Failure> {
    const cause = this.model
      ? `The model of this session is not available, and pi would use ${displayModel(this.model)} instead.`
      : "pi has no model selected.";
    return { kind: "no_model", text: `${cause} ${liveModelList(await this.liveModels())}` };
  }

  private async setModel({ provider, id }: ModelRef): Promise<void> {
    await this.command("set_model", { provider, modelId: id });
    this.modelUsable = true;
  }

  private async readSkills(requested: readonly string[]): Promise<Skill[]> {
    const { commands } = await this.command("get_commands");
    const files = new Map(
      (commands as Array<{ name: string; source: string; sourceInfo?: { path: string } }>)
        .filter(({ name, source }) => source === "skill" && name.startsWith("skill:"))
        .map(({ name, sourceInfo }) => [name.slice("skill:".length), sourceInfo!.path]),
    );
    const found = new Set<string>();
    const missing: string[] = [];
    for (const want of requested) {
      // A caller can know the skill under the prefix of a plugin.
      const name = files.has(want) ? want : want.slice(want.lastIndexOf(":") + 1);
      if (files.has(name)) found.add(name);
      else missing.push(`"${want}"`);
    }
    if (missing.length > 0) {
      throw new Failed({
        kind: "invalid",
        text: `SKILL_NOT_FOUND: pi cannot load ${missing.join(", ")}. Available skills: ${[...files.keys()].join(", ") || "none"}. pi loads project skills only from a trusted project.`,
      });
    }
    return Promise.all(
      [...found].map(async (name) => {
        const file = files.get(name)!;
        try {
          return { name, file, text: await readFile(file, "utf8") };
        } catch (e) {
          throw new Failed({ kind: "invalid", text: `Cannot read the skill file ${file}: ${(e as Error).message}` });
        }
      }),
    );
  }

  private async converse(prompt: string, turn: Turn): Promise<void> {
    // Listen first: events can arrive before the response to the prompt.
    let settled = turn.nextSettled(true);
    const { disposition } = await this.command("prompt", { message: prompt }, null);
    if (disposition !== "handled") {
      await settled;
      if (this.stale) this.state = await this.readState();
      return;
    }
    turn.result.handled = true;
    // An extension command can have started a run or a compaction of its own.
    // A cancelled turn returns without waiting for this loop.
    while (this.current === turn) {
      settled = turn.nextSettled();
      const s = await this.command("get_state");
      this.state = this.adoptState(s);
      if (s.isStreaming) await settled;
      // Not each kind of compaction reports its end.
      else if (s.isCompacting) await sleep(POLL_MS);
      else return;
    }
  }

  // pi answers `abort` only when it is idle, after the last event of the turn.
  private async cancel(turn: Turn): Promise<void> {
    const timer = setTimeout(
      () => turn.fail({ kind: "unsettled", text: "pi did not confirm the cancel in time." }),
      this.limits.settleMs,
    );
    const settle = async () => {
      // `abort` decides the outcome: a pi that failed here fails there too, or settles without it.
      this.command("clear_queue").catch(() => {});
      await this.command("abort");
      // An extension command that still runs does not hold back the answer to `abort`.
      if ([...this.pending.values()].some(({ type }) => type === "prompt")) {
        throw new Failed({ kind: "unsettled", text: "A command of an extension still ran after the cancel." });
      }
      if (turn.result.handled || this.stale) this.state = await this.readState();
    };
    try {
      await Promise.race([settle(), turn.failed]);
    } finally {
      clearTimeout(timer);
    }
  }

  private command(type: string, fields: PiRecord = {}, ms: number | null = this.limits.commandMs): Promise<PiRecord> {
    if (this.dead) return Promise.reject(new Failed(this.dead));
    // A pi that shuts down still runs commands, and a setup that was interrupted would change the session.
    if (this.stopping) return Promise.reject(new Failed({ kind: "exit", text: "pi was stopped." }));
    const id = `r${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const onTimeout = () => {
        this.pending.delete(id);
        reject(new Failed({ kind: "command", text: `pi did not answer ${type} within ${ms! / 1000} s.` }));
      };
      const timer = ms === null ? undefined : setTimeout(onTimeout, ms);
      this.pending.set(id, { type, resolve, reject, timer });
      this.send({ id, type, ...fields });
    });
  }

  private send(record: PiRecord): void {
    this.child.stdin.write(`${JSON.stringify(record)}\n`);
  }

  // Split on LF only: readline also splits on characters that are valid inside JSON strings.
  private readChunk(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length && !this.dead) {
      const lf = chunk.indexOf(0x0a, start);
      const end = lf === -1 ? chunk.length : lf;
      this.lineChunks.push(chunk.subarray(start, end));
      this.lineBytes += end - start;
      start = end + 1;
      if (this.lineBytes > MAX_RECORD_BYTES) {
        this.lineChunks = [];
        this.lineBytes = 0;
        return this.die({ kind: "too_large", text: "pi sent a record larger than 64 MiB." });
      }
      if (lf === -1) return;
      const line = Buffer.concat(this.lineChunks);
      this.lineChunks = [];
      this.lineBytes = 0;
      this.readLine(line);
    }
  }

  private readLine(line: Buffer): void {
    try {
      this.readRecord(JSON.parse(line.toString("utf8")) as PiRecord);
    } catch {
      // Extensions can print anything, also JSON that is no record of pi.
      this.keepOutput(line);
      this.keepOutput(Buffer.from("\n"));
    }
  }

  private readRecord(record: PiRecord): void {
    if (record.type === "extension_ui_request") return this.refuseDialog(record);
    if (record.type !== "response") return this.readEvent(record);
    const request = this.pending.get(record.id as string);
    if (!request) return;
    this.pending.delete(record.id as string);
    clearTimeout(request.timer);
    if (record.success) return request.resolve((record.data ?? {}) as PiRecord);
    const kind = request.type === "prompt" ? "rejected" : "command";
    request.reject(new Failed({ kind, text: `pi refused ${request.type}: ${String(record.error)}` }));
  }

  private readEvent(event: PiRecord): void {
    if (event.type === "thinking_level_changed") this.stale = true;
    // pi sends no event for a new model, but each reply names the model that wrote it.
    const message = event.type === "message_end" ? (event.message as PiRecord | undefined) : undefined;
    if (message?.role === "assistant" && (message.provider !== this.model?.provider || message.model !== this.model?.id)) {
      this.stale = true;
    }
    this.current?.read(event);
  }

  private refuseDialog({ id, method, title }: PiRecord): void {
    if (!DIALOG_METHODS.has(method as string)) return;
    this.send({ type: "extension_ui_response", id, cancelled: true });
    if (this.dialogs.length < MAX_DIALOGS) this.dialogs.push(clip(String(title ?? method), 100));
  }

  private keepOutput(chunk: Buffer): void {
    this.output ??= Buffer.allocUnsafe(2 * RAW_OUTPUT_BYTES);
    const end = chunk.subarray(-RAW_OUTPUT_BYTES);
    if (this.outputBytes + end.length > this.output.length) {
      this.output.copyWithin(0, this.outputBytes - RAW_OUTPUT_BYTES, this.outputBytes);
      this.outputBytes = RAW_OUTPUT_BYTES;
    }
    end.copy(this.output, this.outputBytes);
    this.outputBytes += end.length;
  }

  private outputText(): string {
    if (!this.output) return "";
    const raw = this.output.subarray(0, this.outputBytes).subarray(-RAW_OUTPUT_BYTES);
    const text = Buffer.from(redactSecrets(raw.toString("utf8")));
    // The rest of a key at the start of cut output escapes the redaction. Drop it with the first half, not by
    // the length of the text: redacted keys can make that so short that the start would stay.
    const rawWasCut = raw.length === RAW_OUTPUT_BYTES;
    const from = Math.max(text.length - MAX_OUTPUT_BYTES, rawWasCut ? MAX_OUTPUT_BYTES : 0);
    // Drop the word at the cut, which can start inside a character.
    return (from > 0 ? text.subarray(from).toString("utf8").replace(/^\S*/, "") : text.toString("utf8")).trim();
  }

  private exitFailure({ error, code, output }: Exit): Failure {
    if (error) return { kind: "spawn", text: error.message };
    const session = this.started ? null : SESSION_ERROR.exec(output);
    if (session) return { kind: "session", text: session[0] };
    const how = code === null ? "pi was ended by a signal" : `pi exited with code ${code}`;
    const text = output ? `${how}: ${output}` : `${how}.`;
    if (this.started || code !== 0 || this.dialogs.length === 0) return { kind: "exit", text };
    return { kind: "dialog", text: `An extension opened a dialog while pi started: ${listTitles(this.dialogs)}. ${text}` };
  }

  private die(failure: Failure): void {
    this.dead ??= failure;
    this.current?.fail(this.dead);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Failed(this.dead));
    }
    this.pending.clear();
  }
}

function endOf({ kind }: Failure): TurnResult["end"] {
  if (kind === "rejected" || kind === "too_large") return kind;
  return kind === "exit" ? "exited" : "unsettled";
}
