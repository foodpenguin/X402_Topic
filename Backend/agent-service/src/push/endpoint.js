// src/push/endpoint.js
// 推播端點（PushSubscription.endpoint）的驗證。端點由瀏覽器提供、也就是由使用者提供，
// 代理服務會對它發出 POST，所以必須當成不可信的網址：
//   1. 只允許 https、預設埠 443、不含帳密與 fragment；
//   2. 主機必須屬於已知的推播服務（白名單）；
//   3. 解析後的 IP 另由 src/net/safeFetch.js 檢查（見 sender.js）。
//
// 白名單與依據（2026-12-02 查證）：
//   - fcm.googleapis.com：Chrome、Edge（Chromium）、Brave、Opera 等的 FCM Web Push 端點
//     （https://developer.chrome.com/blog/web-push-interop-wins：啟用 VAPID 後的端點在 fcm.googleapis.com/fcm/send/...）；
//   - updates.push.services.mozilla.com 與 *.push.services.mozilla.com：Firefox 的 autopush
//     （https://mozilla-services.github.io/autopush-rs/http.html：端點為 https://updates.push.services.mozilla.com/wpush/v1/...）；
//   - *.push.apple.com（實際為 web.push.apple.com）：Safari 與 iOS／iPadOS 主畫面 Web App
//     （Apple 文件 Sending web push notifications in web apps and browsers：「allow access for https://*.push.apple.com」）；
//   - *.notify.windows.com：Windows 的 WNS（社群維護的 pushpad/known-push-services 清單列有此樣式；
//     Edge 目前多半走 fcm.googleapis.com，這個樣式是保險）。
// 刻意不收：android.googleapis.com（舊版 GCM 端點，不支援 VAPID）、jmt17.google.com（舊的 Chrome 端點）、
//   mozaws.net 的 stage／dev 主機。需要時由設定追加（PUSH_EXTRA_HOSTS），而不是放寬預設。
//
// 樣式：`host` 是完全相符；`*.suffix` 是 suffix 之前至少還有一個標籤（不含 suffix 本身）。

"use strict";

const DEFAULT_ALLOWED_HOSTS = Object.freeze([
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "*.push.services.mozilla.com",
  "*.push.apple.com",
  "*.notify.windows.com",
]);

const MAX_ENDPOINT_LENGTH = 2048;

class EndpointError extends Error {
  /** @param {string} code invalid_url | protocol_not_allowed | credentials_not_allowed | port_not_allowed | host_not_allowed */
  constructor(code, message) {
    super(message);
    this.name = "EndpointError";
    this.code = code;
  }
}

/** 主機是否符合樣式清單 */
function hostMatches(hostname, patterns) {
  const h = hostname.toLowerCase().replace(/\.+$/, "");
  for (const p of patterns) {
    if (p.startsWith("*.")) {
      const suffix = p.slice(1); // ".push.apple.com"
      if (h.length > suffix.length && h.endsWith(suffix)) return true;
    } else if (h === p) {
      return true;
    }
  }
  return false;
}

/**
 * 驗證推播端點。回傳 URL 物件；不合規拋 EndpointError。
 * @param {string} endpoint
 * @param {{ allowedHosts?: readonly string[], allowHttp?: boolean, allowedPorts?: number[] }} [opts]
 *   allowHttp／allowedPorts 只給測試（假推播伺服器在本機的 http 隨機埠）使用，正式環境不得設定。
 */
function validatePushEndpoint(endpoint, { allowedHosts = DEFAULT_ALLOWED_HOSTS, allowHttp = false, allowedPorts = [443] } = {}) {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) {
    throw new EndpointError("invalid_url", "endpoint 必須是長度 1 到 2048 的字串");
  }
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new EndpointError("invalid_url", "endpoint 不是合法的網址");
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new EndpointError("protocol_not_allowed", "endpoint 必須是 https");
  }
  if (url.username || url.password) throw new EndpointError("credentials_not_allowed", "endpoint 不可含帳密");
  if (url.hash) throw new EndpointError("invalid_url", "endpoint 不可含 fragment");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!allowedPorts.includes(port)) throw new EndpointError("port_not_allowed", "endpoint 的埠不被允許");
  if (!hostMatches(url.hostname, allowedHosts)) throw new EndpointError("host_not_allowed", "endpoint 的主機不是已知的推播服務");
  return url;
}

module.exports = { DEFAULT_ALLOWED_HOSTS, MAX_ENDPOINT_LENGTH, EndpointError, hostMatches, validatePushEndpoint };
