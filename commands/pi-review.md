---
description: Review of code, a diff, or a plan by a pi subagent
argument-hint: "[/skill ...] [--no-digest] [--model m] [--effort e] <files, diff, or plan to review>"
allowed-tools: mcp__plugin_pi-subagent_pi-subagent__pi_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
Then strip the `/name` and `/plugin:name` tokens at the start. The rest is the
review target.
The line `Skills typed for /pi-review:` that came with this message names the
skills for pi. Without that line, they are the names you stripped. Add the
skills the user gives pi in words. Set `skill` to all of them in that order,
separated by spaces; omit it if there are none. Leave these skills to pi: do
not follow them yourself.
Call `pi_run` with `task_type: "review"`, `read_only: false` so that the review
has a shell, `cwd` set to the project root, and `timeout_ms: 1200000`.
Set `prompt` to "Review <the target>" with a skill, else "Critique <the
target>; verified bugs and risks with file:line". End it with "Do not change
the reviewed files."
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened.
If the error is `invalid_request` and its message starts with
`SKILL_NOT_FOUND`, say pi lacks the skills it names. pi loads skills from its
own folders, and project skills only from a trusted project.
Arguments: $ARGUMENTS
