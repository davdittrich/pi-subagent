---
name: pi-subagent
description: Route local-model reviews, web-grounded lookups, coding tasks and bounded subagent work to pi_run, which runs any model configured in pi.
---

# pi-subagent Routing

Use `pi_run` for a pi subagent. Each task type sets the session mode:

- `task_type: "search"`: read-only session, for web-grounded lookups. pi has a web
  tool only if the user's setup adds one, so check the reply for source URLs.
- `task_type: "review"`: read-only session.
- `task_type: "code"`: read-write session. It is the default of a new session.

A read-only session removes pi's built-in shell, edit and write tools only. The
user's pi extensions and MCP tools still run and can write. This is not a
sandbox.

A read-write session runs shell commands and edits files without asking, also
outside `cwd`. `deny_exec: true` removes pi's built-in shell tools for one call.

Prefer native `Read`, `Grep`, or `WebSearch` for small local lookups.

## Three rules for local models

Local models are slow and need narrow tasks. Every call should:

1. Keep the task bounded: one question, one review, or one change.
2. Name the files the model must read or change.
3. Set `timeout_ms`, such as 1200000 for 20 minutes. On `timeout`,
   `partial_response` holds the text so far.

## Modes and sessions

- `read_only: true` makes the session read-only. `read_only: false` makes it
  read-write.
- Mode rules, in order: `read_only` wins, then `task_type`, then the session's
  stored mode.
- An unknown `session_id`, for example after a server restart, runs read-only,
  with a warning. Pass `read_only: false` to let it edit again.
  A new session without `task_type` runs read-write.
- `deny_exec` applies to one call and is not stored. Repeat it in each
  follow-up, or the follow-up gets the shell back when it is read-write.
- Omit `session_id` for an independent task. Pass the `session_id` from an
  earlier result to continue that task. History carries over and grows every
  turn.
- A second call on a running session returns `session_busy`.
- `cwd` is the absolute path of an existing directory, for a new session or one
  from before a server restart. The default is the server's directory.

## Model

- Omit `model` to keep the session's model. A new session uses pi's default.
- `model` takes `provider/id`, an exact id or name, or a unique case-insensitive
  part of one.
- An unknown or ambiguous value returns `model_not_found` with the live models.
- `thought_level` sets pi's thinking level from this turn on, such as `off`,
  `low` or `high`. An unsupported level returns `invalid_request`; a model
  without thinking ignores the level with a warning.

## Options

- `digest: true` asks for a short list of findings with `file:line`.
- `skill` names one or more pi skills, separated by spaces, for example
  `skill: "kaizen good-code"`. pi follows them in that order. Pass every skill
  that the user names for pi, and leave those skills to pi. An unknown name
  returns `invalid_request` before any model call: `SKILL_NOT_FOUND`, the
  missing and the available skills. pi loads project skills only from a trusted
  project. A review call without `skill` uses the `review_skill` setting.
- `json_schema`: the reply must match it. The parsed value comes back in
  `structured_output`. A mismatch returns `schema_mismatch`.
- `verbose: true` also returns `tool_calls`.

## Errors

- `invalid_request`: bad input, a missing directory, another `cwd` for a known
  session, an unknown session, an unknown skill, an unsupported level of a
  thinking model, or a call from inside a delegated pi.
- `pi_missing`: pi cannot be started.
- `auth_required`: a model error starts with 401 or 403.
- `model_not_found`: no usable model, the session's model is gone or has no key,
  or no unique match.
- `session_busy`: a second call on a running session.
- `quota_exhausted`: a model error starts with 429, after pi's own retries.
- `timeout`: `timeout_ms` was reached.
- `schema_mismatch`: the reply fails `json_schema`, or its check takes longer than
  1 second.
- `protocol_error`: cancel by the client, server shutdown, malformed `pi_cmd`,
  or another failure such as an unreachable model server or a pi exit.

An unknown parameter name or a wrong type gives a plain MCP error, not an error
object.

`timeout`, `schema_mismatch`, a model error and a pi exit also return the text so
far in `partial_response`.
