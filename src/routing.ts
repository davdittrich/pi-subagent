import path from "node:path";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

export type TaskType = "search" | "review" | "code";
export type ErrorCode =
  | "invalid_request"
  | "pi_missing"
  | "auth_required"
  | "model_not_found"
  | "session_busy"
  | "quota_exhausted"
  | "timeout"
  | "protocol_error"
  | "schema_mismatch";

export interface ValidatedRequest {
  prompt: string;
  sessionId?: string;
  taskTypeExplicit?: TaskType;
  effectiveTaskTypeDefault: TaskType;
  model?: string;
  thoughtLevel?: string;
  cwdExplicit?: string;
  cwdNormalized: string;
  verbose: boolean;
  readOnly?: boolean;
  denyExec: boolean;
  timeoutMs?: number;
  digest: boolean;
  skill?: string;
  json?: {
    schema: Record<string, unknown>;
    validate: (input: unknown) => { valid: boolean; errorMessage?: string };
  };
}

/** One tool call of a turn. `arguments` is JSON text; `error` is set when the call failed. */
export interface ToolCall {
  name: string;
  arguments: string;
  status: "completed" | "failed";
  error?: string;
}

/** Why a setup or a turn failed. Only rpc.ts sets the kind; classifyError maps it to an error code. */
export interface Failure {
  kind:
    | "spawn"
    | "session"
    | "invalid"
    | "no_model"
    | "model"
    | "rejected"
    | "command"
    | "exit"
    | "dialog"
    | "too_large"
    | "unsettled"
    | "bad_stop";
  text: string;
}

export interface ToolCallSummary {
  kind: string;
  title: string;
  status: "completed" | "failed";
}

export interface ToolError {
  tool: string;
  error: string;
  count: number;
}

export interface PiRunSuccess {
  session_id: string | null;
  model: string;
  thought_level: string;
  auth_method: "configured";
  response: string;
  tool_calls_count: number;
  tool_calls?: ToolCallSummary[];
  tool_errors?: ToolError[];
  warnings?: string[];
  structured_output?: unknown;
  usage: Record<string, unknown> | null;
  duration_ms: number;
  stop_reason: string;
}

export interface PiRunError {
  error_code: ErrorCode;
  message: string;
  hint: string;
  session_id: string | null;
  usage: Record<string, unknown> | null;
  duration_ms: number;
  partial_response?: string;
  tool_calls?: ToolCallSummary[];
  tool_errors?: ToolError[];
  warnings?: string[];
}

export const ERROR_HINTS: Record<ErrorCode, string> = {
  invalid_request: "Fix the named parameter or omit session_id.",
  pi_missing: "Install pi and put it on PATH, or set pi_cmd.",
  auth_required:
    "Set the provider's API key in the environment of the server, or run pi auth login with the provider's name in a terminal.",
  model_not_found:
    "Pass provider/id, an exact name, or a unique part of one; the message lists the live models. pi lists a model only if it has a key or login; a llama.cpp router may have to load it first.",
  session_busy: "Wait for the active turn or omit session_id.",
  quota_exhausted: "Wait for the rate limit or quota to reset, or pick another model.",
  timeout: "Increase timeout_ms or narrow the prompt scope; partial_response holds the reply so far.",
  protocol_error: "Check PI_SUBAGENT_LOG_FILE and pi --version.",
  schema_mismatch: "Follow up with session_id asking for JSON only.",
};

export function failed(
  error_code: ErrorCode,
  message: string,
  extra: Partial<PiRunError> = {},
): { ok: false; error: PiRunError } {
  const error = { error_code, message, hint: ERROR_HINTS[error_code], session_id: null, usage: null, duration_ms: 0 };
  return { ok: false, error: { ...error, ...extra } };
}

// invalid_request because PI_SUBAGENT_DEPTH is set: this server runs inside a delegated pi.
export const DEPTH_HINT = "Do the task yourself. pi_run cannot run inside pi_run.";

const DIGEST_CONTRACT =
  "\n\n---\nOUTPUT CONTRACT (digest): Return ONLY a compressed digest — key findings, decisions, and file:line references. Do NOT echo file contents or restate the input. Omit preamble and narration.\n";

const SKILL_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

// pi also takes a file path or the start of an ID, so two callers could run two processes on one session.
const SESSION_ID = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export function resolveSkill(
  requested: string | undefined,
  envReviewSkill: string | undefined,
  taskTypeExplicit: TaskType | undefined,
): string | undefined {
  if (requested) return requested;
  const fallback = envReviewSkill?.trim();
  return taskTypeExplicit === "review" && fallback && SKILL_NAME.test(fallback)
    ? fallback
    : undefined;
}

export function appendOutputContract(
  prompt: string,
  digest: boolean,
  jsonSchema?: Record<string, unknown>,
): string {
  let out = digest ? prompt + DIGEST_CONTRACT : prompt;
  if (jsonSchema) {
    out +=
      "\n\n---\nOUTPUT CONTRACT (json): Return ONLY one JSON value that validates against this JSON Schema. No prose, no code fence.\n" +
      JSON.stringify(jsonSchema);
  }
  return out;
}

export function parseJsonReply(text: string): unknown | undefined {
  const t = text.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/, "$1");
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

export function checkJsonReply(
  text: string,
  validate: NonNullable<ValidatedRequest["json"]>["validate"],
): { ok: true; value: unknown } | { ok: false; message: string } {
  const value = parseJsonReply(text);
  const check = value === undefined ? undefined : validate(value);
  if (check?.valid) return { ok: true, value };
  return {
    ok: false,
    message: `${check ? check.errorMessage : "reply is not JSON"}; reply starts: ${clip(text, 200)}`,
  };
}

const MAX_TIMEOUT_MS = 2_147_483_647;

const VALID_TASK_TYPES = new Set<string>(["search", "review", "code"]);

export function validateRequest(
  raw: unknown,
): { ok: true; value: ValidatedRequest } | { ok: false; error: PiRunError } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return failed("invalid_request", "Request arguments must be an object.");
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.prompt !== "string" || obj.prompt.trim().length === 0) {
    return failed("invalid_request", "prompt must be a non-empty string.");
  }

  let sessionId: string | undefined;
  if (obj.session_id !== undefined) {
    if (typeof obj.session_id !== "string" || !SESSION_ID.test(obj.session_id)) {
      return failed(
        "invalid_request",
        "session_id must be letters, digits, '.', '_' or '-', with a letter or digit at both ends.",
      );
    }
    sessionId = obj.session_id;
  }

  let taskTypeExplicit: TaskType | undefined;
  if (obj.task_type !== undefined) {
    if (
      typeof obj.task_type !== "string" ||
      !VALID_TASK_TYPES.has(obj.task_type)
    ) {
      return failed("invalid_request", "task_type must be one of: search, review, code.");
    }
    taskTypeExplicit = obj.task_type as TaskType;
  }

  let model: string | undefined;
  if (obj.model !== undefined) {
    if (typeof obj.model !== "string" || obj.model.trim().length === 0) {
      return failed("invalid_request", "model must be a non-empty string when set.");
    }
    model = obj.model.trim();
  }

  let thoughtLevel: string | undefined;
  if (obj.thought_level !== undefined) {
    if (typeof obj.thought_level !== "string" || obj.thought_level.trim().length === 0) {
      return failed("invalid_request", "thought_level must be a non-empty string when set.");
    }
    thoughtLevel = obj.thought_level;
  }

  let cwdExplicit: string | undefined;
  if (obj.cwd !== undefined) {
    if (
      typeof obj.cwd !== "string" ||
      obj.cwd.trim().length === 0 ||
      !path.isAbsolute(obj.cwd)
    ) {
      return failed("invalid_request", "cwd must be a non-empty absolute path when set.");
    }
    cwdExplicit = path.resolve(obj.cwd);
  }

  if (obj.verbose !== undefined && typeof obj.verbose !== "boolean") {
    return failed("invalid_request", "verbose must be a boolean when set.");
  }
  if (obj.deny_exec !== undefined && typeof obj.deny_exec !== "boolean") {
    return failed("invalid_request", "deny_exec must be a boolean when set.");
  }
  if (obj.read_only !== undefined && typeof obj.read_only !== "boolean") {
    return failed("invalid_request", "read_only must be a boolean when set.");
  }
  if (obj.digest !== undefined && typeof obj.digest !== "boolean") {
    return failed("invalid_request", "digest must be a boolean when set.");
  }
  if (obj.skill !== undefined && (typeof obj.skill !== "string" || !SKILL_NAME.test(obj.skill))) {
    return failed("invalid_request", "skill must match [A-Za-z0-9_.:-], 1-100 characters, when set.");
  }

  let json: ValidatedRequest["json"];
  if (obj.json_schema !== undefined) {
    if (
      typeof obj.json_schema !== "object" ||
      obj.json_schema === null ||
      Array.isArray(obj.json_schema)
    ) {
      return failed("invalid_request", "json_schema must be an object when set.");
    }
    const schema = obj.json_schema as Record<string, unknown>;
    try {
      json = { schema, validate: new AjvJsonSchemaValidator().getValidator(schema) };
    } catch (e) {
      return failed(
        "invalid_request",
        `json_schema is not a valid JSON Schema: ${(e as Error).message}`,
      );
    }
  }

  let timeoutMs: number | undefined;
  if (obj.timeout_ms !== undefined) {
    if (
      typeof obj.timeout_ms !== "number" ||
      !Number.isInteger(obj.timeout_ms) ||
      obj.timeout_ms < 1 ||
      obj.timeout_ms > MAX_TIMEOUT_MS
    ) {
      return failed(
        "invalid_request",
        `timeout_ms must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
      );
    }
    timeoutMs = obj.timeout_ms;
  }

  return {
    ok: true,
    value: {
      prompt: obj.prompt,
      sessionId,
      taskTypeExplicit,
      effectiveTaskTypeDefault: taskTypeExplicit ?? "code",
      model,
      thoughtLevel,
      cwdExplicit,
      cwdNormalized: cwdExplicit ?? path.resolve(process.cwd()),
      verbose: obj.verbose ?? false,
      readOnly: obj.read_only,
      denyExec: obj.deny_exec ?? false,
      timeoutMs,
      digest: obj.digest ?? false,
      skill: obj.skill,
      json,
    },
  };
}

export function parsePiCmd(
  raw: string | undefined,
): { ok: true; cmd: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, cmd: ["pi"] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      message: "PI_SUBAGENT_PI_CMD must be a valid JSON string array.",
    };
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    return {
      ok: false,
      message:
        "PI_SUBAGENT_PI_CMD must be a non-empty JSON array of non-empty strings.",
    };
  }
  return { ok: true, cmd: parsed };
}

export function summarizeToolErrors(
  failures: Iterable<{ tool: string; error: string }>,
): ToolError[] {
  const byKey = new Map<string, ToolError>();
  for (const f of failures) {
    const key = `${f.tool}\0${f.error}`;
    const seen = byKey.get(key);
    if (seen) seen.count += 1;
    else byKey.set(key, { tool: f.tool, error: f.error, count: 1 });
  }
  return [...byKey.values()];
}

export type TurnReport = Pick<PiRunSuccess, "tool_calls" | "tool_errors" | "warnings">;

// An extension dialog that the server cancelled is otherwise invisible.
export function refusalWarning(titles: readonly string[]): string {
  const shown = titles.slice(0, 10).map((t) => clip(t, 100)).join(", ");
  const more = titles.length > 10 ? ` +${titles.length - 10} more` : "";
  return `Cancelled an extension dialog: ${shown}${more}. pi may have refused a tool call or ended its turn early.`;
}

/** Per-turn report shared by the success result and the errors. */
export function turnReport(
  turn: { tools: readonly ToolCall[]; dialogs: readonly string[] },
  verbose: boolean,
): TurnReport {
  const report: TurnReport = {};
  if (verbose) {
    report.tool_calls = turn.tools.map((t) => ({ kind: t.name, title: clip(t.arguments, 100), status: t.status }));
  }
  const toolErrors = summarizeToolErrors(
    turn.tools
      .filter((t) => t.status === "failed")
      .map((t) => ({ tool: t.name, error: clip(t.error ?? "failed", 200) })),
  );
  if (toolErrors.length > 0) report.tool_errors = toolErrors;
  if (turn.dialogs.length > 0) report.warnings = [refusalWarning(turn.dialogs)];
  return report;
}

/** A model as pi lists it. */
export interface LiveModel {
  provider: string;
  id: string;
  name: string;
}

export const displayModel = (m: { provider: string; id: string }): string => `${m.provider}/${m.id}`;

/** The command /pi-models reads this text. */
export const liveModelList = (live: readonly LiveModel[]): string =>
  `Live models: ${live.map(displayModel).join(", ") || "none"}.`;

// Order: exact provider/id, exact plain ID, exact name, unique case-insensitive part of a plain ID or name.
// The message of a failure lists the live models.
export function resolveModel(
  requested: string,
  live: readonly LiveModel[],
): { ok: true; provider: string; id: string } | { ok: false; message: string } {
  const notFound = (problem: string) => ({
    ok: false as const,
    message: `${problem} ${liveModelList(live)}`,
  });
  const needle = requested.toLowerCase();
  const rules: ((m: LiveModel) => boolean)[] = [
    (m) => displayModel(m) === requested,
    (m) => m.id === requested,
    (m) => m.name === requested,
    (m) => m.id.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle),
  ];
  for (const rule of rules) {
    const [first, ...others] = live.filter(rule);
    if (!first) continue;
    if (others.length === 0) return { ok: true, provider: first.provider, id: first.id };
    const matches = [first, ...others].map(displayModel).join(", ");
    return notFound(`Model "${requested}" is ambiguous: it matches ${matches}.`);
  }
  return notFound(`Model "${requested}" was not found in live models.`);
}

// `level` is set only if pi must change it. `supported` belongs to the current model; ["off"] means no thinking.
export function resolveThinking(
  requested: string | undefined,
  supported: readonly string[],
): { ok: true; level?: string; warning?: string } | { ok: false; message: string } {
  if (requested === undefined) return { ok: true };
  if (supported.length === 1 && supported[0] === "off") {
    if (requested === "off") return { ok: true };
    return { ok: true, warning: `thought_level "${requested}" was ignored: the model has no thinking.` };
  }
  if (supported.includes(requested)) return { ok: true, level: requested };
  return {
    ok: false,
    message: `thought_level "${requested}" is not supported by the active model. Live values: ${supported.join(", ")}.`,
  };
}

const SEARCH_HINT =
  "If you have a web search or fetch tool, use it to verify current facts and include source URLs. If you have none, say so in your first line.";

/** The whole prompt of a turn, in the order that pi needs: it expands /skill: only at the start. */
export function buildPrompt(a: {
  prompt: string;
  taskType: TaskType;
  firstTurn: boolean;
  skill?: string;
  digest: boolean;
  jsonSchema?: Record<string, unknown>;
}): string {
  let out = a.prompt;
  if (a.firstTurn) {
    const refs = a.taskType === "search" ? "" : " with file:line references";
    out += `\n\nReturn concise findings${refs} unless the prompt asks for full output.`;
    if (a.taskType === "search" && !/\bweb[ _]search\b/i.test(a.prompt)) out = `${SEARCH_HINT}\n\n${out}`;
  }
  // pi expands /skill: only at the start of the prompt.
  if (a.skill) out = `/skill:${a.skill} ${out}`;
  return appendOutputContract(out, a.digest, a.jsonSchema);
}

// Plugin config (userConfig, exported as PI_SUBAGENT_CFG_<NAME>) beats PI_SUBAGENT_<NAME>.
export function readSetting(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const cfg = env[`PI_SUBAGENT_CFG_${name}`]?.trim();
  if (cfg && cfg !== "inherit") return cfg;
  return env[`PI_SUBAGENT_${name}`]?.trim() || undefined;
}

// A malformed or out-of-range value gives the fallback and a warning text.
export function parseCount(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): { value: number; warning?: string } {
  const text = raw?.trim();
  if (!text) return { value: fallback };
  const value = Number(text);
  if (/^\d+$/.test(text) && value >= min && value <= max) return { value };
  return {
    value: fallback,
    warning: `"${clip(text, 100)}" is not an integer from ${min} to ${max}; using ${fallback}.`,
  };
}

export type SessionMode = "read-only" | "read-write";

// First matching rule wins. A session that the server does not know (coldLoad) falls back to read-only.
export function sessionMode(a: {
  readOnly?: boolean;
  taskTypeExplicit?: TaskType;
  storedMode: SessionMode | null;
  coldLoad: boolean;
}): SessionMode {
  if (a.readOnly !== undefined) return a.readOnly ? "read-only" : "read-write";
  if (a.taskTypeExplicit !== undefined) {
    return a.taskTypeExplicit === "code" ? "read-write" : "read-only";
  }
  if (a.storedMode !== null) return a.storedMode;
  return a.coldLoad ? "read-only" : "read-write";
}

/**
 * The flags after the pi command. `session` is a session file path or ID.
 * `wasLimited`: the session can have run without some tools. pi stores that, so they must be added again.
 */
export function piArgs(a: { mode: SessionMode; denyExec: boolean; session?: string; wasLimited?: boolean }): string[] {
  const readOnly = a.mode === "read-only";
  const excluded = ["mcp__*__pi_run"];
  if (readOnly || a.denyExec) excluded.push("bash", "powershell");
  if (readOnly) excluded.push("edit", "write");
  const added = readOnly || a.denyExec ? ["+read", "+grep", "+find", "+ls"] : [];
  if (a.wasLimited && !readOnly) added.push("+edit", "+write");
  if (a.wasLimited && !readOnly && !a.denyExec) added.push("+bash");
  const args = ["--mode", "rpc", "--exclude-tools", excluded.join(",")];
  if (added.length > 0) args.push("--tools", added.join(","));
  if (a.session !== undefined) args.push("--session", a.session);
  return args;
}

// Removes sk- tokens and the values of environment variables that hold keys.
export function redactSecrets(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  // All spans are found in the original text, so a key that contains or overlaps another leaves no rest.
  const spans: [number, number][] = [];
  for (const m of text.matchAll(/\bsk-[A-Za-z0-9_-]{6,}/g)) spans.push([m.index, m.index + m[0].length]);
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 8 || !/_(KEY|TOKEN|SECRET|PASSWORD)$/.test(name)) continue;
    // Tool arguments are JSON text, where a key can be escaped.
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) {
      for (let i = text.indexOf(form); i >= 0; i = text.indexOf(form, i + 1)) spans.push([i, i + form.length]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let out = "";
  let end = 0;
  for (const [from, to] of spans) {
    if (from >= end) out += `${text.slice(end, from)}[redacted]`;
    end = Math.max(end, to);
  }
  return out + text.slice(end);
}

// Redacts before the cut, because a part of a key could remain otherwise.
export function clip(text: string, n: number): string {
  return redactSecrets(text).slice(0, n);
}

export function classifyError(failure: Failure): { error_code: ErrorCode; hint: string } {
  const as = (error_code: ErrorCode, hint = ERROR_HINTS[error_code]) => ({ error_code, hint });
  switch (failure.kind) {
    case "invalid":
    case "session":
      return as("invalid_request");
    case "no_model":
      return as("model_not_found");
    case "spawn":
      return as("pi_missing");
    case "model":
      if (/^(401|403)\b/.test(failure.text)) return as("auth_required");
      if (/^429\b/.test(failure.text)) return as("quota_exhausted");
      if (failure.text.startsWith("Connection error")) return as("protocol_error", "Check that the model server runs.");
      return as("protocol_error");
    case "rejected":
      return as("protocol_error", "Send the call again.");
    default:
      return as("protocol_error");
  }
}
