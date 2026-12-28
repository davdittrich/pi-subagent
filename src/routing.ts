import path from "node:path";
import { runInNewContext } from "node:vm";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import ajvFormats from "ajv-formats";
import { z } from "zod";

const TASK_TYPES = ["search", "review", "code"] as const;
export type TaskType = (typeof TASK_TYPES)[number];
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
  skills?: string[];
  json?: {
    schema: Record<string, unknown>;
    /** Returns the error text, or null for a value that matches. */
    validate: (input: unknown) => string | null;
  };
}

/** One tool call of a turn: the start of its arguments as JSON text and, if it failed, the start of its error text. */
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

const DIGEST_CONTRACT =
  "\n\n---\nOUTPUT CONTRACT (digest): Return ONLY a compressed digest — key findings, decisions, and file:line references. Do NOT echo file contents or restate the input. Omit preamble and narration.\n";

// pi also takes a file path or the start of an ID, so two callers could run two processes on one session.
const SESSION_ID = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;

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
  // One group takes all, also the line breaks: a pattern that can split them in several ways needs quadratic time.
  const t = text.trim().replace(/^```(?:json)?([\s\S]*)```$/, (_, body: string) => body.trim());
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** JSON.parse reads 1e309 as Infinity, which passes as a number and then leaves the server as null. */
function hasInfinity(value: unknown): boolean {
  // No recursion, which would fail on a deep reply.
  const open = [value];
  while (open.length > 0) {
    const item = open.pop();
    if (item === Infinity || item === -Infinity) return true;
    if (item !== null && typeof item === "object") for (const inner of Object.values(item)) open.push(inner);
  }
  return false;
}

export function checkJsonReply(
  text: string,
  validate: NonNullable<ValidatedRequest["json"]>["validate"],
): { ok: true; value: unknown } | { ok: false; message: string } {
  const value = parseJsonReply(text);
  const problem =
    value === undefined ? "reply is not JSON"
    : hasInfinity(value) ? "reply has a number that is too large"
    : validate(value);
  if (problem === null) return { ok: true, value };
  return { ok: false, message: problem };
}

/** Time for the check of a reply, which holds up every other call. */
const CHECK_MS = 1000;

// Without these limits, one bad reply or a long run could fill the caller's context and push the reply itself out.
const MAX_PROBLEMS = 10;
const MAX_TOOL_ERRORS = 20;

// `$schema` names the dialect. The default is 2020-12, as in MCP. It refuses a list of schemas in `items`, which only
// the older drafts have, so a schema that names no dialect is then read as 2019-09.
function compileSchema(schema: Record<string, unknown>): NonNullable<ValidatedRequest["json"]>["validate"] {
  const { $schema, ...rest } = schema;
  const dialect = String($schema);
  // A draft-04 or draft-06 schema can be invalid in draft-07, and nobody knows the rules of an unknown dialect.
  const check = $schema === undefined || /draft-07|2019-09|2020-12/.test(dialect);
  const compile = (Dialect: typeof Ajv | typeof Ajv2019 | typeof Ajv2020) => {
    const ajv = new Dialect({ strict: false, validateSchema: false, allErrors: true });
    ajvFormats.default(ajv);
    // Ajv looks $schema up by its exact text and would refuse https or a missing #.
    if (check && !ajv.validateSchema(rest)) throw new Error(ajv.errorsText());
    const matches = ajv.compile(schema);
    // Such a check returns a promise: each reply would pass, and a rejection would end the server.
    if ("$async" in matches) throw new Error("$async is not supported");
    return (input: unknown) => {
      try {
        if (runInNewContext("f()", { f: () => matches(input) }, { timeout: CHECK_MS })) return null;
        const errors = matches.errors!;
        const more = errors.length > MAX_PROBLEMS ? `, and ${errors.length - MAX_PROBLEMS} more` : "";
        return ajv.errorsText(errors.slice(0, MAX_PROBLEMS)) + more;
      } catch (e) {
        // For example a schema that refers to itself without an end.
        return `json_schema could not be checked: ${(e as Error).message}`;
      }
    };
  };
  if (/draft-0[467]/.test(dialect)) return compile(Ajv);
  if (dialect.includes("2019-09")) return compile(Ajv2019);
  try {
    return compile(Ajv2020);
  } catch (e) {
    if ($schema !== undefined) throw e;
    return compile(Ajv2019);
  }
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/** A skill of pi as read from its file. */
export interface Skill {
  name: string;
  file: string;
  text: string;
}

/** One or more names, separated by spaces or commas, also as typed (/name, $name). */
export const skillNames = (list: string): string[] => [
  ...new Set(list.split(/[\s,]+/).map((name) => name.replace(/^[/$]/, "")).filter(Boolean)),
];

/** The arguments of pi_run. The SDK refuses wrong types and unknown keys; validateRequest checks the values. */
export const piRunInput = z.strictObject({
  prompt: z
    .string()
    .describe(
      "Task for the subagent (non-empty).",
    ),
  session_id: z
    .string()
    .optional()
    .describe(
      "Omit for a new session. Pass the id of an earlier result to continue it.",
    ),
  task_type: z
    .string()
    .optional()
    .describe(
      "search | review | code. search and review run read-only, code runs read-write. Default of a new session: code.",
    ),
  model: z
    .string()
    .optional()
    .describe(
      "provider/id, an exact id or name, or a unique case-insensitive part of one. Omit it to keep the session's model; a new session uses pi's default. An unknown or ambiguous value returns model_not_found with the live models.",
    ),
  thought_level: z
    .string()
    .optional()
    .describe(
      "pi thinking level from this turn on, such as off, low or high. The model must support it; one without thinking ignores it. Omit it to keep the current one.",
    ),
  cwd: z
    .string()
    .optional()
    .describe(
      "Absolute path of an existing directory, for a new session or one from before a server restart. Default: the server's directory.",
    ),
  verbose: z
    .boolean()
    .optional()
    .describe(
      "Also return tool_calls (default: false).",
    ),
  read_only: z
    .boolean()
    .optional()
    .describe(
      "true: read-only session. false: read-write session. Omit it to follow task_type, else the session's mode.",
    ),
  deny_exec: z
    .boolean()
    .optional()
    .describe(
      "true: remove the built-in shell tools for this call. Repeat it in each follow-up.",
    ),
  digest: z
    .boolean()
    .optional()
    .describe(
      "Ask for a short list of findings with file:line.",
    ),
  skill: z
    .string()
    .optional()
    .describe(
      "One or more pi skills, separated by spaces, to follow in that order. Pass every skill the user names for pi. An unknown name returns invalid_request with the available skills. A review call defaults to the review_skill setting.",
    ),
  json_schema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "JSON Schema that the reply must match; the parsed value is in structured_output, else the error is schema_mismatch.",
    ),
  timeout_ms: z
    .number()
    .optional()
    .describe(
      "Time limit of the turn in milliseconds (integer 1..2147483647). Local models can be slow. On timeout, partial_response holds the text so far.",
    ),
});
export type PiRunInput = z.infer<typeof piRunInput>;

export function validateRequest(
  input: PiRunInput,
): { ok: true; value: ValidatedRequest } | { ok: false; error: PiRunError } {
  const { prompt, session_id, task_type, skill, json_schema, timeout_ms } = input;
  const skills = skill === undefined ? undefined : skillNames(skill);

  if (!prompt.trim()) return failed("invalid_request", "prompt must be a non-empty string.");
  if (session_id !== undefined && !SESSION_ID.test(session_id)) {
    return failed(
      "invalid_request",
      "session_id must be letters, digits, '.', '_' or '-', with a letter or digit at both ends.",
    );
  }
  const taskTypeExplicit = TASK_TYPES.find((name) => name === task_type);
  if (task_type !== undefined && !taskTypeExplicit) {
    return failed("invalid_request", `task_type must be one of: ${TASK_TYPES.join(", ")}.`);
  }
  const model = input.model?.trim();
  if (model === "") return failed("invalid_request", "model must be a non-empty string when set.");
  const thoughtLevel = input.thought_level?.trim();
  if (thoughtLevel === "") {
    return failed("invalid_request", "thought_level must be a non-empty string when set.");
  }
  if (skills?.length === 0) return failed("invalid_request", "skill must name at least one skill when set.");
  if (input.cwd !== undefined && !path.isAbsolute(input.cwd)) {
    return failed("invalid_request", "cwd must be a non-empty absolute path when set.");
  }
  const cwdExplicit = input.cwd === undefined ? undefined : path.resolve(input.cwd);

  let json: ValidatedRequest["json"];
  if (json_schema !== undefined) {
    try {
      json = { schema: json_schema, validate: compileSchema(json_schema) };
    } catch (e) {
      return failed(
        "invalid_request",
        `json_schema is not a valid JSON Schema: ${(e as Error).message}`,
      );
    }
  }

  if (timeout_ms !== undefined && !(Number.isInteger(timeout_ms) && timeout_ms >= 1 && timeout_ms <= MAX_TIMEOUT_MS)) {
    return failed(
      "invalid_request",
      `timeout_ms must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
    );
  }

  return {
    ok: true,
    value: {
      prompt,
      sessionId: session_id,
      taskTypeExplicit,
      effectiveTaskTypeDefault: taskTypeExplicit ?? "code",
      model,
      thoughtLevel,
      cwdExplicit,
      cwdNormalized: cwdExplicit ?? path.resolve(process.cwd()),
      verbose: input.verbose ?? false,
      readOnly: input.read_only,
      denyExec: input.deny_exec ?? false,
      timeoutMs: timeout_ms,
      digest: input.digest ?? false,
      skills,
      json,
    },
  };
}

export function parsePiCmd(
  raw: string | undefined,
): { ok: true; cmd: string[] } | { ok: false; message: string } {
  if (raw === undefined) {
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

/** The first titles of cancelled dialogs. An extension can ask without end. */
export const listTitles = (titles: readonly string[]): string =>
  titles.slice(0, 10).join(", ") + (titles.length > 10 ? " and more" : "");

// An extension dialog that the server cancelled is otherwise invisible.
export function refusalWarning(titles: readonly string[]): string {
  return `Cancelled an extension dialog: ${listTitles(titles)}. pi may have refused a tool call or ended its turn early.`;
}

/** Per-turn report shared by the success result and the errors. */
export function turnReport(
  turn: { tools: readonly ToolCall[]; dialogs: readonly string[] },
  verbose: boolean,
): TurnReport {
  const report: TurnReport = {};
  if (verbose) report.tool_calls = turn.tools.map((t) => ({ kind: t.name, title: t.arguments, status: t.status }));
  const toolErrors = summarizeToolErrors(
    turn.tools.filter((t) => t.status === "failed").map((t) => ({ tool: t.name, error: t.error ?? "failed" })),
  );
  if (toolErrors.length > 0) report.tool_errors = toolErrors.slice(0, MAX_TOOL_ERRORS);
  const warnings = turn.dialogs.length > 0 ? [refusalWarning(turn.dialogs)] : [];
  if (toolErrors.length > MAX_TOOL_ERRORS) {
    warnings.push(`tool_errors shows the first ${MAX_TOOL_ERRORS} of ${toolErrors.length} different errors.`);
  }
  if (warnings.length > 0) report.warnings = warnings;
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
  requested: string,
  supported: readonly string[],
): { ok: true; level?: string; warning?: string } | { ok: false; message: string } {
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
  "If you have a web search or fetch tool, use it to verify current facts and include source URLs.";
// Not with a json_schema, because such a reply can hold no other text.
const NO_WEB_HINT = " If you have none, say so in your first line.";

/** The whole prompt of a turn. */
export function buildPrompt(a: {
  prompt: string;
  taskType: TaskType;
  firstTurn: boolean;
  skills?: readonly Skill[];
  digest: boolean;
  jsonSchema?: Record<string, unknown>;
}): string {
  let out = a.prompt;
  if (a.firstTurn) {
    const refs = a.taskType === "search" ? "" : " with file:line references";
    out += `\n\nReturn concise findings${refs} unless the prompt asks for full output.`;
    if (a.taskType === "search" && !/\bweb[ _]search\b/i.test(a.prompt)) {
      out = `${SEARCH_HINT}${a.jsonSchema ? "" : NO_WEB_HINT}\n\n${out}`;
    }
  }
  // The form in which pi itself puts a skill into a prompt. pi expands only one per prompt, so the server does it.
  const blocks = (a.skills ?? []).map(
    ({ name, file, text }) =>
      `<skill name="${name}" location="${file}">\nReferences are relative to ${path.dirname(file)}.\n\n${text.replace(/^---.*?\n---/s, "").trim()}\n</skill>\n\n`,
  );
  out = blocks.join("") + out;
  return appendOutputContract(out, a.digest, a.jsonSchema);
}

// Plugin config (userConfig, exported as PI_SUBAGENT_CFG_<NAME>) beats PI_SUBAGENT_<NAME>.
export function readSetting(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const cfg = env[`PI_SUBAGENT_CFG_${name}`]?.trim();
  // A host that does not know the option can leave its placeholder.
  if (cfg && cfg !== "inherit" && !cfg.startsWith("${user_config.")) return cfg;
  return env[`PI_SUBAGENT_${name}`]?.trim() || undefined;
}

// A malformed or out-of-range value gives the fallback and a warning text.
export function parseCount(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): { value: number; warning?: string } {
  if (raw === undefined) return { value: fallback };
  const value = Number(raw);
  if (/^\d+$/.test(raw) && value >= min && value <= max) return { value };
  return {
    value: fallback,
    warning: `"${clip(raw, 100)}" is not an integer from ${min} to ${max}; using ${fallback}.`,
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
 * The built-in tools that a call runs without, as far as a later call must add them again.
 * Not powershell: pi offers it to the model on each system if `--tools` names it.
 */
export function removedTools(mode: SessionMode, denyExec: boolean): string[] {
  if (mode === "read-only") return ["edit", "write", "bash"];
  return denyExec ? ["bash"] : [];
}

/** A pi extension that keeps pi on its session. The path fits the bundle in dist/ and the sources. */
const ONE_SESSION = path.join(import.meta.dirname, "../src/one-session.js");

/**
 * The flags after the pi command. `session` is a session file path or ID.
 * `lost`: tools that the session runs without. pi stores that, so they must be added again.
 */
export function piArgs(a: { mode: SessionMode; denyExec: boolean; session?: string; lost?: readonly string[] }): string[] {
  const readOnly = a.mode === "read-only";
  const excluded = ["mcp__*__pi_run"];
  if (readOnly || a.denyExec) excluded.push("bash", "powershell");
  if (readOnly) excluded.push("edit", "write");
  const added = readOnly || a.denyExec ? ["+read", "+grep", "+find", "+ls"] : [];
  const removed = removedTools(a.mode, a.denyExec);
  for (const name of a.lost ?? []) if (!removed.includes(name)) added.push(`+${name}`);
  const args = ["--mode", "rpc", "-e", ONE_SESSION, "--exclude-tools", excluded.join(",")];
  if (added.length > 0) args.push("--tools", added.join(","));
  if (a.session !== undefined) args.push("--session", a.session);
  return args;
}

/** Environment variables that hold keys. Windows ignores the case of a name, and some tools use small letters. */
export const KEY_NAME = /_(KEY|TOKEN|SECRET|PASSWORD)$/i;

/** Tokens with a fixed form: sk-, GitHub, GitLab, Hugging Face, Slack, AWS and Google. */
const TOKEN =
  /\b(?:sk-[\w-]{6,}|gh[opusr]_[\w.-]{36,}|github_pat_\w{50,}|glpat-[\w.-]{20,}|hf_[A-Za-z0-9]{34,}|(?:xox[abeoprs]|xapp)-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35})/g;

// Removes these tokens and the values of environment variables that hold keys.
export function redactSecrets(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  // All spans are found in the original text, so a key that contains or overlaps another leaves no rest.
  const spans: [number, number][] = [];
  for (const m of text.matchAll(TOKEN)) {
    // Ordinary names, such as the CSS class sk-fading-circle, have neither a digit nor a capital letter.
    if (/[A-Z0-9]/.test(m[0])) spans.push([m.index, m.index + m[0].length]);
  }
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 8 || !KEY_NAME.test(name)) continue;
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
export function clip(text: string, n: number, env = process.env): string {
  // A copy, because a slice keeps the whole text in memory. It replaces half a character at the cut.
  return Buffer.from(redactSecrets(text, env).slice(0, n)).toString();
}

export function classifyError(failure: Failure): { error_code: ErrorCode; hint: string } {
  const as = (error_code: ErrorCode, hint = ERROR_HINTS[error_code]) => ({ error_code, hint });
  switch (failure.kind) {
    case "invalid":
      return as("invalid_request");
    case "session":
      // pi's message ends with the directory of the session.
      if (failure.text.startsWith("Session found in different project")) return as("invalid_request", "Pass this directory as cwd.");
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
