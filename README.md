# pi-subagent

`pi-subagent` lets Claude Code, Codex and agy hand a task to a model that you
have configured in pi (`pi-coding-agent`). Most of these models run locally.

The server offers one MCP tool, `pi_run`. It starts `pi --mode rpc` and
exchanges JSON lines with pi. The tool keeps the parameters, result fields,
typed errors and slash commands of [qwen-subagent](https://github.com/davdittrich/qwen-subagent).
It needs Node.js and pi. It needs no other runtime package.

The repository is not published yet. The steps below describe the install from
<https://github.com/davdittrich/pi-subagent>.

Tested version: pi 1.12.0 on Linux. Windows is untested. See
[Tested versions](#tested-versions).

## Prerequisites

- Node.js 22 or later for the server.
- pi 1.12.0 on your `PATH`, with the models that you want to use configured.
  pi from npm needs Node.js 22.19 or later.
- Your pi setup and your model server. This plugin does not set up either one.

## Install

### Claude Code

Register the repository as a marketplace, then install the plugin:

```text
/plugin marketplace add davdittrich/pi-subagent
/plugin install pi-subagent@pi-subagent
```

To try a local clone, run:

```bash
claude --plugin-dir /path/to/pi-subagent
```

The bundle `dist/server.cjs` is committed, so no build is needed. Claude Code
namespaces plugin commands, so run `/pi-subagent:pi <task>`. To remove the
plugin, run `claude plugin uninstall pi-subagent`.

### Codex

Codex and agy get no plugin. Clone the repository and add an MCP entry that
points to `dist/server.cjs`. Use an absolute path.

```toml
[mcp_servers.pi-subagent]
command = "node"
args = ["/absolute/path/to/pi-subagent/dist/server.cjs"]
# 600 seconds is an example. The documented Codex default is 60 seconds.
tool_timeout_sec = 600
# Add the variables that pi needs, such as API keys or LLAMA_BASE_URL.
env_vars = ["PI_SUBAGENT_DEPTH", "LLAMA_BASE_URL"]
```

Codex forwards only the variables that `env_vars` lists. `PI_SUBAGENT_DEPTH`
tells a nested call that it runs inside a delegated pi. Keep it in the list, so
the loop guard works. Settings such as `PI_SUBAGENT_IDLE_MS` also reach the
server only through `env_vars`.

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

The documented agy default is 3 minutes per call. 600 seconds is an example.
This version has not been tested with agy. It is not known yet whether agy passes
your `PI_SUBAGENT_*` variables to the server.

### Time limits for local models

Local models can be slow. Set the client limit high, and set `timeout_ms` on each
call at least 10 seconds below it. Then the caller gets the partial reply when a
turn times out. See [Timeouts](#timeouts).

## Slash commands

Claude Code gets four slash commands:

- `/pi-subagent:pi` delegates a task to pi.
- `/pi-subagent:pi-search` runs a `search` call. pi may have no web tool. A web
  tool is used only if your pi setup adds one.
- `/pi-subagent:pi-review` runs a `review` call. It uses `review_skill` when the
  call names no skill.
- `/pi-subagent:pi-models` lists the model IDs that pi has. It calls the tool with
  the model `__list_models__` and prints the IDs from the error message.

Codex and agy call the tool `pi_run` directly.

## Parameters and results

Only `prompt` is required.

| Parameter | Meaning |
| --- | --- |
| `prompt` | The task |
| `session_id` | Continue this session. Without it, a new session starts. |
| `task_type` | `search`, `review` or `code`. `code` is the default of a new session. |
| `model`, `thought_level` | Model and thinking level from this turn on |
| `cwd` | Absolute path of the working directory of a new session, or of one from before a server restart. The default is the server's directory. The directory must exist. |
| `read_only` | `true` or `false` sets the mode |
| `deny_exec` | `true` removes the built-in shell tools for this call. Repeat it in each follow-up. |
| `skill` | pi skill to load. An unknown skill gives `invalid_request`. |
| `digest` | Ask for a short list of findings with `file:line` |
| `json_schema` | The reply must be JSON that matches this schema. `$schema` names the dialect: draft-06, draft-07, 2019-09 or 2020-12, which is the default. draft-04 is read as draft-07. Without `$schema`, a list of schemas in `items` works too. `$async` is not supported. An invalid schema, such as one with `minLength: -1`, gives `invalid_request`; draft-04, draft-06 and unknown dialects are checked less strictly. A plain code fence is accepted, not only a `json` one. |
| `verbose` | Also return `tool_calls` |
| `timeout_ms` | Time limit of the turn, 1 to 2147483647 |

Send a pi command such as `/name` in a follow-up call. The first call of a session
adds hints to the prompt, so the command would get extra text or not run at all.

A success returns `session_id`, `model`, `thought_level`, `auth_method`,
`response`, `tool_calls_count`, `usage`, `duration_ms` and `stop_reason`. If they
apply, it also returns `tool_calls`, `tool_errors`, `warnings` and
`structured_output`. `tool_errors` lists the first 20 different errors of failed
tools, each with its tool, text and count. `tool_calls` and `tool_errors` cover
the first 1000 tool calls of a turn. A warning says so if there were more errors
or calls. `auth_method` is always `configured`.
`stop_reason` uses pi's values, such as `stop` and `length`, and `handled` if pi
ran a command without a reply of a model.

An error returns `error_code`, `message`, `hint`, `session_id`, `usage` and
`duration_ms`. If they apply, it also returns `partial_response`, `tool_calls`,
`tool_errors` and `warnings`.

## Modes

The mode sets which tools pi may use.

| Case | Session mode |
| --- | --- |
| `read_only: true` | Read-only |
| `read_only: false` | Read-write |
| `task_type` is `search` or `review` | Read-only |
| `task_type` is `code` | Read-write |
| A follow-up on a known session | The mode stored with that session |
| A `session_id` that is not known to the server | Read-only, with a warning |
| A new session with no `task_type` | Read-write |

The rows apply from the top, and the first match wins.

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
- Read-only is not a sandbox. Extension and MCP tools can still write files.
- Shell commands in a read-write session run without asking. A `code` call can
  edit files outside `cwd`. There is no `allow_exec` setting.
- Changing between read-only and read-write, or changing `deny_exec`, restarts pi.
  The restart loses the prompt cache, so the model server reads the whole
  conversation again.

## Models

`model` takes the form `provider/id`. A part can match a plain ID or a name.
If several providers have the same plain ID or name, the call is ambiguous.
A missing key, a model that pi does not list, or an ambiguous name gives
`model_not_found`. The message lists the live models.

`thought_level` sets the thinking level from this turn on. A model without
thinking reports `off` and ignores another level with a warning. Without
`thought_level`, a new session uses pi's own default, and a follow-up keeps the
level of its session.

A follow-up with `model` that is cancelled or times out just before its prompt can
leave the session on that model. The result of the next call names the model.
A follow-up with `model` that is refused for its `thought_level` does the same if
the session's own model is no longer available.

## Sessions

Each session returns a `session_id`. Pass it to continue the session. The
session keeps its directory, so a follow-up can omit `cwd`. Another `cwd` gives
`invalid_request`.

The server accepts only pi's documented session ID form: letters, digits, `.`,
`_` and `-`, with a letter or digit at both ends. Any other form gives
`invalid_request`. An ID that pi takes for another session, such as a short
prefix, is refused before the prompt is sent.

After a server restart, the server's records of the session are gone. The server
then starts `pi --session <id>` in the given `cwd`. pi finds the session only if
it belongs to that directory. If it does not, or the ID is unknown, the call gives
`invalid_request` with pi's message. For another directory, that message names
the `cwd` to pass.

`session_id` is `null` in the result if pi stored no session.

An extension cannot move pi to another session. The server refuses `newSession`,
`fork` and `switchSession` of an extension, and a warning says so.

Two programs must not write to one session file. The server checks the file size
and time, but that check does not cover every case. A second call on a running
session gives `session_busy`.

## Idle processes

After a turn settles, the pi process stays running. It is then idle. The server
keeps up to `idle_processes` idle processes (default 1) per MCP server. When there
are more, the process that has been idle longest stops. Each idle process also
stops after `idle_ms` (default 600000, which is 10 minutes). A running process
never counts and never stops to make room.

`idle_processes: 0` stops pi after each turn.

A restart with the same flags took 188 ms. The model server reused 5,850 of 5,866
prompt tokens (tested). A restart with other tools reused none (tested).

Each open client window runs its own MCP server, so each one can keep one idle
pi process. The idle time ends it. `idle_processes: 0` avoids it.

Parallel calls start parallel pi processes. The server limits only the idle
processes. It does not limit running turns.

When an idle process stops, work that an extension started in the background
stops too. pi's session file keeps the work that finished.

## Timeouts

`timeout_ms` limits one turn. When the limit is reached, the call returns
`timeout` and the partial reply. A turn without `timeout_ms` can hang, for example
in a tool. The client can cancel it. Always set `timeout_ms`.

The slash commands set 20 minutes, because Claude Code by default ends a call
that sends no progress for [30 minutes](https://code.claude.com/docs/en/mcp).

Set `timeout_ms` at least 10 seconds below the client's time limit. Otherwise
the client stops the call before the server returns the partial reply. The cancel
sequence can take 8.75 seconds.

During a turn, the server sends progress messages to the client:
`Receiving response (<n> bytes)` for text, `<tool name> (<status>)` for a tool,
and `Thinking (<n> bytes)` or `Writing a tool call (<n> bytes)` while the model
does that. The thinking text itself is not sent.

pi has its own limit too. pi ends a request when the model server sends nothing
for 5 minutes (`httpIdleTimeoutMs`, default 300000). That limit is pi's, not the
server's.

## Errors

The codes are those of qwen-subagent, with `pi_missing` in place of `qwen_missing`.

| Situation | Code |
| --- | --- |
| Bad input, a missing directory, another `cwd` for a known session, an unknown session, an unknown skill, an unsupported level of a thinking model | `invalid_request` |
| A call from inside a delegated pi | `invalid_request` |
| `pi` cannot be started | `pi_missing` |
| A model error that starts with 401 or 403 | `auth_required` |
| No usable model, the session's model is gone or has no key, or no unique match. The message lists the live models. | `model_not_found` |
| A second call on a running session | `session_busy` |
| A model error that starts with 429, after pi's own retries | `quota_exhausted` |
| `timeout_ms` reached | `timeout` |
| The reply fails `json_schema`, or its check takes longer than 1 second | `schema_mismatch`, with the first 10 problems |
| A cancel by the client, a server shutdown, or a malformed `pi_cmd` | `protocol_error` |
| The model server is unreachable, pi rejects the prompt, pi exits, a record or reply is too large, or another failure | `protocol_error` |

The MCP SDK checks the names and types of the arguments before `pi_run` sees them.
A missing `prompt`, an unknown name such as `readOnly`, or a wrong type such as
`read_only: "yes"` thus gives no error object. The result has `isError` and the
plain text
`MCP error -32602: Input validation error: …`, as in qwen-subagent.

A `timeout`, a `schema_mismatch`, a model error or a pi exit also returns the text
so far in `partial_response`. `usage` holds the sum so far, or `null` if no message
finished.

The status codes 401, 403 and 429 are recognized only at the start of pi's error
text. This was checked with an OpenAI-compatible server. An error from another
provider type can have a different form. Then the server returns `protocol_error`
with pi's text.

## Settings

Each setting is read in this order: the plugin option, then the environment
variable `PI_SUBAGENT_<NAME>`, then the default. Outside Claude Code no plugin
sets the options, so the environment variable is the only way to set one.

| Setting | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `pi_cmd` | `PI_SUBAGENT_PI_CMD` | `["pi"]` | JSON array: the command that starts pi. The server adds its flags. The command must be able to read the server's directory, because pi loads an extension from it. A wrapper script must use `exec`, so that signals reach pi. |
| `idle_processes` | `PI_SUBAGENT_IDLE_PROCESSES` | `1` | Idle pi processes to keep per MCP server. An integer from 0. |
| `idle_ms` | `PI_SUBAGENT_IDLE_MS` | `600000` | Time until an idle process stops. An integer from 1 to 2147483647. |
| `review_skill` | `PI_SUBAGENT_REVIEW_SKILL` | none | Skill for `review` calls that name none. A name that pi cannot load gives `invalid_request`. |
| `log_file` | `PI_SUBAGENT_LOG_FILE` | none | JSON-lines log of starts, stops, durations and error codes. It never holds prompts. If it cannot be written, the server says so once on stderr. |

## Differences from qwen_run

| Item | `pi_run` |
| --- | --- |
| Setup | The user's extensions and MCP servers run. This also holds in a read-only session. `qwen_run` turns them off. |
| Shell commands | Run in read-write sessions. There is no `allow_exec` setting. |
| `deny_exec` | A change restarts pi and loses the prompt cache. |
| Edits | Not limited to `cwd`. `qwen_run` rejects an edit outside it. |
| `cwd` | Must exist. |
| `session_id` | Stricter format. `null` in the result if pi stored no session. |
| Redaction | Also applies to `response`, `partial_response` and `structured_output`. These can then differ from the checked JSON. |
| Error 429 | pi retries 3 times first. `qwen_run` turns retries off. |
| Unknown skill | Error `invalid_request` instead of a reply. |
| Default thinking level | pi's own, not one per task type. |
| `usage` | pi's field names: `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, `cost`, and at times `reasoning` and `cacheWrite1h`. |
| `tool_errors` | The start of the error text, instead of `failed`. |
| `auth_method` | Always `configured`. |
| `stop_reason` | pi's values, such as `stop` and `length`, or `handled` for a command without a reply. |
| `tool_calls` | `kind` is the tool name. `title` is the first 100 characters of the arguments. `status` is `completed` or `failed`. |
| `partial_response` and `usage` | Also returned after a model error or a pi exit. `partial_response` is also returned after a `schema_mismatch`. `usage` is also returned after a timeout. |
| `response` | Messages are joined by a blank line. |
| `thought_level` | `off` instead of `null` for a model without thinking. |
| Missing key | `model_not_found`, because pi does not list such a model. |
| Shell in read-only mode | None built in. Qwen can still run commands such as `ls`. |
| Model names | `provider/id`. A part can match a plain ID or a name. A name or plain ID that several providers have is ambiguous. |
| `json_schema` | A plain code fence is accepted, not only a `json` one. |
| `review_skill` | Applies only to a call with `task_type: review`, not to later turns. |
| Error codes | `pi_missing` in place of `qwen_missing`. A 403 also gives `auth_required`. |
| Settings | `pi_cmd` in place of `acp_cmd`. New `idle_processes` and `idle_ms`. No `cancel_grace_ms`. |
| `search` | May have no web tool. |
| `warnings` | Name the first 10 extension dialogs that the server cancelled, instead of refused permissions. |

## Safety and limits

These points are not a sandbox and not a safety guarantee. Read them before you
let a call edit files or run commands.

- A `code` call runs shell commands and edits files without asking. It can also
  edit files outside `cwd`. `deny_exec` and `read_only` remove pi's built-in
  tools. They do not stop extension or MCP tools.
- The server cancels each dialog of a pi extension at once. A warning names
  the first 10. An extension that asks before a tool call can then refuse that call.
- Text in a file that the model reads can steer the model. An extension or an MCP
  tool can write files, also in a read-only session.
- Shell commands in pi can read the environment of the server, including API
  keys. The server removes known key patterns from results, progress messages and
  logs. It cannot remove keys that only pi's `auth.json` holds.
- An `sk-` token counts as a key only if it has 6 or more letters, digits, `_` or
  `-` after `sk-` and holds a digit or a capital letter. Others, such as
  `sk-local-secret` or `sk-1234`, stay in the text unless a later rule applies.
- Tokens of GitHub, GitLab, Hugging Face, Slack, AWS (access key ID) and Google
  (API key) are removed by their fixed form.
- The server also removes the value of each of its environment variables that
  ends in `_KEY`, `_TOKEN`, `_SECRET` or `_PASSWORD`, in capital or small letters,
  if the value has 8 or more characters.
- A variable that is no secret but has such a name, for example
  `SORT_KEY=created_at`, also has its value removed from results.
- A turn without `timeout_ms` can hang. Set `timeout_ms` on every call.
- A longer loop, such as pi to Codex to `pi_run`, stops only when the program in
  the middle passes `PI_SUBAGENT_DEPTH` on. The Codex entry in this README does
  that. Other programs must do it too.
- Many parallel calls start many pi processes. Only idle processes are limited.
- Each open client window can keep one idle pi process. `idle_processes: 0`
  avoids it.
- With a paid cloud model, pi's cache warming on an idle process costs money that
  `usage` does not show. Set pi's own `cacheWarming` setting to `"off"` to stop
  it.
- Two programs that write to one session file: the size and time check covers
  only part of this case.
- A shell can survive a SIGKILL of pi, because pi's shells run outside its process
  group. This needs a pi that does not end after two SIGTERM signals. No way to
  reach such a shell was tested.
- A pi update can change the protocol. CI pins pi 1.12.0, and the real-pi tests
  show a change.

## Not in this version

- A safety guarantee or a sandbox.
- Permission prompts.
- ACP, and `pi-acp`.
- Plugin packages for Codex and agy. They get the MCP entry above.
- Setup of pi or of a model server.
- More pi features through `pi_run`, such as steering, session forks, images or
  compaction control.
- Web search. pi has no built-in web tool.
- Windows support.
- A limit on running turns, and a lock on session files.

## Tested versions

- pi 1.12.0 on Linux, with a throwaway home directory. All results marked
  "tested" in the design come from this setup.
- Windows is untested.
- The Codex and agy entries are not tested with those clients in this version.

## License

MIT. See [LICENSE](LICENSE).
