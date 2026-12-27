import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { ProgressInfo } from "./rpc.js";
import { PiRunner } from "./runner.js";
import pkg from "../package.json" with { type: "json" };

const runner = new PiRunner();

const server = new McpServer({
  name: "pi-subagent",
  version: pkg.version,
});

server.registerTool(
  "pi_run",
  {
    title: "Run pi Subagent",
    description:
      "Run a subagent on any model configured in pi, mainly local ones. A read-write session (task_type code, the default) runs shell commands and edits files without asking, also outside cwd. deny_exec removes pi's built-in shell tools. A read-only session (search, review or read_only: true) removes pi's built-in shell, edit and write tools only: the user's pi extensions and MCP tools still run and can write. This is not a sandbox. An unknown session_id (for example after a server restart) runs read-only unless the call sets task_type or read_only. Reuse session_id for follow-ups.",
    inputSchema: {
      prompt: z
        .string()
        .describe(
          "Task for the subagent (non-empty).",
        ),
      session_id: z
        .string()
        .optional()
        .describe(
          "Omit for a new session. Pass the id of an earlier result to continue it.",
        ),
      task_type: z
        .string()
        .optional()
        .describe(
          "search | review | code. search and review run read-only, code runs read-write. Default of a new session: code.",
        ),
      model: z
        .string()
        .optional()
        .describe(
          "provider/id, an exact id or name, or a unique case-insensitive part of one. Omit it to keep the session's model; a new session uses pi's default. An unknown or ambiguous value returns model_not_found with the live models.",
        ),
      thought_level: z
        .string()
        .optional()
        .describe(
          "pi thinking level from this turn on, such as off, low or high. The model must support it. Omit it to keep the current one.",
        ),
      cwd: z
        .string()
        .optional()
        .describe(
          "Absolute path of an existing directory, for a new session. Default: the server's directory.",
        ),
      verbose: z
        .boolean()
        .optional()
        .describe(
          "Also return tool_calls (default: false).",
        ),
      read_only: z
        .boolean()
        .optional()
        .describe(
          "true: read-only session. false: read-write session. Omit it to follow task_type, else the session's mode.",
        ),
      deny_exec: z
        .boolean()
        .optional()
        .describe(
          "true: remove the built-in shell tools for this call. Repeat it in each follow-up.",
        ),
      digest: z
        .boolean()
        .optional()
        .describe(
          "Ask for a short list of findings with file:line.",
        ),
      skill: z
        .string()
        .optional()
        .describe(
          "Name of a pi skill to load. An unknown name returns invalid_request with the available skills. A review call defaults to the review_skill setting.",
        ),
      json_schema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "JSON Schema that the reply must match; the parsed value is in structured_output, else the error is schema_mismatch.",
        ),
      timeout_ms: z
        .number()
        .optional()
        .describe(
          "Time limit of the turn in milliseconds (integer 1..2147483647). Local models can be slow. On timeout, partial_response holds the text so far.",
        ),
    },
  },
  async (args, extra) => {
    const progressToken = extra._meta?.progressToken;
    let progressCounter = 0;
    let lastSentAt = 0;
    let trailingTimer: NodeJS.Timeout | null = null;
    let pendingMessage: string | null = null;
    let settled = false;

    const clearTrailingTimer = () => {
      if (trailingTimer) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
    };

    const sendProgressNow = (message: string) => {
      if (settled || extra.signal.aborted || progressToken === undefined) {
        return;
      }
      progressCounter += 1;
      lastSentAt = Date.now();
      extra
        .sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: progressCounter,
            message,
          },
        })
        // Progress is optional: a message that cannot be sent must not end the call.
        .catch(() => {});
    };

    const onProgress =
      progressToken === undefined
        ? undefined
        : (info: ProgressInfo) => {
            if (settled || extra.signal.aborted) return;
            const now = Date.now();
            if (lastSentAt === 0 || info.isToolTransition || now - lastSentAt >= 2000) {
              clearTrailingTimer();
              pendingMessage = null;
              sendProgressNow(info.message);
              return;
            }
            pendingMessage = info.message;
            if (!trailingTimer) {
              const wait = Math.max(1, 2000 - (now - lastSentAt));
              trailingTimer = setTimeout(() => {
                trailingTimer = null;
                if (pendingMessage !== null) {
                  const msg = pendingMessage;
                  pendingMessage = null;
                  sendProgressNow(msg);
                }
              }, wait);
              trailingTimer.unref();
            }
          };

    const onAbort = () => {
      settled = true;
      clearTrailingTimer();
    };
    extra.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const result = await runner.run(args, {
        signal: extra.signal,
        onProgress,
      });
      const payload = result.ok ? result.data : result.error;
      return {
        isError: !result.ok,
        content: [{ type: "text", text: JSON.stringify(payload) }],
      };
    } finally {
      settled = true;
      clearTrailingTimer();
      extra.signal.removeEventListener("abort", onAbort);
    }
  },
);

let exiting = false;
async function shutdownAndExit(): Promise<void> {
  if (exiting) return;
  exiting = true;
  try {
    await runner.shutdown();
    // The calls that the shutdown ended still have to write their results.
    await new Promise((resolve) => setImmediate(resolve));
    process.exit(0);
  } catch (err) {
    process.stderr.write(`[pi-subagent] Shutdown error: ${String(err)}\n`);
    process.exit(1);
  }
}

const prevOnError = server.server.onerror;
server.server.onerror = (err) => {
  process.stderr.write(`[pi-subagent] MCP protocol error: ${String(err)}\n`);
  if (prevOnError) prevOnError(err);
};

const prevOnClose = server.server.onclose;
server.server.onclose = () => {
  if (prevOnClose) prevOnClose();
  void shutdownAndExit();
};

process.stdin.on("end", () => void shutdownAndExit());
process.stdin.on("close", () => void shutdownAndExit());
process.stdin.on("error", () => void shutdownAndExit());
process.stdout.on("error", () => void shutdownAndExit());
process.on("SIGINT", () => void shutdownAndExit());
process.on("SIGTERM", () => void shutdownAndExit());

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[pi-subagent] Fatal startup error: ${String(err)}\n`);
  process.exit(1);
});
