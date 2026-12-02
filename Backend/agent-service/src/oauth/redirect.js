// src/oauth/redirect.js
// DCR 的 redirect_uri 白名單（規劃 §6.2）：
//   - claude.ai、Claude Desktop、mobile 一律是 https://claude.ai/api/mcp/auth_callback（完全相符）；
//   - Claude Code 用 loopback：http://localhost:<任意埠>/... 或 http://127.0.0.1:<任意埠>/...（RFC 8252 §7.3）。
// 其他一律拒絕（包含 https 的任意網址、自訂 scheme、[::1]、帶帳號密碼或 fragment 的網址）。
// 注意：loopback 的「任意埠」在授權時由 SDK 的 redirectUriMatches 套用（只放寬埠，主機、路徑、查詢仍須完全相符）。

"use strict";

const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * @param {string} uri
 * @returns {{ ok: true, host: string } | { ok: false, reason: string }}
 */
function checkRedirectUri(uri) {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > 2048) return { ok: false, reason: "redirect_uri 缺少或過長" };
  if (uri === CLAUDE_CALLBACK) return { ok: true, host: "claude.ai" };
  let u;
  try {
    u = new URL(uri);
  } catch {
    return { ok: false, reason: "redirect_uri 不是合法網址" };
  }
  if (u.protocol !== "http:" || !LOOPBACK_HOSTS.has(u.hostname)) {
    return { ok: false, reason: "redirect_uri 只接受 https://claude.ai/api/mcp/auth_callback 或 http 的 localhost／127.0.0.1" };
  }
  if (u.username || u.password) return { ok: false, reason: "redirect_uri 不可含帳號密碼" };
  if (u.hash) return { ok: false, reason: "redirect_uri 不可含 fragment" };
  return { ok: true, host: u.hostname };
}

module.exports = { checkRedirectUri, CLAUDE_CALLBACK };
