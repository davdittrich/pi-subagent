---
description: List the pi model IDs that pi_run accepts
allowed-tools: mcp__plugin_pi-subagent_pi-subagent__pi_run
---

Call `pi_run` with `prompt: "list models"` and `model: "__list_models__"`.
The call returns a `model_not_found` error. Print only the IDs after
"Live models:" in its message.
Say that these IDs are valid for `model`. `model` also accepts `provider/id`,
an exact id or name, or a unique case-insensitive part of one.
If the error is `auth_required` or `pi_missing`, print its message and its hint.
