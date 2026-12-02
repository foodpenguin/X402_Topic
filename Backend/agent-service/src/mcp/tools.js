// src/mcp/tools.js
// MCP 工具。本輪只有一個不花錢的佔位工具 wallet_status；付款相關工具（paid_call、pay_x402、approval_status…）是下一輪。
//
// 每個工具取得的請求上下文來自通過驗證的權杖：{ ownerAddress, clientId, tokenId, familyId }。
// 工具絕不從參數接受擁有者或客戶端：身分一律只來自權杖（AGENT_APPROVAL_PLAN §2.4）。

"use strict";

const { ethers } = require("ethers");

/** 從 SDK 的 authInfo 取出請求上下文。沒有（不該發生，因為 /mcp 前面有驗證）就拋錯，不給預設身分 */
function contextFromAuthInfo(authInfo) {
  const extra = authInfo && authInfo.extra;
  if (!authInfo || !extra || !extra.ownerAddress || !authInfo.clientId || !extra.tokenId) {
    throw new Error("缺少已驗證的請求上下文");
  }
  return Object.freeze({
    ownerAddress: ethers.getAddress(extra.ownerAddress),
    clientId: authInfo.clientId,
    tokenId: extra.tokenId,
    familyId: extra.familyId,
  });
}

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/**
 * 註冊預設工具。
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 */
function registerDefaultTools(server) {
  server.registerTool(
    "wallet_status",
    {
      title: "Wallet status",
      description: "Show which owner wallet and OAuth client this connection is bound to. Does not spend money. (Placeholder: balances are not available yet.)",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (extra) => {
      const ctx = contextFromAuthInfo(extra.authInfo);
      return textResult({ ownerAddress: ctx.ownerAddress, clientId: ctx.clientId, placeholder: true });
    },
  );
}

module.exports = { registerDefaultTools, contextFromAuthInfo, textResult };
