// src/push/index.js
// Web Push 的對外入口：設定、元件組裝、匯出。
//
// 環境變數（全部選填；沒有 VAPID_KEY_FILE 就是「推播未啟用」：notifier 不做事，路由回 503 push_disabled）：
//   VAPID_KEY_FILE                      P-256 私鑰檔（PEM 或 JWK），用 scripts/gen-vapid.js 產生
//   VAPID_SUBJECT                       mailto:<email> 或 https:// 網址（設了 VAPID_KEY_FILE 就必填）
//   PUSH_TTL_SECONDS                    推播服務保存訊息的秒數，預設 900（待簽請求的有效期 15 分鐘）
//   PUSH_MAX_SUBSCRIPTIONS_PER_OWNER    每個擁有者的訂閱數上限，預設 10
//   PUSH_EXTRA_HOSTS                    逗號分隔，追加的推播服務主機樣式（例如 `*.example-push.net`）；預設白名單見 endpoint.js

"use strict";

const { createVapid, loadVapidKeyFile } = require("./vapid");
const { createPushSender } = require("./sender");
const { createNotifier, createNoopNotifier } = require("./notifier");
const { createPushRoutes, DEFAULT_MAX_SUBSCRIPTIONS_PER_OWNER } = require("./routes");
const { createMemoryPushStore } = require("./store");
const { createPrismaPushStore } = require("./prismaStore");
const { DEFAULT_ALLOWED_HOSTS, validatePushEndpoint, EndpointError } = require("./endpoint");

function intEnv(env, name, def, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} 必須是整數：${raw}`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`${name} 必須介於 ${min} 與 ${max}：${raw}`);
  return n;
}

/** @param {Record<string, string|undefined>} env */
function loadPushConfig(env = process.env) {
  const keyFile = env.VAPID_KEY_FILE || "";
  const extraAllowedHosts = (env.PUSH_EXTRA_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const h of extraAllowedHosts) {
    if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) throw new Error(`PUSH_EXTRA_HOSTS 含不合法的主機樣式：${h}`);
  }
  if (keyFile && !env.VAPID_SUBJECT) throw new Error("設了 VAPID_KEY_FILE 就必須設定 VAPID_SUBJECT（mailto: 或 https:// 網址）");
  return Object.freeze({
    enabled: !!keyFile,
    vapidKeyFile: keyFile,
    vapidSubject: env.VAPID_SUBJECT || "",
    ttlSeconds: intEnv(env, "PUSH_TTL_SECONDS", 900, 1, 86_400),
    maxSubscriptionsPerOwner: intEnv(env, "PUSH_MAX_SUBSCRIPTIONS_PER_OWNER", DEFAULT_MAX_SUBSCRIPTIONS_PER_OWNER, 1, 100),
    extraAllowedHosts: Object.freeze(extraAllowedHosts),
  });
}

/**
 * 一次組好 notifier 與 router。
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   config: object,            // 代理服務的 config（需要 consoleOrigin）
 *   siwe: object,              // createApp 回傳的 siwe（需要 authenticate）
 *   repo?: object,             // 傳 Prisma repo 時改用資料庫儲存（見 `store`）
 *   store?: object,            // 直接指定 PushStore；沒有就用記憶體實作（重啟即失）
 *   logger?: object, now?: () => Date, limiter?: object,
 *   sender?: object,           // 測試用：替換 sender
 *   testOnly?: object,         // 測試用：見 sender.js
 * }} opts
 * @returns {{ enabled: boolean, notifier: { notifyPending: Function }, router: import("express").Router, store: object, vapidPublicKey: string | null }}
 */
function createPush({ env = process.env, config, siwe, store, logger = console, now, limiter, sender, testOnly } = {}) {
  const pc = loadPushConfig(env);
  const pushStore = store || createMemoryPushStore();
  let vapid = null;
  if (pc.enabled) vapid = createVapid({ privateKey: loadVapidKeyFile(pc.vapidKeyFile), subject: pc.vapidSubject, now });
  const notifier = vapid
    ? createNotifier({ store: pushStore, sender: sender || createPushSender({ vapid, ttlSeconds: pc.ttlSeconds, extraAllowedHosts: [...pc.extraAllowedHosts], testOnly }), logger, now })
    : createNoopNotifier();
  const router = createPushRoutes({
    config,
    siwe,
    store: pushStore,
    vapidPublicKey: vapid ? vapid.publicKey : null,
    maxPerOwner: pc.maxSubscriptionsPerOwner,
    extraAllowedHosts: [...pc.extraAllowedHosts],
    limiter,
    now,
    testOnly,
  });
  return { enabled: pc.enabled, notifier, router, store: pushStore, vapidPublicKey: vapid ? vapid.publicKey : null };
}

module.exports = {
  loadPushConfig,
  createPush,
  createNotifier,
  createNoopNotifier,
  createPushRoutes,
  createPushSender,
  createMemoryPushStore,
  createPrismaPushStore,
  createVapid,
  DEFAULT_ALLOWED_HOSTS,
  validatePushEndpoint,
  EndpointError,
};
