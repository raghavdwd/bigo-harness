import readline from "node:readline";

let added = false;

const baseTools = [
  {
    name: "echo",
    description: "Echo back the arguments as JSON",
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
  },
  {
    name: "fail",
    description: "Always fails with isError",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "slow",
    description: "Sleeps 1.5s then echoes",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "add_tool",
    description: "Adds an extra tool and notifies tools/list_changed",
    inputSchema: { type: "object", properties: {} },
  },
];

const extraTool = {
  name: "extra",
  description: "Tool added at runtime",
  inputSchema: { type: "object", properties: {} },
};

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notification
  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "echo-fixture", version: "1.0.0" },
      });
      break;
    case "ping":
      reply(id, {});
      break;
    case "tools/list":
      reply(id, { tools: added ? [...baseTools, extraTool] : baseTools });
      break;
    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (name === "echo") {
        reply(id, { content: [{ type: "text", text: JSON.stringify(args) }] });
      } else if (name === "fail") {
        reply(id, { content: [{ type: "text", text: "boom" }], isError: true });
      } else if (name === "slow") {
        setTimeout(() => reply(id, { content: [{ type: "text", text: "slow-done" }] }), 1500);
      } else if (name === "add_tool") {
        added = true;
        reply(id, { content: [{ type: "text", text: "added" }] });
        send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      } else if (name === "extra") {
        reply(id, { content: [{ type: "text", text: "extra-ok" }] });
      } else {
        fail(id, -32602, `unknown tool ${name}`);
      }
      break;
    }
    case "resources/list":
      reply(id, {
        resources: [{ uri: "echo://hello", name: "Hello", mimeType: "text/plain", description: "fixture resource" }],
      });
      break;
    case "resources/read":
      if (params?.uri === "echo://hello") {
        reply(id, { contents: [{ uri: "echo://hello", mimeType: "text/plain", text: "resource-body" }] });
      } else {
        fail(id, -32602, `unknown resource ${params?.uri}`);
      }
      break;
    case "prompts/list":
      reply(id, {
        prompts: [
          { name: "greet", description: "Greet someone", arguments: [{ name: "who", required: true }] },
        ],
      });
      break;
    case "prompts/get":
      reply(id, {
        messages: [
          {
            role: "user",
            content: { type: "text", text: `Hello ${params?.arguments?.who ?? "?"}` },
          },
        ],
      });
      break;
    default:
      fail(id, -32601, `method not found: ${method}`);
  }
});
