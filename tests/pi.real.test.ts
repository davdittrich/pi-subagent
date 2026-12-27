// The installed pi against tests/mock-openai.mjs on 127.0.0.1: no key, no network, no cost.
// pi gets a throwaway HOME and configuration. Skipped without pi, unless PI_SUBAGENT_REQUIRE_PI=1 is set.
import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseToolJson, withMcpClient, withTmpDir } from "./mcp-helper.js";
// @ts-expect-error plain .mjs without types
import { startMock } from "./mock-openai.mjs";

const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;
const skip = !hasPi && process.env.PI_SUBAGENT_REQUIRE_PI !== "1" && "pi is not on PATH";

it("returns the reply of the model with a session_id", { skip }, () =>
  withTmpDir("pi-real-", async (dir) => {
    const mock = await startMock();
    try {
      const agentDir = path.join(dir, "agent");
      const cwd = path.join(dir, "wd");
      fs.mkdirSync(agentDir);
      fs.mkdirSync(cwd);
      fs.writeFileSync(
        path.join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            mock: { baseUrl: mock.url, api: "openai-completions", apiKey: "dummy", models: [{ id: "mock-model" }] },
          },
        }),
      );
      fs.writeFileSync(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-model" }),
      );
      const env = { HOME: dir, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SUBAGENT_PI_CMD: "" };

      const res = await withMcpClient(env, (client) =>
        client.callTool({ name: "pi_run", arguments: { prompt: "What is in this folder?", cwd } }),
      );

      assert.ok(!res.isError, JSON.stringify(res.content));
      const result = parseToolJson(res);
      assert.equal(result.response, "mock-text-reply");
      assert.equal(result.model, "mock/mock-model");
      assert.equal(result.thought_level, "off");
      assert.equal(result.auth_method, "configured");
      assert.equal(result.stop_reason, "stop");
      assert.equal(result.tool_calls_count, 0);
      assert.equal((result.usage as { totalTokens: number }).totalTokens, 16);

      const sessionId = result.session_id as string;
      const files = fs.readdirSync(path.join(agentDir, "sessions"), { recursive: true }) as string[];
      assert.ok(sessionId && files.some((f) => f.includes(sessionId)), `${sessionId} is not in ${files}`);

      assert.equal(mock.requests.length, 1);
      assert.match(mock.requests[0].lastText, /What is in this folder\?/);
      assert.ok(mock.requests[0].tools.includes("bash"));
    } finally {
      await mock.close();
    }
  }),
);
