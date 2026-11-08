// examples/agent-mcp/server.js
// MCP server：只支援 stdio（不提供 HTTP／SSE：不把一個持有私鑰的服務開在網路上）。
// stdout 是 MCP 的通道，不能寫任何其他東西；日誌與警告一律寫到 stderr。

"use strict";

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { toToolError } = require("./errors");
const { redactUrls } = require("../../sdk/common/redact");
const { createRuntime, createScrubber, createLogger } = require("./runtime");
const pkg = require("./package.json");

const replacer = (_k, v) => (typeof v === "bigint" ? v.toString() : v);

/** 工具的回傳：成功是 JSON 文字；失敗是 MCP 的工具錯誤，內容為 { code, message }。兩者都經過秘密遮蔽 */
async function runTool(tool, args, scrub, log) {
  try {
    const out = await tool.handler(args || {});
    return { content: [{ type: "text", text: scrub(JSON.stringify(out, replacer, 2)) }] };
  } catch (e) {
    const err = toToolError(e);
    if (err.code === "INTERNAL") log("error", `tool ${tool.name} failed`, { message: err.message });
    return { isError: true, content: [{ type: "text", text: scrub(JSON.stringify(err)) }] };
  }
}

function registerTools(mcp, tools, scrub, log) {
  for (const tool of tools) {
    const hasInput = Object.keys(tool.shape).length > 0;
    const config = {
      title: tool.title,
      description: tool.description,
      annotations: { readOnlyHint: !tool.spends, destructiveHint: false, openWorldHint: true },
    };
    if (hasInput) config.inputSchema = tool.shape;
    mcp.registerTool(tool.name, config, hasInput ? (args) => runTool(tool, args, scrub, log) : () => runTool(tool, {}, scrub, log));
  }
}

/** 以 stdio 啟動。回傳前不會結束；stdin 關閉或收到終止訊號時乾淨地結束 */
async function serve(env) {
  // 有些程式庫（含 ethers 的網路偵測）用 console.log 輸出：改到 stderr，不污染 MCP 的通道
  const toStderr = (...a) => process.stderr.write(`${redactUrls(a.map(String).join(" "))}\n`);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;

  const scrubber = createScrubber();
  const log = createLogger(scrubber);
  const rt = await createRuntime(env, { log, scrubber, lock: true });
  const mcp = new McpServer({ name: "settle402-agent-wallet", version: pkg.version });
  registerTools(mcp, rt.tools, (t) => scrubber.scrub(t), log);
  await mcp.connect(new StdioServerTransport());
  log("info", "agent wallet MCP server ready", { address: rt.wallet.address, chainId: rt.policy.deployment.chainId, tools: rt.tools.map((t) => t.name) });

  let closing = false;
  const shutdown = async (code) => {
    if (closing) return;
    closing = true;
    try {
      await rt.close();
    } finally {
      process.exit(code);
    }
  };
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
}

module.exports = { serve, registerTools, runTool };
