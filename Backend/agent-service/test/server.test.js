// test/server.test.js
// 應用層的基本行為：只綁 127.0.0.1、Host 檢查（防 DNS rebinding）、404 與 500 不洩漏內部資訊、
// 端點在 10 秒內回應（Claude 的要求）。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { startApp, getJson, registerClient, siweLogin, obtainTokens, postJson, authHeader } = require("./helpers");

/** 用指定的 Host 標頭發請求（fetch 不允許改 Host） */
function requestWithHost(port, host, path = "/healthz") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("listen() 的位址是 127.0.0.1", async () => {
  const { listen } = require("../src/server");
  const express = require("express");
  const l = await listen(express(), { port: 0 });
  try {
    assert.equal(l.server.address().address, "127.0.0.1");
    assert.ok(l.port > 0);
  } finally {
    await l.close();
  }
});

test("Host 檢查：PUBLIC_BASE_URL 的主機與 loopback 放行，其他一律 421（DNS rebinding）", async () => {
  const app = await startApp();
  try {
    assert.equal((await requestWithHost(app.port, "agent.example.com")).status, 200, "Tunnel 轉進來的 Host");
    assert.equal((await requestWithHost(app.port, `127.0.0.1:${app.port}`)).status, 200);
    assert.equal((await requestWithHost(app.port, `localhost:${app.port}`)).status, 200);
    for (const evil of ["evil.example.com", `evil.example.com:${app.port}`, "agent.example.com.evil.com", "console.example.com"]) {
      const r = await requestWithHost(app.port, evil);
      assert.equal(r.status, 421, `${evil} 應被拒絕`);
    }
    // 同樣套用在 OAuth 與 MCP 端點
    assert.equal((await requestWithHost(app.port, "evil.example.com", "/.well-known/oauth-authorization-server")).status, 421);
    assert.equal((await requestWithHost(app.port, "evil.example.com", "/mcp")).status, 421);
  } finally {
    await app.close();
  }
});

test("未知路徑回 404 JSON；未處理的錯誤回 500 且不洩漏內部訊息", async () => {
  const boom = new Error("secret internal detail: /var/db/password");
  const app = await startApp({
    registerTools: () => {
      throw boom;
    },
  });
  const origError = console.error;
  console.error = () => {};
  try {
    const nf = await getJson(`${app.base}/nope`);
    assert.equal(nf.status, 404);
    const t = await obtainTokens(app);
    const r = await postJson(`${app.base}/mcp`, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, { accept: "application/json, text/event-stream", ...authHeader(t.access) });
    assert.equal(r.status, 500);
    assert.ok(!JSON.stringify(r.body).includes("secret"), "錯誤回應不得包含內部訊息");
  } finally {
    console.error = origError;
    await app.close();
  }
});

test("端點在 10 秒內回應（Claude 對 discovery、registration、token 的要求）", async () => {
  const app = await startApp();
  try {
    const t0 = Date.now();
    await getJson(`${app.base}/.well-known/oauth-protected-resource/mcp`);
    await getJson(`${app.base}/.well-known/oauth-authorization-server`);
    await registerClient(app);
    await obtainTokens(app, { login: await siweLogin(app) });
    assert.ok(Date.now() - t0 < 10_000);
  } finally {
    await app.close();
  }
});

test("推播路由：createApp 有 push 時掛在 /console/push 並共用主控台登入；沒有時是 404", async () => {
  const withPush = await startApp({ pushEnv: {} });
  try {
    assert.equal((await getJson(`${withPush.base}/console/push/vapid-public-key`)).status, 401, "沒有 Bearer");
    const { token } = await siweLogin(withPush);
    const r = await getJson(`${withPush.base}/console/push/vapid-public-key`, { headers: authHeader(token) });
    assert.equal(r.status, 503, "主控台的權杖可用；沒有 VAPID_KEY_FILE 時回 push_disabled");
    assert.equal(r.body.error, "push_disabled");
    assert.equal(withPush.push !== null, true);
  } finally {
    await withPush.close();
  }
  const without = await startApp();
  try {
    assert.equal((await getJson(`${without.base}/console/push/vapid-public-key`)).status, 404);
  } finally {
    await without.close();
  }
});
