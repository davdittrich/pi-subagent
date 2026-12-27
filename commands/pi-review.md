---
description: Review of code, a diff, or a plan by a pi subagent
argument-hint: "[--no-digest] [--model m] [--effort e] [/skill] <files, diff, or plan to review>"
allowed-tools: mcp__plugin_pi-subagent_pi-subagent__pi_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. Set `model`
and `thought_level` to the `--model` and `--effort` values when given, verbatim;
otherwise omit them. `--effort` sets `thought_level`. pi returns
`invalid_request` when the model does not support that level. Next, strip a
skill token if present: `/name` or `/plugin:name`, without the slash. The rest
is the review target.

Call `pi_run` with `task_type: "review"` and `skill` set
to the skill name when a token was given. Without a skill token, omit `skill`;
the server then uses the review_skill setting if one is set. The review runs in
a read-only session: pi's built-in shell, edit and write tools are removed, but
extensions and MCP tools still run and can write. With a skill token, set
`prompt` to "Review <the target>". Without one, set `prompt` to "Critique
<the target>; verified bugs and risks with file:line". Do not load the skill
yourself. pi reads it. Set `digest: true` unless `--no-digest` was given. Return
the findings unsoftened. If the error is `invalid_request` and its message
starts with `SKILL_NOT_FOUND`, say pi lacks that skill. pi loads skills from its
own folders, and project skills only from a trusted project.

Arguments: $ARGUMENTS
