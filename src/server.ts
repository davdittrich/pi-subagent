import { setTimeout as sleep } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { piRunInput, redactSecrets } from "./routing.js";
import type { ProgressInfo } from "./rpc.js";
import { PiRunner } from "./runner.js";
import pkg from "../package.json" with { type: "json" };

const runner = new PiRunner();

const server = new McpServer({
  name: "pi-subagent",
  version: pkg.version,
});

const tool = server.registerTool(
  "pi_run",
  {
    title: "Run pi Subagent",
    description:
      "Run a subagent on any model configured in pi, mainly local ones. A read-write session (task_type code, the default) runs shell commands and edits files without asking, also outside cwd. deny_exec removes pi's built-in shell tools. A read-only session (search, review or read_only: true) removes pi's built-in shell, edit and write tools only: the user's pi extensions and MCP tools still run and can write. This is not a sandbox. An unknown session_id (for example after a server restart) runs read-only unless the call sets task_type or read_only. Reuse session_id for follow-ups.",
    inputSchema: piRunInput,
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
            message: redactSecrets(message),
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
    }
  },
);

/** A client that reads nothing must not hold the server. */
const FLUSH_MS = 1000;

let exiting = false;
async function shutdownAndExit(): Promise<void> {
  if (exiting) return;
  exiting = true;
  try {
    await runner.shutdown();
    // The calls that the shutdown ended still have to write their results. A pipe takes a large one in parts.
    await new Promise((resolve) => setImmediate(resolve));
    const flushed = new Promise((resolve) => process.stdout.write("", resolve));
    await Promise.race([flushed, sleep(FLUSH_MS)]);
    process.exit(0);
  } catch (err) {
    process.stderr.write(`[pi-subagent] Shutdown error: ${String(err)}\n`);
    process.exit(1);
  }
}

// The model of this agent must never call itself: it does not see the tool.
// The name is matched exactly, because a prefix would hit foreign clients.
server.server.oninitialized = () => {
  if (!process.env.PI_SUBAGENT_DEPTH && server.server.getClientVersion()?.name !== "pi") return;
  tool.disable();
  process.stderr.write("[pi-subagent] pi_run is hidden: the caller is, or runs inside, pi.\n");
};

server.server.onerror = (err) => {
  process.stderr.write(`[pi-subagent] MCP protocol error: ${String(err)}\n`);
};

server.server.onclose = () => void shutdownAndExit();

process.stdin.on("end", () => void shutdownAndExit());
process.stdin.on("close", () => void shutdownAndExit());
process.stdin.on("error", () => void shutdownAndExit());
process.stdout.on("error", () => void shutdownAndExit());
// A client that closes stderr must not end the server.
process.stderr.on("error", () => {});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => void shutdownAndExit());

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[pi-subagent] Fatal startup error: ${String(err)}\n`);
  process.exit(1);
});
