# pi-subagent

Run local and cloud LLMs from pi as subagents inside Claude Code, Codex, agy and
Qwen Code.

`pi-subagent` is a Claude Code plugin with one MCP tool, `pi_run`. Through it,
Claude delegates a task to any model configured in
[pi](https://github.com/earendil-works/pi) (`pi-coding-agent`). The model can
run on your own machine, for example on llama.cpp, or at a cloud provider.
Codex, agy and Qwen Code can call the same MCP server.

The plugin adds four slash commands: `/pi-subagent:pi`,
`/pi-subagent:pi-search`, `/pi-subagent:pi-review` and
`/pi-subagent:pi-models`. Claude Code's own subagents use Anthropic models. With
this plugin, Claude hands a task to a pi model, reads the answer, and continues
the same pi session on a later turn.

The server starts `pi --mode rpc` and exchanges JSON lines with it. It needs
Node.js and pi, and no other runtime package.

What you get:

- Three task types: `search` and `review` run read-only, `code` runs read-write.
  The `/pi-subagent:pi-review` command gives its review a shell.
- Multi-turn sessions that you can continue after a pi exit or a server restart.
- An idle pi process that answers the next turn without a new start.
- On a timeout, the partial reply comes back with the error.
- `digest` for short findings, and `json_schema` for replies that the server
  checks.
- Typed errors that each carry a hint for the next step.

A read-only session is not a sandbox. Read [Safety model](#safety-model) before
you let a call edit files or run commands.

## Prerequisites

- Node.js 22 or later for the server.
- pi 1.12.0 on your `PATH`, with the models that you want to use configured. pi
  from npm needs Node.js 22.19 or later.
- A running model server, if your models are local. This plugin sets up neither
  pi nor a model server.

The plugin is tested on Linux only. See [Tested versions](#tested-versions).

## Install

Do not add the server to pi. An agent must not call itself, so the server hides
`pi_run` from pi. It also hides `pi_run` from an agent that works on a task for
pi. For this, each agent on the way must pass `PI_SUBAGENT_DEPTH` on.

### Claude Code

Register the repository as a marketplace, then install the plugin:

```text
/plugin marketplace add davdittrich/pi-subagent
/plugin install pi-subagent@pi-subagent
```

To try the plugin from a local clone, run:

```bash
claude --plugin-dir /path/to/pi-subagent
```

The bundle `dist/server.cjs` is committed, so no local build is needed. Claude
Code namespaces plugin commands, so run `/pi-subagent:pi <task>`. To remove the
plugin, run `claude plugin uninstall pi-subagent`.

### Codex

Codex, agy and Qwen Code get no plugin. Clone the repository and add an MCP
entry that points to `dist/server.cjs`. Use an absolute path.

```toml
[mcp_servers.pi-subagent]
command = "node"
args = ["/absolute/path/to/pi-subagent/dist/server.cjs"]
# 600 seconds is an example. The documented Codex default is 60 seconds.
tool_timeout_sec = 600
# Add the variables that pi needs, such as API keys or LLAMA_BASE_URL.
env_vars = [
  "PI_SUBAGENT_DEPTH", "AGY_SUBAGENT_DEPTH", "CODEX_SUBAGENT_DEPTH",
  "QWEN_SUBAGENT_DEPTH", "LLAMA_BASE_URL",
]
```

Codex forwards only the variables that `env_vars` lists. The `*_SUBAGENT_DEPTH`
variables tell a nested server which agent already works on the task. Keep them
in the list, so that no agent calls itself through another one. Settings such
as `PI_SUBAGENT_IDLE_MS` also reach the server only through `env_vars`.

### agy

Clone the repository and add an entry to `mcp_config.json`. Use an absolute path.

```json
{
  "mcpServers": {
    "pi-subagent": {
      "command": "node",
      "args": ["/absolute/path/to/pi-subagent/dist/server.cjs"],
      "timeoutSeconds": 600
    }
  }
}
```

The documented agy default is 3 minutes per call. 600 seconds is an example. agy
passes its environment to the server, `PI_SUBAGENT_*` variables included.

### Qwen Code

Clone the repository and add the server. Use an absolute path. `--timeout` is in
milliseconds, and the default is 10 minutes.

```bash
qwen mcp add --timeout 1800000 pi-subagent \
  node /absolute/path/to/pi-subagent/dist/server.cjs
```

Local models can be slow, so set the client limit high in each program. See
[Timeouts](#timeouts).

## Quick look

One `pi_run` call with `task_type: "review"` from a real run on v0.1.0. A 1.7B
model on llama.cpp read a `package.json`. The `session_id`, `usage` and
`response` are shortened, and `tool_errors` is left out:

```json
{
  "session_id": "01a2b875-…",
  "model": "local/lfm3-1.7b",
  "thought_level": "off",
  "auth_method": "configured",
  "response": "… So the package version is **2.4.1**.",
  "tool_calls_count": 3,
  "usage": { "input": 1285, "output": 226, "cacheRead": 3981, "totalTokens": 5492 },
  "duration_ms": 9504,
  "stop_reason": "stop"
}
```

Pass the same `session_id` on the next call to continue the conversation. Here,
the follow-up "And what is the name of the package?" took 1.3 seconds. It reused
the idle pi process and the prompt cache of the model server.

## How a call runs

1. **Lazy start.** The first call of a session starts one pi process in `cwd`.
   Each session has its own process, so parallel sessions run in parallel.
2. **Follow-ups and recovery.** A follow-up reuses the idle process of its
   session. The server starts pi again on the stored session if that process has
   ended, the call needs other tools, or the session file has changed.
3. **Prompt.** The first prompt of a session gets a request for concise
   findings. A new `search` session is also asked to use a web tool, if it has
   one, and to name source URLs. A prompt that already mentions web search gets
   no such request. `skill`, `digest` and `json_schema` add their instructions
   on each call that sets them.
4. **Cancellation.** On a cancel by the client, or when `timeout_ms` runs out,
   the server tells pi to abort the turn. It stops a pi that does not settle.
5. **Result.** The server checks the reply against `json_schema`, removes known
   key patterns, and returns the result. The pi process then stays idle for the
   next turn. See [Idle processes](#idle-processes).

## Models

Pass `model` as `provider/id`, an exact ID or name, or a part of an ID or name
that matches exactly one model. Case does not matter in a part. If several
providers have the same plain ID or name, the call is ambiguous.

A missing key, a model that pi does not list, or an ambiguous name gives
`model_not_found`. The message lists the live models. Run
`/pi-subagent:pi-models` to see them.

Without `model`, a new session uses pi's default, and a follow-up keeps the model
of its session.

A follow-up with `model` that is cancelled or times out just before its prompt
can leave the session on that model. The result of the next call names the model.
A follow-up with `model` that is refused for its `thought_level` does the same if
the session's own model is no longer available.

## Session mode

The mode sets which tools pi may use. Read the rows from the top and stop at the
first match.

| Case | Session mode |
| --- | --- |
| `read_only: true` | read-only |
| `read_only: false` | read-write |
| the call sets `task_type: "search"` or `"review"` | read-only |
| the call sets `task_type: "code"` | read-write |
| follow-up on a known session | the mode stored with that session |
| `session_id` that is not known to the server | read-only, with a warning |
| new session, no `task_type` (the default task type is `code`) | read-write |

- Read-only removes pi's built-in `bash`, `powershell`, `edit` and `write`
  tools. Only `read`, `grep`, `find` and `ls` stay. This also holds when your pi
  settings enable only `bash`.
- `deny_exec: true` removes the built-in shell tools, `bash` and `powershell`,
  for one call. The server does not store it. A follow-up that leaves it out gets
  the shell back if the session is read-write.
- A read-write call gives a session back the tools that it is still without:
  `bash` after `deny_exec`, and also `edit` and `write` after read-only. It gives
  back all three to a session from before a server restart. This also turns on
  such a tool if your pi setting `defaultTools` leaves it out. `powershell` does
  not come back, because pi would offer it on each system. Start a new session to
  get it.
- Changing between read-only and read-write restarts pi. So does changing
  `deny_exec` in a read-write session. The restart loses the prompt cache, so
  the model server reads the whole conversation again.

## Safety model

This plugin has no sandbox and gives no safety guarantee. The server removes
tools from pi. It does not judge what the remaining tools do.

- A read-write session runs shell commands and edits files without asking, also
  outside `cwd`. There is no `allow_exec` setting.
- `read_only` and `deny_exec` remove only pi's built-in tools. Your pi extensions
  and MCP tools still run, and can write files in a read-only session too.
- Text in a file that the model reads can steer the model.
- The server cancels each dialog of a pi extension at once. A warning names the
  first 10. An extension that asks before a tool call can then refuse that call.
- An extension cannot move pi to another session. The server refuses
  `newSession`, `fork` and `switchSession` of an extension, and a warning says so.
- pi cannot call `pi_run`, and neither can an agent that works on a task for
  pi. The second rule holds only when each program on the way passes
  `PI_SUBAGENT_DEPTH` on. The [Codex entry](#codex) in this README does that.

[Known limits and privacy](#known-limits-and-privacy) says which keys the server
removes from its output.

## `thought_level`

`thought_level` sets pi's thinking level from this turn on, for example `off`,
`low` or `high`. A thinking model that does not support the level gives
`invalid_request`, and the message names the live values. A model without
thinking reports `off` and ignores another level with a warning.

Without a value, a new session uses pi's own default, and a follow-up keeps the
level of its session.

## Timeouts

`timeout_ms`, an integer from 1 to 2147483647, limits one turn. When the limit is
reached, the call returns `timeout` and the partial reply. Always set it: a turn
without it can hang, for example in a tool, until the client cancels it.

Set `timeout_ms` at least 10 seconds below the client's own time limit, because
the cancel sequence can take 8.75 seconds. Otherwise the client stops the call
before the server returns the partial reply. Three limits of other programs
matter here:

- Claude Code by default ends a call that sends no progress for
  [30 minutes](https://code.claude.com/docs/en/mcp). The slash commands set
  20 minutes for this reason.
- Codex and agy have shorter defaults. The entries under [Install](#install)
  raise them.
- pi ends a request when the model server sends nothing for 5 minutes
  (`httpIdleTimeoutMs`, default 300000).

During a turn, the server sends progress messages to the client:
`Receiving response (<n> bytes)` for text, `<tool name> (<status>)` for a tool,
and `Thinking (<n> bytes)` or `Writing a tool call (<n> bytes)` while the model
does that. It does not send the thinking text itself.

## Sessions

Omit `session_id` to start a session with no earlier context. Pass the
`session_id` of an earlier result to continue that session. Its history carries
over and grows with each turn. While a session runs a turn, a second call on it
gives `session_busy`.

`cwd` sets the working directory of a new session. It must be the absolute path
of an existing directory. The default is the server's directory. The session
keeps its directory, so a follow-up can omit `cwd`. Another `cwd` gives
`invalid_request`.

After a server restart, the server's records of the session are gone. The server
then starts `pi --session <id>` in the given `cwd`. pi finds the session only if
it belongs to that directory. If it does not, or the ID is unknown, the call
gives `invalid_request` with pi's message. For another directory, that message
names the `cwd` to pass.

The server accepts only pi's documented session ID form: letters, digits, `.`,
`_` and `-`, with a letter or digit at both ends. Any other form gives
`invalid_request`. An ID that pi takes for another session, such as a short
prefix, is refused before the prompt is sent. `session_id` is `null` in the
result if pi stored no session.

Two programs must not write to one session file. The server checks the file size
and time, but that check does not cover every case.

Send a pi command such as `/name` in a follow-up call. The first call of a
session adds hints to the prompt, so the command would get extra text or not run
at all.

## Idle processes

After a turn settles, its pi process stays idle for the next turn. The server
keeps up to `idle_processes` idle processes (default 1). When there are more, the
one that has been idle longest stops. Each idle process also stops after
`idle_ms` (default 600000, which is 10 minutes). A running process never counts
and never stops to make room. The server does not limit running turns.

`idle_processes: 0` stops pi after each turn. In a test, a restart with the same
flags took 188 ms. The model server reused 5,850 of 5,866 prompt tokens. A
restart with other tools reused none.

Each open client window runs its own MCP server. Each server can keep one idle
pi process until the idle time ends it.

When an idle process stops, work that an extension started in the background
stops too. pi's session file keeps the work that finished.

## Output control

Only `prompt` is required.

| Parameter | Meaning |
| --- | --- |
| `prompt` | the task |
| `session_id` | continue this session; see [Sessions](#sessions) |
| `task_type` | `search`, `review` or `code`; see [Session mode](#session-mode) |
| `model`, `thought_level` | model and thinking level from this turn on |
| `cwd` | working directory of a new session, or of one from before a server restart |
| `read_only` | `true` or `false` sets the mode |
| `deny_exec` | `true` removes the built-in shell tools for this call; repeat it in each follow-up |
| `timeout_ms` | time limit of the turn |
| `digest`, `skill`, `json_schema`, `verbose` | shape the reply; see below |

- `digest` (boolean): asks for a short list of findings with `file:line` and no
  copied file text.
- `skill` (string): one or more pi skills, separated by spaces or commas. The
  server reads each skill file and puts it in the prompt as pi does, in the given
  order. A name such as `plugin:name` also finds the skill `name`. pi finds skills
  in its own folders, and project skills only in a trusted project. An unknown
  name gives `invalid_request` before any model call. The message starts with
  `SKILL_NOT_FOUND`, names each missing skill and lists the available skills.
- `json_schema` (object): the reply must be JSON that matches this schema, bare
  or in one code fence. The parsed value comes back in `structured_output`. A
  reply that fails the check gives `schema_mismatch`, and the session stays open
  for a follow-up.
- `verbose` (boolean): the result also has `tool_calls`.

`$schema` names the dialect: draft-06, draft-07, 2019-09 or 2020-12, which is the
default. draft-04 is read as draft-07. Without `$schema`, a list of schemas in
`items` works too. `$async` is not supported. An invalid
schema, such as one with `minLength: -1`, gives `invalid_request`. draft-04,
draft-06 and unknown dialects are checked less strictly.

A successful result has these fields:

| Field | Content |
| --- | --- |
| `session_id` | the ID to pass on the next call, or `null` |
| `model` | the model of the session, as `provider/id` |
| `thought_level` | the level in force |
| `auth_method` | always `configured` |
| `response` | the reply text; a blank line separates messages |
| `tool_calls_count` | the number of tool calls in the turn |
| `usage` | `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, `cost`, and at times `reasoning` and `cacheWrite1h`; or `null` |
| `duration_ms` | the time of the call |
| `stop_reason` | pi's value, such as `stop` or `length`, or `handled` if pi ran a command without a reply of a model |
| `tool_calls` | per call the tool name as `kind`, the first 100 characters of its arguments as `title`, and the `status` `completed` or `failed`; only with `verbose: true` |
| `tool_errors` | the first 20 different errors of failed tools as `tool`, `error` and `count`; only after a failure |
| `warnings` | for example an ignored `thought_level` |
| `structured_output` | the parsed reply; only with `json_schema` |

`tool_calls` and `tool_errors` cover the first 1000 tool calls of a turn. A
warning says so if there were more errors or calls.

An error result has `error_code`, `message`, `hint`, `session_id`, `usage` and
`duration_ms`. If they apply, it also has `partial_response`, `tool_calls`,
`tool_errors` and `warnings`.

## Slash commands

Only Claude Code gets these commands. Codex, agy and Qwen Code call the tool
`pi_run` directly. The skill names in this section are examples. Use any skill
that pi has.

| Command | Action |
| --- | --- |
| `/pi-subagent:pi [/skill ...] [--digest] <task>` | Run `pi_run` with the default task type, read-write. No digest unless you pass `--digest`. |
| `/pi-subagent:pi-search [/skill ...] [--digest] <question>` | Run a read-only `search` turn and keep every source URL. No digest unless you pass `--digest`. |
| `/pi-subagent:pi-review [/skill ...] [--no-digest] <target>` | Run a `review` turn with a shell. Digest on unless you pass `--no-digest`. |
| `/pi-subagent:pi-models` | List the live model IDs. |

The three task commands also accept `--model <value>` and `--effort <level>`. The
values go to `pi_run` as `model` and `thought_level`. If you repeat a flag, the
last one counts. All three set `cwd` to the project root and `timeout_ms` to 20
minutes.

The three task commands pass the skills typed after the command to pi:

- Claude Code loads typed skills itself and removes them from the arguments. So
  a `UserPromptSubmit` hook runs `typed-skills.mjs` on each prompt. It names the
  skills typed after the command, and Claude passes them in `skill`.
- A skill typed before the command stays with Claude.
- With hooks turned off, name the skills for pi in words.
- Write a one-segment directory target with a final slash (`/tmp/`). Without it,
  it reads as a skill.

### Examples

#### Delegate a bounded task

```text
/pi-subagent:pi --digest --model coder List every place that spawns a child process, with file:line and the command it runs.
```

`--digest` limits the reply to findings, each with a file and line. The flag
`--model coder` picks the live model with "coder" in its ID or name, when exactly
one has it. pi reads the files, and Claude's context sees only the short list. Local
models do best with one narrow question that names the files to read. The default
task type is `code`, so this session can edit files and run commands.

#### Look something up

```text
/pi-subagent:pi-search Which Node.js versions ship a stable fetch, and what changed about proxy support in v22?
```

pi has no built-in web tool. It searches the web only if your pi setup adds one.
Claude says so if the reply names no source URL.

#### Review with a skill

```text
/pi-subagent:pi-review /code-review --no-digest src/server.ts
```

Two skills, followed by pi in this order:

```text
/pi-review /kaizen /good-code src/a.ts
```

Claude passes only the names of the skills, and pi gets their text. With no
skill, the command asks for a critique that lists verified bugs and risks, each
with `file:line` evidence. Set `review_skill` to name a default skill. `--no-digest`
keeps the full reasoning, which a digest would cut.

The command sends `read_only: false`, so skills that run scripts or `git` work.
pi can also edit files. The command asks pi not to change the reviewed files.
This is a request, not a lock. For a read-only review, ask Claude for a
`pi_run` call with `task_type: "review"`.

#### Find the model IDs

```text
/pi-subagent:pi-models
```

The command asks `pi_run` for the model `__list_models__`, which no provider has.
It prints the live IDs from the `model_not_found` message. Use one as the
`--model` value.

## Errors

| Code | When |
| --- | --- |
| `invalid_request` | bad input, a missing directory, another `cwd` for a known session, an unknown session, an unknown skill, or an unsupported level of a thinking model |
| `pi_missing` | `pi` cannot be started |
| `auth_required` | a model error that starts with 401 or 403 |
| `model_not_found` | no usable model, the session's model is gone or has no key, or no unique match; the message lists the live models |
| `session_busy` | a second call on a running session |
| `quota_exhausted` | a model error that starts with 429, after pi's own retries |
| `timeout` | `timeout_ms` reached |
| `schema_mismatch` | the reply fails `json_schema`, or its check takes longer than 1 second; the message names the first 10 problems |
| `protocol_error` | a cancel by the client, a server shutdown, a malformed `pi_cmd`, an unreachable model server, a prompt that pi rejects, a pi exit, a record or reply that is too large, or another failure |

A `timeout`, a `schema_mismatch`, a model error or a pi exit also returns the text
so far in `partial_response`. `usage` holds the sum so far, or `null` if no message
finished.

The server recognizes the status codes 401, 403 and 429 only at the start of pi's
error text. This was checked with an OpenAI-compatible server. An error from
another provider type can have a different form. Then the server returns
`protocol_error` with pi's text.

The MCP SDK checks the names and types of the arguments before `pi_run` sees them.
A missing `prompt`, an unknown name such as `readOnly`, or a wrong type such as
`read_only: "yes"` thus gives no error object. The result has `isError` and the
plain text `MCP error -32602: Input validation error: …`.

## Known limits and privacy

- Shell commands in pi can read the environment of the server, including API
  keys.
- With a paid cloud model, pi's cache warming on an idle process costs money that
  `usage` does not show. Set pi's own `cacheWarming` setting to `"off"` to stop
  it.
- A shell can survive a SIGKILL of pi, because pi's shells run outside its process
  group. This needs a pi that does not end after two SIGTERM signals. No way to
  reach such a shell was tested.
- A pi update can change the protocol. CI pins pi 1.12.0, and the real-pi tests
  show a change.

The server removes these keys from results, progress messages and logs:

- `sk-` tokens with 6 or more letters, digits, `_` or `-` after `sk-`, if they
  hold a digit or a capital letter. Others, such as `sk-local-secret` or
  `sk-1234`, stay in the text unless a later rule applies.
- Tokens of GitHub, GitLab, Hugging Face, Slack, AWS (access key ID) and Google
  (API key), by their fixed form.
- The value of each environment variable of the server that ends in `_KEY`,
  `_TOKEN`, `_SECRET` or `_PASSWORD`, in capital or small letters, if the value
  has 8 or more characters. This also removes the value of a variable that is no
  secret but has such a name, for example `SORT_KEY=created_at`.

The removal comes after the `json_schema` check, so `structured_output` can differ
from the checked reply. The server cannot remove keys that only pi's `auth.json`
holds. The log never holds
prompts.

## Configuration

Each setting is a plugin option, which Claude Code exports as
`PI_SUBAGENT_CFG_<NAME>`. An empty option, or the value `inherit`, falls through
to the variable `PI_SUBAGENT_<NAME>`, and then to the default. Outside Claude
Code, the environment variable is the only way to set one. Restart the client
after a change, because the environment of the server is fixed when it starts.

| Plugin option | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `pi_cmd` | `PI_SUBAGENT_PI_CMD` | `["pi"]` | JSON array: the command that starts pi. The server adds its flags. The command must be able to read the server's directory, because pi loads an extension from it. A wrapper script must use `exec`, so that signals reach pi. |
| `idle_processes` | `PI_SUBAGENT_IDLE_PROCESSES` | `1` | idle pi processes to keep per MCP server, an integer from 0 |
| `idle_ms` | `PI_SUBAGENT_IDLE_MS` | `600000` | time until an idle process stops, an integer from 1 to 2147483647 |
| `review_skill` | `PI_SUBAGENT_REVIEW_SKILL` | none | one or more skills for calls with `task_type: "review"` that name none; later turns do not keep it. A name that pi does not have gives `invalid_request`. |
| `log_file` | `PI_SUBAGENT_LOG_FILE` | none | path of a JSON-lines log of starts, stops, durations and error codes. If it cannot be written, the server says so once on stderr. |

## Not in this version

- A sandbox, a safety guarantee, or permission prompts.
- ACP, and `pi-acp`.
- Plugin packages for Codex, agy and Qwen Code. They get the MCP entries above.
- Setup of pi or of a model server.
- More pi features through `pi_run`, such as steering, session forks, images or
  compaction control.
- Web search.
- Windows support.
- A limit on running turns, and a lock on session files.

## Tested versions

pi 1.12.0 on Linux, with a throwaway home directory. All results marked
"tested" in the design come from this setup. Windows is untested. The Codex and
agy entries are not tested with those clients in this version.

## Development

```bash
npm ci
npm run ci                       # typecheck, then tests (build runs first)
rumdl check .                    # Markdown lint
claude plugin validate . --strict
```

`npm run ci` needs no credentials. Most tests run against `tests/fake-pi.mjs`, a
fake pi. `tests/pi.real.test.ts` runs the real pi with a mock model server. It
skips when `pi` is not on `PATH`, unless you set `PI_SUBAGENT_REQUIRE_PI=1`.

`npm run smoke` lets Claude Code delegate one task to a real model and spends a
few Claude tokens. Set `PI_SMOKE_GGUF` to a model file to run that model on
`llama-server`. Without it, the test uses your pi setup, but only if its model runs
on your own machine.

After each source change, commit the rebuilt `dist/server.cjs`. CI fails when the
committed bundle differs from a fresh build. The design is in
[docs/designs/pi-subagent.md](docs/designs/pi-subagent.md).

## License

MIT. See [LICENSE](LICENSE).
