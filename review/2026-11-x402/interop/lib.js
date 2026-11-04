// review/2026-11-x402/interop/lib.js
// 互通測試的共用工具。只在本機執行；不送任何鏈上交易；金鑰一律是執行時臨時產生的隨機錢包（或 anvil 公開的預設測試金鑰）。
"use strict";

const path = require("path");
const http = require("http");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const BACKEND = path.join(ROOT, "Backend");

// Base Sepolia（eip155:84532）的 Circle USDC，也是官方 SDK 的預設資產；只用來填欄位，本測試不會碰鏈上的它
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

const results = [];

function record(id, title, outcome, detail) {
  const r = { id, title, outcome, detail };
  results.push(r);
  const tag = outcome === "PASS" ? "[符合預期]" : outcome === "FAIL" ? "[不符預期]" : "[觀察]";
  console.log(`${tag} ${id} ${title}`);
  if (detail !== undefined) console.log("    " + (typeof detail === "string" ? detail : JSON.stringify(detail, null, 2).replace(/\n/g, "\n    ")));
  return r;
}

function b64json(v) {
  if (!v) return null;
  try {
    return JSON.parse(Buffer.from(v, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function listen(app, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const s = (typeof app.listen === "function" ? app : http.createServer(app)).listen(0, host, function () {
      resolve(this && this.address ? this : s);
    });
    s.once("error", reject);
  }).then((s) => ({ server: s, url: `http://${host}:${s.address().port}` }));
}

function close(server) {
  return new Promise((r) => {
    if (!server) return r();
    server.closeAllConnections?.();
    server.close(() => r());
  });
}

/** 包一層 fetch：記錄每個請求的 URL、方法與是否帶了付款標頭 */
function recordingFetch(log, inner = fetch) {
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url || String(input);
    let headers = {};
    if (init.headers) headers = init.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : { ...init.headers };
    else if (input && input.headers instanceof Headers) headers = Object.fromEntries(input.headers.entries());
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    log.push({ url, method: (init.method || input.method || "GET").toUpperCase(), paymentSignature: !!lower["payment-signature"], xPayment: !!lower["x-payment"] });
    return inner(input, init);
  };
}

function summary() {
  const fail = results.filter((r) => r.outcome === "FAIL");
  console.log(`\n=== 小結：${results.length} 項，不符預期 ${fail.length} 項 ===`);
  for (const r of fail) console.log(`  FAIL ${r.id} ${r.title}`);
  return fail.length;
}

module.exports = { ROOT, BACKEND, BASE_SEPOLIA_USDC, record, results, b64json, listen, close, recordingFetch, summary };
