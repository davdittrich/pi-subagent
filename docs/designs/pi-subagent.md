# pi-subagent

* **Author:** Dennis Alexis Valin Dittrich
* **Status:** Approved
* **Date:** 2026-12-27

---

## Overview

`pi-subagent` lets Claude Code, Codex and agy hand a task to any model that the
user has configured in pi (`pi-coding-agent`), mainly local models. It is the
fourth sibling of `agy-subagent`, `codex-subagent` and `qwen-subagent`.

A Node MCP server offers one tool, `pi_run`. The server starts `pi --mode rpc`
and exchanges JSON lines with it. The tool keeps the siblings' parameters,
result fields, typed errors and slash commands. It needs Node and pi, and no
further runtime package.

## The Problem

The siblings reach Gemini, OpenAI and Qwen models. None reaches the models that
the user runs through pi, such as local models served by Strata or llama.cpp. A
user who wants a local model to review code or answer a bounded question must
leave the calling agent, or let it run `pi` as a shell command. A shell command
starts a cold process each time, can be cancelled only by a kill, and returns
output that the caller must parse.

Three properties of pi prevent a plain copy of `qwen-subagent`:

* **One process per open session.** The siblings serve all sessions from one
  child. A pi process holds one active session and used 112 MB when idle, with
  almost no pi setup loaded. Keeping every session alive has no upper limit.
* **No permission requests.** pi runs its own shell, edit and write tools
  without asking. The siblings' permission code has nothing to answer.
* **Another protocol.** pi speaks its own JSON-lines protocol. The Agent Client
  Protocol (ACP) that the siblings use would need the extra package `pi-acp`,
  which itself only wraps `pi --mode rpc`.

Several small third-party tools also connect pi to MCP clients. In the README
lines searched, none mentioned JSON Schema checks of replies or the siblings'
one-tool contract. Nobody ran them.

## Goals

1. **Same contract.** `pi_run` accepts the parameters of `qwen_run` and returns
   the same result and error fields. The README lists every difference.
2. **Any pi model.** A call can name any model that pi lists. Without a name,
   pi's own default applies.
3. **Full pi setup.** A run loads the user's extensions, MCP servers, skills and
   `AGENTS.md`. pi's own trust setting decides about project `.pi/` and
   `.agents/skills` folders.
4. **Low resource use.** Each MCP server keeps at most one idle pi process by
   default, and stops it after 10 minutes. Both values are settings. No pi
   process remains after the MCP client disconnects normally.
5. **Fast follow-ups.** A follow-up on the live process starts no new process. A
   follow-up after an idle stop restarts pi with the same flags, so that the
   model server can reuse its prompt cache.
6. **Sessions survive.** A session continues after an idle stop, a pi crash and
   a restart of the MCP server.
7. **Clean cancel.** Cancel and timeout stop the turn through pi's `abort`. A
   timeout returns the text received so far. The shell command that runs at that
   moment is stopped too.
8. **No silent failure.** Every expected failure returns a typed error with a
   hint. A reply without text carries a warning.
9. **No loop.** `pi_run` cannot call itself through pi's own MCP servers. Calls
   from pi to the other siblings stay possible.
10. **Unattended proof.** One test, started by `claude -p`, completes a `pi_run`
    call against a local model with no human input.

## Non-Goals

* **A safety guarantee or a sandbox.** `read_only` and `deny_exec` remove pi's
  built-in tools only. Extension and MCP tools can still write.
* **Permission prompts.** A `code` call can run shell commands and edit files,
  also outside its working directory.
* **ACP or `pi-acp`.**
* **A codebase shared with the siblings.** This version adapts a copy.
* **Plugin packages for Codex and agy.** They get a documented MCP entry.
* **Setup of pi or of a model server.** The user configures both.
* **More pi features through `pi_run`,** such as steering, session forks, images
  or compaction control.
* **Web search.** pi has no built-in web tool. A `search` call uses one only if
  the user's setup adds it.
* **Windows, and a limit on running turns.** See "Left Out for Now".

## Open Questions

* **MCP start time.** pi connects its MCP servers in every new process. The
  user's pi has no MCP servers today, so there is nothing to measure yet. pi's
  documentation says that the first prompt waits up to 10 s for servers with
  direct tools. If servers are added and start slowly, raise the idle settings.

## Critical User Journeys (CUJs)

### CUJ 1: Delegate a review to a local model

* **Given**: pi has a configured model, and its model server runs.
* **When**: The user runs `/pi-subagent:pi-review src/routing.ts`.
* **Then**: pi reads the code and can run commands. It also has its edit and
  write tools, and the prompt asks it not to change the reviewed files. Claude
  receives the findings, the model, the token usage and a `session_id`.

### CUJ 2: Continue after an idle stop

* **Given**: The session's pi process stopped after its idle time.
* **When**: The caller sends a follow-up with the same `session_id`,
  mode and `deny_exec`.
* **Then**: The server restarts pi on the stored session with the same flags.
  The model sees the earlier turns. The caller does nothing extra.

### CUJ 3: Stop a slow turn

* **Given**: A turn is running.
* **When**: `timeout_ms` passes, or the user cancels the call.
* **Then**: The server sends `abort`, and the turn ends. A timeout returns
  `timeout` with any partial text. The same session accepts the next prompt.

### CUJ 4: No model is available

* **Given**: pi has no configured model, or the model server is down.
* **When**: The caller sends a prompt.
* **Then**: The result is a typed error that names the cause and the next step.
  The call does not hang. With the model server down, pi retries first,
  which took 14 s in a test.

## Technical Plan (Architecture)

All results marked "tested" come from pi 1.12.0 on Linux with a throwaway home
directory.

### Components

```text
Claude Code / Codex / agy
        | MCP over stdio, one tool: pi_run
        v
  server.ts    tool schema, progress, abort signal, shutdown
        |
  routing.ts   pure functions: validation, model match, flags, prompts, errors
        |
  runner.ts    sessions, idle pool, mapping of a turn to a tool result
        |
  rpc.ts       one pi process: start, setup, one whole turn, stop
        | JSON lines over stdio; pi loads one-session.js with -e
        v
  pi --mode rpc   (one process per live session)
        |
  model server (Strata, llama.cpp, any provider in pi)
```

`server.ts` and `routing.ts` are adapted from `qwen-subagent`. `rpc.ts` and
`runner.ts` replace its `acp.ts`. The permission policy, the ACP handshake and
the accounting for a shared child have no use here and are left out.

### State

The server holds two in-memory structures and writes no state of its own:

* **Session record**, per `session_id`: working directory, session file path,
  mode, busy flag, the built-in tools that are removed now, and the size and
  modification time of the session file after the last turn. pi stores the model
  and the thinking level itself and restores them on reload (tested). A record
  takes about 0.4 KB (measured) and stays until the server ends, because without
  it a follow-up runs read-only.
* **Live process**, per session: the pi child, its tool flags, its current model
  and thinking level, and the time it became idle. The server drops it when pi
  has ended.

pi's session file is the only lasting copy of the conversation. `session_id` is
pi's own session ID.

### Start flags

pi fixes its tools when it starts, so the mode becomes flags.

| Mode | Flags added to `pi --mode rpc` |
| --- | --- |
| Every mode | `-e src/one-session.js`; `--exclude-tools` with `mcp__*__pi_run` |
| `deny_exec` | also exclude `bash,powershell`; add `--tools +read,+grep,+find,+ls` |
| Read-only | also exclude `bash,powershell,edit,write`; add `--tools +read,+grep,+find,+ls` |

The read-only flags left exactly `read`, `grep`, `find` and `ls`, also when the
user's pi settings enable only `bash` (tested). The
mode rules stay as in `qwen-subagent`: `read_only` wins, then `task_type`, then
the stored mode. An unknown session runs read-only, and a new session without a
`task_type` runs read-write. `deny_exec` belongs to one call, as in the sibling,
and is not stored. A follow-up that leaves it out gets the shell back if it is
read-write.

pi stores the active tools in the session and restores them at the next start
(tested). A session that ran read-only or with `deny_exec` would thus stay
without the removed tools. So a later start adds the tools to `--tools` that are
removed now and that this call allows: `+bash` after `deny_exec`, and also
`+edit,+write` after read-only (decided by author). They then no longer count as
removed, unless the turn had no run: pi stores the tools only with one (tested).
A session that the server does not know counts as read-only before. Known limit:
a tool that the user's `defaultTools` leaves out can come back after a limit,
because the server cannot see which tools were on. `powershell` stays removed,
because pi 1.12.0 offers `+powershell` to the model on Linux too (tested).

### One call, step by step

1. **Check** the input. A known session keeps its directory: return
   `invalid_request` if the call names another `cwd`, as the sibling does. Return
   `session_busy` if the session already runs a turn. Mark the given `session_id`
   as busy in this step, before any wait, also if the server does not know it.
2. **Get a process.** Reuse the session's live process if it still runs, its
   flags match, the session file is unchanged and the session's directory exists.
   Otherwise stop it, check the directory, and start pi there with
   `--session <file path>`. A new session starts without `--session`.
3. **Set up.** Read `get_state` once for each new process, and check that its
   `sessionId` is the requested one; another one gives `invalid_request`. If the
   call names no model, a usable one must be set. See "Models". Then apply what
   the call names, in this order:
   * `skill`: read the skill files, before anything changes. See "Skills".
   * `model`: read `get_available_models` and find the match, see
     `resolveModel`. Call `set_model`.
   * `thought_level`: read `get_available_thinking_levels`, which belong to the
     current model. pi accepts an unsupported level and lowers it silently
     (tested), so the server checks first. A model without thinking has only the
     level `off`: ignore another level with a warning. For other models, return
     the error if the check fails.
     Before that, set the earlier model and its level again, but only if the
     earlier model was usable by the rule in "Models". Otherwise the rollback
     would store pi's replacement as the session's model.
4. **Prompt.** Send these parts in this order: one block per skill,
   the search hint, the caller's prompt, the concise hint, and the contracts for
   `digest` and `json_schema`. The two hints are added only in the first turn of
   a session, the contracts in every turn that asks for them. The search hint
   asks the model to use a web tool if it has one, and to say so if it has none.
   A call with a `json_schema` leaves out the second part, because its reply must
   hold only JSON.
   In the first turn, a pi command such as `/name` thus gets the hints as
   extra text, and one without arguments does not run but goes to the model as
   text (tested). A caller sends a command in a follow-up call.
5. **Read events** until `agent_settled`. For a prompt that pi started, count
   this event only after an `agent_start` in the same turn. pi is idle before it
   sends `agent_settled`, so the event of an earlier run can arrive after the
   next prompt (tested). pi can answer that it `handled` the prompt, for example
   an extension command. Such a command can start its own run (tested) or a
   compaction, so read `get_state`. While it reports `isStreaming`, wait for
   `agent_settled` and read it again. While it reports `isCompacting`, read it
   again every 100 ms, because pi sends no event at the end of a branch summary.
   The turn has settled when both are false. After a handled prompt has settled,
   compare the `sessionId` once more, because a pi without the events of
   "One session per process" can move to another session without any sign.
6. **Judge** the turn by the table in "Results", because pi reports model errors
   as ordinary messages.
7. **Finish.** If the turn settled, record the size and modification time of the
   session file and mark the process idle. In every other case, also after a
   failed step 3, stop pi. The next call reloads the session file. Also stop pi
   if it moved to another session or if the session has no file yet, because no
   later call could use that process.

Step 3 does not change pi's saved defaults (tested). A follow-up on a live
process that resolves to no model, level or skill sends no setup command. After
a setup command that changed the model or level, the server reads `get_state`
again, because pi can lower the level when the model changes.

An extension can also change the model or the level in a turn. The result names
those that pi has when the turn ends. So the server keeps the whole state that
it reads after a handled prompt. After a normal run it reads `get_state` again
only if an assistant message names another model than the known one, or if pi
sent `thinking_level_changed`. The model behind a virtual model is always another
one, so such a session reads it after each turn. pi sends no event when only the
model changes. If an extension does that after the last message of a run, the
next turn shows it.

The rule in step 7 keeps unclear states out of the pool. It costs one restart of
about 0.2 s after a rare failure.

An extension can also start work in an idle process. pi then rejects the next
prompt. The call returns `protocol_error` and stops that pi, so the caller can
repeat the call.

The check in step 2 protects the user's own work. Two pi processes wrote to one
session file in a test, and the later one dropped the other's turn from the
conversation. If the user continues a delegated session with `pi --resume`, the
changed file makes the server reload it. Two programs that write at the same
moment are not protected.

pi's cache warming can also change the file of an idle session, because pi
records each refresh there. The next call then restarts pi once.

### Models

pi lists only models that it has a credential for. If the model of a stored
session is gone or has lost its key, pi continues with another model and says so
only on stderr (tested). A conversation meant for a local model could then reach
a paid cloud model.

The server prevents this. When it starts pi on a stored session and the call
names no model, it finds the chosen model of the session: it calls `get_entries`
and follows `parentId` from `leafId` to the nearest `model_change` entry. This
is right also for a session that the user has branched in pi, where the last
entry of the file can belong to another branch (tested). pi writes such an entry
at the start of a session and at each `set_model`, but not when it uses a
replacement (tested). The model is usable only if `get_state` names the same
provider and model. If they differ, or if there is no such entry, the call
returns `model_not_found` before a prompt is sent. Once a call names a model,
the two agree again.

If a call names a model and then fails on its thinking level, a session without
a usable earlier model stays on the named model. Later calls then use that
model, never pi's replacement.

pi stores a model at once with `set_model`, and it lists the thinking levels of
its current model only. So a call that is interrupted between `set_model` and the
prompt, about 1 ms in a test, leaves the session on the model that it named. The
server does not undo this. It sends no command after it has begun to stop pi,
because pi still runs commands while it shuts down.

A model is also not usable if `get_state` has no `model`, or if its provider is
`unknown`, which pi reports when it has no model at all (tested).

A new session without a requested model uses pi's own default. The result names
the selected model. For a virtual model, that is the virtual one and not the
model behind it, so that a caller can pass the value back.

### Skills

The siblings ask the model to find and read a skill. The server puts the skill
text into the prompt itself, so the plugin does not depend on a small model to
follow that request. pi expands `/skill:` only once per prompt, so the server does
not use it.

1. Split `skill`, and the `review_skill` setting, on spaces and commas. Drop
   duplicates and keep the order.

2. If a skill is requested, call `get_commands`. A skill is listed as
   `skill:<name>` with its file in `sourceInfo.path`, also if pi's
   `enableSkillCommands` is off (tested).

3. Match each name exactly, else by the part after its last `:`.

4. If a name has no match, return `invalid_request` before the model or level
   changes. The message starts with `SKILL_NOT_FOUND`, names every missing and
   every available skill, and says that pi loads project skills only from a
   trusted project. A file that cannot be read is also `invalid_request` and is
   named. No model call happens.

5. Read the files in parallel. Put each in the form that pi uses, with the
   frontmatter kept, before the rest of the prompt:

   ```text
   <skill name="N" location="FILE">
   References are relative to DIR.

   BODY
   </skill>
   ```

The error replaces the siblings' `SKILL_NOT_FOUND` reply.

### One session per process

The server reserves a session by its ID and starts one pi for it. An extension
can call `newSession`, `fork` or `switchSession`. After such a move, two
processes could write to one session, or the next prompt could go to the wrong
one (tested).

So pi loads the server's own extension `src/one-session.js`. It cancels
`session_before_switch` and `session_before_fork`, also when the move comes
after the end of a turn or at the start of pi (tested). It also opens a dialog,
which the server cancels and names in a warning. The extension does not wait for
that dialog, because pi reads its input only after the handlers of its start.

### Idle pool

When a turn has settled and step 7 keeps its process, that process is idle. If
more than `idle_processes` (default 1) are idle, the one that has been idle
longest stops. A timer stops each idle process after `idle_ms` (default 600000).
A running process never counts and is never stopped for space.
`idle_processes: 0` stops pi after each turn.

A restart with the same flags took 188 ms, and the model server reused 5,850 of
5,866 prompt tokens. A restart with other tools reused none (both tested). A
change between read-only and read-write, or of `deny_exec`, thus costs a full
new read of the conversation.

### Sessions after a server restart

The records are gone, so the server starts `pi --session <id>` in the given
`cwd`. pi finds the session if it belongs to that directory. If not, or if the
ID is unknown, pi prints a message and exits (tested). If the call names no mode,
the session runs read-only and the result says so in a warning. The server returns
`invalid_request` with that message. Only these two messages count as a session
error: `Session found in different project` on stdout and
`No session found matching` on stderr. `rpc.ts` searches the kept text of both
streams. Any other exit during the start, such as a broken extension, gives
`protocol_error`.

pi also accepts a file path or the first characters of an ID (tested). Two
callers could then run two pi processes on one session. The server thus accepts
only pi's documented form: letters, digits, `.`, `_` and `-`, with a letter or
digit at both ends. Step 3 then compares the full ID before the prompt is sent.
The server does not refuse a prefix of a known ID earlier, because `work` is a
valid ID beside `work-2`. pi alone does not change the file until then (tested).

### Reading pi's output

* Split bytes on LF only. Node's `readline` also splits on characters that are
  valid inside JSON strings.
* Skip a line that is not JSON, and keep it for the error message if pi exits.
* Limit each record to 64 MiB and the reply text to 4 MiB. Beyond that, return
  `protocol_error`. The record limit is high because `agent_end` repeats every
  message of the run.
* Sum `usage` over the assistant messages of the turn. Tokens that pi spends on
  compaction or cache warming, or that a tool spends on its own model calls, are
  not included.
* Keep the last 64 KiB of stderr for error messages. Keep twice as much raw
  output, redact it, and drop its first half if it was cut there. The rest of a
  key at that cut is then never returned. This holds for keys up to 64 KiB.
  Output that consists mostly of keys can lose more than its first half.

### Extension dialogs

An extension can open a dialog that waits for an answer. The server replies
`cancelled` to each one at once and adds a warning with the start of the first 10
titles. A
tool call that asked for approval was then refused, and the run went on
(tested).

A dialog without a time limit during pi's start is different. pi exited with
code 0 and no message, with or without an answer (tested). The server returns
`protocol_error` and names the dialog, so the user can find the extension.

### Cancel, timeout and stop

* **Cancel or timeout:** send `clear_queue` and `abort`, then wait up to 5 s for
  the response to `abort`. pi sends it only when it is idle, after the last
  event of the turn (tested in a reply, in a shell command, right after the
  prompt and in a run that a command started). The process then stays usable.
  One case is different: an extension command that still runs has not answered
  the prompt, but pi answers `abort` at once (tested). A turn whose prompt has
  no response by then counts as `unsettled`, and pi is stopped.
* **Stop:** send SIGTERM. It ended pi within 10 ms, also during a shell command,
  and left no shell (tested). A second SIGTERM during that time left no shell
  either (tested). pi's changelog says that it can need about 2.5 s to close an
  MCP server that hangs. So send a second SIGTERM after 3 s, which makes pi exit
  at once, and SIGKILL 0.5 s later.
* **Server shutdown:** when the MCP client disconnects, or SIGINT, SIGTERM or
  SIGHUP arrives, stop all processes together. Each pi is gone after at most 3.5
  s. If a child of pi still holds its output open, the server waits 0.25 s more
  for the rest of that output. Then it waits until stdout has taken all results,
  at most 1 s, and exits. The MCP SDK's client kills a server about 4 s after it
  disconnects.
* **Server crash:** the pipe closes. pi then exited within 10 ms, also during a
  shell command, and left no shell (tested).
* **pi that does not answer:** each command other than the prompt itself has 60
  s. After that, stop pi and return `protocol_error`. Without this limit, a hung
  start would block a call that sets no `timeout_ms`.
* **pi crash in a turn:** return `protocol_error` with the partial text. Do not
  repeat the prompt, because tools may already have run. The next call reloads
  the session file, which existed even after a crash in the first turn (tested).

### Loop guard

The excluded pattern removes `pi_run` from pi's tools, also for pi's `codemode`
scripts (tested). The server also starts pi with `PI_SUBAGENT_DEPTH=1`, which pi
passes on to its MCP servers (tested). A longer loop, such as pi to Codex to
`pi_run`, is stopped only if the program in the middle passes the variable on.
The Codex entry in the README does that.

The server does not offer `pi_run` to pi itself. After initialization it
disables the tool if `PI_SUBAGENT_DEPTH` is set and not empty, or if the name of
the MCP client is exactly `pi`, and it writes one line to stderr that says why.
`tools/list` is then empty, and a direct call is rejected. The model thus pays
for no tool schema and no wasted call. The name is matched exactly, because a
prefix would hit foreign clients.

### Results

If a cancel or `timeout_ms` fired before the turn settled, it decides the code.
Otherwise the `stopReason` of the last assistant message decides:

| Last assistant message | Result |
| --- | --- |
| `stop` | Success |
| `length` | Success, with a warning that the reply was cut off |
| `error` | Error, by the table in "Errors" |
| `toolUse` | Success, with a warning. An extension's tool can end the run this way (tested); the warning names it if it ran alone. Without a tool call, the warning says so. |
| `aborted`, `deferred` or an unknown value | `protocol_error` that names the value |
| None, and pi handled the prompt | Success with a warning and `stop_reason: "handled"`. If pi moved to another session, the warning names its ID. |
| None, otherwise | `protocol_error` |

If the call has a `json_schema`, a success must also pass that check. The server
reads the schema in the dialect that `$schema` names. It uses the draft-07
validator for draft-04, draft-06 and draft-07, one for 2019-09, and otherwise
the one for 2020-12, the default dialect of MCP. If that one refuses a schema
without `$schema`, the server reads it as 2019-09, which also takes the older
form of `items` as a list. The server refuses a schema that breaks the rules of
its own dialect, such as `minLength: -1`. It checks this only for draft-07,
2019-09, 2020-12 or no `$schema`, because the validator has no rules for
draft-04, draft-06 or an unknown dialect. It refuses a schema with `$async`,
because such a check returns a promise and not a result. A check that cannot
finish, for example of a schema that refers to itself without an end, counts as
failed. So does one that takes longer than 1 second, because it holds up every
other call. A usual 4 MiB reply took at most 86 ms (tested). `uniqueItems` on a
list of objects needs quadratic time, so 14,000 objects can take longer. A reply
with a number above the range of a double, such as `1e309`, also fails, because
JSON could return it only as `null`. A failed check gives `schema_mismatch`,
also after a cut-off, empty or handled reply. A reply without text, a cancelled
dialog, and a thinking level requested from a model that has none add a warning.
`auth_method` is always `configured`.

### Errors

The codes are those of `qwen-subagent`, with `pi_missing` for `qwen_missing`.

| Situation | Code |
| --- | --- |
| Bad input, missing directory, another `cwd` for a known session, unknown session, unknown skill, unsupported level of a thinking model | `invalid_request` |
| `pi` cannot be started | `pi_missing` |
| Model error that starts with 401 or 403 | `auth_required` |
| No usable model, the session's model is gone or has no key, or no unique match; the message lists the live models | `model_not_found` |
| Second call on a running session | `session_busy` |
| Model error that starts with 429, after pi's own retries | `quota_exhausted` |
| `timeout_ms` reached | `timeout` |
| Reply fails `json_schema`, or its check takes longer than 1 second | `schema_mismatch` |
| Cancel by the client, server shutdown, malformed `pi_cmd` | `protocol_error` |
| Model server unreachable, prompt rejected by pi, pi exit, oversized record or reply, other failures | `protocol_error` |

The MCP SDK checks the names and types of the arguments before `pi_run` sees them.
A missing `prompt`, an unknown name such as `readOnly`, or a wrong type such as
`read_only: "yes"` thus gives no error object. The result has `isError` and the
plain text
`MCP error -32602: Input validation error: …`, as in the sibling.

`timeout`, `schema_mismatch`, a model error and a pi exit also return the text so
far in `partial_response`. `usage` holds the sum so far, or `null` if no message
finished.

The status codes 401, 403 and 429 are recognized only at the start of pi's error
text. This was checked with an OpenAI-compatible server. An error of another
provider type that has a different form gives `protocol_error` with pi's text.

### Settings

Names follow the siblings: plugin option, then `PI_SUBAGENT_<NAME>`, then the
default.

| Setting | Default | Meaning |
| --- | --- | --- |
| `pi_cmd` | `["pi"]` | JSON array: the command that starts pi. The server adds its flags. The command must be able to read the server's directory, because pi loads an extension from it. A wrapper script must use `exec`, so that signals reach pi. |
| `idle_processes` | `1` | Idle pi processes to keep per MCP server; an integer from 0 |
| `idle_ms` | `600000` | Time until an idle process stops; an integer from 1 to 2147483647 |
| `review_skill` | none | One or more skills for `review` calls that name none. A name that pi does not have gives `invalid_request`. |
| `log_file` | none | JSON-lines log of starts, stops, durations and error codes; never prompts. If it cannot be written, the server says so once on stderr. |

### Client entries

Claude Code uses the plugin manifest. The README shows an entry for the other
two, each with a longer time limit, because local models can be slow. The limits
of the clients are:

* **Codex:** `tool_timeout_sec` in `config.toml`. The documented default is
  [60 seconds](https://developers.openai.com/codex/mcp.md). The entry also lists
  `PI_SUBAGENT_DEPTH` and the variables that pi needs, such as API keys or
  `LLAMA_BASE_URL`, under `env_vars`. That setting names the variables that
  Codex forwards to a server.
* **agy:** `timeoutSeconds` in `mcp_config.json`. The documented default is
  [3 minutes per call](https://antigravity.google/docs/mcp).
* **Claude Code:** the documented default is about 28 hours per call, and
  [30 minutes](https://code.claude.com/docs/en/mcp) without a response or progress
  message. The slash commands thus set `timeout_ms` to 20 minutes. They also name
  the project root as `cwd`, because the server can run in another directory.

The server sends progress messages during a turn, as the siblings do:
`Receiving response (<n> bytes)` for text and `<tool name> (<status>)` for
tools. pi also reports each piece of thinking and of a tool call's arguments.
These give `Thinking (<n> bytes)` and `Writing a tool call (<n> bytes)`, so that
a long silent phase does not look like a hang. Their text is neither kept nor
sent. A caller should set `timeout_ms` at least 10 s below its client's limit,
because only then does it receive the partial reply. The cancel sequence can
take 8.75 s.

pi has its own limit too: by its documentation, it ends a request when the model
server sends nothing for 5 minutes (`httpIdleTimeoutMs`). The README says so.

### Parameters and result

Only `prompt` is required.

| Parameter | Meaning |
| --- | --- |
| `prompt` | The task |
| `session_id` | Continue this session. Without it, a new session starts. |
| `task_type` | `search`, `review` or `code`; `code` is the default of a new session |
| `model`, `thought_level` | Model and thinking level from this turn on |
| `cwd` | Absolute path of the working directory of a new session, or of one from before a server restart; default: the server's directory |
| `read_only` | `true` or `false` sets the mode |
| `deny_exec` | `true` removes the built-in shell tools for this call; repeat it in each follow-up |
| `skill` | pi skills to load, separated by spaces or commas |
| `digest` | Ask for a short list of findings with `file:line` |
| `json_schema` | The reply must be JSON that matches this schema |
| `verbose` | Also return `tool_calls` |
| `timeout_ms` | Time limit of the turn, 1 to 2147483647 |

| Result | Fields |
| --- | --- |
| Success | `session_id`, `model`, `thought_level`, `auth_method`, `response`, `tool_calls_count`, `usage`, `duration_ms`, `stop_reason`; if they apply: `tool_calls`, `tool_errors`, `warnings`, `structured_output` |
| Error | `error_code`, `message`, `hint`, `session_id`, `usage`, `duration_ms`; if they apply: `partial_response`, `tool_calls`, `tool_errors`, `warnings` |

`tool_errors` lists the first 20 different errors of failed tools, each with its
tool, text and count. `tool_calls` and `tool_errors` cover the first 1000 tool
calls. A warning says so if there were more errors or calls. The message of
`schema_mismatch` names the first 10 problems and counts the rest. Clients limit
the size of a result, so a longer list could push out the reply itself.

### Differences from `qwen_run`

| Item | `pi_run` |
| --- | --- |
| Setup | The user's extensions and MCP servers run, also in a read-only session; `qwen_run` turns them off |
| Shell commands | Run in read-write sessions; there is no `allow_exec` setting |
| `deny_exec` | A change restarts pi and loses the prompt cache |
| Edits | Not limited to `cwd`; `qwen_run` rejects an edit outside it |
| `cwd` | Must exist |
| `session_id` | Stricter format; `null` in the result if pi stored no session |
| Redaction | Also applies to `response`, `partial_response` and `structured_output`, which then can differ from the checked JSON |
| Error 429 | pi retries 3 times first; the sibling turns retries off |
| Unknown skill | Error `invalid_request` instead of a reply |
| Default thinking level | pi's own, not one per task type |
| `usage` | pi's field names: `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, `cost`, and at times `reasoning` and `cacheWrite1h` |
| `tool_errors` | The start of the error text instead of `failed` |
| `auth_method` | Always `configured` |
| `stop_reason` | pi's values, such as `stop` and `length`, or `handled` for a command without a reply |
| `tool_calls` | `kind` is the tool name, `title` the first 100 characters of the arguments, `status` is `completed` or `failed` |
| `partial_response` and `usage` | Also returned after a model error or a pi exit; `partial_response` also after a `schema_mismatch`; `usage` also after a timeout |
| `response` | Messages are joined by a blank line |
| `thought_level` | `off` instead of `null` for a model without thinking |
| Missing key | `model_not_found`, because pi does not list such a model |
| Shell in read-only mode | None built in; Qwen can still run commands such as `ls` |
| Model names | `provider/id`; a part can match a plain ID or a name; a name or plain ID that several providers have is ambiguous |
| `json_schema` | A plain code fence is accepted, not only a `json` one |
| `review_skill` | Applies only to a call with `task_type: review`, not to later turns |
| Error codes | `pi_missing` for `qwen_missing`; 403 also gives `auth_required` |
| Settings | `pi_cmd` for `acp_cmd`; new `idle_processes` and `idle_ms`; no `cancel_grace_ms` |
| `search` | May have no web tool |
| `warnings` | Name the first 10 cancelled extension dialogs instead of refused permissions |

## Alternatives Considered

"Rejected by author" marks a choice that the author made. For the others, the
drafter states the reason, and the author approved the resulting plan.

### Alternative A: ACP through `pi-acp`

* **Pros**: Closest to the siblings, so most of their `acp.ts` could stay.
* **Cons**: One more package to install and keep current. It wraps
  `pi --mode rpc` and also starts one pi per session, so it saves no memory. Its
  start banner and retry notices arrive as reply text (tested), which would
  spoil `json_schema` replies. It cannot pass tool flags to pi without a wrapper
  script.
* **Reason for Rejection**: Rejected by author: the extra dependency adds no
  feature that `pi --mode rpc` lacks.

### Alternative B: `pi --mode json`, one process per call

* **Pros**: The least code. There is no pool and no command protocol. Follow-ups
  worked, and the model server's prompt cache survived the new process (tested).
* **Cons**: Every call starts cold and connects pi's MCP servers again. Cancel
  means ending the process.
* **Reason for Rejection**: Rejected by author: the siblings chose a long-lived
  protocol to avoid cold calls, and this plugin should keep that.
* **Strongest counter-argument**: A restart took only 188 ms in the test setup.
  With no MCP servers in pi, the user would hardly notice the difference.
  `idle_processes: 0` gives the same process use without a second code path.

### Alternative C: pi's SDK inside the MCP server

* **Pros**: No child process and no line protocol. Typed calls.
* **Cons**: Adds the pi package as a dependency, with its own version next to
  the installed `pi`. Extensions would run inside the MCP server, so one faulty
  extension could end all sessions. It needs Node 22.19 or later.
* **Reason for Rejection**: Rejected by author, who chose `pi --mode rpc`. A
  separate process also isolates crashes.

### Alternative D: Keep every pi process until the client exits

* **Pros**: Matches the siblings. Every follow-up is warm. No pool code.
* **Cons**: Each session adds a process of about 112 MB or more, without a
  limit.
* **Reason for Rejection**: Conflicts with goal 4. A restart with the same flags
  is cheap.

### Alternative E: One pi process that switches between sessions

* **Pros**: pi has a `switch_session` command, so one process could serve all
  idle sessions.
* **Cons**: Tool flags belong to the process, so read-only and read-write
  sessions still need separate ones. Two sessions cannot run at once. What a
  switch does to MCP connections is untested.
* **Reason for Rejection**: More states to get wrong, to save a restart of about
  0.2 s.

### Alternative F: One tool list for all modes, with an extension that blocks calls

* **Pros**: A change between read-only and read-write would keep the prompt
  cache, because the tool list stays the same. No restart.
* **Cons**: The rules for tools would depend on pi's extension interface. The
  model sees tools that always fail, which can mislead small local models.
* **Reason for Rejection**: The author accepted removal of tools by flag as best
  effort. Worth another look if mode changes within a session turn out to be
  common.

### Alternative G: A code package shared by all four siblings

* **Pros**: A fix to validation, prompts or shutdown lands once.
* **Cons**: Three released plugins would have to change first. The other three
  speak ACP, and this one does not, so the largest part would not be shared.
* **Reason for Rejection**: Three released plugins would have to change for a
  small shared part. The author has no preference. The cost is that a fix in
  shared code must be copied by hand.

### Alternative H: Adopt an existing tool

* **Pros**: No new code. At least six projects connect pi to MCP clients:
  [`pi-mcp`](https://github.com/Baseline-Systems/pi-mcp),
  [`pi-cli-mcp`](https://github.com/minmax/pi-cli-mcp),
  [another `pi-subagent`](https://github.com/guyiicn/pi-subagent),
  [`pi-delegate`](https://github.com/LarryStanley/pi-delegate),
  [`pi-cc-plugin`](https://github.com/RazvanRotaru/pi-cc-plugin) and
  [`subagent-cockpit-mcp`](https://github.com/dofunc/subagent-cockpit-mcp).
* **Cons**: On 2026-12-27 each had between 0 and 5 GitHub stars. The README
  lines searched mention neither JSON Schema checks of replies nor the siblings'
  one-tool contract. Nobody ran them.
* **Reason for Rejection**: Rejected by author, who asked for a sibling with the
  same features.

## Risks and Mitigations

"Accepted" is the drafter's proposal, unless the row names the author.

| Risk | Handling |
| --- | --- |
| A `code` call runs commands and edits files without asking, also outside `cwd` | Accepted by author. `deny_exec` and `read_only` remove the built-in tools. The tool description says so. |
| Text in a reviewed file steers the model, and an extension or MCP tool writes | Accepted. The description says that read-only is not a sandbox. |
| Shell commands in pi can read the environment of the server, including keys | Accepted. The README says so. Known key patterns are removed from results and logs, but not keys that only pi's `auth.json` holds. |
| A turn without `timeout_ms` hangs, for example in a tool | Accepted. The client can cancel it. The skill tells the caller to set `timeout_ms`, and the slash commands set it. |
| A longer loop runs through a program that does not pass `PI_SUBAGENT_DEPTH` on | Accepted. The README says so. |
| Many parallel calls start many pi processes | Accepted. Only idle processes are limited. |
| Each open client window runs its own MCP server, so each can keep one idle pi | Accepted. The idle time ends it. `idle_processes: 0` avoids it. |
| With a paid cloud model, pi's cache warming on an idle process costs money that `usage` does not show | Accepted. pi's own `cacheWarming` setting turns it off. The README says so. |
| Two programs write to one session file | Partly covered by the check of size and time. |
| An idle stop, or the stop after a rejected prompt, ends work that an extension started in the background | Accepted. pi's session file keeps what was finished. |
| A shell survives after SIGKILL, because pi's shells run outside its process group | Accepted. It needs a pi that does not end after two SIGTERM. No way to reach such a shell was tested. |
| A pi update changes the protocol | CI pins the version, and the real-pi tests show a change. |

## Detailed Implementation Plan

The repository is new, so every file is created. "Sibling" means
[`qwen-subagent`](https://github.com/davdittrich/qwen-subagent) 0.1.1, on the
author's machine in `~/projects/qwen-subagent`. Its line numbers were checked on
2026-12-27.

### Files

1. **`src/routing.ts`**: all decisions that need no process. They are pure
   functions, so tests cover them without starting pi.
   * Start from a copy of the whole sibling file. Delete everything that only
     ACP or Qwen needs, rename the rest, and change what this list names.
   * Delete: `permissionDecision` with its types, `isInsideDir`, `allowExec`,
     `MODE_ID`, `appendSkillContract`, `finalMessageText`, `toolFailure`,
     `parseCancelGraceMs`, `DEFAULT_THOUGHT`, `ThoughtMode`, `hasApiKey`,
     `authMethod`, `isAuthRequired`, `RpcErrorShape` and the three `RE_`
     patterns. `VALID_TASK_TYPES` becomes `TASK_TYPES`, the list `search`,
     `review`, `code`, which also gives the type.
   * Rename: `QwenRun…` to `PiRun…`, `parseAcpCmd` to `parsePiCmd` with the
     default `["pi"]`, `resolveThoughtLevel` to `resolveThinking`, and
     `buildTurn1Prompt` to `buildPrompt`.
   * `ERROR_HINTS`: keep the sibling's text except for these codes:
     * `pi_missing`: "Install pi and put it on PATH, or set pi_cmd."
     * `auth_required`: "Set the provider's API key in the environment of the
       server, or run pi auth login with the provider's name in a terminal."
     * `model_not_found`: "Pass provider/id, an exact name, or a unique part of
       one; the message lists the live models. pi lists a model only if it has a
       key or login; a llama.cpp router may have to load it first."
     * `protocol_error`: "Check PI_SUBAGENT_LOG_FILE and pi --version." If a
       model error starts with `Connection error`, the hint is "Check that the
       model server runs." An unreachable server gave that text (tested).
   * `refusalWarning`: name the cancelled dialogs instead of refused
     permissions.
   * Request validation: `piRunInput` is the only schema of the arguments, and
     `PiRunInput` is its type. The MCP SDK uses it to refuse wrong types and
     unknown names, so `validateRequest` checks only the values. Add the
     `session_id` pattern from "Sessions after a server restart". The runner
     checks the directory, because that needs the file system.
   * `parseJsonReply`: also accept a code fence without the word `json`.
     LFM3-1.7B put 3 of 6 plain replies in such a fence (tested).
   * `piArgs({mode, denyExec, session, lost})`: return the flags from the table
     in "Start flags". `removedTools` names the tools that a later call can get
     back. These two are the only places that name pi's tools. The excluded
     names form one comma-separated list. For read-only mode the array is
     `--mode`, `rpc`, `-e`, the path of `one-session.js`, `--exclude-tools`,
     `mcp__*__pi_run,bash,powershell,edit,write`, `--tools`,
     `+read,+grep,+find,+ls`.
   * `resolveModel`: try in this order: exact `provider/id`, exact plain ID,
     exact name, unique part of a plain ID or name. The provider prefix does not
     count for a part, as in the sibling. Return the provider and the ID as two
     fields, because `set_model` takes two and a plain ID can hold a slash.
     Display a model as `provider/id`. A plain ID or an exact name that several
     providers have is ambiguous.
   * `resolveThinking`: if the model's list of levels is `["off"]`, it has no
     thinking: another requested level gives a warning. The result's
     `thought_level` is pi's own value, here `off`.
   * `buildPrompt`: join the parts in the order of step 4. The search hint is:
     "If you have a web search or fetch tool, use it to verify current facts and
     include source URLs. If you have none, say so in your first line." Leave
     out the last sentence if the call has a `json_schema`. Skip the hint if the
     prompt already mentions web search, as the sibling does.
   * First-turn hints are added to every prompt, also to one that starts with
     `/` (decided by author). A pi command sent in the first turn can thus
     receive extra text, and a `search` call does not run it as a command. The
     README states this limit.
   * `classifyError({kind, text})`: return the code and a hint. `rpc.ts` alone
     sets the kind. Only `session` depends on message texts:
     * `invalid` (skill, thinking level, other `sessionId`) and `session` give
       `invalid_request`.
     * `no_model` gives `model_not_found`, and `spawn` gives `pi_missing`.
     * `model` depends on the status at the start of the text, else
       `protocol_error`.
     * `rejected`, `command` (failed, or no answer in 60 s), `exit`, `dialog`,
       `too_large`, `unsettled` and `bad_stop` (a `stopReason` that "Results"
       maps to `protocol_error`, or no message) give `protocol_error`.
     * The hint for `rejected` is "Send the call again."
   * `redactSecrets`: remove `sk-` tokens and the value of each environment
     variable. An `sk-` token counts as a key only if it has 6 or more
     letters, digits, `_` or `-` after `sk-`, because the locale `sk-SK` is no
     key, and holds a digit or a capital letter, because names such as
     `sk-fading-circle` have neither. The tokens of GitHub, GitLab, Hugging
     Face, Slack, AWS and Google go by their fixed form. A variable counts if
     its name ends in `_KEY`, `_TOKEN`, `_SECRET` or `_PASSWORD`, in capital or
     small letters, and its value has 8 characters or more. Keys stored only in
     pi's `auth.json` are unknown to the server. Text that is cut must be
     redacted before the cut, or a part of a key could stay.
     So add `clip(text, n, env)`, which does both, and use it for tool errors,
     tool titles and dialog titles as soon as the text arrives. It returns a
     copy, because a slice would keep the whole text in memory.
   * `readSetting`: sibling rule with the new prefix. An empty value counts as
     not set, and so does a placeholder `${user_config.…}` that the host left. A
     malformed `pi_cmd` returns `protocol_error`.
   * `parseCount(raw, fallback, min, max)`: new, for the two number settings. A
     value that is malformed or out of range gives the default and a warning
     text. The runner writes that text to stderr once.

2. **`src/rpc.ts`**: one pi process. All knowledge of pi's protocol stays in
   this file: line splitting, matching of responses, event order, retries,
   dialogs and the abort sequence. Its interface:

   ```text
   start(cmd, args, cwd, limits?) -> PiProcess
   PiProcess.setup({sessionId?, model?, thinking?, skills?}) -> State with skill texts, or Failure
   PiProcess.turn(prompt, {signal, onProgress}) -> TurnResult
   PiProcess.running  false from the end of pi on; exited can resolve later
   PiProcess.exited   promise: start error, exit code, output for error messages
   PiProcess.stop()   promise that resolves when pi is gone; safe to call twice
   PiProcess.pid      for the log

   limits             commandMs 60000, settleMs 5000, termMs 3000, killMs 500
   Failure            kind and text, see classifyError
   State              sessionId, sessionFile, model, thinkingLevel, warnings
   TurnResult
     end              settled | rejected | unsettled | exited | too_large
     aborted, handled booleans
     state            State after the turn; another sessionId if a command moved pi
     text             messages that ended with stop, length or toolUse, joined by a
                      blank line
     lastText         last of these messages, for the json_schema check
     partial          text of a last message that ended otherwise or did not end
     stopReason, usage
     failure          Failure or null; kind model holds pi's error message
     tools            name, status, first 100 characters of the arguments and first
                      200 of the error text of each tool call; at most 1000, as
                      in the sibling
     toolCount        number of all tool calls, for tool_calls_count
     lastTools        first 2 tools after the last message of the model
     dialogs          start of the first 11 titles of dialogs cancelled since the
                      last turn
   ```

   * `setup` runs step 3. On a process whose state is known, it returns that
     state without a command if nothing is requested. `warnings` holds only
     those of the current call. The runner sends no pi command itself.
   * `partial_response` is `text` and `partial`, joined by a blank line. A tool
     call that never ended has the status `failed`. A handled prompt without a
     run ends as `settled`.
   * `limits` exists only for the tests. No setting exposes it.
   * `turn` returns every outcome as a value. The caller never sees an event and
     needs no knowledge of their order.
   * `turn` listens before it sends the prompt, because events can arrive before
     the response. An aborted signal runs the cancel sequence. `unsettled` means
     that the sequence did not end with an idle pi, see "Cancel, timeout and
     stop".
   * Drop the text of a message that ended in an error once pi retries it.
   * Copy the LF splitter and the stderr buffer (sibling `acp.ts`, lines
     307-374) with the new limits. Skip a line that is not JSON, and keep it for
     the error message if pi exits; the sibling ends the child instead.
   * Remove `CLAUDE_PLUGIN_*` from the child's environment, as the sibling does,
     and add `PI_SUBAGENT_DEPTH=1`.
   * Start pi in the server's process group, and signal pi only.
   * Sum each number in `usage`, also inside `cost`. `reasoning` is already part
     of `output`. A field that changes its type between messages starts again.
   * Answer each dialog that expects a reply with `cancelled`, also between
     turns. Ignore display-only requests such as `notify`. Titles from the start
     and from between two turns appear in the next `TurnResult`.
   * When pi exits, reject all open requests and end an open turn with `exited`.

3. **`src/runner.ts`**: sessions and the idle pool. The interface is
   `run(args, {signal, onProgress})` and `shutdown()`, as in the sibling, so
   `server.ts` hardly changes.
   * Follow "One call, step by step", and map each `TurnResult` to the tool
     result or a typed error.
   * Keep these rules true at every moment:
     1. A session has at most one pi process. Wait for `stop()` before starting
        the next one on the same session file.
     2. A process is busy, idle or being stopped. Only a settled turn makes it
        idle.
     3. A session runs at most one turn.
     4. After `shutdown()` begins, no pi process starts.
   * Report a failed tool with the first 200 characters of its error text.
   * `redactSecrets` runs on every string of the finished result, after the
     `json_schema` check, and on each log line. Of the field names, only those
     inside `structured_output` and `usage` are redacted, at any depth: a model,
     pi or an extension chooses them. The server defines all others. `server.ts`
     redacts each progress message when it sends it, because an extension chooses
     the names of its tools.
   * Create the record of a new session before its prompt is sent, so that a
     second call on it is refused. Store a changed mode only after `setup`
     succeeds, as the sibling does.
   * If a new session has no session file at the end of the call, return
     `session_id: null` and delete the record. pi has stored nothing at that
     point.
   * Delete no record of a known session, and always return its ID. If its file
     is missing for some time, it keeps its mode and directory once the file is
     back.
   * Remove an idle process from the pool when it exits by itself.
   * Copy `raceAbort` (sibling `acp.ts`, lines 54-62).
   * Append log events: `start`, `turn_start`, `turn_end`, `cancel`, `stop`,
     `shutdown`. Each has a time, the session ID, the process ID, a duration and
     an error code. An idle process that exits by itself logs `stop` with the
     code `protocol_error`. A cancel by the client logs `cancelled`, as in the
     sibling.

4. **`src/server.ts`**: the MCP server. Copy the sibling and change the names,
   the tool description and the parameter texts. The description states that
   `code` calls run shell commands and edit files without asking, also outside
   `cwd`, and that read-only mode removes built-in tools only. The calling model
   reads this text, so it must not promise more. Write exit errors to stderr,
   because stdout carries MCP.

5. **`dist/server.cjs`**: the built bundle, committed, because a plugin install
   runs no build.

6. **`tests/routing.test.ts`**: tables for every function in `routing.ts`.
   Include the version check that keeps `plugin.json` equal to `package.json`.

7. **`tests/fake-pi.mjs`**: a scripted stand-in for `pi`. It appends its
   arguments, process ID and commands to the file in `FAKE_PI_LOG`. Without
   further control it answers each command and replies to each prompt with a
   short text. It writes a session file `<id>.jsonl` in the directory
   `FAKE_PI_SESSIONS`. `--session` takes a path, whose filename gives the ID,
   or an ID of a file in that directory. Without the flag it makes a new ID.
   `get_entries` returns one `model_change` entry with the current model. It has
   two controls, as the sibling's fake has:
   * `FAKE_PI`, an environment variable, holds a comma-separated list for what
     happens before or outside a turn: `slow_start`, `start_dialog`, `mute` (no
     answer to a setup command), `ignore_term`, `no_file` (no session file),
     `no_model` (`get_state` without `model`).
   * A marker `[[fake:NAME]]` in the prompt selects the turn: `length`, `error`,
     `aborted`, `tool_use`, `deferred`, `odd` (an unknown `stopReason`), `none`
     (no message), `empty`, `handled`, `moved` (handled, then another
     `sessionId`), `reject`, `ignore_abort` (no response to it), `hang` (until
     `abort`), `slow_command` (answers `abort` before the prompt), `exit`,
     `split` (a record cut inside a multibyte character), `bad_line`,
     `big_record`, `big_reply`, `dialog`, `tool_fail` (the same tool fails
     twice), `leak` (a key from the environment in the reply, and across the cut
     in a tool error and in tool arguments), `leak_name` (the key as a nested
     field name in a JSON reply), `leak_usage` (the same in the usage),
     `touch_file` (the session file changes after the turn).

8. **`tests/mcp-helper.ts`**: starts `dist/server.cjs` with a real MCP client.
   Adapted from the sibling. It removes API keys and every `PI_SUBAGENT_`
   variable from the environment, before a test sets its own.

9. **`tests/rpc.test.ts` and `tests/runner.test.ts`**: the first calls
   `PiProcess`, the second calls `pi_run` through the MCP client. Both use the
   fake pi. The cases are in "Verification Plan".

10. **`tests/mock-openai.mjs`**: a local model server with scripted replies.
    Copy the sibling's server code, add a branch for `stall`, and replace the
    script table with these scripts:
    * `text`, `e401`, `e429`: as in the sibling.
    * `write`, `read`, `shell` (`touch`) and `sleep` (a long shell command),
      with pi's tools `write`, `read` and `bash`.
    * `json_ok` and `json_bad`, for `json_schema`.
    * `mcp`: a call of the test's own MCP tool.
    * `fin`: a call of an extension tool that ends the run.
    * `stall`: some text, and then the response stays open, for the timeout
      test.

    The recorded requests show whether the skill, `AGENTS.md` and tool list
    arrived.

11. **`tests/pi.real.test.ts`**: the installed pi against the mock model server.
    It proves what the fake only assumes. It skips if `pi` is missing, but fails
    if `PI_SUBAGENT_REQUIRE_PI=1` is set. It writes its own MCP server and
    extension to the temporary directory. Its pi settings allow one retry after
    a short delay, so that error cases end fast.

12. **`tests/smoke.mjs`**: the unattended proof for goal 10. See "Verification
    Plan". It is a script and not part of `npm test`, because it uses the
    user's Claude login and a real model.

13. **`commands/pi.md`, `commands/pi-search.md`, `commands/pi-review.md`,
    `commands/pi-models.md`**: the four slash commands. Copy the siblings' text
    with new names, and correct what differs: an unknown skill is an error, pi
    takes skills from its own folders, and pi has no
    `reasoning_effort` option and no base IDs (Qwen's model names without the
    provider suffix). Drop the sentence "It edits no file" from the review
    command, because extension and MCP tools can still write. `pi-models` calls
    the tool with the model `__list_models__` and prints the IDs from the error
    message, as in the siblings. `pi-search` tells the caller that pi may have
    no web tool.

14. **`skills/pi-subagent/SKILL.md`**: tells Claude when to use `pi_run`. It
    covers task types, modes, follow-ups and model names. It also gives three
    rules for local models: keep the task bounded, name the files, and set
    `timeout_ms`. Do not copy the sibling's sentences on rejected writes, the
    `cwd` limit, `allow_exec`, base IDs, `reasoning_effort`, `--safe-mode`, the
    `SKILL_NOT_FOUND` reply and `OPENAI_` variables.

15. **`.claude-plugin/plugin.json`**: name, version, skill path, server entry,
    the hook `typed-skills.mjs` on `UserPromptSubmit`, and the five settings as
    `userConfig`. Each setting is passed as `PI_SUBAGENT_CFG_<NAME>`. Its
    default is an empty string, so that `PI_SUBAGENT_<NAME>` still applies.

16. **`.claude-plugin/marketplace.json`**: lets the user install from the
    repository, as with the siblings.

17. **`package.json` and `package-lock.json`**: version 0.1.0 and the sibling's
    scripts, plus `smoke`. The dependencies are the sibling's,
    `@modelcontextprotocol/sdk` and `zod`, and also `ajv` and `ajv-formats` for
    the dialects of `json_schema`. `esbuild`, `tsx`, `typescript` and
    `@types/node` serve development. Node 22 or later runs the server. pi
    from npm needs Node 22.19 or later.

18. **`tsconfig.json`, `.rumdl.toml`, `.gitignore`**: copied. `.gitignore` also
    lists `prototype/`, `concepts_brief.md`, `design_draft.md` and
    `goldfish_review_report*.md`, which are working files.

19. **`.github/workflows/ci.yml`**: on Node 22, install
    `@earendil-works/pi-coding-agent@1.12.0`, set `PI_SUBAGENT_REQUIRE_PI=1`,
    and run `npm ci` and `npm run ci`. Then check that the committed bundle
    equals a fresh build, lint the Markdown, and check the plugin manifest if
    `claude` exists. Keep the sibling's search for foreign names, with `qwen` as
    both the pattern and the control word. Leave out its two steps that read
    `tests/fixtures`, which does not exist here. The pinned version makes a pi
    update a deliberate change.

20. **`README.md`**: installation, models, modes, safety limits, sessions,
    timeouts, errors, settings and commands. It has three parts that the
    siblings lack: the Codex and agy entries, the differences from
    `qwen-subagent`, and the tested pi version. It states that Windows is
    untested.

21. **`LICENSE`**: MIT, as in the siblings.

### Verification Plan

#### Automated tests

`npm run ci` runs the type check, the build and all `tests/*.test.ts` files.

One rule places a case: use the real pi if it can show the case on demand. Use
the fake only for what a real pi cannot show or what needs exact timing, and
then `PiProcess` before `pi_run`.

| Goal | Fake pi, `PiProcess` | Fake pi, `pi_run` | Real pi, `pi_run` |
| --- | --- | --- | --- |
| 1 Contract | | Progress messages, size of the tool listing, `tool_errors` with its count | Result fields, `verbose`, `digest`, schema pass and fail |
| 2 Models | | No `model` sends no model command; `get_state` without `model` | Unsupported level restores the model and its level. A session whose model lost its key sends no prompt; after a call that named a model and failed on its level, it uses that model. A branched session. A new model alone updates the reported level. Match rules, ambiguous name, `settings.json` unchanged |
| 3 Setup | | No `--approve` flag, which would make pi trust project folders | Read-only tools with `defaultTools: ["bash"]`; user `AGENTS.md` and a skill reach the model; unknown skill calls no model and keeps the session's model |
| 4 Resources | | Second idle process stops the first; timer; `0`; busy process never stopped | No process left after disconnect; model and thinking level survive a restart |
| 5 Speed | | Follow-up keeps the process ID and sends no setup command; restart uses the same flags | Follow-up sends the same prompt start |
| 6 Sessions | | Changed session file, two calls at once on an ID that the server does not know, another `cwd`, crash in a turn, `moved`, no session file | Resume after an idle stop and after a server restart; both session messages of pi; partial and path-like ID; two sessions at once |
| 7 Cancel | Ignored `abort`, a command that still runs at `abort`, ignored SIGTERM | Cancel during start; shutdown during start and with an ignored SIGTERM | Cancel; timeout with partial text; a shell `sleep` is gone after `abort` and after two SIGTERM; pi with an MCP server that ignores SIGTERM ends within 3.5 s |
| 8 Errors | Bad lines, split characters, both size limits, no answer to a command, dialog in a turn and at start | Each row of "Results"; missing `cwd`; missing `pi`; pi stopped after `rejected` and `too_large`; no key in results or log, also at a cut | 401, 429, model server down, no model, broken extension, tool that ends the run, extension commands that start a run, refused moves to another session |
| 9 Loop | | Empty `tools/list`, rejected call and no child for client `pi` or a set `PI_SUBAGENT_DEPTH`; the tool for an empty variable and a client `pipeline` | `mcp__*__pi_run` is not offered; another tool of the same MCP server is. That server has `"exposure": "direct"` |

A test for something that must be absent also runs the opposite case. For
example, the read-only test first shows that the same `write` call creates a
file in a read-write session. Tests of `PiProcess` pass short `limits`. Tests of
`pi_run` use the default limits, so the case `unsettled` is tested only on
`PiProcess`.

#### Targets

| Measure | Now | Target | Check |
| --- | --- | --- | --- |
| Tool listing: the bytes of `JSON.stringify` of the `tools/list` entry | 3,300 in `qwen_run` (measured) | Smaller | Test |
| Idle pi processes per MCP server | One per session without a pool | 1 | Test |
| Restart to the first answer of pi | 188 ms (tested) | Under 1 s | Real-pi test, which fails at 3 s because a CI machine can be slow |
| Setup commands in a warm follow-up without model, level or skill | None measured | 0 | Test |
| Client disconnect to last pi exit | 10 ms for one pi (tested) | Under 4 s | Fake that ignores SIGTERM |

A smaller schema counts only while it still states the safety limits named under
`src/server.ts`.

#### Unattended proof (goal 10)

`npm run smoke` builds the bundle first and needs no input:

1. If `PI_SMOKE_GGUF` names a model file, start `llama-server` on a free port,
   wait up to 60 s until its `/health` answers, and create a temporary pi
   configuration, passed as `PI_CODING_AGENT_DIR`: a `models.json` with one
   `openai-completions` provider at that port and a dummy key, and a
   `settings.json` that makes it the default. Otherwise use the user's pi setup,
   but only if `get_state` reports a model with a loopback `baseUrl`. If not,
   the run counts as skipped.
2. Create a temporary directory with `token.txt`, which holds a random value.
3. Run `claude -p` with `--model haiku`, `--plugin-dir`, permission for
   `mcp__plugin_pi-subagent_pi-subagent__pi_run` only,
   `--output-format stream-json` and `--verbose`. Ask Claude to have `pi_run`
   read the file in a read-only session. Do not tell Claude the value.
4. Pass only if all these are true: `claude` exits with 0; the raw `pi_run`
   result has the value; Claude's own call does not contain it; the result names
   a pi model; and pi's session file for the returned `session_id` exists.
5. Stop `llama-server` by its process ID, and delete the temporary files.

The script exits with 0 for pass, 1 for fail and 77 for skipped. It prints
`skipped` with the reason if `claude`, its login, pi, a model or a needed
`llama-server` is missing. A
skipped run does not count as proof.

LFM3-1.7B on the CPU read such a file correctly in 6 of 6 direct pi runs, in 4
to 21 s each (tested). A `claude -p` call to a stand-in `pi_run` server also
returned the random value without any prompt (tested). The two parts have not
run together.

One client is enough (decided by author). Codex and agy use the same MCP tool,
so they get a README entry and no test of their own.

### Cost

#### Building it

Short building time ranks above token cost (decided by author). Models follow
the author's `model-routing` ladder, which gives each kind of work the cheapest
model that can do it. Each row is one ticket.

| Ticket | Work | Needs | Model and effort |
| --- | --- | --- | --- |
| 1 | Skeleton: all package and configuration files, `server.ts`, the types of `PiProcess`, and one plain turn from an MCP client through the real pi to the mock model server and back | | Main session |
| 2 | `rpc.ts`, `fake-pi.mjs`, `rpc.test.ts` | 1 | Opus, low: races between abort, exit and settle |
| 3 | `routing.ts` and its tests | 1 | Sonnet, medium |
| 4 | `runner.ts`, `runner.test.ts` | 2, 3 | Opus, low: races in the pool |
| 5 | `mock-openai.mjs`, `pi.real.test.ts` | 1 | Sonnet, medium |
| 6 | Commands and skill | 1 | Haiku, medium |
| 7 | `README.md` | 1 | Haiku, medium |
| 8 | `ci.yml` | 1 | Haiku, medium |
| 9 | `smoke.mjs` | 1 | Sonnet, medium |
| 10 | Integration: full suite and final bundle | 4 to 9 | Main session |
| 11 | One fresh code review | 10 | Opus, medium |
| 12 | The proof, on the reviewed commit | 11 and its fixes | Main session |

* The skeleton comes first because it tests the interface between `rpc.ts` and
  `runner.ts` in the real environment before several agents build on it.
* Tickets 2, 3 and 5 to 9 run at the same time, each in its own git worktree. No
  two of them write the same file. Only tickets 1 and 10 commit
  `dist/server.cjs`.
* The tests of ticket 5 cannot all pass before ticket 4 is done. Ticket 5 is
  accepted when the type check passes and the tests that the skeleton supports
  pass. Ticket 10 accepts the rest.
* All tests except the proof use the fake pi or the mock model server, so they
  cost no tokens. During work, agents run only the tests of their own files.
* The proof uses Haiku as the calling model. It runs last, so that reviewed code
  needs it only once. It runs again only after a failure or after a change to
  `server.ts`, `runner.ts`, `rpc.ts` or `plugin.json`.

#### Using it

* The tool description and schema enter the context of every client session that
  loads them. Together they must stay below the 3,300 bytes that `qwen_run` uses
  (measured). A test checks this.
* Listing models and rejecting an unknown skill or model need no model call.
* `tool_calls` are returned only with `verbose`. The review command asks for a
  `digest`, which keeps the reply short for the calling model.
* Same-flag restarts and live follow-ups let the model server reuse its prompt
  cache.

### Left Out for Now

| Item | What would bring it back |
| --- | --- |
| Limit or queue for running turns | Parallel calls exhaust memory or slow the model server |
| One process that serves several sessions | Restarts become slow, for example through MCP servers in pi |
| Tool blocking by a pi extension | Mode changes within a session become common |
| Lock on the session file | A turn is lost although the size and time check ran |
| Windows support | A user asks for it |

### Human Interaction

The build, all tests and the proof run without a person. No step has a manual
check. A person acts only where no agent can or may:

* **Logins:** Claude Code must be signed in, and a cloud model in pi needs its
  key. A local model needs no account. pi still needs an entry for it, with a
  dummy key or the address of the llama.cpp router.
* **Publishing:** the author approves the first push, the repository and each
  release.

Everything else is decided in this document or by a test. An implementer stops
for the author only if a test shows that the design cannot work as written.

In use, `pi_run` never waits for a person. pi does not ask before it runs a
tool, and the server cancels extension dialogs.

---

Drafted with EGM.
