// src/server.js
// 代理服務的入口：createApp(deps) 組裝 Express 應用（測試直接呼叫），main() 讀環境變數、連資料庫並監聽。
//
// 身分層：SIWE 登入、OAuth 2.1 授權伺服器。
// 付款層（可選，createApp 的 payments）：/mcp 的付款工具、主控台的待簽請求 API、撤銷時停用會話。
//   沒有 payments 時 /mcp 只有一個佔位工具 wallet_status（只測身分層的單元測試用）。
// 邊界：不持有擁有者的金鑰；不引用 Backend/src；監聽只綁 127.0.0.1，對外經 Cloudflare Tunnel。

"use strict";

const express = require("express");
const { loadConfig } = require("./config");
const { createMemoryRateLimiter } = require("./http/rateLimit");
const { createSiweService } = require("./siwe/service");
const { createOAuthProvider } = require("./oauth/provider");
const { createOAuthRouter } = require("./oauth/routes");
const { createConsoleRouter, bodyParseError } = require("./console/routes");
const { createMcpRouter } = require("./mcp/routes");
const { registerPaymentTools } = require("./mcp/paymentTools");
const { createMemoryAllowlistStore } = require("./allowlist/store");

/**
 * Host 標頭檢查（防 DNS rebinding）：服務只綁 127.0.0.1，但瀏覽器上的惡意網頁可以把自己的網域解析到 127.0.0.1，
 * 再對本機的埠發請求。這種請求的 Host 是惡意網域，在這裡擋掉。
 * 允許：PUBLIC_BASE_URL 的主機（Cloudflare Tunnel 轉進來的請求），以及 loopback 位址（本機健康檢查與測試）。
 * Tunnel 的 ingress 不可改寫 Host 標頭成別的值（見 README）。
 */
function hostGuard(config) {
  const publicHost = new URL(config.publicBaseUrl).host.toLowerCase();
  const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
  return (req, res, next) => {
    const host = String(req.headers.host || "").toLowerCase();
    if (host === publicHost || loopback.has(host.replace(/:[0-9]+$/, ""))) return next();
    res.status(421).json({ error: "misdirected_request", error_description: "Unexpected Host header" });
  };
}

/**
 * @param {{
 *   config: object,
 *   repo: object,
 *   now?: () => Date,
 *   limiters?: Record<string, { check: (key: string) => { allowed: boolean, retryAfterSeconds: number } }>,
 *   registerTools?: (server: any) => void,
 *   payments?: { service: object, hookRepo: (repo: object) => object },  createPayments() 的結果；有的話啟用付款層
 *   siwe?: object,       createSiweService() 的結果；main() 先建立，讓推播與付款層共用同一個登入驗證
 *   push?: { router: import("express").Router },  createPush() 的結果；有的話掛在 /console/push
 *   allowlistStore?: object,  收款對象白名單的儲存（src/allowlist/）；沒有就用記憶體實作。main() 傳 Prisma 實作
 *   allowlistMaxPerOwner?: number,  每個擁有者的白名單上限（預設 200；測試用）
 * }} deps
 */
function createApp(deps) {
  const { config, repo, now = () => new Date(), registerTools } = deps;
  if (!config || !repo) throw new Error("createApp 需要 config 與 repo");

  // 每個端點一個限流器；測試可以整組替換
  const limiters = deps.limiters || Object.fromEntries(Object.entries(config.rateLimits).map(([k, v]) => [k, createMemoryRateLimiter(v)]));

  const payments = deps.payments || null;
  const siwe = deps.siwe || createSiweService({ config, repo, now });
  // 白名單只需要 siwe 與儲存，不依賴付款層，所以只有身分層時也提供
  const allowlistStore = deps.allowlistStore || createMemoryAllowlistStore();
  // 付款層：撤銷授權家族時立刻停用它綁定的會話
  const oauth = createOAuthProvider({ config, repo: payments ? payments.hookRepo(repo) : repo, now, modes: payments ? payments.modes : null });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false); // 真實 IP 只由 CLIENT_IP_HEADER（且連線來自本機）決定

  app.use(hostGuard(config));
  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.use(createOAuthRouter({ config, provider: oauth, limiters }));
  // 推播訂閱（Bearer、CORS 由它自己的 router 處理）；要掛在 /console 之前，否則會被主控台的 404 接走
  if (deps.push) app.use("/console/push", deps.push.router);
  app.use("/console", createConsoleRouter({ config, siwe, oauth, limiters, payments: payments ? payments.service : null, mandates: payments ? payments.mandates : null, allowlist: { store: allowlistStore, maxPerOwner: deps.allowlistMaxPerOwner, now } }));
  const tools = registerTools || (payments ? (server) => registerPaymentTools(server, { service: payments.service, config, log: payments.log, allowlist: allowlistStore }) : undefined);
  app.use(config.mcpPath, createMcpRouter({ config, verifier: oauth, registerTools: tools }));

  app.use((_req, res) => res.status(404).json({ error: "not_found" }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    // 請求本文的解析錯誤是客戶端的錯（400／413），不記成伺服器錯誤
    const bodyError = bodyParseError(err);
    if (bodyError) {
      if (!res.headersSent) res.status(bodyError.status).json({ error: bodyError.error, error_description: bodyError.description });
      return;
    }
    console.error("[server] 未處理的錯誤：", err && err.message);
    if (res.headersSent) return;
    res.status(500).json({ error: "server_error", error_description: "Internal Server Error" });
  });

  return { app, siwe, oauth, limiters, payments, push: deps.push || null, allowlistStore };
}

/** 監聽 127.0.0.1。port 可以傳 0（測試用隨機埠）。回傳 { server, port, close } */
function listen(app, { host = "127.0.0.1", port }) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once("error", reject);
    server.once("listening", () => {
      server.off("error", reject);
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((r) => {
          server.close(() => r());
          server.closeAllConnections();
        }),
      });
    });
  });
}

async function main(env = process.env) {
  const config = loadConfig(env, { requireDatabase: true, requirePayments: true });
  const { ethers } = require("ethers");
  const { createPrisma } = require("./db/pool");
  const { createPrismaRepo } = require("./repo/prisma");
  const { createPrismaPayRepo } = require("./repo/payPrisma");
  const { loadMasterKey, createKeyRing } = require("./crypto/envelope");
  const { createPgLocks } = require("./payments/locks");
  const { createPayments } = require("./payments");
  const { createSafeFetch } = require("./net/safeFetch");
  const { createPush, createPrismaPushStore } = require("./push");
  const { createPrismaAllowlistStore } = require("./allowlist");
  const pc = config.payments;

  // 1. 沒有主金鑰就拒絕啟動
  const masterKey = loadMasterKey(config.masterKeyFile);

  const prisma = createPrisma(config.databaseUrl);
  const repo = createPrismaRepo({ prisma });
  const payRepo = createPrismaPayRepo({ prisma });
  const keyring = createKeyRing({ masterKey, payRepo });

  let locks = null;
  let singleton = null;
  let listener = null;
  let payments;
  let app;
  let oauth;
  let siwe;
  let push;
  try {
    // 2. 單一行程：同一個資料庫只允許一個服務行程（啟動時的恢復程序與鎖都假設這一點）
    locks = createPgLocks({ connectionString: config.databaseUrl, max: pc.lockPoolMax });
    singleton = await locks.acquireSingleton();

    // 3. RPC：先確認鏈 ID，之後用靜態網路（不每次都問 eth_chainId）
    const probe = new ethers.JsonRpcProvider(config.rpcUrl);
    let net;
    try {
      net = await probe.getNetwork();
    } finally {
      probe.destroy();
    }
    if (Number(net.chainId) !== config.chainId) throw new Error(`RPC_URL 是鏈 ${net.chainId}，CHAIN_ID 設定是 ${config.chainId}`);
    const rpc = new ethers.JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true });

    // 4. 對外連線：供應商端點一律經 safeFetch（SSRF 防護）；Gateway 在 loopback，用自己的（有快取的）fetch
    const providerFetch = createSafeFetch({ allowHttp: pc.allowHttpProviders, timeoutMs: pc.callTimeoutMs + 5000 });

    // 推播：沒有 VAPID_KEY_FILE 時 notifier 不做事、路由回 503 push_disabled。訂閱存在同一個資料庫
    siwe = createSiweService({ config, repo });
    push = createPush({ env, config, siwe, store: createPrismaPushStore({ prisma }) });
    console.log(`[agent-service] Web Push ${push.enabled ? "已啟用" : "未啟用（沒有 VAPID_KEY_FILE）"}`);

    payments = createPayments({ config, repo, payRepo, keyring, locks, providerFetch, rpc, notifier: push.notifier, log: (level, msg, extra) => console[level === "error" ? "error" : "log"](`[payments] ${msg}`, extra ? JSON.stringify(extra) : "") });

    // 5. 在接受任何請求之前恢復：上一個行程留下的進行中紀錄與 EXECUTING 的請求
    const recovered = await payments.service.recoverOnStartup();
    if (recovered.sessions || recovered.requests) console.warn(`[agent-service] 啟動恢復：${recovered.sessions} 個會話與 ${recovered.requests} 個請求因結果不明被標記`);

    ({ app, oauth } = createApp({ config, repo, payments, siwe, push, allowlistStore: createPrismaAllowlistStore({ prisma }) }));
    listener = await listen(app, { host: config.host, port: config.port });
  } catch (e) {
    // 啟動失敗：釋放已取得的資源（singleton 鎖與連線），不留下占著資料庫的行程
    if (listener) await listener.close().catch(() => {});
    if (singleton) await singleton.release().catch(() => {});
    if (locks) await locks.close().catch(() => {});
    keyring.forgetAll();
    await prisma.$disconnect().catch(() => {});
    throw e;
  }
  console.log(`[agent-service] 監聽 ${config.host}:${listener.port}，PUBLIC_BASE_URL=${config.publicBaseUrl}`);

  const timers = [
    setInterval(() => oauth.cleanup().catch((e) => console.error("[agent-service] 清理失敗：", e && e.message)), 10 * 60_000),
    // 付款層的定期工作：逾期請求、過期的結果、會話金鑰銷毀、撤銷對帳
    setInterval(() => payments.service.runMaintenance().catch((e) => console.error("[agent-service] 維護工作失敗：", e && e.message)), 60_000),
  ];
  for (const tm of timers) tm.unref();

  let closing = null;
  /** 關閉所有資源（不結束行程）：停止接受請求、等背景執行的呼叫結束、釋放 singleton 鎖與資料庫連線 */
  const close = () => {
    if (!closing) {
      closing = (async () => {
        for (const tm of timers) clearInterval(tm);
        await listener.close();
        // 等背景執行中的呼叫結束（最長一次呼叫的逾時）：強行結束會讓它們變成「結果不明」
        await Promise.race([payments.service.idle(), new Promise((r) => setTimeout(r, pc.callTimeoutMs + 5000))]);
        keyring.forgetAll();
        await singleton.release();
        await locks.close();
        await prisma.$disconnect();
      })();
    }
    return closing;
  };
  const shutdown = async () => {
    await close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return { listener, repo, payRepo, payments, shutdown, close };
}

module.exports = { createApp, listen, main, hostGuard };

if (require.main === module) {
  main().catch((e) => {
    console.error("[agent-service] 啟動失敗：", e && e.message);
    process.exit(1);
  });
}
