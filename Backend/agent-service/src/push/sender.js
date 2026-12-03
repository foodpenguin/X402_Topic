// src/push/sender.js
// 對推播服務發出「不帶 payload」的 Web Push（RFC 8030）。
//
//   POST <endpoint>
//   TTL: <秒>
//   Urgency: high
//   Topic: pending          （推播服務可把尚未送達的同 Topic 訊息合併成一則）
//   Authorization: vapid t=<jwt>, k=<公鑰>
//   Content-Length: 0       （沒有 body，所以沒有 Content-Encoding，也不需要 RFC 8291 的內容加密）
//
// 為什麼空 body：通知只需要告訴擁有者「有新的待簽付款」，固定文字由 service worker 自己顯示，
// 推播服務與傳輸路徑看不到任何內容，也不必保存訂閱的 p256dh／auth 金鑰做加密。
//
// 對外連線的防線（端點是使用者提供的，等於讓使用者指定代理服務要連去哪裡）：
//   1. validatePushEndpoint：https、埠 443、無帳密、主機在推播服務白名單內；
//   2. createSafeFetch：DNS 解析後每個 IP 都要通過位址檢查（擋 loopback、私有網段等），連線釘在檢查過的 IP，
//      不跟隨 redirect、限制回應大小與逾時。

"use strict";

const { createSafeFetch, SafeFetchError } = require("../net/safeFetch");
const { DEFAULT_ALLOWED_HOSTS, EndpointError, validatePushEndpoint } = require("./endpoint");

/**
 * 結果分類：
 *   delivered  推播服務接受（2xx，通常 201；不代表已送達裝置）
 *   gone       訂閱已失效（404、410）→ 呼叫端要刪除訂閱
 *   rejected   我們的請求被拒絕（其他 4xx，例如 400、401、403、413）或端點不符規則／解析到被禁止的位址
 *   retryable  暫時性問題（429、5xx、逾時、連線或 DNS 失敗）
 * @typedef {{ outcome: "delivered"|"gone"|"rejected"|"retryable", status?: number, code?: string, retryAfterSeconds?: number }} PushResult
 */

/**
 * @param {{
 *   vapid: { authorizationHeader: (audience: string) => string },
 *   ttlSeconds?: number,
 *   extraAllowedHosts?: string[],
 *   timeoutMs?: number,
 *   fetch?: typeof fetch,
 *   testOnly?: { allowHttp?: boolean, allowedPorts?: number[], lookup?: Function, allowAddresses?: string[] },
 * }} opts
 *   fetch：整個換掉對外連線（單元測試用）；預設是 createSafeFetch。
 *   testOnly：只給測試（假推播伺服器在 127.0.0.1 的 http 隨機埠）。NODE_ENV=production 時設定會拋錯。
 */
function createPushSender({ vapid, ttlSeconds = 900, extraAllowedHosts = [], timeoutMs = 10_000, fetch: fetchImpl, testOnly } = {}) {
  if (!vapid || typeof vapid.authorizationHeader !== "function") throw new Error("createPushSender 需要 vapid");
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 86_400) throw new Error("ttlSeconds 必須介於 1 與 86400");
  if (testOnly && process.env.NODE_ENV === "production") throw new Error("push sender: testOnly 不可用於 NODE_ENV=production");

  const allowedHosts = [...DEFAULT_ALLOWED_HOSTS, ...extraAllowedHosts];
  const endpointOpts = { allowedHosts, allowHttp: !!testOnly?.allowHttp, allowedPorts: testOnly?.allowedPorts || [443] };
  const doFetch =
    fetchImpl ||
    createSafeFetch({
      allowHttp: !!testOnly?.allowHttp,
      allowedPorts: testOnly?.allowedPorts || [443],
      maxResponseBytes: 16 * 1024, // 推播服務的回應只有狀態碼與很短的錯誤 JSON
      timeoutMs,
      userAgent: "settle402-agent-service-push",
      ...(testOnly?.lookup ? { lookup: testOnly.lookup } : {}),
      ...(testOnly?.allowAddresses ? { testOnlyAllow: { addresses: testOnly.allowAddresses } } : {}),
    });

  /**
   * 送出一次推播。不會拋錯，一律回傳分類結果；結果與日誌都不含端點全文（端點本身就是推播的能力憑證）。
   * @param {{ endpoint: string }} subscription
   * @returns {Promise<PushResult>}
   */
  async function send(subscription) {
    let url;
    try {
      url = validatePushEndpoint(subscription && subscription.endpoint, endpointOpts);
    } catch (e) {
      if (e instanceof EndpointError) return { outcome: "rejected", code: e.code };
      throw e;
    }

    let res;
    try {
      res = await doFetch(url.href, {
        method: "POST",
        headers: {
          TTL: String(ttlSeconds),
          Urgency: "high",
          Topic: "pending",
          Authorization: vapid.authorizationHeader(url.origin),
        },
        redirect: "error",
      });
    } catch (e) {
      if (e instanceof SafeFetchError) {
        // 解析到被禁止的位址、重新導向等：視為這個端點不可用；其餘（逾時、DNS、連線）是暫時性的
        const permanent = e.code === "ssrf_blocked" || e.code === "redirect_blocked" || e.code === "port_not_allowed" || e.code === "protocol_not_allowed";
        return { outcome: permanent ? "rejected" : "retryable", code: e.code };
      }
      return { outcome: "retryable", code: "fetch_failed" };
    }

    const status = res.status;
    if (status >= 200 && status < 300) return { outcome: "delivered", status };
    if (status === 404 || status === 410) return { outcome: "gone", status };
    if (status === 429 || status >= 500) {
      const ra = Number(res.headers.get("retry-after"));
      return { outcome: "retryable", status, ...(Number.isFinite(ra) && ra > 0 ? { retryAfterSeconds: Math.min(ra, 86_400) } : {}) };
    }
    return { outcome: "rejected", status };
  }

  return { send, allowedHosts };
}

module.exports = { createPushSender };
