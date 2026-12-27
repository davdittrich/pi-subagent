---
description: Web-grounded lookup through a pi subagent
argument-hint: "[--digest] [--model m] [--effort e] <question to research>"
allowed-tools: mcp__plugin_pi-subagent_pi-subagent__pi_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. The rest is
the prompt.

Call `pi_run` with `prompt` set to the question and
`task_type: "search"`. Set `model` and `thought_level` to the `--model` and
`--effort` values when given, verbatim; otherwise omit them. `--effort` sets
`thought_level`. pi returns `invalid_request` when the model does not support
that level. Set `digest: true` only when `--digest` was given; otherwise omit
`digest`. pi may have no web tool. If the reply names no source URL, say so.
Return the reply with every source URL verbatim. Do not add sources the reply
does not name.

Arguments: $ARGUMENTS
