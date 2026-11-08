// examples/agent-mcp/errors.js
// 工具的錯誤：{ code, message }。code 沿用 sdk/agent 的 AgentError，另加 MCP server 自己的幾個。

"use strict";

const { AgentError } = require("../../sdk/agent");
const { shortMessage, redactUrls } = require("../../sdk/common/redact");

const SERVER_CODES = ["POLICY_DAILY_LIMIT", "POLICY_RATE_LIMIT", "POLICY_PROVIDER_NOT_ALLOWED", "BAD_INPUT", "INTERNAL"];

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** 任何例外轉成 { code, message }。不認得的例外一律是 INTERNAL，訊息中的網址已遮掉（RPC 網址常含 API key） */
function toToolError(e) {
  if (e instanceof ToolError || e instanceof AgentError) return { code: e.code, message: redactUrls(e.message) };
  return { code: "INTERNAL", message: shortMessage(e || new Error("unknown error")) };
}

module.exports = { ToolError, toToolError, SERVER_CODES };
