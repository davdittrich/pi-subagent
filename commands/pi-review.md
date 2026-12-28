---
description: Review of code, a diff, or a plan by a pi subagent
argument-hint: "[/skill] [--no-digest] [--model m] [--effort e] <files, diff, or plan to review>"
allowed-tools: mcp__plugin_pi-subagent_pi-subagent__pi_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
Next, find the review skill. If the arguments now start with `/name` or
`/plugin:name`, strip that token: it names the skill. Otherwise Claude Code may
have taken the token and loaded that skill itself: then the first
`<command-name>` after this command's own, in this user message, names the
skill. One before this command's own does not. With neither, there is no skill.
The rest of the arguments is the review target.
Do not load or follow a review skill yourself. pi reads its own copy.
Pass only the last part of the skill name, without the slash:
`/review-code:review-code` becomes `review-code`.
Call `pi_run` with `task_type: "review"`, `read_only: false` so that the review
has a shell, `cwd` set to the project root, `timeout_ms: 1200000`, and `skill`
set to the skill name, if there is one.
Set `prompt` to "Review <the target>" with a skill, else "Critique <the
target>; verified bugs and risks with file:line". End it with "Do not change
the reviewed files."
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened.
If the error is `invalid_request` and its message starts with
`SKILL_NOT_FOUND`, say pi lacks that skill. pi loads skills from its own
folders, and project skills only from a trusted project.
Arguments: $ARGUMENTS
