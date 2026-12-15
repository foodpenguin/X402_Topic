// src/api/services/providerPaymentInfo.js
// 供應商是否接受委託憑證（自主付款的前提；規格 v3 §5.1）：給供應商目錄顯示用，不參與任何資金判斷。
//
// 這件事的唯一依據是供應商 402 回應裡的 extra.delegatedSigners，而 402 依路徑而定，Gateway 只知道登記的 endpointUrl。
// 所以這裡結合兩種資料：
//   1. 公開的付款設定：sdk/provider 的 paymentInfo 掛在 PAYMENT_INFO_PATH（/.well-known/settle402）。端點帶路徑時先讀
//      {endpointUrl}/.well-known/settle402（付費呼叫走的就是這個路徑，最接近實際的 402），讀不到再讀網域根目錄（.well-known 的慣例）。
//   2. 實際紀錄：曾經以委託憑證收過款（委託憑證已結算、實際金額 > 0）。
// 兩者都由 providerProbe worker 定期計算，存成同一筆 Redis 快取（TTL 為三個間隔，worker 停了就自然過期成「未確認」）；
// 供應商目錄只讀快取，不在每個公開請求裡掃憑證表。
// 判定：付款設定有宣告 → supported；明確沒有宣告 → unsupported（以目前的設定為準，即使以前收過）；
// 讀不到付款設定時，有實際紀錄 → supported，否則 unknown。
//
// 讀取端點時 Gateway 是在連線到供應商自填的網址：只允許 https（測試另開 allowPrivate），不跟隨轉址，
// 解析出的位址是本機、內網、保留位址時拒絕連線（含直接寫 IP 的網址），回應限 8 KB、逾時即放棄。

"use strict";

const http = require("http");
const https = require("https");
const dns = require("dns");
const net = require("net");
const { config } = require("../../core/config");
const clock = require("../../core/clock");
const redis = require("../../redis");
const { PAYMENT_INFO_PATH } = require("../../../sdk/provider");

const MAX_BODY_BYTES = 8 * 1024;

/** 不得連線的位址：本機、內網、鏈路本地、CGNAT、文件與測試用、多播、保留 */
const BLOCKED = (() => {
  const b = new net.BlockList();
  for (const [a, p] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ])
    b.addSubnet(a, p, "ipv4");
  for (const [a, p] of [
    ["::", 128],
    ["::1", 128],
    ["64:ff9b::", 96],
    ["100::", 64],
    ["2001:db8::", 32],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
  ])
    b.addSubnet(a, p, "ipv6");
  return b;
})();

/** 公開網路上的位址才可以連（IPv4-mapped IPv6 依其中的 IPv4 判斷） */
function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
    if (mapped) return isPublicAddress(mapped[1]);
    return !BLOCKED.check(address, "ipv6");
  }
  return !BLOCKED.check(address, "ipv4");
}

/**
 * 要讀的網址（依序）：端點帶路徑時先 {endpointUrl}/.well-known/settle402，再網域根目錄的 /.well-known/settle402。
 * 以字串接在 origin 後面（路徑以 // 開頭時也不會被當成另一個主機）。
 * 網址不合法、帶帳密、或協定不允許時為空陣列。
 */
function probeUrls(endpointUrl, { allowPrivate = false } = {}) {
  let u;
  try {
    u = new URL(String(endpointUrl));
  } catch {
    return [];
  }
  if (u.protocol !== "https:" && !(allowPrivate && u.protocol === "http:")) return [];
  if (u.username || u.password) return [];
  const base = u.pathname.replace(/\/+$/, "");
  const root = new URL(`${u.origin}${PAYMENT_INFO_PATH}`);
  return base === "" ? [root] : [new URL(`${u.origin}${base}${PAYMENT_INFO_PATH}`), root];
}

/** 這些失敗與路徑無關（同一台主機），換路徑重讀也一樣：不再試下一個網址 */
const HOST_LEVEL = new Set(["blocked_address", "timeout", "network"]);

/** 只解析到公開位址（allowPrivate 時不限制）；全部被擋時回錯誤 */
function guardedLookup(allowPrivate) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, list) => {
      if (err) return callback(err);
      const ok = list.filter((a) => allowPrivate || isPublicAddress(a.address));
      if (ok.length === 0) return callback(Object.assign(new Error("blocked_address"), { code: "EBLOCKED" }));
      if (options && options.all) return callback(null, ok);
      return callback(null, ok[0].address, ok[0].family);
    });
  };
}

class ProbeError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * 讀一個供應商的公開付款設定（依 probeUrls 的順序，第一個成功的為準）。成功回 { declared }；
 * 全部失敗拋 ProbeError：優先回報不是 404 的原因（例如 provider_mismatch），都是 404 時為 http_404。
 * @param {{address: string, endpointUrl: string}} provider
 * @param {{timeoutMs?: number, allowPrivate?: boolean}} [o]
 */
async function fetchPaymentInfo(provider, o = {}) {
  const allowPrivate = o.allowPrivate ?? config.workers.providerProbe.allowPrivate;
  const timeoutMs = o.timeoutMs ?? config.workers.providerProbe.timeoutMs;
  const urls = probeUrls(provider.endpointUrl, { allowPrivate });
  if (urls.length === 0) throw new ProbeError("invalid_endpoint");
  let failure = null;
  for (const url of urls) {
    try {
      return await fetchOne(url, provider, { allowPrivate, timeoutMs });
    } catch (e) {
      if (!(e instanceof ProbeError)) throw e;
      if (failure === null || (failure.reason === "http_404" && e.reason !== "http_404")) failure = e;
      if (HOST_LEVEL.has(e.reason)) break;
    }
  }
  throw failure;
}

/** 讀一個網址 */
function fetchOne(url, provider, { allowPrivate, timeoutMs }) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // 直接寫 IP 的網址不會經過 lookup：先自己檢查
  if (net.isIP(host) && !allowPrivate && !isPublicAddress(host)) return Promise.reject(new ProbeError("blocked_address"));

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      { method: "GET", headers: { accept: "application/json", "user-agent": "Settle402-Gateway/provider-probe" }, lookup: guardedLookup(allowPrivate) },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return done(reject, new ProbeError(`http_${res.statusCode}`));
        }
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > MAX_BODY_BYTES) {
            req.destroy();
            return done(reject, new ProbeError("too_large"));
          }
          chunks.push(c);
        });
        res.on("end", () => {
          let body;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            return done(reject, new ProbeError("invalid_json"));
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) return done(reject, new ProbeError("invalid_json"));
          // 回應必須是這個供應商自己的設定（避免把別人的端點登記成自己的來借用標示）
          if (typeof body.provider !== "string" || body.provider.toLowerCase() !== provider.address.toLowerCase()) {
            return done(reject, new ProbeError("provider_mismatch"));
          }
          done(resolve, { declared: body.delegatedSigners === true });
        });
        res.on("error", () => done(reject, new ProbeError("network")));
      }
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(reject, new ProbeError("timeout"));
    }, timeoutMs);
    req.on("error", (e) => done(reject, new ProbeError(e && e.code === "EBLOCKED" ? "blocked_address" : "network")));
    req.end();
  });
}

/** Redis 裡保存的時間（秒）：三個讀取間隔，worker 停了就過期 */
function ttlSec() {
  return Math.max(60, Math.ceil((config.workers.providerProbe.intervalMs * 3) / 1000));
}

/**
 * 保存一輪的結果。
 * @param {string} address
 * @param {{declared: boolean|null, error: string|null, lastDelegatedPaymentAt: number|null}} result
 */
async function save(address, result) {
  const value = JSON.stringify({ declared: result.declared, error: result.error, lastDelegatedPaymentAt: result.lastDelegatedPaymentAt ?? null, checkedAt: clock.nowSec() });
  await redis.getClient().set(redis.keys.providerPaymentInfo(address), value, "EX", ttlSec());
}

/** 讀出多個供應商最近一次的結果；Redis 出錯時回空的 Map（目錄照常顯示，標示為未確認） */
async function loadMany(addresses) {
  const out = new Map();
  if (addresses.length === 0) return out;
  try {
    const raw = await redis.getClient().mget(...addresses.map((a) => redis.keys.providerPaymentInfo(a)));
    raw.forEach((v, i) => {
      if (!v) return;
      try {
        const r = JSON.parse(v);
        out.set(addresses[i].toLowerCase(), {
          declared: typeof r.declared === "boolean" ? r.declared : null,
          checkedAt: Number.isInteger(r.checkedAt) ? r.checkedAt : null,
          lastDelegatedPaymentAt: Number.isInteger(r.lastDelegatedPaymentAt) ? r.lastDelegatedPaymentAt : null,
        });
      } catch {
        // 壞資料當成沒有
      }
    });
  } catch {
    return new Map();
  }
  return out;
}

/** 最近一次以委託憑證收款（已結算、實際金額 > 0）的時間；沒有的供應商不在 Map 裡。worker 每輪呼叫一次 */
async function delegatedHistory(prisma, addresses) {
  const out = new Map();
  if (addresses.length === 0) return out;
  const rows = await prisma.macaroonTicket.groupBy({
    by: ["providerAddress"],
    where: { providerAddress: { in: addresses }, mandateHash: { not: null }, status: "SETTLED", actualAmount: { gt: 0n } },
    _max: { settledAt: true },
  });
  for (const r of rows) {
    const at = r._max.settledAt;
    if (at) out.set(r.providerAddress.toLowerCase(), Math.floor(new Date(at).getTime() / 1000));
  }
  return out;
}

/**
 * 回應用的物件。
 * @param {{declared: boolean|null, checkedAt: number|null, lastDelegatedPaymentAt: number|null}|undefined} cached
 */
function view(cached) {
  const declared = cached ? cached.declared : null;
  const last = cached ? cached.lastDelegatedPaymentAt : null;
  let status = "unknown";
  if (declared === true) status = "supported";
  else if (declared === false) status = "unsupported";
  else if (last !== null) status = "supported";
  return { status, declared, checkedAt: cached ? cached.checkedAt : null, lastDelegatedPaymentAt: last };
}

/** 多個供應商的標示（地址小寫 → view）；只讀快取，讀不到時以沒有資料處理 */
async function delegationFor(addresses) {
  const cached = await loadMany(addresses);
  const out = new Map();
  for (const a of addresses) out.set(a.toLowerCase(), view(cached.get(a.toLowerCase())));
  return out;
}

module.exports = { fetchPaymentInfo, probeUrls, isPublicAddress, save, loadMany, delegatedHistory, delegationFor, view, ProbeError, MAX_BODY_BYTES };
