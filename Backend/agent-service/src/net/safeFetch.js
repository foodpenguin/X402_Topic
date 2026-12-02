"use strict";
/**
 * safeFetch：代管代理服務的對外請求（SSRF 防護）
 *
 * ## 為什麼需要
 * 供應商的 `endpointUrl` 由任何人在鏈上 Registry 註冊，合約不驗證這個網址；
 * 代理服務又會在擁有者核准前就去探測它。攻擊者可以註冊
 * `http://127.0.0.1:25432/`、`http://169.254.169.254/`、或一個會解析到內網位址的網域，
 * 讓代理服務替他去碰同一台主機上的 Gateway API、PostgreSQL、Redis、前端與示範供應商。
 *
 * ## 威脅模型與防線（本檔只用 Node 內建模組）
 * 1. URL 以 WHATWG `new URL()` 正規化後才判斷：`2130706433`、`0x7f.1`、`017700000001`、
 *    `[::ffff:127.0.0.1]` 等怪異寫法都會被還原成標準位址再檢查。
 * 2. 只允許 http／https，埠只允許白名單（預設 80、443），拒絕 userinfo（`user:pw@host`）。
 * 3. 主機名稱直接拒絕：`localhost`、`*.localhost`、`*.internal`、`*.local`、`host.docker.internal`、
 *    `gateway.docker.internal` 等，以及不含句點的單一標籤名稱（Windows 的 getaddrinfo 會經
 *    LLMNR／NetBIOS／hosts 解析它們，可能指向內網）。
 * 4. DNS 解析**一次**，檢查答案中的**每一個**位址，只要有一個被禁止就整個拒絕；
 *    連線時以 `lookup` 選項回傳「已檢查過的位址清單」，不會再次解析，所以檢查與連線之間
 *    不存在可被 DNS rebinding 替換的空窗。TLS 的 SNI 與憑證驗證仍以原主機名稱進行。
 *    連線建立後再以 `socket.remoteAddress` 複查一次（縱深防禦）。
 * 5. 不跟隨 redirect：3xx 一律拋 `redirect_blocked`（`redirect: "manual"` 時才把 3xx 原樣回傳，
 *    由呼叫端決定，本函式仍不會自動跟隨）。轉址會把憑證與內容帶到另一個主機，也是常見的 SSRF 繞過。
 * 6. 回應大小上限（以 content-length 先擋、再以實際收到的位元組數中止）、整體逾時（含 DNS 與讀取）、
 *    連線逾時。整個回應先緩衝完才回傳 `Response`，所以不支援串流。
 * 7. 以 `accept-encoding: identity` 請求，不做解壓縮，避免壓縮炸彈繞過大小上限；
 *    收到非 identity 的 content-encoding 就拒絕。
 * 8. 一律使用 `agent: false`（每次請求獨立連線，不共用 keep-alive 連線池，也不使用全域 agent）。
 *    Node 22 的 `node:http`／`node:https` 不會讀 `HTTP_PROXY`／`HTTPS_PROXY`；Node 24 起只有明確設定
 *    `NODE_USE_ENV_PROXY=1` 才會讓全域 agent 走代理，而獨立 agent 不受影響。
 *    如果部署環境強制所有流量經代理，代理端才是實際連線者，本檔的 IP 檢查就看不到真正的目的地，
 *    此時必須在代理端另外做同等的封鎖。
 *
 * ## 殘餘風險（務必知悉）
 * - **原生行程沒有網路隔離**：代理服務與 Gateway、PostgreSQL（127.0.0.1:25432）、Redis（127.0.0.1:26379）
 *   同在一台主機。本檔是應用層檢查，是唯一的防線；程式錯誤、Node 的網路行為變更，或有人把這個
 *   函式換成其他 fetch，都會讓防線消失。可選的加強：給代理服務獨立的 `node.exe`，並以 Windows 防火牆
 *   對這個程式封鎖連往 loopback 與私有網段的連線。
 * - **同一個答案中的公網位址仍可能由供應商控制**：我們只擋「去哪裡」，不擋「對方回什麼」。
 *   回應內容必須當成不可信輸入處理（大小上限已在這裡，格式驗證在呼叫端）。
 * - **IPv6**：主機沒有 IPv6 路由時，AAAA 位址只會連線失敗，不影響安全；有路由時照樣依下表檢查。
 *   IPv6 只放行全球單播 2000::/3 並扣除已知的特殊用途網段（其餘一律視為禁止，失敗時偏向拒絕）。
 *   `::/96`（IPv4-compatible）整段禁止，而不是只看內嵌的 IPv4，因為它已被淘汰、沒有合法用途。
 * - **名稱解析的一致性**：本檔以 `dns.lookup`（getaddrinfo，與 Node 內建連線同一條路徑）解析，
 *   會讀 hosts 檔。如果有人能改寫本機 hosts 或 DNS 伺服器，位址檢查仍會擋下內網位址，但不擋公網位址。
 * - **時間側信道**：連線被拒（內網位址）與連線失敗（公網位址無回應）的耗時不同；錯誤訊息已盡量統一，
 *   但無法完全消除耗時差異。
 * - **測試用允許清單**：`testOnlyAllow` 只能用於測試（讓測試連到 127.0.0.1 的假伺服器）。
 *   預設是空的，且 `NODE_ENV=production` 時設定它會直接拋錯。
 *
 * ## 介面
 * `createSafeFetch(options)` 回傳與全域 `fetch` 相容的函式（`method`、`headers`、`body`、`signal`、
 * `redirect`），回傳標準 `Response`；可直接作為 `Backend/sdk/agent` 的 `fetch` 注入點。
 * 注意：該 SDK 的 `_api()` 也用同一個 `this.fetch` 呼叫 Gateway；Gateway 在 loopback，
 * 因此**不能**把 safeFetch 同時用於 Gateway。需要時請為 Gateway 另外提供專用 fetch，
 * 只讓連往供應商的請求走 safeFetch。
 */

const dns = require("node:dns");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");

// ─────────────────────────────────────────────
// 錯誤
// ─────────────────────────────────────────────

/**
 * code：ssrf_blocked | port_not_allowed | protocol_not_allowed | credentials_not_allowed | invalid_url |
 *       dns_failed | connection_failed | redirect_blocked | response_too_large | timeout |
 *       unsupported_encoding | unsupported_body | invalid_request
 * detail 只供日誌，不應回給遠端的使用者或模型（可能含解析到的內部位址）。
 */
class SafeFetchError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = "SafeFetchError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

// ─────────────────────────────────────────────
// 位址分類
// ─────────────────────────────────────────────

/** [基底, 前綴長度, 原因] */
const V4_BLOCKED = [
  ["0.0.0.0", 8, "unspecified"],
  ["10.0.0.0", 8, "private"],
  ["100.64.0.0", 10, "cgnat"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local"],
  ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "ietf-protocol"],
  ["192.0.2.0", 24, "documentation"],
  ["192.88.99.0", 24, "6to4-relay"],
  ["192.168.0.0", 16, "private"],
  ["198.18.0.0", 15, "benchmark"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"], // 含 255.255.255.255 廣播
].map(([base, bits, reason]) => ({ base: v4ToInt(base.split(".").map(Number)), bits, reason }));

function v4ToInt(b) {
  return ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
}

function v4InCidr(n, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((n & mask) >>> 0) === ((base & mask) >>> 0);
}

/** 4 個位元組 → 原因字串；允許則 null */
function classifyV4Bytes(b) {
  const n = v4ToInt(b);
  for (const r of V4_BLOCKED) if (v4InCidr(n, r.base, r.bits)) return r.reason;
  return null;
}

/** 嚴格解析點分十進位 IPv4（位址字串來自 DNS 或 URL 正規化後，不接受其他寫法） */
function parseV4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((x) => x <= 255) ? b : null;
}

/** IPv6 字串 → 16 個位元組；無法解析則 null。接受內嵌 IPv4 尾巴；zone id（%）會被去掉 */
function parseV6(input) {
  let s = input;
  const pct = s.indexOf("%");
  if (pct >= 0) s = s.slice(0, pct);
  if (!net.isIPv6(s)) return null;

  let tail = null;
  const lastColon = s.lastIndexOf(":");
  if (s.includes(".")) {
    tail = parseV4(s.slice(lastColon + 1));
    if (!tail) return null;
    s = `${s.slice(0, lastColon + 1)}${((tail[0] << 8) | tail[1]).toString(16)}:${((tail[2] << 8) | tail[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array(fill).fill("0"), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const out = new Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(groups[i])) return null;
    const v = parseInt(groups[i], 16);
    out[i * 2] = v >> 8;
    out[i * 2 + 1] = v & 0xff;
  }
  return out;
}

function bytesMatch(b, prefix, bits) {
  for (let i = 0; i < bits; i++) {
    const bi = b[i >> 3] >> (7 - (i & 7));
    const pi = prefix[i >> 3] >> (7 - (i & 7));
    if ((bi & 1) !== (pi & 1)) return false;
  }
  return true;
}

const hex = (s) => Array.from(Buffer.from(s.replace(/[^0-9a-f]/gi, ""), "hex"));

/** 全球單播 2000::/3 之內仍要扣除的特殊用途網段 */
const V6_BLOCKED = [
  [hex("20010000"), 23, "ietf-protocol"], // 2001::/23，含 Teredo 2001::/32
  [hex("20010db8"), 32, "documentation"],
  [hex("3fff"), 20, "documentation"],
];

/**
 * 位址字串 → 被禁止的原因；允許則回 null。無法解析一律視為禁止（偏向拒絕）。
 * 輸入可以是 IPv4、IPv6（可含方括號與 zone id）。
 */
function classifyAddress(address) {
  if (typeof address !== "string") return "invalid";
  let a = address.trim();
  if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);

  if (net.isIPv4(a)) {
    const b = parseV4(a);
    return b ? classifyV4Bytes(b) : "invalid";
  }
  const b = parseV6(a);
  if (!b) return "invalid";

  const zeros = (from, to) => b.slice(from, to).every((x) => x === 0);

  // IPv4-mapped ::ffff:a.b.c.d，與 SIIT 的 ::ffff:0:a.b.c.d：看內嵌的 IPv4
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return classifyV4Bytes(b.slice(12, 16)) && `mapped-${classifyV4Bytes(b.slice(12, 16))}`;
  if (zeros(0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return classifyV4Bytes(b.slice(12, 16)) && `siit-${classifyV4Bytes(b.slice(12, 16))}`;
  // NAT64 64:ff9b::/96：看內嵌的 IPv4；64:ff9b:1::/48 是本地使用的 NAT64，整段禁止
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (zeros(4, 12)) return classifyV4Bytes(b.slice(12, 16)) && `nat64-${classifyV4Bytes(b.slice(12, 16))}`;
    if (b[4] === 0 && b[5] === 0x01) return "nat64-local";
    return "nat64";
  }
  // 6to4 2002::/16：位元組 2..5 是內嵌的 IPv4
  if (b[0] === 0x20 && b[1] === 0x02) return classifyV4Bytes(b.slice(2, 6)) && `6to4-${classifyV4Bytes(b.slice(2, 6))}`;

  // 其餘只放行全球單播 2000::/3（::/128、::1、::/96 IPv4-compatible、fc00::/7、fe80::/10、fec0::/10、ff00::/8 都在外面）
  if ((b[0] & 0xe0) !== 0x20) {
    if (zeros(0, 15) && b[15] === 0) return "unspecified";
    if (zeros(0, 15) && b[15] === 1) return "loopback";
    if (b[0] === 0xff) return "multicast";
    if ((b[0] & 0xfe) === 0xfc) return "ula";
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return "link-local";
    return "non-global";
  }
  for (const [prefix, bits, reason] of V6_BLOCKED) if (bytesMatch(b, prefix, bits)) return reason;
  return null;
}

function isForbiddenAddress(address) {
  return classifyAddress(address) !== null;
}

// ─────────────────────────────────────────────
// 主機名稱
// ─────────────────────────────────────────────

const BLOCKED_HOSTS = new Set(["localhost", "host.docker.internal", "gateway.docker.internal", "kubernetes.docker.internal", "metadata.google.internal"]);
const BLOCKED_SUFFIXES = [".localhost", ".internal", ".local", ".localdomain", ".home.arpa"];

/** 主機名稱（已由 URL 正規化、不含方括號）被禁止的原因；允許則 null。IP 字面值不在這裡判斷 */
function classifyHostname(host) {
  const h = host.toLowerCase().replace(/\.+$/, "");
  if (!h) return "empty-host";
  if (BLOCKED_HOSTS.has(h)) return "blocked-hostname";
  if (BLOCKED_SUFFIXES.some((s) => h.endsWith(s))) return "blocked-hostname";
  if (!h.includes(".")) return "single-label"; // 可能由 LLMNR／NetBIOS／hosts 解析到內網
  return null;
}

// ─────────────────────────────────────────────
// 設定與 URL 檢查
// ─────────────────────────────────────────────

const DEFAULTS = {
  allowedPorts: [80, 443],
  maxResponseBytes: 1024 * 1024,
  timeoutMs: 15_000,
  connectTimeoutMs: 5_000,
  allowHttp: true,
  userAgent: "settle402-agent-service",
};

function normalizeOptions(options) {
  const o = { ...DEFAULTS, ...options };
  const allow = options?.testOnlyAllow || {};
  o.testOnlyAllow = { addresses: new Set(allow.addresses || []), hostnames: new Set((allow.hostnames || []).map((h) => h.toLowerCase())) };
  if ((o.testOnlyAllow.addresses.size || o.testOnlyAllow.hostnames.size) && process.env.NODE_ENV === "production") {
    throw new Error("safeFetch: testOnlyAllow must not be used when NODE_ENV=production");
  }
  o.allowedPorts = new Set(o.allowedPorts.map(Number));
  o.lookup = options?.lookup || defaultLookup;
  return o;
}

async function defaultLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

/**
 * 同步檢查 URL（協定、帳密、埠、主機名稱或 IP 字面值）。
 * 回傳 { url, hostname, port, literalIp }；不合規就拋 SafeFetchError。不做 DNS。
 */
function validateUrl(input, options) {
  const o = options && options.allowedPorts instanceof Set ? options : normalizeOptions(options);
  let url;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(String(input));
  } catch {
    throw new SafeFetchError("invalid_url", "invalid URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && o.allowHttp)) {
    throw new SafeFetchError("protocol_not_allowed", `protocol not allowed: ${url.protocol}`);
  }
  if (url.username || url.password) throw new SafeFetchError("credentials_not_allowed", "credentials in the URL are not allowed");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!o.allowedPorts.has(port)) throw new SafeFetchError("port_not_allowed", `port not allowed: ${port}`);

  let hostname = url.hostname; // WHATWG 已正規化：小寫、IPv4 為點分十進位、IPv6 為方括號內的壓縮十六進位
  const literalIp = hostname.startsWith("[") ? hostname.slice(1, -1) : net.isIPv4(hostname) ? hostname : null;
  if (hostname.startsWith("[")) hostname = hostname.slice(1, -1);

  if (literalIp) {
    if (!o.testOnlyAllow.addresses.has(literalIp) && classifyAddress(literalIp) !== null) {
      throw new SafeFetchError("ssrf_blocked", "destination address is not allowed", { address: literalIp });
    }
  } else if (!o.testOnlyAllow.hostnames.has(hostname.toLowerCase().replace(/\.+$/, ""))) {
    const why = classifyHostname(hostname);
    if (why) throw new SafeFetchError("ssrf_blocked", `destination host is not allowed: ${hostname}`, { reason: why });
  }
  return { url, hostname, port, literalIp };
}

/** 解析一次，檢查每個位址，回傳已檢查過的 [{address, family}]。 */
async function resolveAndCheck(hostname, literalIp, o) {
  if (literalIp) return [{ address: literalIp, family: net.isIPv6(literalIp) ? 6 : 4 }];
  let answers;
  try {
    answers = await o.lookup(hostname);
  } catch (e) {
    throw new SafeFetchError("dns_failed", `could not resolve host: ${hostname}`, { cause: e?.code || String(e?.message || e) });
  }
  if (!Array.isArray(answers)) answers = answers ? [answers] : [];
  const list = answers.map((a) => ({ address: String(a.address), family: a.family || (net.isIPv6(a.address) ? 6 : 4) }));
  if (list.length === 0) throw new SafeFetchError("dns_failed", `could not resolve host: ${hostname}`);
  for (const a of list) {
    if (!o.testOnlyAllow.addresses.has(a.address) && classifyAddress(a.address) !== null) {
      // 訊息不含解析到的位址（避免被當成內網探測的回饋）；位址放在 detail 供日誌
      throw new SafeFetchError("ssrf_blocked", `destination address is not allowed for host: ${hostname}`, { address: a.address });
    }
  }
  return list;
}

/** 供 http.request 的 `lookup` 選項使用：永遠回傳已檢查過的位址，不再查 DNS */
function createPinnedLookup(addresses) {
  return function pinnedLookup(_hostname, options, callback) {
    if (typeof options === "function") callback = options;
    const opts = typeof options === "object" && options ? options : {};
    let list = addresses;
    if (opts.family === 4 || opts.family === 6) {
      const f = list.filter((a) => a.family === opts.family);
      if (f.length) list = f;
    }
    if (opts.all) callback(null, list.map((a) => ({ address: a.address, family: a.family })));
    else callback(null, list[0].address, list[0].family);
  };
}

// ─────────────────────────────────────────────
// 請求本體
// ─────────────────────────────────────────────

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "proxy-authenticate", "proxy-connection", "upgrade", "te", "trailer"]);
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

async function toBuffer(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (typeof Blob !== "undefined" && body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  throw new SafeFetchError("unsupported_body", "unsupported request body type");
}

/**
 * @param {object} [options]
 * @param {(hostname:string)=>Promise<Array<{address:string,family:number}>>} [options.lookup] 預設 dns.promises.lookup({all:true})
 * @param {number[]} [options.allowedPorts] 預設 [80, 443]
 * @param {number} [options.maxResponseBytes] 預設 1 MiB
 * @param {number} [options.timeoutMs] 整體逾時（含 DNS 與讀完回應），預設 15 秒
 * @param {number} [options.connectTimeoutMs] 連線（含 TLS 交握）逾時，預設 5 秒
 * @param {boolean} [options.allowHttp] 預設 true；正式環境若供應商都是 https，建議設為 false
 * @param {{addresses?:string[], hostnames?:string[]}} [options.testOnlyAllow]
 *   只能用於測試（例如讓測試連到 127.0.0.1 的假伺服器）。預設空；NODE_ENV=production 時設定會拋錯。
 *   `addresses` 是完全相符的 IP，不受位址禁止清單限制；`hostnames` 略過主機名稱黑名單（解析後的位址仍要通過檢查，除非也列在 addresses）。
 */
function createSafeFetch(options = {}) {
  const o = normalizeOptions(options);

  return async function safeFetch(input, init = {}) {
    // ── 取出請求參數（支援字串／URL／Request） ──
    let urlInput = input;
    let method = init.method;
    let headersInit = init.headers;
    let bodyInit = init.body;
    let signal = init.signal;
    if (typeof Request !== "undefined" && input instanceof Request) {
      urlInput = input.url;
      method = method ?? input.method;
      headersInit = headersInit ?? input.headers;
      signal = signal ?? input.signal;
      if (bodyInit === undefined && input.body !== null) bodyInit = await input.arrayBuffer();
    }
    method = String(method || "GET").toUpperCase();
    if (!/^[A-Z]+$/.test(method) || method === "CONNECT" || method === "TRACE") throw new SafeFetchError("invalid_request", `method not allowed: ${method}`);
    if ((method === "GET" || method === "HEAD") && bodyInit !== undefined && bodyInit !== null) throw new TypeError("Request with GET/HEAD method cannot have body.");
    const redirectMode = init.redirect === "manual" ? "manual" : "error"; // "follow" 也不會跟隨，一律當成錯誤

    const { url, hostname, port, literalIp } = validateUrl(urlInput, o);
    const bodyBuf = await toBuffer(bodyInit);

    const headers = new Headers(headersInit);
    for (const k of ["host", "connection", "content-length", "transfer-encoding", "upgrade", "proxy-authorization", "expect"]) headers.delete(k);
    headers.set("accept-encoding", "identity");
    if (!headers.has("user-agent")) headers.set("user-agent", o.userAgent);
    if (bodyBuf) headers.set("content-length", String(bodyBuf.length));
    else if (method === "POST" || method === "PUT" || method === "PATCH") headers.set("content-length", "0");
    const headerObj = {};
    headers.forEach((v, k) => {
      headerObj[k] = v;
    });

    // ── 一個 AbortController 統一所有失敗與取消路徑 ──
    const ac = new AbortController();
    const fail = (e) => ac.abort(e);
    const timer = setTimeout(() => fail(new SafeFetchError("timeout", "request timed out")), o.timeoutMs);
    const onUserAbort = () => fail(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw signal.reason ?? new DOMException("This operation was aborted", "AbortError");
      }
      signal.addEventListener("abort", onUserAbort, { once: true });
    }

    let req = null;
    try {
      return await new Promise((resolve, reject) => {
        ac.signal.addEventListener(
          "abort",
          () => {
            req?.destroy();
            reject(ac.signal.reason);
          },
          { once: true }
        );

        (async () => {
          // DNS：解析一次並檢查每個位址；之後的連線只用這份清單
          const addresses = await Promise.race([
            resolveAndCheck(hostname, literalIp, o),
            new Promise((_r, rej) => ac.signal.addEventListener("abort", () => rej(ac.signal.reason), { once: true })),
          ]);
          if (ac.signal.aborted) return;

          const mod = url.protocol === "https:" ? https : http;
          req = mod.request({
            protocol: url.protocol,
            hostname, // https 以它作為 SNI 與憑證驗證的名稱；IP 字面值則不送 SNI
            port,
            path: `${url.pathname}${url.search}`,
            method,
            headers: headerObj,
            agent: false, // 不用全域 agent 與連線池；也不走任何代理設定
            lookup: createPinnedLookup(addresses),
            ...(url.protocol === "https:" ? { minVersion: "TLSv1.2" } : {}),
          });

          let connectTimer = null;
          req.on("socket", (socket) => {
            const verify = () => {
              const ra = socket.remoteAddress;
              if (ra && !o.testOnlyAllow.addresses.has(ra) && classifyAddress(ra) !== null) {
                fail(new SafeFetchError("ssrf_blocked", "destination address is not allowed", { address: ra }));
              }
            };
            connectTimer = setTimeout(() => fail(new SafeFetchError("timeout", "connection timed out")), o.connectTimeoutMs);
            if (socket.connecting) socket.once("connect", verify);
            else verify();
            // https 要等 TLS 交握完成才算連上；http 在 connect 就算
            if (url.protocol === "https:") socket.once("secureConnect", () => clearTimeout(connectTimer));
            else if (socket.connecting) socket.once("connect", () => clearTimeout(connectTimer));
            else clearTimeout(connectTimer);
          });
          req.on("error", (e) => fail(new SafeFetchError("connection_failed", "connection failed", { cause: e?.code || String(e?.message || e) })));

          req.on("response", (res) => {
            const status = res.statusCode;
            if (REDIRECTS.has(status) && redirectMode === "error") {
              res.resume();
              return fail(new SafeFetchError("redirect_blocked", `redirects are not followed (status ${status})`));
            }
            const enc = String(res.headers["content-encoding"] || "identity").toLowerCase();
            if (enc !== "identity") {
              res.resume();
              return fail(new SafeFetchError("unsupported_encoding", `unsupported content-encoding: ${enc}`));
            }
            const declared = res.headers["content-length"] !== undefined ? Number(res.headers["content-length"]) : null;
            if (declared !== null && Number.isFinite(declared) && declared > o.maxResponseBytes) {
              res.resume();
              return fail(new SafeFetchError("response_too_large", `response exceeds ${o.maxResponseBytes} bytes`));
            }

            const rh = new Headers();
            for (let i = 0; i < res.rawHeaders.length; i += 2) {
              const k = res.rawHeaders[i];
              if (HOP_BY_HOP.has(k.toLowerCase())) continue;
              try {
                rh.append(k, res.rawHeaders[i + 1]);
              } catch {
                /* 無法放進 Headers 的怪異標頭直接略過 */
              }
            }

            const chunks = [];
            let total = 0;
            res.on("data", (c) => {
              total += c.length;
              if (total > o.maxResponseBytes) {
                res.destroy();
                return fail(new SafeFetchError("response_too_large", `response exceeds ${o.maxResponseBytes} bytes`));
              }
              chunks.push(c);
            });
            res.on("error", () => fail(new SafeFetchError("connection_failed", "response stream failed")));
            res.on("close", () => {
              if (!res.complete) fail(new SafeFetchError("connection_failed", "response was truncated"));
            });
            res.on("end", () => {
              clearTimeout(connectTimer);
              const noBody = method === "HEAD" || NULL_BODY.has(status);
              let response;
              try {
                response = new Response(noBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage || "", headers: rh });
              } catch (e) {
                return fail(new SafeFetchError("connection_failed", "invalid response", { cause: String(e?.message || e) }));
              }
              Object.defineProperty(response, "url", { value: url.href });
              resolve(response);
            });
          });

          if (bodyBuf) req.write(bodyBuf);
          req.end();
        })().catch(fail);
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onUserAbort);
    }
  };
}

/** 以預設設定建立的實例 */
const safeFetch = createSafeFetch();

module.exports = {
  createSafeFetch,
  safeFetch,
  SafeFetchError,
  isForbiddenAddress,
  classifyAddress,
  classifyHostname,
  validateUrl,
  createPinnedLookup,
  DEFAULTS,
};
