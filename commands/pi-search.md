---
description: Web-grounded lookup through a pi subagent
argument-hint: "[/skill ...] [--digest] [--model m] [--effort e] <question to research>"
allowed-tools: mcp__plugin_pi-subagent_pi-subagent__pi_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. Then strip
the `/name` and `/plugin:name` tokens at the start. The rest is the prompt.
The line `Skills typed for /pi-search:` that came with this message names the
skills for pi. Without that line, they are the names you stripped. Add the
skills the user gives pi in words. Set `skill` to all of them in that order,
separated by spaces; omit it if there are none. Leave these skills to pi: do
not follow them yourself.

Call `pi_run` with `prompt` set to the question, `task_type: "search"`, `cwd`
set to the project root and `timeout_ms: 1200000`. Set `model` and
`thought_level` to the `--model` and `--effort` values when given, verbatim;
otherwise omit them. Set `digest: true` only when `--digest` was given;
otherwise omit `digest`. pi may have no web tool. If the reply names no source
URL, say so. Return the reply with every source URL verbatim. Do not add sources
the reply does not name.

Arguments: $ARGUMENTS
