import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import {
  ERROR_HINTS,
  appendOutputContract,
  buildPrompt,
  checkJsonReply,
  classifyError,
  clip,
  displayModel,
  parseCount,
  parseJsonReply,
  parsePiCmd,
  piArgs,
  readSetting,
  redactSecrets,
  refusalWarning,
  removedTools,
  resolveModel,
  resolveThinking,
  sessionMode,
  summarizeToolErrors,
  turnReport,
  validateRequest,
  type ErrorCode,
  type Failure,
  type LiveModel,
  type PiRunInput,
  type ToolCall,
} from "../src/routing.js";

// clip and its users read process.env.
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const before = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("release version", () => {
  it("keeps .claude-plugin/plugin.json in step with package.json", () => {
    const read = (rel: string) =>
      JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as { version: string };
    assert.equal(read("../.claude-plugin/plugin.json").version, read("../package.json").version);
  });
});

describe("ERROR_HINTS", () => {
  it("holds the design's hints", () => {
    const rows: Array<[ErrorCode, string]> = [
      ["pi_missing", "Install pi and put it on PATH, or set pi_cmd."],
      [
        "auth_required",
        "Set the provider's API key in the environment of the server, or run pi auth login with the provider's name in a terminal.",
      ],
      [
        "model_not_found",
        "Pass provider/id, an exact name, or a unique part of one; the message lists the live models. pi lists a model only if it has a key or login; a llama.cpp router may have to load it first.",
      ],
      ["protocol_error", "Check PI_SUBAGENT_LOG_FILE and pi --version."],
    ];
    for (const [code, hint] of rows) assert.equal(ERROR_HINTS[code], hint, code);
  });
});

describe("appendOutputContract", () => {
  it("appends the digest contract, then the json contract", () => {
    const schema = { type: "object" };
    assert.equal(appendOutputContract("p", false), "p");
    assert.ok(appendOutputContract("p", true).startsWith("p\n\n---\nOUTPUT CONTRACT (digest)"));
    const both = appendOutputContract("p", true, schema);
    assert.ok(both.indexOf("OUTPUT CONTRACT (digest)") < both.indexOf("OUTPUT CONTRACT (json)"));
    assert.ok(both.endsWith("\n" + JSON.stringify(schema)));
  });
});

describe("parseJsonReply", () => {
  it("parses bare JSON and JSON in a fence with or without the word json", () => {
    for (const text of ['{"c":1}', '```json\n{"c":1}\n```\n', '```\n{"c":1}\n```', '```json\n\u00a0{"c":1}\n```']) {
      assert.deepEqual(parseJsonReply(text), { c: 1 }, text);
    }
  });

  it("returns undefined for prose and for another language's fence", () => {
    for (const text of ["no json", "{broken", 'Here: {"c":1} done', '```python\n{"c":1}\n```']) {
      assert.equal(parseJsonReply(text), undefined, text);
    }
  });

  it("reads a fence with a long run of line breaks in linear time", () => {
    const start = performance.now();
    assert.equal(parseJsonReply("```json" + "\n".repeat(100_000) + "{"), undefined);
    assert.ok(performance.now() - start < 1000);
  });
});

describe("checkJsonReply", () => {
  const r = validateRequest({
    prompt: "p",
    json_schema: { type: "object", properties: { c: { type: "string" } }, required: ["c"] },
  });
  assert.ok(r.ok);
  const { validate } = r.value.json!;

  it("returns the value, or the problem", () => {
    assert.deepEqual(checkJsonReply('{"c":"red"}', validate), { ok: true, value: { c: "red" } });
    assert.deepEqual(checkJsonReply("x", validate), { ok: false, message: "reply is not JSON" });
    assert.deepEqual(checkJsonReply('{"c": 1}', validate), { ok: false, message: "data/c must be string" });
  });

  it("names the first 10 problems and counts the rest", () => {
    const list = validateRequest({ prompt: "p", json_schema: { type: "array", items: { type: "string" } } });
    assert.ok(list.ok);
    const problems = Array.from({ length: 10 }, (_, i) => `data/${i} must be string`).join(", ");
    for (const [count, rest] of [[10, ""], [12, ", and 2 more"]] as const) {
      const reply = JSON.stringify(Array(count).fill(1));
      assert.deepEqual(checkJsonReply(reply, list.value.json!.validate), { ok: false, message: problems + rest });
    }
  });

  // Each row: a schema, a reply that matches it and one that does not.
  const DRAFT_7 = "http://json-schema.org/draft-07/schema#";
  const rows: Array<[string, Record<string, unknown>, string, string]> = [
    ["2020-12 prefixItems", { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: false }, '["a",1]', '["a","b"]'],
    ["2020-12 dependentRequired", { dependentRequired: { a: ["b"] } }, '{"a":1,"b":1}', '{"a":1}'],
    ["2020-12 unevaluatedProperties", { allOf: [{ properties: { a: {} } }], unevaluatedProperties: false }, '{"a":1}', '{"b":1}'],
    ["draft-07 list in items", { $schema: DRAFT_7, items: [{ type: "string" }], additionalItems: false }, '["a"]', '["a",1]'],
    ["the same without $schema, in definitions", { $ref: "#/definitions/t", definitions: { t: { items: [{ type: "string" }] } } }, '["a"]', "[1]"],
    ["draft-07 dependencies", { $schema: DRAFT_7, dependencies: { a: ["b"] } }, '{"a":1,"b":1}', '{"a":1}'],
    ["draft-07 contains, which knows no minContains", { $schema: DRAFT_7, contains: { type: "string" }, minContains: 0 }, '["a"]', "[1]"],
    ["2019-09 list in items and dependentRequired", { properties: { t: { items: [{ type: "string" }] } }, dependentRequired: { t: ["u"] } }, '{"t":["a"],"u":1}', '{"t":["a"]}'],
    ["draft-04, where examples can be an object", { $schema: "http://json-schema.org/draft-04/schema#", type: "string", examples: {} }, '"a"', "1"],
    ["draft-06, where $comment can be an object", { $schema: "http://json-schema.org/draft-06/schema#", type: "string", $comment: {} }, '"a"', "1"],
    ["draft-07 with https and without #", { $schema: "https://json-schema.org/draft-07/schema", items: [{ type: "string" }] }, '["a"]', "[1]"],
    ["an unknown $schema as 2020-12, unchecked", { $schema: "https://example.com/s", title: 1, prefixItems: [{ type: "string" }] }, '["a"]', "[1]"],
    ["a $ref that is no URI", { $ref: "#/$defs/B[int]", $defs: { "B[int]": { type: "integer" } } }, "1", '"a"'],
    ["format", { type: "string", format: "email" }, '"a@b.co"', '"a"'],
  ];
  for (const [name, json_schema, good, bad] of rows) {
    it(`applies ${name}`, () => {
      const request = validateRequest({ prompt: "p", json_schema });
      assert.ok(request.ok);
      const check = (reply: string) => checkJsonReply(reply, request.value.json!.validate);
      assert.deepEqual(check(good), { ok: true, value: JSON.parse(good) });
      assert.equal(check(bad).ok, false);
    });
  }
});

// The type check replaces the run-time checks of the types, so `npm run typecheck` is this test.
// @ts-expect-error read_only is a boolean
({ prompt: "p", read_only: "yes" }) satisfies Parameters<typeof validateRequest>[0];

describe("validateRequest", () => {
  it("fills the defaults", () => {
    const r = validateRequest({ prompt: "p" });
    assert.ok(r.ok);
    assert.equal(r.value.sessionId, undefined);
    assert.equal(r.value.taskTypeExplicit, undefined);
    assert.equal(r.value.effectiveTaskTypeDefault, "code");
    assert.equal(r.value.readOnly, undefined);
    assert.equal(r.value.denyExec, false);
    assert.equal(r.value.verbose, false);
    assert.equal(r.value.digest, false);
    assert.equal(r.value.cwdNormalized, path.resolve(process.cwd()));
  });

  it("reads every parameter", () => {
    const r = validateRequest({
      prompt: "p",
      session_id: "abc",
      task_type: "review",
      model: " m ",
      thought_level: " high ",
      cwd: "/tmp/a/../b",
      verbose: true,
      read_only: false,
      deny_exec: true,
      timeout_ms: 2_147_483_647,
      digest: true,
      skill: "a:b-c_d.e",
    });
    assert.ok(r.ok);
    const { cwdExplicit, cwdNormalized, ...v } = r.value;
    assert.equal(cwdExplicit, path.resolve("/tmp/b"));
    assert.equal(cwdNormalized, cwdExplicit);
    assert.deepEqual(v, {
      prompt: "p",
      sessionId: "abc",
      taskTypeExplicit: "review",
      effectiveTaskTypeDefault: "review",
      model: "m",
      thoughtLevel: "high",
      verbose: true,
      readOnly: false,
      denyExec: true,
      timeoutMs: 2_147_483_647,
      digest: true,
      skills: ["a:b-c_d.e"],
      json: undefined,
    });
  });

  it("splits skill on spaces and commas, keeps the order and drops duplicates", () => {
    const r = validateRequest({ prompt: "p", skill: " b,a\n c:d, b ,, a " });
    assert.ok(r.ok);
    assert.deepEqual(r.value.skills, ["b", "a", "c:d"]);
    // As typed in a host.
    const typed = validateRequest({ prompt: "p", skill: "/kaizen $good-code" });
    assert.deepEqual(typed.ok && typed.value.skills, ["kaizen", "good-code"]);
  });

  it("refuses a skill without a name", () => {
    for (const skill of ["", "  ", " , "]) {
      const r = validateRequest({ prompt: "p", skill });
      assert.ok(!r.ok, JSON.stringify(skill));
      assert.equal(r.error.error_code, "invalid_request");
      assert.match(r.error.message, /^skill /);
    }
  });

  it("accepts pi's session ID form only", () => {
    for (const id of ["a", "7", "0199a-b_c.d", "A.B"]) {
      const r = validateRequest({ prompt: "p", session_id: id });
      assert.equal(r.ok && r.value.sessionId, id, id);
    }
    for (const id of ["", "  ", "/a/s.jsonl", "../x", "a/b", "a\\b", ".a", "a.", "-a", "a-", "_a", "a b", "a\n", " a"]) {
      const r = validateRequest({ prompt: "p", session_id: id });
      assert.equal(r.ok, false, JSON.stringify(id));
      if (!r.ok) assert.match(r.error.message, /session_id/);
    }
  });

  it("refuses bad input with invalid_request", () => {
    const rows: PiRunInput[] = [
      { prompt: " " },
      { prompt: "p", task_type: "plan" },
      { prompt: "p", model: "" },
      { prompt: "p", thought_level: "  " },
      { prompt: "p", cwd: "relative" },
      { prompt: "p", cwd: " " },
      { prompt: "p", json_schema: { $ref: "#/nope" } },
      { prompt: "p", json_schema: { type: "nope" } },
      { prompt: "p", json_schema: { $async: true, type: "string" } },
      { prompt: "p", json_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", items: [{ type: "string" }] } },
      { prompt: "p", json_schema: { required: "a" } },
      { prompt: "p", json_schema: { minLength: -1 } },
      { prompt: "p", json_schema: { items: [{ minLength: -1 }] } },
      ...["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2019-09/schema", "https://json-schema.org/draft/2020-12/schema"].map(
        ($schema) => ({ prompt: "p", json_schema: { $schema, properties: { a: { minLength: -1 } } } }),
      ),
      { prompt: "p", timeout_ms: 0 },
      { prompt: "p", timeout_ms: 1.5 },
      { prompt: "p", timeout_ms: 2_147_483_648 },
    ];
    for (const raw of rows) {
      const r = validateRequest(raw);
      assert.equal(r.ok, false, JSON.stringify(raw));
      if (!r.ok) {
        assert.equal(r.error.error_code, "invalid_request");
        assert.equal(r.error.hint, ERROR_HINTS.invalid_request);
        assert.equal(r.error.session_id, null);
      }
    }
  });
});

describe("parsePiCmd", () => {
  it("defaults to pi and takes a JSON string array", () => {
    assert.deepEqual(parsePiCmd(undefined), { ok: true, cmd: ["pi"] });
    assert.deepEqual(parsePiCmd('["node","/x.mjs"]'), { ok: true, cmd: ["node", "/x.mjs"] });
    for (const raw of ["pi --x", "[]", "[1]", '["  "]', '{"a":1}']) {
      assert.equal(parsePiCmd(raw).ok, false, raw);
    }
  });
});

describe("summarizeToolErrors", () => {
  it("counts equal failures of one tool", () => {
    assert.deepEqual(
      summarizeToolErrors([
        { tool: "bash", error: "e" },
        { tool: "read", error: "e" },
        { tool: "bash", error: "e" },
      ]),
      [
        { tool: "bash", error: "e", count: 2 },
        { tool: "read", error: "e", count: 1 },
      ],
    );
  });
});

describe("refusalWarning", () => {
  it("names the cancelled dialogs", () => {
    const out = refusalWarning(["Allow bash?", "Pick one"]);
    assert.match(out, /dialog/i);
    assert.match(out, /: Allow bash\?, Pick one\./);
  });

  it("names the first 10 and says that there are more", () => {
    const titles = Array.from({ length: 12 }, (_, i) => `t${i}`);
    assert.match(refusalWarning(titles), /t9 and more\./);
    assert.doesNotMatch(refusalWarning(titles), /t10/);
  });
});

describe("turnReport", () => {
  it("lists the first 20 different tool errors and warns about the rest", () => {
    const failures = (n: number): ToolCall[] =>
      Array.from({ length: n }, (_, i) => ({ name: "edit", arguments: "{}", status: "failed", error: `e${i}` }));
    const all = turnReport({ tools: failures(20), dialogs: [] }, false);
    assert.equal(all.tool_errors?.length, 20);
    assert.equal(all.warnings, undefined);
    // An error that comes again after the cut still counts.
    const cut = turnReport({ tools: [...failures(21), ...failures(1)], dialogs: ["D"] }, false);
    assert.deepEqual(cut.tool_errors, [{ tool: "edit", error: "e0", count: 2 }, ...all.tool_errors!.slice(1)]);
    assert.deepEqual(cut.warnings, [refusalWarning(["D"]), "tool_errors shows the first 20 of 21 different errors."]);
  });

  const tools: ToolCall[] = [
    { name: "read", arguments: '{"path":"a"}', status: "completed" },
    { name: "bash", arguments: "x", status: "failed", error: "e" },
    { name: "edit", arguments: "{}", status: "failed" },
  ];

  it("reports nothing for a quiet turn, and an empty list when verbose", () => {
    assert.deepEqual(turnReport({ tools: [], dialogs: [] }, false), {});
    assert.deepEqual(turnReport({ tools: [], dialogs: [] }, true), { tool_calls: [] });
  });

  it("lists calls only when verbose, and errors and dialogs always", () => {
    const tool_errors = [
      { tool: "bash", error: "e", count: 1 },
      { tool: "edit", error: "failed", count: 1 },
    ];
    assert.deepEqual(turnReport({ tools, dialogs: ["D"] }, false), {
      tool_errors,
      warnings: [refusalWarning(["D"])],
    });
    assert.deepEqual(turnReport({ tools, dialogs: [] }, true), {
      tool_calls: [
        { kind: "read", title: '{"path":"a"}', status: "completed" },
        { kind: "bash", title: "x", status: "failed" },
        { kind: "edit", title: "{}", status: "failed" },
      ],
      tool_errors,
    });
  });
});

const m = (provider: string, id: string, name: string): LiveModel => ({ provider, id, name });
const LIVE = [
  m("strata", "qwen3-max", "Qwen3 Max"),
  m("strata", "qwen3-max-preview", "Preview"),
  m("router", "openai/gpt-x", "GPT X"),
  m("a", "twin", "Twin A"),
  m("b", "twin", "Twin B"),
  m("a", "one", "Same Name"),
  m("b", "two", "Same Name"),
  m("llama", "lfm", "strata/qwen3-max"),
];

describe("resolveModel", () => {
  it("displays a model as provider/id", () => {
    assert.equal(displayModel(LIVE[2]!), "router/openai/gpt-x");
  });

  it("finds by provider/id, plain ID, name, then a unique part", () => {
    const rows: Array<[string, string, string]> = [
      // Also the exact name of llama/lfm: provider/id comes first.
      ["strata/qwen3-max", "strata", "qwen3-max"],
      ["qwen3-max", "strata", "qwen3-max"],
      ["openai/gpt-x", "router", "openai/gpt-x"],
      ["router/openai/gpt-x", "router", "openai/gpt-x"],
      ["Twin B", "b", "twin"],
      ["PREVIEW", "strata", "qwen3-max-preview"],
      ["gpt x", "router", "openai/gpt-x"],
      ["b/twin", "b", "twin"],
    ];
    for (const [requested, provider, id] of rows) {
      assert.deepEqual(resolveModel(requested, LIVE), { ok: true, provider, id }, requested);
    }
  });

  it("puts an exact plain ID before an exact name", () => {
    const live = [m("p", "x", "other"), m("p", "y", "x")];
    assert.deepEqual(resolveModel("x", live), { ok: true, provider: "p", id: "x" });
  });

  it("refuses an ambiguous or unknown request and lists the live models", () => {
    const list = `Live models: ${LIVE.map(displayModel).join(", ")}.`;
    for (const [requested, ambiguous] of [
      ["twin", "a/twin, b/twin"],
      ["Same Name", "a/one, b/two"],
      ["max", "strata/qwen3-max, strata/qwen3-max-preview, llama/lfm"],
      ["nothing", null],
      // The provider prefix does not count for a part.
      ["router", null],
    ] as const) {
      const r = resolveModel(requested, LIVE);
      assert.ok(!r.ok, requested);
      assert.ok(r.message.endsWith(list), r.message);
      if (ambiguous) assert.ok(r.message.includes(`ambiguous: it matches ${ambiguous}.`), r.message);
      else assert.doesNotMatch(r.message, /ambiguous/);
    }
    const none = resolveModel("x", []);
    assert.ok(!none.ok && none.message.endsWith("Live models: none."));
  });
});

describe("resolveThinking", () => {
  const levels = ["off", "low", "high"];

  it("changes a level only on request", () => {
    assert.deepEqual(resolveThinking("high", levels), { ok: true, level: "high" });
    assert.deepEqual(resolveThinking("off", levels), { ok: true, level: "off" });
    assert.deepEqual(resolveThinking("off", ["off"]), { ok: true });
  });

  it("warns for a model without thinking", () => {
    const r = resolveThinking("high", ["off"]);
    assert.ok(r.ok);
    assert.equal(r.level, undefined);
    assert.match(r.warning ?? "", /thought_level "high" was ignored/);
  });

  it("refuses an unsupported level and names the supported ones", () => {
    assert.deepEqual(resolveThinking("max", levels), {
      ok: false,
      message: 'thought_level "max" is not supported by the active model. Live values: off, low, high.',
    });
  });
});

describe("buildPrompt", () => {
  const SEARCH =
    "If you have a web search or fetch tool, use it to verify current facts and include source URLs. If you have none, say so in your first line.";
  const SHORT = "Return concise findings unless the prompt asks for full output.";
  const REFS = "Return concise findings with file:line references unless the prompt asks for full output.";
  const base = { prompt: "p", taskType: "code", firstTurn: true, digest: false } as const;

  it("joins hints in the first turn only", () => {
    assert.equal(buildPrompt(base), `p\n\n${REFS}`);
    assert.equal(buildPrompt({ ...base, taskType: "review" }), `p\n\n${REFS}`);
    assert.equal(buildPrompt({ ...base, taskType: "search" }), `${SEARCH}\n\np\n\n${SHORT}`);
    assert.equal(buildPrompt({ ...base, taskType: "search", firstTurn: false }), "p");
    assert.equal(buildPrompt({ ...base, prompt: "/cmd" }), `/cmd\n\n${REFS}`);
  });

  it("asks for no first line of text with a json_schema", () => {
    const prompt = buildPrompt({ ...base, taskType: "search", jsonSchema: {} });
    assert.ok(prompt.startsWith("If you have a web search or fetch tool, "), prompt);
    assert.doesNotMatch(prompt, /first line/);
  });

  it("skips the search hint if the prompt mentions web search", () => {
    for (const prompt of ["Use web search", "Use web_search"]) {
      assert.equal(buildPrompt({ ...base, taskType: "search", prompt }), `${prompt}\n\n${SHORT}`);
    }
  });

  it("puts each skill before the prompt as pi does, in every turn", () => {
    const one = { name: "a", file: path.join("/s", "a", "SKILL.md"), text: "---\nname: a\n---\nA body.\n" };
    const two = { name: "b:c", file: path.join("/s", "b", "SKILL.md"), text: "B body." };
    const block = (s: typeof one, body: string) =>
      `<skill name="${s.name}" location="${s.file}">\nReferences are relative to ${path.dirname(s.file)}.\n\n${body}\n</skill>`;
    const first = block(one, "A body.");
    assert.equal(
      buildPrompt({ ...base, taskType: "search", skills: [one] }),
      `${first}\n\n${SEARCH}\n\np\n\n${SHORT}`,
    );
    assert.equal(
      buildPrompt({ ...base, firstTurn: false, skills: [one, two] }),
      `${first}\n\n${block(two, "B body.")}\n\np`,
    );
    assert.equal(buildPrompt({ ...base, firstTurn: false, skills: [] }), "p");
  });

  it("puts the contracts last, in every turn", () => {
    const schema = { type: "object" };
    assert.equal(
      buildPrompt({ ...base, digest: true, jsonSchema: schema }),
      appendOutputContract(`p\n\n${REFS}`, true, schema),
    );
    assert.equal(
      buildPrompt({ ...base, firstTurn: false, digest: true }),
      appendOutputContract("p", true),
    );
  });
});

describe("readSetting", () => {
  it("prefers a plugin value, and treats empty as not set", () => {
    const rows: Array<[Record<string, string>, string | undefined]> = [
      [{ PI_SUBAGENT_CFG_X: " /c ", PI_SUBAGENT_X: "/e" }, "/c"],
      [{ PI_SUBAGENT_CFG_X: "  ", PI_SUBAGENT_X: " /e " }, "/e"],
      [{ PI_SUBAGENT_CFG_X: "inherit", PI_SUBAGENT_X: "/e" }, "/e"],
      [{ PI_SUBAGENT_CFG_X: "${user_config.x}", PI_SUBAGENT_X: "/e" }, "/e"],
      [{ PI_SUBAGENT_X: "  " }, undefined],
      [{}, undefined],
    ];
    for (const [env, want] of rows) assert.equal(readSetting("X", env), want, JSON.stringify(env));
  });
});

describe("parseCount", () => {
  it("takes an integer in range, and the fallback without a warning when unset", () => {
    for (const [raw, value] of [[undefined, 7], ["0", 0], ["10", 10]] as const) {
      assert.deepEqual(parseCount(raw, 7, 0, 10), { value }, String(raw));
    }
  });

  it("gives the fallback and a warning for anything else", () => {
    for (const raw of ["abc", "1.5", "-1", "11", "1e1", "0x2"]) {
      const r = parseCount(raw, 7, 0, 10);
      assert.equal(r.value, 7, raw);
      assert.ok(r.warning?.includes(`"${raw}"`), `${raw}: ${r.warning}`);
      assert.match(r.warning!, /from 0 to 10.*7/);
    }
  });
});

describe("sessionMode", () => {
  const RO = "read-only";
  const RW = "read-write";
  // Each row sets every lower-priority input to the opposite answer.
  const rows: Array<[Parameters<typeof sessionMode>[0], string]> = [
    [{ readOnly: true, taskTypeExplicit: "code", storedMode: RW, coldLoad: false }, RO],
    [{ readOnly: false, taskTypeExplicit: "review", storedMode: RO, coldLoad: true }, RW],
    [{ taskTypeExplicit: "search", storedMode: RW, coldLoad: false }, RO],
    [{ taskTypeExplicit: "review", storedMode: RW, coldLoad: false }, RO],
    [{ taskTypeExplicit: "code", storedMode: RO, coldLoad: true }, RW],
    [{ storedMode: RO, coldLoad: false }, RO],
    [{ storedMode: RW, coldLoad: true }, RW],
    [{ storedMode: null, coldLoad: true }, RO],
    [{ storedMode: null, coldLoad: false }, RW],
  ];
  it("picks the mode by the first matching rule", () => {
    for (const [input, want] of rows) assert.equal(sessionMode(input), want, JSON.stringify(input));
  });
});

describe("piArgs", () => {
  const guard = fileURLToPath(new URL("../src/one-session.js", import.meta.url));
  const head = ["--mode", "rpc", "-e", guard, "--exclude-tools"];
  const readers = ["--tools", "+read,+grep,+find,+ls"];
  const readOnly = [...head, "mcp__*__pi_run,bash,powershell,edit,write", ...readers];
  const noShell = [...head, "mcp__*__pi_run,bash,powershell", ...readers];

  it("removes the tools that the mode and deny_exec forbid", () => {
    assert.deepEqual(piArgs({ mode: "read-write", denyExec: false }), [...head, "mcp__*__pi_run"]);
    assert.deepEqual(piArgs({ mode: "read-write", denyExec: true }), noShell);
    assert.deepEqual(piArgs({ mode: "read-only", denyExec: false }), readOnly);
    assert.deepEqual(piArgs({ mode: "read-only", denyExec: true }), readOnly);
  });

  it("adds the tools that a session lost, as far as the call allows them", () => {
    const tools = (mode: "read-only" | "read-write", denyExec: boolean, lost: string[]) =>
      piArgs({ mode, denyExec, session: "s", lost })[7];
    const all = removedTools("read-only", false);
    const shell = removedTools("read-write", true);
    assert.equal(tools("read-write", false, all), "+edit,+write,+bash");
    assert.equal(tools("read-write", true, all), "+read,+grep,+find,+ls,+edit,+write");
    assert.equal(tools("read-only", false, all), "+read,+grep,+find,+ls");
    assert.equal(tools("read-write", false, shell), "+bash");
    assert.equal(tools("read-write", true, shell), "+read,+grep,+find,+ls");
  });

  it("adds the session and keeps the tool flags", () => {
    assert.deepEqual(piArgs({ mode: "read-only", denyExec: false, session: "/s/a.jsonl" }), [
      ...readOnly,
      "--session",
      "/s/a.jsonl",
    ]);
  });
});

describe("redactSecrets", () => {
  it("removes a key that JSON escapes", () => {
    const env = { A_KEY: 'quote"and\\slash' };
    assert.equal(redactSecrets(JSON.stringify({ command: `use ${env.A_KEY} now` }), env), '{"command":"use [redacted] now"}');
  });

  it("removes sk- tokens and the values of key variables", () => {
    const env = {
      A_KEY: "value-aaaa",
      B_TOKEN: "value-bbbb",
      C_SECRET: "value-cccc",
      D_PASSWORD: "value-dddd",
      HOME_DIR: "value-eeee",
    };
    assert.equal(
      redactSecrets("value-aaaa value-bbbb value-cccc value-dddd value-eeee sk-PLANTED0000 value-aaaa", env),
      "[redacted] [redacted] [redacted] [redacted] value-eeee [redacted] [redacted]",
    );
  });

  it("removes the common tokens that have a fixed form", () => {
    const body = "aB3".repeat(12);
    for (const token of [
      `ghp_${body}`,
      `ghs_123456_${body}.${body}.x-y_z`,
      `github_pat_${"aB3".repeat(7)}a_${"aB3".repeat(19)}ab`,
      `glpat-${"aB3-".repeat(5)}`,
      `glpat-${body}.01.a1b2c3d4e`,
      `hf_${body}`,
      "xoxb-123456789012-abcDEF",
      "xapp-1-A012-345-abc",
      "AKIAIOSFODNN7EXAMPLE",
      `AIza${"aB3-_".repeat(7)}`,
    ]) {
      assert.equal(redactSecrets(`<${token}>`, {}), "<[redacted]>", token);
    }
    for (const text of ["ghp_token", "github_pat_name", "glpat-prefix", "hf_hub_download", "hf_transformers_model_name_or_path", "xoxb-", "AKIA", "AIzaKey"]) {
      assert.equal(redactSecrets(text, {}), text);
    }
  });

  it("tells an sk- token from an ordinary name by a digit or a capital letter", () => {
    for (const name of ["sk-fading-circle", "sk-learn-contrib", "sk-folding-cube", "sk-toggleable__label-arrow"]) {
      assert.equal(redactSecrets(`<${name}>`, {}), `<${name}>`);
    }
    for (const key of [
      "sk-abc123",
      "sk-0123456789abcdef0123456789abcdef",
      "sk-QWrxEynunsNpVzTHIrwabc",
      "sk-or-v1-0123456789abcdef",
      "sk-ant-api03-abcdef",
    ]) {
      assert.equal(redactSecrets(`<${key}>`, {}), "<[redacted]>", key);
    }
  });

  it("finds a variable by its name in capital, small or mixed letters", () => {
    for (const name of ["API_KEY", "api_key", "Api_Token", "db_secret", "db_password"]) {
      assert.equal(redactSecrets("<api-key-value>", { [name]: "api-key-value" }), "<[redacted]>", name);
    }
    assert.equal(redactSecrets("<api-key-value>", { monkey: "api-key-value", cache_key_path: "api-key-value" }), "<api-key-value>");
  });

  it("leaves a value shorter than 8 characters", () => {
    assert.equal(redactSecrets("1234567 12345678", { A_KEY: "1234567", B_KEY: "12345678" }), "1234567 [redacted]");
  });

  it("leaves no rest of a key that contains or overlaps another", () => {
    const inner = { A_KEY: "middle-part", B_KEY: "head-middle-part-tail" };
    assert.equal(redactSecrets("<head-middle-part-tail>", inner), "<[redacted]>");
    const overlap = { A_KEY: "head-shared", B_KEY: "shared-tail" };
    assert.equal(redactSecrets("<head-shared-tail>", overlap), "<[redacted]>");
    const sk = { A_KEY: "sk-PLANTED.rest-of-key" };
    assert.equal(redactSecrets("<sk-PLANTED.rest-of-key>", sk), "<[redacted]>");
    assert.equal(redactSecrets("<abababababab>", { A_KEY: "abababab" }), "<[redacted]>");
  });

  it("reads process.env by default", () => {
    assert.equal(withEnv({ T_API_KEY: "planted-value-1234" }, () => redactSecrets("planted-value-1234")), "[redacted]");
  });
});

describe("clip", () => {
  it("redacts before it cuts", () => {
    const out = withEnv({ T_API_KEY: "planted-value-1234" }, () => clip("ab planted-value-1234", 8));
    assert.equal(out, "ab [reda");
  });

  it("leaves no half of a character", () => {
    assert.equal(clip("a😀b", 3), "a😀");
    assert.equal(clip("a😀", 2), "a\ufffd");
  });
});

describe("classifyError", () => {
  it("maps each kind and model status", () => {
    const retry = "Send the call again.";
    const server = "Check that the model server runs.";
    const rows: Array<[Failure["kind"], string, ErrorCode, string?]> = [
      ["invalid", "x", "invalid_request"],
      ["session", "x", "invalid_request"],
      ["no_model", "x", "model_not_found"],
      ["spawn", "x", "pi_missing"],
      ["model", "401 bad key", "auth_required"],
      ["model", "403: forbidden", "auth_required"],
      ["model", "429 slow down", "quota_exhausted"],
      ["model", "500 upstream said 401", "protocol_error"],
      ["model", "4290 tokens", "protocol_error"],
      ["model", "Connection error.", "protocol_error", server],
      ["rejected", "401", "protocol_error", retry],
      ["command", "x", "protocol_error"],
      ["exit", "Connection error.", "protocol_error"],
      ["dialog", "x", "protocol_error"],
      ["too_large", "x", "protocol_error"],
      ["unsettled", "x", "protocol_error"],
      ["bad_stop", "429", "protocol_error"],
    ];
    for (const [kind, text, error_code, hint] of rows) {
      assert.deepEqual(
        classifyError({ kind, text }),
        { error_code, hint: hint ?? ERROR_HINTS[error_code] },
        `${kind} ${text}`,
      );
    }
  });
});
