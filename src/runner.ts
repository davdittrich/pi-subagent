import fs from "node:fs";
import {
  buildPrompt,
  checkJsonReply,
  classifyError,
  DEPTH_HINT,
  failed,
  parseCount,
  parsePiCmd,
  piArgs,
  readSetting,
  redactSecrets,
  removedTools,
  sessionMode,
  turnReport,
  validateRequest,
  type ErrorCode,
  type Failure,
  type PiRunError,
  type PiRunInput,
  type PiRunSuccess,
  type SessionMode,
  type ValidatedRequest,
} from "./routing.js";
import { start, type PiProcess, type ProgressInfo, type State, type TurnResult } from "./rpc.js";

export type PiRunResult = { ok: true; data: PiRunSuccess } | { ok: false; error: PiRunError };

const SHUTTING_DOWN = "The server is shutting down.";

/** One pi process, which is busy, idle (in the pool) or being stopped. */
interface Live {
  pi: PiProcess;
  /** Start flags without the session. */
  flags: string;
  /** null until pi names the session. */
  sessionId: string | null;
  idleTimer?: NodeJS.Timeout;
  stopped?: Promise<void>;
}

interface Session {
  id: string;
  cwd: string;
  file: string | null;
  mode: SessionMode;
  /** Built-in tools that the session can be without now. */
  lost: string[];
  /** State of the session file after the last turn; null if there is no file. */
  stamp: string | null;
}

/** A call that passed the checks. */
interface Call {
  req: ValidatedRequest;
  cmd: string[];
  known: Session | undefined;
  signal: AbortSignal;
  timedOut: () => boolean;
  onProgress?: (info: ProgressInfo) => void;
  /** The session that this call holds as busy. */
  sessionId?: string;
  live?: Live;
}

type LogEvent = "start" | "turn_start" | "turn_end" | "cancel" | "stop" | "shutdown";
interface LogFields {
  session_id?: string | null;
  pid?: number | null;
  duration_ms?: number | null;
  error_code?: ErrorCode | "cancelled" | null;
}

export class PiRunner {
  private readonly idleProcesses = countSetting("idle_processes", 1, 0, Number.MAX_SAFE_INTEGER);
  private readonly idleMs = countSetting("idle_ms", 600_000, 1, 2_147_483_647);
  /** Kept until the server ends: a record is small, and without it a follow-up runs read-only. */
  private readonly sessions = new Map<string, Session>();
  /** IDs of the sessions that run a call, also of those without a record. */
  private readonly busy = new Set<string>();
  /** Every process that has not ended, at most one per session. Nothing else keeps a process. */
  private readonly processes = new Set<Live>();
  /** The idle processes, longest idle first. */
  private readonly idle = new Set<Live>();
  private shuttingDown = false;

  async run(
    input: PiRunInput,
    opts: { signal: AbortSignal; onProgress?: (info: ProgressInfo) => void },
  ): Promise<PiRunResult> {
    const startTime = Date.now();
    let done: PiRunSuccess | PiRunError | undefined;
    try {
      const result = await this.admit(input, opts, startTime);
      done = result.ok ? result.data : result.error;
      done.duration_ms = Date.now() - startTime;
      return redactAll(result) as PiRunResult;
    } catch (err) {
      // For example a structured_output that is nested too deep to walk. With the session, the caller can ask again.
      const { session_id, usage } = done ?? { session_id: input.session_id ?? null, usage: null };
      const extra = { session_id, usage, duration_ms: Date.now() - startTime };
      return redactAll(failed("protocol_error", `pi_run failed: ${(err as Error).message}`, extra)) as PiRunResult;
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    log("shutdown");
    await Promise.all([...this.processes].map((live) => this.stop(live)));
  }

  /** Checks the call and marks its session as busy, without a wait in between. */
  private async admit(
    input: PiRunInput,
    opts: { signal: AbortSignal; onProgress?: (info: ProgressInfo) => void },
    startTime: number,
  ): Promise<PiRunResult> {
    if (this.shuttingDown) return failed("protocol_error", SHUTTING_DOWN);
    if (process.env.PI_SUBAGENT_DEPTH) {
      return failed("invalid_request", "This server runs inside a delegated pi.", { hint: DEPTH_HINT });
    }
    const validated = validateRequest(input);
    if (!validated.ok) return validated;
    const req = validated.value;
    const { sessionId } = req;
    const known = sessionId === undefined ? undefined : this.sessions.get(sessionId);
    const session_id = known?.id ?? null;
    const cmd = parsePiCmd(readSetting("PI_CMD"));
    if (!cmd.ok) return failed("protocol_error", cmd.message, { session_id });
    if (known && req.cwdExplicit !== undefined && req.cwdExplicit !== known.cwd) {
      const message = `cwd "${req.cwdExplicit}" is not the directory of the session, "${known.cwd}".`;
      return failed("invalid_request", message, { session_id });
    }
    if (sessionId !== undefined) {
      if (this.busy.has(sessionId)) {
        return failed("session_busy", `Session ${sessionId} runs another turn.`, { session_id: sessionId });
      }
      this.busy.add(sessionId);
    }

    const timeout = new AbortController();
    const timer = req.timeoutMs === undefined ? undefined : setTimeout(() => timeout.abort(), req.timeoutMs);
    const signal = AbortSignal.any([opts.signal, timeout.signal]);
    const timedOut = () => signal.aborted && signal.reason === timeout.signal.reason;
    const call: Call = { req, cmd: cmd.cmd, known, signal, timedOut, onProgress: opts.onProgress, sessionId };
    try {
      const result = await this.converse(call);
      const cancelled = signal.aborted && !timedOut() && !result.ok;
      log("turn_end", {
        session_id: call.sessionId,
        pid: call.live?.pi.pid,
        duration_ms: Date.now() - startTime,
        error_code: cancelled ? "cancelled" : result.ok ? null : result.error.error_code,
      });
      return result;
    } finally {
      clearTimeout(timer);
      if (call.sessionId !== undefined) this.busy.delete(call.sessionId);
    }
  }

  /** Runs one turn. Its process is idle or gone when this returns. */
  private async converse(call: Call): Promise<PiRunResult> {
    const { req, known, signal } = call;
    const session_id = known?.id ?? null;
    const mode = sessionMode({
      readOnly: req.readOnly,
      taskTypeExplicit: req.taskTypeExplicit,
      storedMode: known?.mode ?? null,
      coldLoad: req.sessionId !== undefined && !known,
    });
    let keep = false;
    try {
      const refusal = await this.getProcess(call, mode);
      if (refusal) return refusal;
      const live = call.live!;

      const skill = req.skill ?? (req.taskTypeExplicit === "review" ? readSetting("REVIEW_SKILL") : undefined);
      const request = { sessionId: req.sessionId, model: req.model, thinking: req.thoughtLevel, skill };
      const state = await raceAbort(signal, live.pi.setup(request));
      if ("kind" in state) return this.failedBy(state, { session_id });
      if (req.sessionId !== undefined && !known && req.readOnly === undefined && !req.taskTypeExplicit) {
        state.warnings.push(
          "This server does not know the session, for example after a restart, so the session is now read-only. " +
            "To allow edits and shell commands, pass read_only: false.",
        );
      }

      const { sessionId, sessionFile: file } = state;
      const session: Session = {
        id: sessionId,
        cwd: known?.cwd ?? req.cwdNormalized,
        file,
        mode,
        lost: [...new Set([...this.lostTools(call), ...removedTools(mode, req.denyExec)])],
        stamp: null,
      };
      call.sessionId = live.sessionId = sessionId;
      this.busy.add(sessionId);
      this.sessions.set(sessionId, session);

      const prompt = buildPrompt({
        prompt: req.prompt,
        taskType: req.effectiveTaskTypeDefault,
        firstTurn: req.sessionId === undefined,
        skill,
        digest: req.digest,
        jsonSchema: req.json?.schema,
      });
      log("turn_start", { session_id: sessionId, pid: live.pi.pid });
      const turn = await live.pi.turn(prompt, { signal, onProgress: call.onProgress });

      session.stamp = stampOf(file);
      // The start added the other lost tools again, but pi stores that only with a run.
      if (turn.stopReason !== null) session.lost = removedTools(mode, req.denyExec);
      // The file of a known session can come back.
      const stored = known !== undefined || session.stamp !== null;
      if (!stored) this.sessions.delete(sessionId);
      keep = turn.end === "settled" && turn.state.sessionId === sessionId && session.stamp !== null;
      return this.judge(call, state, turn, stored ? sessionId : null);
    } catch (err) {
      // Only raceAbort rejects: the call ended before its prompt was sent.
      if (!signal.aborted) throw err;
      return this.interrupted(call, { session_id });
    } finally {
      // The session stays busy until its process is gone.
      if (call.live && !(keep && this.pool(call.live))) await this.stop(call.live);
    }
  }

  /** Nothing is known about a session from before this server. */
  private lostTools({ req, known }: Call): string[] {
    return known?.lost ?? (req.sessionId === undefined ? [] : removedTools("read-only", false));
  }

  /** Sets the process of the call, or returns why there is none. */
  private async getProcess(call: Call, mode: SessionMode): Promise<PiRunResult | undefined> {
    const { req, known, signal } = call;
    const session_id = known?.id ?? null;
    const { denyExec } = req;
    const cwd = known?.cwd ?? req.cwdNormalized;
    const flags = piArgs({ mode, denyExec }).join(" ");
    if (known) {
      const live = [...this.processes].find(({ sessionId }) => sessionId === known.id);
      // A file that changed holds turns that the live process does not know, and it would drop them.
      // A live process does not notice that its directory is gone.
      if (
        live &&
        this.unpool(live) &&
        live.pi.running &&
        live.flags === flags &&
        stampOf(known.file) === known.stamp &&
        isUsableDir(cwd)
      ) {
        call.live = live;
        return;
      }
      // Two processes on one session file lose turns.
      if (live) await raceAbort(signal, this.stop(live));
    }
    signal.throwIfAborted();
    if (this.shuttingDown) return failed("protocol_error", SHUTTING_DOWN, { session_id });
    // A start in a bad directory fails with the same error code as a missing pi.
    if (!isUsableDir(cwd)) {
      return failed("invalid_request", `The directory "${cwd}" does not exist or cannot be entered.`, { session_id });
    }
    // Without the file, pi looks the ID up and reports that the session is unknown.
    const session = known?.file && stampOf(known.file) !== null ? known.file : req.sessionId;
    const pi = start(call.cmd, piArgs({ mode, denyExec, session, lost: this.lostTools(call) }), cwd);
    const live: Live = { pi, flags, sessionId: req.sessionId ?? null };
    call.live = live;
    this.processes.add(live);
    log("start", { session_id: live.sessionId, pid: pi.pid });
    void pi.exited.then(() => {
      this.processes.delete(live);
      if (this.unpool(live)) log("stop", { session_id: live.sessionId, pid: pi.pid, error_code: "protocol_error" });
    });
  }

  /** Makes a process idle. False if it has ended or the server is shutting down. */
  private pool(live: Live): boolean {
    if (this.shuttingDown || !live.pi.running) return false;
    this.idle.add(live);
    live.idleTimer = setTimeout(() => void this.stop(live), this.idleMs);
    for (const longest of this.idle) {
      if (this.idle.size <= this.idleProcesses) break;
      void this.stop(longest);
    }
    return true;
  }

  /** Takes a process out of the pool. False if it was not idle. */
  private unpool(live: Live): boolean {
    clearTimeout(live.idleTimer);
    return this.idle.delete(live);
  }

  private stop(live: Live): Promise<void> {
    this.unpool(live);
    const startTime = Date.now();
    live.stopped ??= live.pi.stop().then(() =>
      log("stop", { session_id: live.sessionId, pid: live.pi.pid, duration_ms: Date.now() - startTime }),
    );
    return live.stopped;
  }

  private judge(call: Call, state: State, turn: TurnResult, session_id: string | null): PiRunResult {
    const { req } = call;
    const { usage, failure } = turn;
    const report = turnReport(turn, req.verbose);
    const warnings = [...state.warnings, ...(report.warnings ?? [])];
    if (turn.state.sessionId !== state.sessionId) {
      warnings.push(`The prompt moved pi to the session ${turn.state.sessionId}. This session continues without that change.`);
    }
    const kept = turn.tools.length;
    if (kept < turn.toolCount) warnings.push(`tool_calls and tool_errors cover only the first ${kept} tool calls.`);
    const extra = { session_id, usage, ...report, ...(warnings.length > 0 && { warnings }) };
    const text = [turn.text, turn.partial].filter(Boolean).join("\n\n");
    const partial = text ? { partial_response: text } : {};
    if (turn.aborted) return this.interrupted(call, { ...extra, ...(call.timedOut() && partial) });
    if (failure) return this.failedBy(failure, { ...extra, ...(["model", "exit"].includes(failure.kind) && partial) });

    const stop_reason = turn.stopReason ?? "handled";
    if (stop_reason === "length") warnings.push("The reply was cut off at the output limit of the model.");
    if (stop_reason === "toolUse") {
      const [name, second] = turn.lastTools;
      const who = second === undefined ? `The tool ${name}` : "Several tools";
      // Some local model servers report a tool call that is not there.
      if (name === undefined) warnings.push("The model stopped for a tool call but sent none.");
      else warnings.push(`${who} ended the run, so the model gave no final reply.`);
    }
    if (stop_reason === "handled") warnings.push("pi handled the prompt itself, so there is no reply of a model.");
    else if (!turn.text.trim()) warnings.push("The reply has no text.");
    if (warnings.length > 0) extra.warnings = warnings;

    const check = req.json && checkJsonReply(turn.lastText, req.json.validate);
    if (check && !check.ok) return failed("schema_mismatch", check.message, { ...extra, ...partial });
    return {
      ok: true,
      data: {
        ...extra,
        model: turn.state.model,
        thought_level: turn.state.thinkingLevel,
        auth_method: "configured",
        response: turn.text,
        tool_calls_count: turn.toolCount,
        ...(check && { structured_output: check.value }),
        duration_ms: 0,
        stop_reason,
      },
    };
  }

  private failedBy(failure: Failure, extra?: Partial<PiRunError>): PiRunResult {
    // The shutdown ends pi in a running call.
    if (this.shuttingDown) return failed("protocol_error", SHUTTING_DOWN, extra);
    const { error_code, hint } = classifyError(failure);
    return failed(error_code, failure.text, { hint, ...extra });
  }

  private interrupted(call: Call, extra: Partial<PiRunError>): PiRunResult {
    const timedOut = call.timedOut();
    log("cancel", {
      session_id: call.sessionId,
      pid: call.live?.pi.pid,
      error_code: timedOut ? "timeout" : "cancelled",
    });
    return timedOut
      ? failed("timeout", `pi_run timed out after ${call.req.timeoutMs} ms.`, extra)
      : failed("protocol_error", "The client cancelled pi_run.", extra);
  }
}

async function raceAbort<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    // The handler comes first: a pre-aborted signal must still consume a later rejection of the promise.
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Size and modification time of a file; null if there is none. */
function stampOf(file: string | null): string | null {
  try {
    const { size, mtimeNs } = fs.statSync(file!, { bigint: true });
    return `${size} ${mtimeNs}`;
  } catch {
    return null;
  }
}

function isUsableDir(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.X_OK);
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function countSetting(name: string, fallback: number, min: number, max: number): number {
  const { value, warning } = parseCount(readSetting(name.toUpperCase()), fallback, min, max);
  if (warning) process.stderr.write(`[pi-subagent] ${name}: ${warning}\n`);
  return value;
}

/**
 * Redacts every string of a JSON value. Of the field names, only those that the server does not define can hold a key.
 * One copy of the environment serves all strings, because `process.env` is slow to read.
 */
function redactAll(value: unknown, env = { ...process.env }, names = false): unknown {
  if (typeof value === "string") return redactSecrets(value, env);
  if (Array.isArray(value)) return value.map((item) => redactAll(item, env, names));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      names ? redactSecrets(key, env) : key,
      redactAll(item, env, names || key === "structured_output" || key === "usage"),
    ]),
  );
}

let logFailed = false;
function log(event: LogEvent, fields: LogFields = {}): void {
  const file = readSetting("LOG_FILE");
  if (!file) return;
  const line = {
    ts: new Date().toISOString(),
    event,
    session_id: fields.session_id ?? null,
    pid: fields.pid ?? null,
    duration_ms: fields.duration_ms ?? null,
    error_code: fields.error_code ?? null,
  };
  try {
    fs.appendFileSync(file, `${JSON.stringify(redactAll(line))}\n`);
  } catch (err) {
    // A log that cannot be written must not end the call.
    if (!logFailed) process.stderr.write(`[pi-subagent] log_file: ${redactSecrets((err as Error).message)}\n`);
    logFailed = true;
  }
}
