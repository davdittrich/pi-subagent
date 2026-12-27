import {
  buildPrompt,
  parsePiCmd,
  piArgs,
  readSetting,
  resolveSkill,
  sessionMode,
  turnReport,
  validateRequest,
  type PiRunError,
  type PiRunSuccess,
} from "./routing.js";
import { start, type PiProcess, type ProgressInfo } from "./rpc.js";

export type PiRunResult = { ok: true; data: PiRunSuccess } | { ok: false; error: PiRunError };

export class PiRunner {
  private readonly live = new Set<PiProcess>();
  private shuttingDown = false;

  async run(
    rawInput: unknown,
    opts: { signal: AbortSignal; onProgress?: (info: ProgressInfo) => void },
  ): Promise<PiRunResult> {
    const startTime = Date.now();
    if (this.shuttingDown) throw new Error("T4: a call during shutdown is not built yet");
    if (process.env.PI_SUBAGENT_DEPTH) throw new Error("T4: the loop guard is not built yet");
    const validated = validateRequest(rawInput);
    if (!validated.ok) return validated;
    const req = validated.value;
    if (req.sessionId !== undefined) throw new Error("T4: follow-ups are not built yet");
    if (req.timeoutMs !== undefined) throw new Error("T4: timeout_ms is not built yet");
    if (req.json) throw new Error("T4: json_schema is not built yet");
    const cmd = parsePiCmd(readSetting("PI_CMD"));
    if (!cmd.ok) throw new Error(`T4: a malformed pi_cmd is not mapped yet (${cmd.message})`);

    const mode = sessionMode({
      readOnly: req.readOnly,
      taskTypeExplicit: req.taskTypeExplicit,
      storedMode: null,
      coldLoad: false,
    });
    const skill = resolveSkill(req.skill, readSetting("REVIEW_SKILL"), req.taskTypeExplicit);
    const prompt = buildPrompt({
      prompt: req.prompt,
      taskType: req.effectiveTaskTypeDefault,
      firstTurn: true,
      skill,
      digest: req.digest,
    });
    const pi = start(cmd.cmd, piArgs({ mode, denyExec: req.denyExec }), req.cwdNormalized);
    this.live.add(pi);
    try {
      const state = await pi.setup({ model: req.model, thinking: req.thoughtLevel, skill });
      if ("kind" in state) throw new Error(`T4: a failed setup is not mapped yet (${state.text})`);
      const turn = await pi.turn(prompt, opts);
      if (turn.failure || turn.end !== "settled" || turn.stopReason !== "stop") {
        throw new Error(`T4: a turn that ends with ${turn.end} and ${turn.stopReason} is not mapped yet`);
      }
      return {
        ok: true,
        data: {
          session_id: turn.sessionId,
          model: state.model,
          thought_level: state.thinkingLevel,
          auth_method: "configured",
          response: turn.text,
          tool_calls_count: turn.toolCount,
          ...turnReport(turn, req.verbose),
          usage: turn.usage,
          duration_ms: Date.now() - startTime,
          stop_reason: turn.stopReason,
        },
      };
    } finally {
      // T4: keep the process in the idle pool.
      await pi.stop();
      this.live.delete(pi);
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all([...this.live].map((pi) => pi.stop()));
  }
}
