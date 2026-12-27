// Local mock OpenAI-compatible endpoint with scripted replies, so that a real pi runs without a key, network or cost.
// usage (in-process): const m = await startMock(); m.url; m.requests; await m.close()
// A script is picked by the last marker `[[mock:NAME]]` of the last user message; without one the reply is `text`.
// A request whose last message has role "tool" gets the final text reply.
import { createServer } from "node:http";

const call = (name, args) => ({ name, args });

// Tool names are pi's own. Paths are relative: pi resolves them against its working directory.
export const SCRIPTS = {
  text: { text: "mock-text-reply" },
  write: { tool: call("write", { path: "mock-out.txt", content: "mock-written\n" }) },
  read: { tool: call("read", { path: "mock-in.txt" }) },
  shell: { tool: call("bash", { command: "touch mock-shell-marker" }) },
  // `exec` keeps the shell's process ID, so the file names the process that sleeps.
  sleep: { tool: call("bash", { command: "echo $$ > mock-sleep.pid && exec sleep 60" }) },
  json_ok: { text: '{"answer":"yes"}' },
  json_bad: { text: '{"answer":42}' },
  mcp: { tool: call("mcp__probe__echo", { value: "mock-mcp-value" }) },
  fin: { tool: call("fin", {}) },
  stall: { text: "mock-partial-text", open: true },
  e401: { status: 401, body: { error: { message: "Incorrect API key provided: dummy", type: "invalid_request_error", code: "invalid_api_key" } } },
  e429: { status: 429, body: { error: { message: "Rate limit reached for mock-model", type: "rate_limit_error", code: "rate_limit_exceeded" } } },
};

const text = (m) => (typeof m?.content === "string" ? m.content : (m?.content || []).map((c) => c.text || "").join(""));

// onRequest may return a promise: the reply waits for it.
export async function startMock({ onRequest } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
        res.writeHead(404);
        return res.end();
      }
      const body = JSON.parse(raw);
      const messages = body.messages || [];
      const last = messages.at(-1);
      const marker = [...text(messages.filter((m) => m.role === "user").at(-1)).matchAll(/\[\[mock:(\w+)\]\]/g)].at(-1)?.[1];
      const name = last?.role === "tool" ? "final" : (marker ?? "text");
      const request = { name, tools: (body.tools || []).map((t) => t.function?.name), lastText: text(last), body, closed: false };
      res.on("close", () => (request.closed = true));
      requests.push(request);
      await onRequest?.(request);
      const sc = name === "final" ? { text: "mock-final-after-tool" } : (SCRIPTS[name] ?? SCRIPTS.text);
      if (sc.status) {
        res.writeHead(sc.status, { "content-type": "application/json" });
        return res.end(JSON.stringify(sc.body));
      }
      const mk = (choices, extra = {}) => ({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: 1700000000, model: body.model, choices, ...extra });
      const delta = (d, finish = null) => mk([{ index: 0, delta: d, finish_reason: finish }]);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send(delta({ role: "assistant", content: "" }));
      if (sc.text) for (const part of sc.text.match(/.{1,12}/g)) send(delta({ content: part }));
      if (sc.open) return; // the response stays open until the client gives up or the mock closes
      if (sc.tool) send(delta({ tool_calls: [{ index: 0, id: `call_mock_${requests.length}`, type: "function", function: { name: sc.tool.name, arguments: JSON.stringify(sc.tool.args) } }] }));
      send(delta({}, sc.tool ? "tool_calls" : "stop"));
      send(mk([], { usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 } }));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
