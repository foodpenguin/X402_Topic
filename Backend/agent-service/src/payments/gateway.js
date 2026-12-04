// src/payments/gateway.js
// 代理服務對 Gateway 的讀取。
//
// 代理服務和 Gateway 在同一台主機，以 localhost 呼叫它；Gateway 的 TRUST_PROXY=loopback，所以代理服務的請求全部落在同一個
// 來源桶（ip:127.0.0.1），所有租戶共用一份限流額度。因此：
//   - 讀取一律快取（以完整網址為鍵，其中含擁有者位址），TTL 以秒計：/meta 60 秒、餘額 5 秒（可設定）。
//   - 同一個網址同時有多個請求時只送一次（single-flight）。
//   - 只快取 200；錯誤不快取（但同時進行中的相同請求共用同一個結果）。
//   - 同時在途的請求數有上限，逾時 10 秒；不是對 Gateway 的壓力測試工具。
//   - 這個 fetch 只給 Gateway 用（Agent 的 `fetch`，不是 `providerFetch`）：Gateway 在 loopback，不能走 safeFetch。
// 估算：每個擁有者每 TTL 秒最多一次餘額讀取。以 5 秒 TTL、Gateway 單一來源桶每分鐘數百次計，
// 同時活躍（每 5 秒內有動作）的擁有者上限約數十位；超過時觸發「另案設計代理服務讀取配額（Gateway 變更）」。

"use strict";

/** 依路徑決定 TTL（毫秒）；0 表示不快取 */
function ttlFor(pathname, ttl) {
  if (pathname === "/meta" || pathname.endsWith("/meta")) return ttl.meta;
  if (/\/user\/0x[0-9a-fA-F]{40}\/balance$/.test(pathname)) return ttl.balance;
  return 0;
}

/**
 * @param {{ fetch?: typeof fetch, ttl?: { meta?: number, balance?: number }, now?: () => number, maxEntries?: number, maxInFlight?: number, timeoutMs?: number }} [o]
 * @returns {typeof fetch & { stats: () => object, clear: () => void }}
 */
function createCachedGatewayFetch(o = {}) {
  const base = o.fetch || fetch;
  const ttl = { meta: 60_000, balance: 5_000, ...(o.ttl || {}) };
  const now = o.now || Date.now;
  const maxEntries = o.maxEntries || 5_000;
  const maxInFlight = o.maxInFlight || 8;
  const timeoutMs = o.timeoutMs || 10_000;

  /** @type {Map<string, { at: number, status: number, headers: [string,string][], body: string }>} */
  const cache = new Map();
  /** @type {Map<string, Promise<any>>} */
  const flights = new Map();
  let active = 0;
  const waiters = [];
  const stats = { hits: 0, misses: 0, coalesced: 0, upstream: 0 };

  const acquire = async () => {
    if (active < maxInFlight) {
      active++;
      return;
    }
    await new Promise((r) => waiters.push(r));
  };
  const release = () => {
    const next = waiters.shift();
    if (next) next();
    else active--;
  };

  const toResponse = (e) => new Response(e.body, { status: e.status, headers: e.headers });

  async function upstream(url, init) {
    await acquire();
    try {
      stats.upstream++;
      const res = await base(url, { ...init, signal: init && init.signal ? init.signal : AbortSignal.timeout(timeoutMs) });
      const body = await res.text();
      return { at: now(), status: res.status, headers: [...res.headers.entries()], body };
    } finally {
      release();
    }
  }

  async function gatewayFetch(input, init = {}) {
    const url = String(input instanceof URL ? input.href : input);
    const method = String(init.method || "GET").toUpperCase();
    let pathname = "";
    try {
      pathname = new URL(url).pathname;
    } catch {
      /* 交給底層 fetch 回報 */
    }
    const t = method === "GET" ? ttlFor(pathname, ttl) : 0;
    if (t <= 0) {
      // 不快取：直接轉送（POST 等）。仍受並行數限制與逾時
      const e = await upstream(url, init);
      return toResponse(e);
    }
    const hit = cache.get(url);
    if (hit && now() - hit.at < t) {
      stats.hits++;
      return toResponse(hit);
    }
    let flight = flights.get(url);
    if (flight) stats.coalesced++;
    else {
      stats.misses++;
      flight = upstream(url, { ...init, signal: undefined }).finally(() => flights.delete(url));
      flights.set(url, flight);
    }
    const e = await flight;
    if (e.status === 200) {
      if (cache.size >= maxEntries) cache.delete(cache.keys().next().value); // 最舊的先丟（Map 依插入順序）
      cache.set(url, e);
    }
    return toResponse(e);
  }

  gatewayFetch.stats = () => ({ ...stats, entries: cache.size });
  gatewayFetch.clear = () => cache.clear();
  /** 讓某個擁有者的餘額快取失效（例如剛簽發憑證，餘額已變） */
  gatewayFetch.invalidate = (substring) => {
    for (const k of cache.keys()) if (k.includes(substring)) cache.delete(k);
  };
  return gatewayFetch;
}

/**
 * Gateway 的特定讀取。
 *   - findTicketStatus：某張憑證是否已被取消。不經快取。
 *   - getMandates／getMandate／getPolicy：支出委託與政策。公開讀取。
 *     短快取（cacheTtlMs，上限 30 秒；預設 5 秒）：自主付款每次呼叫都要讀，不能每次都打 Gateway（單一來源桶，所有租戶共用）。
 *     只快取 200；錯誤與 404 都不快取（一次失敗不能讓之後的呼叫都被擋住或放行）；同一個網址同時多個請求只送一次。
 *     fresh: true 略過快取讀（維護工作與證據用）。
 *   - getProviders／getProvider：供應商清單與單一供應商（含商家資料）。公開讀取，快取較久（providerCacheTtlMs，預設 60 秒，上限 5 分鐘）：
 *     搜尋字串由代理決定，所以快取有筆數上限（超過時先丟最舊的），避免被不同的搜尋字串撐大。回傳附上資料取得的時間。
 *     兩者都可帶 beforeUpstream：真的要送請求（快取未命中、沒有相同請求在途）前呼叫，供全服務共用的對外限流使用。
 */
function createGatewayReader({ gatewayUrl, fetch: f = fetch, timeoutMs = 10_000, maxPages = 5, pageSize = 100, cacheTtlMs = 5_000, providerCacheTtlMs = 60_000, maxEntries = 500, now = Date.now }) {
  const base = gatewayUrl.replace(/\/$/, "");
  const ttl = Math.min(Math.max(0, Number(cacheTtlMs) || 0), 30_000);
  const providerTtl = Math.min(Math.max(0, Number(providerCacheTtlMs) || 0), 300_000);
  /** @type {Map<string, { at: number, value: any }>} */
  const cache = new Map();
  /** @type {Map<string, Promise<any>>} */
  const flights = new Map();

  /** 取回 JSON；非 2xx 拋 gateway_error（status 與 Gateway 回應的 error 欄位在 e.status、e.gatewayError） */
  async function getJson(path) {
    const res = await f(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        /* 非 JSON */
      }
      const e = new Error(`gateway GET ${path.split("?")[0]} → ${res.status}`);
      e.code = "gateway_error";
      e.status = res.status;
      e.gatewayError = body && typeof body.error === "string" ? body.error : null;
      throw e;
    }
    return res.json();
  }

  /**
   * 快取讀，回傳 { value, at }：at 是這份資料向 Gateway 取得的時間（毫秒）。404 回 value: null（不快取），其他錯誤照拋（不快取）。
   * ttlMs：這個路徑的快取時間（預設是委託與政策用的 ttl）。
   * beforeUpstream：快取未命中、而且沒有相同請求在途（真的要送出新請求）時，送出前呼叫一次；它拋錯就不送請求、錯誤照拋。
   * 呼叫端用它做「全服務共用」的對外限流：快取命中與搭便車（共用在途請求）都不會消耗額度。
   */
  async function cachedEntry(path, { fresh = false, ttlMs = ttl, beforeUpstream } = {}) {
    const hit = cache.get(path);
    if (!fresh && hit && now() - hit.at < ttlMs) return hit;
    let flight = flights.get(path);
    if (!flight || fresh) {
      if (beforeUpstream) beforeUpstream();
      const p = (async () => {
        try {
          const entry = { at: now(), value: await getJson(path) };
          if (ttlMs > 0) {
            if (cache.size >= maxEntries && !cache.has(path)) cache.delete(cache.keys().next().value); // 最舊的先丟（Map 依插入順序）
            cache.set(path, entry);
          }
          return entry;
        } catch (e) {
          if (e && e.status === 404) return { at: now(), value: null };
          throw e;
        }
      })().finally(() => {
        if (flights.get(path) === p) flights.delete(path);
      });
      flights.set(path, p);
      flight = p;
    }
    return flight;
  }

  /** 快取讀：404 回 null（不快取），其他錯誤照拋（不快取）。 */
  async function cachedGet(path, o) {
    return (await cachedEntry(path, o)).value;
  }

  return {
    /**
     * 這個擁有者的某張憑證（UUID）目前在 Gateway 的狀態，在指定的狀態清單裡找。
     * @returns {Promise<string|null>} 找到時回傳狀態（傳入清單中的一個），否則 null
     */
    async findTicketStatus(owner, macaroonUuid, statuses = ["CANCELLED", "LOCKED", "SETTLED", "EXPIRED", "VOID", "PREPARED"]) {
      const want = String(macaroonUuid).toLowerCase();
      for (const status of statuses) {
        for (let page = 1; page <= maxPages; page++) {
          const r = await getJson(`/user/${owner}/macaroons?status=${status}&page=${page}&pageSize=${pageSize}`);
          const rows = (r && r.data) || [];
          if (rows.some((t) => String(t.macaroonId).toLowerCase() === want || String(t.macaroonIdHash).toLowerCase() === want)) return status;
          const total = r && r.pagination ? r.pagination.totalPages : 1;
          if (page >= total) break;
        }
      }
      return null;
    },

    /** GET /mandates?owner=：MandateView 陣列（新的在前，含尚未登記就被撤銷的雜湊） */
    async getMandates(owner, o) {
      const r = await cachedGet(`/mandates?owner=${encodeURIComponent(owner)}`, o);
      return (r && Array.isArray(r.mandates) && r.mandates) || [];
    },

    /** GET /mandates/{hash}：MandateDetail（含兩份簽名與登記區塊）；Gateway 還沒有這份委託（404）回 null */
    async getMandate(hash, o) {
      return cachedGet(`/mandates/${String(hash).toLowerCase()}`, o);
    },

    /** GET /policies/{hash}：現行政策（PolicyView：policy、signature、policyHash…）；沒有政策（404）回 null */
    async getPolicy(hash, o) {
      return cachedGet(`/policies/${String(hash).toLowerCase()}`, o);
    },

    /**
     * GET /providers?pageSize=&q=：有效供應商清單（有商家資料者在前）。回傳 { data, at }（data 是 Provider 陣列，at 是取得時間，毫秒）。
     * 只送一次請求（第一頁）；pageSize 上限 100。q 是商家名稱的子字串搜尋（呼叫端先驗證長度）。
     */
    async getProviders({ limit = 20, q, beforeUpstream } = {}) {
      const params = new URLSearchParams({ pageSize: String(Math.min(Math.max(1, Number(limit) || 20), 100)) });
      if (q) params.set("q", q);
      const e = await cachedEntry(`/providers?${params.toString()}`, { ttlMs: providerTtl, beforeUpstream });
      return { data: (e.value && Array.isArray(e.value.data) && e.value.data) || [], at: e.at };
    },

    /** GET /providers/{address}：單一供應商（profile 含簽名）。Gateway 沒有這個供應商（404）時 value 為 null */
    async getProvider(address, { beforeUpstream } = {}) {
      const e = await cachedEntry(`/providers/${encodeURIComponent(String(address))}`, { ttlMs: providerTtl, beforeUpstream });
      return { value: e.value, at: e.at };
    },

    /** 清除快取（測試與維運） */
    clearCache() {
      cache.clear();
    },
  };
}

module.exports = { createCachedGatewayFetch, createGatewayReader };
