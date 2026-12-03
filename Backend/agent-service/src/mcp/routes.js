// src/mcp/routes.js
// /mcp：Streamable HTTP 的 MCP 端點（MCP SDK 1.32.2 的 server transport）。
//
//   - 沒有或無效的權杖一律回 401，並帶 WWW-Authenticate: Bearer resource_metadata="..."（Claude 只在 401 時才做 OAuth 探索）。
//   - 無狀態模式：每個 POST 建立一個 McpServer 與 transport，處理完就關閉；不保存 MCP session，
//     所以重啟、換行程都不影響已授權的客戶端，之後的「等待最多 90 秒並以 SSE keepalive 保持連線」也是在單一 POST 的回應串流內完成。
//   - GET（獨立的 SSE 串流）與 DELETE（結束 session）在無狀態模式下沒有意義，回 405（規格允許）。
//   - 身分只來自權杖：驗證後 req.auth.extra 帶 { ownerAddress, tokenId, familyId }，工具從 extra.authInfo 取得。

"use strict";

const express = require("express");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { requireBearerAuth } = require("@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js");
const { registerDefaultTools } = require("./tools");
const pkg = require("../../package.json");

/** protected resource metadata 的網址：/.well-known/oauth-protected-resource 加上資源的路徑 */
function resourceMetadataUrl(config) {
  return `${config.publicBaseUrl}/.well-known/oauth-protected-resource${config.mcpPath}`;
}

/**
 * 驗證中介層。沒有 Authorization 標頭時，依 RFC 6750 §3.1 不帶 error 碼，只指出 resource_metadata；
 * 其餘（格式錯、無效、過期、撤銷、resource 不符）交給 SDK 的 requireBearerAuth，一律 401 並帶 resource_metadata。
 */
function createMcpAuth({ config, verifier }) {
  const metadataUrl = resourceMetadataUrl(config);
  const sdkAuth = requireBearerAuth({ verifier, resourceMetadataUrl: metadataUrl, expectedResource: new URL(config.mcpResourceUrl) });
  return (req, res, next) => {
    if (!req.headers.authorization) {
      res.set("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl}"`);
      return res.status(401).json({ error: "invalid_token", error_description: "Missing Authorization header" });
    }
    return sdkAuth(req, res, next);
  };
}

const rpcError = (res, status, code, message) => res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });

/**
 * @param {{ config: object, verifier: { verifyAccessToken: Function }, registerTools?: (server: McpServer) => void }} deps
 */
function createMcpRouter({ config, verifier, registerTools = registerDefaultTools }) {
  const router = express.Router();
  const auth = createMcpAuth({ config, verifier });

  router.use(auth);

  router.post("/", express.json({ limit: "1mb" }), async (req, res) => {
    const server = new McpServer({ name: "settle402-agent-service", version: pkg.version });
    registerTools(server);
    // keepAliveMs：POST 的 SSE 串流每隔這段時間送一行註解（`: keepalive`），讓長時間的等待（paid_call 等待擁有者簽名）不會被
    // Cloudflare 的 125 秒 Proxy Read Timeout 切斷（沒有任何輸出才算逾時）。SDK 1.32.2 的 transport 內建，不需要客戶端提供 progressToken
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, keepAliveMs: config.payments.keepAliveSeconds * 1000 });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error("[mcp] 處理請求失敗：", e && e.message);
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal server error");
    }
  });

  const notAllowed = (_req, res) => {
    res.set("Allow", "POST");
    rpcError(res, 405, -32000, "Method not allowed.");
  };
  router.get("/", notAllowed);
  router.delete("/", notAllowed);

  // JSON 解析失敗等：回 JSON-RPC 格式的錯誤，不洩漏內部訊息
  router.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err && (err.status || err.statusCode);
    if (status === 400 || status === 413) return rpcError(res, status, -32700, status === 413 ? "Payload too large" : "Parse error");
    return next(err);
  });

  return router;
}

module.exports = { createMcpRouter, createMcpAuth, resourceMetadataUrl };
