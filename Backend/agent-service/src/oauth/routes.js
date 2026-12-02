// src/oauth/routes.js
// OAuth 2.1 授權伺服器的 HTTP 端點與 metadata。
//
//   GET  /.well-known/oauth-authorization-server              RFC 8414
//   GET  /.well-known/oauth-protected-resource[/mcp]           RFC 9728（resource 完全等於 MCP_RESOURCE_URL，authorization_servers 只放一個）
//   POST /oauth/register                                       RFC 7591（只收公開客戶端與白名單內的 redirect_uri）
//   GET  /oauth/authorize                                      驗證參數後轉址到主控台的授權頁
//   POST /oauth/token                                          authorization_code（PKCE S256）與 refresh_token（輪替）
//   POST /oauth/revoke                                         RFC 7009
//
// 參數解析與回應格式使用 MCP SDK 的 handlers（各自關掉 SDK 內建的限流，改由 rateLimit.js 以 IP 限流）。

"use strict";

const express = require("express");
const { authorizationHandler } = require("@modelcontextprotocol/sdk/server/auth/handlers/authorize.js");
const { tokenHandler } = require("@modelcontextprotocol/sdk/server/auth/handlers/token.js");
const { clientRegistrationHandler } = require("@modelcontextprotocol/sdk/server/auth/handlers/register.js");
const { revocationHandler } = require("@modelcontextprotocol/sdk/server/auth/handlers/revoke.js");
const { metadataHandler } = require("@modelcontextprotocol/sdk/server/auth/handlers/metadata.js");
const { rateLimitMiddleware } = require("../http/rateLimit");

/** RFC 8414 授權伺服器 metadata */
function authorizationServerMetadata(config) {
  const base = config.publicBaseUrl;
  return {
    issuer: config.issuer,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
  };
}

/** RFC 9728 protected resource metadata：resource 原樣等於 MCP_RESOURCE_URL */
function protectedResourceMetadata(config) {
  return {
    resource: config.mcpResourceUrl,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ["header"],
    resource_name: "Settle402 agent service",
  };
}

/**
 * RFC 6749 §4.1.2.1：授權錯誤的轉址必須帶回 state。SDK 的 authorize handler 在「其他參數驗證失敗」（例如 PKCE 不是 S256）時
 * 還沒解析出 state，錯誤轉址就沒有 state；這裡攔截 res.redirect，錯誤轉址缺 state 時由請求的 state 補上。
 */
function echoStateOnError(req, res, next) {
  const original = res.redirect.bind(res);
  res.redirect = (...args) => {
    const urlIndex = args.length - 1;
    try {
      const u = new URL(args[urlIndex]);
      if (u.searchParams.has("error") && !u.searchParams.has("state")) {
        const state = (req.method === "POST" ? req.body : req.query)?.state;
        if (typeof state === "string" && state.length > 0 && state.length <= 1024) u.searchParams.set("state", state);
        args[urlIndex] = u.href;
      }
    } catch {
      // 不是絕對網址就原樣轉址
    }
    return original(...args);
  };
  next();
}

/**
 * @param {{ config: object, provider: object, limiters: Record<string, object> }} deps
 */
function createOAuthRouter({ config, provider, limiters }) {
  const router = express.Router();
  const limit = (name) => rateLimitMiddleware(limiters[name], config, name);

  router.use("/.well-known/oauth-authorization-server", metadataHandler(authorizationServerMetadata(config)));
  const prm = protectedResourceMetadata(config);
  router.use("/.well-known/oauth-protected-resource", metadataHandler(prm));
  if (config.mcpPath !== "/") router.use(`/.well-known/oauth-protected-resource${config.mcpPath}`, metadataHandler(prm));

  router.use("/oauth/register", limit("register"), clientRegistrationHandler({ clientsStore: provider.clientsStore, rateLimit: false }));
  router.use("/oauth/authorize", limit("authorize"), echoStateOnError, authorizationHandler({ provider, rateLimit: false }));
  router.use("/oauth/token", limit("token"), tokenHandler({ provider, rateLimit: false }));
  router.use("/oauth/revoke", limit("revoke"), revocationHandler({ provider, rateLimit: false }));

  return router;
}

module.exports = { createOAuthRouter, authorizationServerMetadata, protectedResourceMetadata };
