// src/http/rateLimit.js
// 以 IP 為鍵的限流（固定視窗、記憶體）。介面刻意很小，之後要換成資料庫或 Redis 的實作時，只要提供同樣的 check()。
//
//   limiter.check(key) -> { allowed: boolean, retryAfterSeconds: number }
//
// IPv6 以 /64 分桶（rateLimitKeyForIp）。
//
// 注意：記憶體限流只對單一行程有效，重啟就歸零。代理服務目前是單一行程，這已足夠擋下一般的濫用；
// 真正的防線還有 Cloudflare 與各端點本身的成本（授權請求、DCR 的總量上限都有獨立的限制）。

"use strict";

const net = require("node:net");

/**
 * @param {{ windowMs: number, max: number, now?: () => number, maxKeys?: number }} opts
 *
 * 記憶體上限：buckets 是 Map，依「視窗開始時間」遞增排列（新 key 與重置的 key 都放到最後），所以最前面的永遠是最舊的。
 * 滿了以後從最前面淘汰（先淘汰已過期的，沒有過期的就淘汰最舊的），每次 O(1)，不做整表掃描：
 * 被大量不同 key 灌爆時，新的 key 照常計數、最舊的計數被擠掉（限流變弱，但不會把所有新來源擋在門外，
 * 也不會讓每次請求都觸發整表掃描）。要讓限流在這種情況下仍有效，靠的是外層的 Cloudflare。
 */
function createMemoryRateLimiter({ windowMs, max, now = Date.now, maxKeys = 100_000 }) {
  /** @type {Map<string, { start: number, count: number }>} */
  const buckets = new Map();

  return {
    check(key) {
      const t = now();
      let b = buckets.get(key);
      if (!b || t - b.start >= windowMs) {
        if (b) buckets.delete(key); // 重置：移到最後，維持依開始時間排序
        while (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
        b = { start: t, count: 0 };
        buckets.set(key, b);
      }
      b.count++;
      if (b.count > max) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((b.start + windowMs - t) / 1000)) };
      return { allowed: true, retryAfterSeconds: 0 };
    },
    /** 目前追蹤的 key 數（測試與監控用） */
    size() {
      return buckets.size;
    },
  };
}

/** 展開成 8 組 16 位元整數；呼叫前已確認是合法的 IPv6 */
function expandIpv6(addr) {
  let a = addr;
  const m = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (m) a = `${m[1]}${((Number(m[2]) << 8) | Number(m[3])).toString(16)}:${((Number(m[4]) << 8) | Number(m[5])).toString(16)}`;
  const i = a.indexOf("::");
  const split = (x) => (x ? x.split(":") : []);
  if (i < 0) return split(a).map((g) => parseInt(g, 16));
  const head = split(a.slice(0, i));
  const tail = split(a.slice(i + 2));
  return [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail].map((g) => parseInt(g, 16));
}

/**
 * 限流用的分桶鍵：IPv4 原樣；IPv4-mapped IPv6（::ffff:a.b.c.d）還原成 IPv4；其他 IPv6 一律取前 64 位元（/64）。
 * 一個 IPv6 使用者通常拿到整個 /64，若以完整位址分桶，攻擊者可以在同一個 /64 內產生無限個「不同的 IP」而繞過限流。
 */
function rateLimitKeyForIp(ip) {
  let a = String(ip).trim();
  const z = a.indexOf("%"); // zone id（fe80::1%eth0）
  if (z >= 0) a = a.slice(0, z);
  const fam = net.isIP(a);
  if (fam === 4) return a;
  if (fam !== 6) return a.slice(0, 64);
  const g = expandIpv6(a);
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

/** 用戶端 IP：預設是連線的對端位址；設定了 clientIpHeader 且連線來自本機（cloudflared）時，採用該標頭（必須是合法的 IP，否則退回對端位址） */
function clientIp(req, config) {
  const peer = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "unknown";
  const isLoopback = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  if (config && config.clientIpHeader && isLoopback) {
    const v = req.headers[config.clientIpHeader];
    const first = (Array.isArray(v) ? v[0] : v || "").split(",")[0].trim();
    if (first && first.length <= 64 && net.isIP(first.split("%")[0]) !== 0) return first;
  }
  return peer;
}

/** Express 中介層：超過上限回 429（OAuth 風格的 JSON 錯誤，附 Retry-After） */
function rateLimitMiddleware(limiter, config, name) {
  return (req, res, next) => {
    const r = limiter.check(`${name}:${rateLimitKeyForIp(clientIp(req, config))}`);
    if (r.allowed) return next();
    res.set("Retry-After", String(r.retryAfterSeconds));
    res.status(429).json({ error: "too_many_requests", error_description: "請求過於頻繁，請稍後再試" });
  };
}

module.exports = { createMemoryRateLimiter, rateLimitMiddleware, clientIp, rateLimitKeyForIp };
