---
description: Delegate a task to a pi subagent through pi_run
argument-hint: "[/skill ...] [--digest] [--model m] [--effort e] <task for pi>"
allowed-tools: mcp__plugin_pi-subagent_pi-subagent__pi_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. Then strip
the `/name` and `/plugin:name` tokens at the start. The rest is the prompt.
The line `Skills typed for /pi:` that came with this message names the skills
for pi. Without that line, they are the names you stripped. Add the skills the
user gives pi in words. Set `skill` to all of them in that order, separated by
spaces; omit it if there are none. Leave these skills to pi: do not follow them
yourself.

Call `pi_run` with `prompt` set to the prompt, `cwd` set to the project root and
`timeout_ms: 1200000`. Leave `task_type` unset. A new session without
`task_type` runs read-write, with pi's shell and edit tools. Set `model` and
`thought_level` to the `--model` and `--effort` values when given, verbatim;
otherwise omit them. Set `digest: true` only when `--digest` was given;
otherwise omit `digest`. Do not read files first. The subagent reads them
itself. Return its findings and keep every file:line reference.

Arguments: $ARGUMENTS
