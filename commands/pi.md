---
description: Delegate a task to a pi subagent through pi_run
argument-hint: "[--digest] [--model m] [--effort e] <task for pi>"
allowed-tools: mcp__plugin_pi-subagent_pi-subagent__pi_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. The rest is
the prompt.

Call `pi_run` with `prompt` set to the prompt and `cwd` set to the
project root. Leave `task_type` unset. A new session without `task_type` runs
read-write, with pi's shell and edit tools. Set `model` and `thought_level` to
the `--model` and `--effort` values when given, verbatim; otherwise omit them.
`--effort` sets `thought_level`. pi returns `invalid_request` when the model
does not support that level. Set `digest: true` only when `--digest` was given;
otherwise omit `digest`. Do not read files first. The subagent reads them
itself. Return its findings and keep every file:line reference.

Arguments: $ARGUMENTS
