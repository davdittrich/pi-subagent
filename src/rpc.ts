import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { displayModel, type Failure, type ToolCall } from "./routing.js";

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
  skill?: string;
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

export interface TurnResult {
  /** Only a settled turn leaves a process that can take another one. */
  end: "settled" | "rejected" | "unsettled" | "exited" | "too_large";
  aborted: boolean;
  /** pi consumed the prompt without a run, for example as an extension command. */
  handled: boolean;
  /** Differs from State.sessionId if a command moved pi to another session. */
  sessionId: string;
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
  /** Titles of the dialogs cancelled since the last turn. */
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
  readonly exited: Promise<Exit>;
  /** Sends no command if the state is known and nothing is requested. */
  setup(request: Setup): Promise<State | Failure>;
  turn(
    prompt: string,
    opts: { signal: AbortSignal; onProgress?: (info: ProgressInfo) => void },
  ): Promise<TurnResult>;
  /** Resolves when pi is gone. Safe to call twice. */
  stop(): Promise<void>;
}

export function start(cmd: string[], args: string[], cwd: string, limits: Partial<Limits> = {}): PiProcess {
  return new RpcProcess(cmd, args, cwd, { ...DEFAULT_LIMITS, ...limits });
}

type PiRecord = Record<string, unknown>;

class RpcProcess implements PiProcess {
  readonly pid: number | undefined;
  readonly exited: Promise<Exit>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly limits: Limits;
  private lineChunks: Buffer[] = [];
  private nextId = 1;
  private readonly pending = new Map<string, { resolve: (data: PiRecord) => void; reject: (err: Error) => void }>();
  private onEvent: ((event: PiRecord) => void) | null = null;
  private failTurn: ((err: Error) => void) | null = null;
  private state: State | null = null;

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
    // Writing to a process that just exited raises EPIPE; `exited` reports the exit.
    this.child.stdin.on("error", () => {});
    // An unread pipe would block pi. T2: keep the last 64 KiB for error messages.
    this.child.stderr.resume();
    this.child.stdout.on("data", (chunk: Buffer) => this.readChunk(chunk));
    this.exited = new Promise((resolve) => {
      this.child.once("error", (error) => resolve({ error, code: null, output: "" }));
      this.child.once("close", (code) => resolve({ error: null, code, output: "" }));
    });
    void this.exited.then(({ error, code }) =>
      this.failAll(new Error(`T2: a pi exit is not mapped yet (${error?.message ?? `code ${code}`})`)),
    );
  }

  async setup(request: Setup): Promise<State | Failure> {
    if (Object.values(request).some((v) => v !== undefined)) {
      throw new Error("T2: setup requests are not built yet");
    }
    if (this.state) return { ...this.state, warnings: [] };
    const s = await this.command("get_state");
    const model = s.model as { provider: string; id: string } | undefined;
    if (!model || model.provider === "unknown") throw new Error("T2: a missing model is not mapped yet");
    this.state = {
      sessionId: s.sessionId as string,
      sessionFile: (s.sessionFile as string | undefined) ?? null,
      model: displayModel(model),
      thinkingLevel: s.thinkingLevel as string,
      warnings: [],
    };
    return this.state;
  }

  async turn(
    prompt: string,
    opts: { signal: AbortSignal; onProgress?: (info: ProgressInfo) => void },
  ): Promise<TurnResult> {
    const { state } = this;
    if (!state) throw new Error("turn needs a successful setup");
    const result: TurnResult = {
      end: "settled",
      aborted: false,
      handled: false,
      sessionId: state.sessionId,
      text: "",
      lastText: "",
      partial: "",
      stopReason: null,
      usage: null,
      failure: null,
      tools: [],
      toolCount: 0,
      dialogs: [],
    };
    const onAbort = () => this.failTurn?.(new Error("T2: cancel is not built yet"));
    try {
      // Listen first: events can arrive before the response to the prompt.
      const settled = new Promise<void>((resolve, reject) => {
        this.failTurn = reject;
        this.onEvent = (event) => {
          if (event.type === "agent_settled") resolve();
          else this.readEvent(event, result, opts.onProgress);
        };
      });
      opts.signal.addEventListener("abort", onAbort, { once: true });
      if (opts.signal.aborted) onAbort();
      const accepted = this.command("prompt", { message: prompt }).then(({ disposition }) => {
        if (disposition !== "started") throw new Error(`T2: disposition ${String(disposition)} is not built yet`);
      });
      await Promise.all([accepted, settled]);
      if (result.stopReason === null) throw new Error("T2: a turn without a message is not built yet");
      return result;
    } finally {
      opts.signal.removeEventListener("abort", onAbort);
      this.onEvent = null;
      this.failTurn = null;
    }
  }

  // T2: a second SIGTERM after termMs, SIGKILL after killMs more.
  async stop(): Promise<void> {
    this.child.kill("SIGTERM");
    await this.exited;
  }

  private readEvent(event: PiRecord, result: TurnResult, onProgress?: (info: ProgressInfo) => void): void {
    if (event.type === "message_update") {
      const update = event.assistantMessageEvent as { type: string; delta?: string };
      if (update.type !== "text_delta") return;
      result.partial += update.delta;
      const bytes = Buffer.byteLength(result.partial);
      onProgress?.({ message: `Receiving response (${bytes} bytes)`, isToolTransition: false });
      return;
    }
    const message = event.message as PiRecord | undefined;
    if (event.type !== "message_end" || message?.role !== "assistant") return;
    if (message.stopReason !== "stop" || result.stopReason !== null) {
      this.failTurn?.(new Error(`T2: only one message that ends with stop is built yet, not ${String(message.stopReason)}`));
      return;
    }
    const content = message.content as Array<{ type: string; text?: string }>;
    result.text = content.map((part) => (part.type === "text" ? part.text : "")).join("");
    result.lastText = result.text;
    result.partial = "";
    result.stopReason = message.stopReason;
    result.usage = message.usage as Record<string, unknown>;
  }

  private command(type: string, fields: PiRecord = {}): Promise<PiRecord> {
    const id = `r${this.nextId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    });
  }

  // Split on LF only: readline also splits on characters that are valid inside JSON strings.
  private readChunk(chunk: Buffer): void {
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      const line = Buffer.concat([...this.lineChunks, chunk.subarray(start, end)]).toString("utf8");
      this.lineChunks = [];
      start = end + 1;
      this.readLine(line);
    }
    this.lineChunks.push(chunk.subarray(start));
  }

  private readLine(line: string): void {
    let record: PiRecord;
    try {
      record = JSON.parse(line) as PiRecord;
    } catch {
      return this.failAll(new Error("T2: a line that is not JSON is not built yet"));
    }
    if (record.type === "extension_ui_request") {
      return this.failAll(new Error("T2: extension dialogs are not built yet"));
    }
    if (record.type !== "response") return this.onEvent?.(record);
    const request = this.pending.get(record.id as string);
    this.pending.delete(record.id as string);
    if (record.success) request?.resolve((record.data ?? {}) as PiRecord);
    else request?.reject(new Error(`T2: a failed command is not mapped yet (${String(record.error)})`));
  }

  private failAll(err: Error): void {
    this.failTurn?.(err);
    for (const request of this.pending.values()) request.reject(err);
    this.pending.clear();
  }
}
