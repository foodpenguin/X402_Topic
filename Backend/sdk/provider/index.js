// sdk/provider/index.js
// 供應商端的付款中介層（Express 相容）與結算回報。參考實作：只依賴 ethers 與 Node 內建模組。
//
// 一個請求的處理：
//   沒有支付憑證 → 402，附上付款條件（x402 v2 的 PAYMENT-REQUIRED）。
//   有憑證       → 離線驗證使用者簽名與 Gateway 的圈存附署（附署者是否有效直接讀鏈上的 Vault，不問 Gateway），
//                  驗證會話金鑰的授權與這次呼叫的 Voucher，累計用量，執行服務，回簽票根（Receipt）。
// 憑證快到期（或額度用盡、閒置）時：簽一份 UsageReport 回報給 Gateway，並把回傳的結算證據包保存下來。
// Gateway 無法連線時，證據留在本地，結算寬限期過後可自行送鏈（settle.js／scripts/provider-settle.js）。
//
// 資料傳輸不經 Gateway：請求直接到供應商，Gateway 只在憑證簽發與結算回報時出現（直連模式）。
//
// 重要的不變條件：
//   - 同一張憑證只簽一份 UsageReport。簽出兩個不同金額是可被罰沒的雙簽，所以回報在簽名前先關閉會話，
//     並由 store 保證只保存一份（signOnce）；重試時重送同一份。
//   - 用量與票根在回應送出**之前**寫入 store；行程中途結束不會少記已提供的服務。
//   - 每個會話串行處理，Voucher 的序號檢查不會被並行請求繞過。行程之間則靠 store 的「比較後寫入」：
//     另一個行程已關閉會話時，這邊進行中的請求寫不進去，不計費也不回簽票根。
//   - **所有處理同一個供應商地址的行程必須共用同一個持久的 store。** store 遺失或各用各的時，
//     同一張憑證會被當成新的會話，可能對它簽出第二份不同金額的回報。
//
// 限制：回應會先緩衝再送出（需要對完整內容簽票根），不支援串流回應。必須掛在 body parser 之前。

"use strict";

const { ethers } = require("ethers");
const t = require("../common/types");
const credential = require("../common/credential");
const session = require("../common/session");
const e2ee = require("../common/e2ee");
const eip3009 = require("../common/eip3009");
const { MemoryStore, FileStore, StoreConflict } = require("./store");
const { selfSettle, SKIP, PERMANENT_MANDATE_REASONS, DEFAULTS: SETTLE_DEFAULTS } = require("./settle");
const { shortMessage } = require("../common/redact");
const { ALREADY_SETTLED, DEADLINE_PASSED } = SKIP;

const H = t.HEADERS;
const SETTLE_TX_KIND = "self-settle-tx";
// 不再改變的會話狀態：已在鏈上結算、已逾期
const TERMINAL = new Set(["SETTLED_ONCHAIN", "LAPSED"]);
const IO_ALERT_SECONDS = 300; // 自行結算的簽名或 store 讀寫錯誤：同一個行程最多每 5 分鐘告警一次

function readBody(req, limit) {
  if (Buffer.isBuffer(req.rawBody)) return Promise.resolve(req.rawBody);
  if (req._body || req.readableEnded) {
    return Promise.reject(Object.assign(new Error("request body was already consumed; mount the payment middleware before body parsers"), { status: 500 }));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** 把讀出的內容交給處理函式（中介層掛在 body parser 之前）；JSON 內容解析失敗時拋錯，這時 req._body 不設定 */
function attachBody(req, buf) {
  req.rawBody = buf;
  if (buf.length > 0 && String(req.headers["content-type"] || "").includes("json")) {
    req.body = JSON.parse(buf.toString("utf8"));
  } else if (req.body === undefined) {
    req.body = buf.length > 0 ? buf : {};
  }
  req._body = true; // 之後的 body parser 不再讀取
}

/** 待結算的會話：沒送成回報的（SELF_SETTLE）或已回報、等 Gateway 送鏈的（REPORTED），且有金額大於 0 的證據 */
const isPendingSettle = (s) => (s.status === "SELF_SETTLE" || s.status === "REPORTED") && !!s.evidence && BigInt(s.evidence.report.actualAmount) > 0n;

/**
 * 執行下游處理函式並緩衝它的回應：處理函式寫出的標頭與內容先攔下，交給 finalize 處理（簽票根、向 facilitator 結算等），
 * 再一起送出。finalize 拋錯時改送 onError 回傳的錯誤回應（不送出處理函式的內容）。處理函式逾時時送 504。
 * @param {(status:number, body:Buffer) => Promise<Buffer>} finalize
 * @param {(e:Error) => {status:number, body:object, headers?:object, removeHeaders?:string[]}} onError
 */
function runBuffered(req, res, next, { finalize, onError, timeoutMs }) {
  return new Promise((resolve) => {
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const push = (chunk, enc) => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== "function") {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof enc === "string" ? enc : "utf8"));
      }
    };
    let finished = false;
    // 處理函式可能直接呼叫 writeHead／flushHeaders 送出標頭：一併攔下，等 finalize 完成再一起送出
    const origWriteHead = res.writeHead.bind(res);
    const origFlushHeaders = res.flushHeaders ? res.flushHeaders.bind(res) : null;
    const restore = () => {
      res.write = origWrite;
      res.end = origEnd;
      res.writeHead = origWriteHead;
      if (origFlushHeaders) res.flushHeaders = origFlushHeaders;
    };
    res.writeHead = (status, a, b) => {
      res.statusCode = status;
      const headers = typeof a === "object" && a !== null ? a : b;
      if (headers && typeof headers === "object") {
        if (Array.isArray(headers)) for (let i = 0; i + 1 < headers.length; i += 2) res.setHeader(headers[i], headers[i + 1]);
        else for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      }
      return res;
    };
    res.flushHeaders = () => {};
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      // 先以原本的方法送出 504（end 內部會呼叫 writeHead），再把寫入相關的方法換成空操作：
      // 逾時後處理函式仍可能繼續寫入，不能讓它在已送出的回應上拋錯
      restore();
      if (!res.headersSent) {
        res.statusCode = 504;
        res.setHeader("Content-Type", "application/json");
        origEnd(JSON.stringify({ error: "handler_timeout" }));
      }
      const noop = () => res;
      res.write = () => true;
      res.end = noop;
      res.writeHead = noop;
      res.flushHeaders = () => {};
      res.setHeader = noop;
      res.removeHeader = () => {};
      resolve();
    }, timeoutMs);
    timer.unref?.();

    res.write = (chunk, enc, cb) => {
      push(chunk, enc);
      const done = typeof enc === "function" ? enc : cb;
      if (done) done();
      return true;
    };
    res.end = (chunk, enc) => {
      if (finished) return res;
      finished = true;
      clearTimeout(timer);
      push(chunk, enc);
      finalize(res.statusCode, Buffer.concat(chunks)).then(
        (out) => {
          res.setHeader("Content-Length", out.length);
          restore();
          origEnd(out);
          resolve();
        },
        (e) => {
          const r = onError(e);
          restore();
          // 一定要結束回應
          try {
            if (!res.headersSent) {
              res.statusCode = r.status;
              for (const h of r.removeHeaders || []) res.removeHeader(h);
              for (const [k, v] of Object.entries(r.headers || {})) res.setHeader(k, v);
              const msg = Buffer.from(JSON.stringify(r.body));
              res.setHeader("Content-Type", "application/json");
              res.setHeader("Content-Length", msg.length);
              origEnd(msg);
            } else {
              origEnd();
            }
          } catch {
            res.destroy();
          }
          resolve();
        }
      );
      return res;
    };
    next();
  });
}

/**
 * @param {object} o
 * @param {import('ethers').Wallet} o.wallet      供應商金鑰：簽票根與用量回報（不需要連上 RPC）
 * @param {number} o.chainId
 * @param {string} o.vault
 * @param {string} o.usdc
 * @param {import('ethers').Provider} o.rpc       讀鏈上的 Vault（附署者是否有效、是否已結算）
 * @param {bigint|string|number|((req:any)=>bigint|Promise<bigint>)} o.price  每次呼叫的價格（USDC 最小單位）
 * @param {string} [o.gatewayUrl]                 Gateway 的 API 位址（含 /v1）；省略時不回報，全部走自行結算
 * @param {object} o.store                        持久的 store（FileStore 或自己的實作；介面見 store.js）。必填
 * @param {boolean} [o.allowMemoryStore]          測試用：沒有給 store 時使用記憶體（行程結束即遺失，不可用於真實收款）
 * @param {string} [o.exitManager]                ExitManager 位址（選填，不設定就不讀）。設定時，新憑證首次出現時讀鏈確認付款帳戶（auth.user）沒有進行中的 Exit，
 *                                                有就拒絕（`payer_exit_active`）；誠實的 Gateway 本來就不會對這種帳戶簽發憑證，這是不必信任 Gateway 的自行核對。讀不到鏈時回 503，不接單
 * @param {number|null} [o.maxCredentialTtlSeconds=3600]  憑證的 expiresAt 不得晚於 now + 這個值 + 時鐘誤差（300 秒），否則拒絕（`ttl_too_long`）；離線檢查，不需要 RPC。
 *                                                預設等於 Vault.MAX_MACAROON_TTL；傳 null 關閉。期限更長的憑證，結算期限可能晚於付款帳戶 Exit 的 claimableAt，Exit 挑戰保護不到它
 * @param {boolean} [o.requireSession=true]       要求會話協議；false 時也接受單純的持有者憑證
 * @param {boolean} [o.delegatedSigners=false]    接受「委派簽名」的憑證（支出委託；協議規格 v3 §5、§15）：
 *                                                LockAuthorization 由 Vault 上登記的委派金鑰（而不是擁有者）簽名，擁有者只簽過 SpendingMandate。
 *                                                開啟時 402 的 extra 會宣告 `delegatedSigners: true`（代理只對有宣告的供應商使用委託憑證），
 *                                                驗證時改以 `delegation: "allow"` 還原簽名者，並讀鏈確認簽名者是已登記的委派金鑰且委託可用
 *                                                （checkOnChain 的 delegated 分支；注入自己的 checkOnChain 時必須自己處理 `delegated`，否則任何人簽的憑證都會被接受）。
 *                                                這是輔助判斷：額度與撤銷在驗證之後仍可能改變，結算失敗的損失由供應商承擔。預設關閉：行為與沒有委託功能時完全相同
 * @param {string} [o.e2eePrivateKey]             X25519 私鑰；提供時接受加密的請求
 * @param {boolean} [o.requireE2ee=false]
 * @param {number} [o.suggestedCalls=10]          402 回應中建議的圈存額度（extra.suggestedCommitment）= 價格 × 這個數字
 * @param {number} [o.maxTimeoutSeconds=600]      402 回應的 maxTimeoutSeconds
 * @param {string} [o.description]                402 回應的 resource.description
 * @param {object} [o.exact]                      另外接受 x402 標準的 `exact` scheme（EIP-3009，款項直接轉給收款方、不經過 Vault）。
 *                                                省略時只接受 settle402-batch
 * @param {string} o.exact.facilitatorUrl                      facilitator 的位址（POST {url}/verify、{url}/settle），例如 Gateway 的 .../v1/x402
 * @param {string} [o.exact.payTo]                             收款地址；預設是供應商自己的地址
 * @param {number} [o.exact.maxTimeoutSeconds=300]             402 回應的 maxTimeoutSeconds（客戶端以此設定授權的 validBefore）
 * @param {number} [o.exact.timeoutMs=30000]                   呼叫 facilitator 的逾時（settle 會等交易確認）
 * @param {{name:string, version:string}} [o.exact.domain]     USDC 的 EIP-712 name／version；省略時讀鏈（以 DOMAIN_SEPARATOR 核對）
 * @param {number} [o.reportTimeoutMs=10000]      向 Gateway 回報用量的逾時
 * @param {number} [o.maxBodyBytes=1048576]       請求內容的上限
 * @param {number} [o.handlerTimeoutMs=60000]     處理函式的逾時（逾時回 504，不計費）
 * @param {Function} [o.logger]                   (level, msg, fields) => void
 * @param {Function} [o.fetch]                    測試用：替換 fetch
 * @param {Function} [o.checkOnChain]             測試用：替換鏈上核對（附署者是否有效、是否已結算）
 * @param {Function} [o.selfSettle]               測試用：替換自行結算
 * @param {number} [o.closeBeforeExpirySeconds=60] 憑證到期前多久停止接單並回報
 * @param {number} [o.idleCloseSeconds=0]         閒置多久後回報（0 = 不因閒置而回報）
 * @param {object} [o.autoSettle]                 期限前自動自行結算（由 reporter 的巡檢執行）。省略時不會自動送鏈，必須自己呼叫 settleOnChain
 * @param {import('ethers').Signer} o.autoSettle.wallet        付 gas 的帳戶（已連上 RPC）；不必是供應商本人
 * @param {number} [o.autoSettle.delaySeconds=60]              結算寬限期結束後多久開始送（結算寬限期內留給 Gateway）
 * @param {number} [o.autoSettle.retrySeconds=300]             沒送成或結果未知時，多久後再試（必須大於等待收據的逾時）
 * @param {object} [o.autoSettle.limits]                       覆寫 settle.js 的 DEFAULTS（每批 gas／位元組上限、等待逾時、提高手續費的時機與上限）
 * @param {{grace:number, selfSettleWindow:number}} [o.autoSettle.windows]  結算寬限期與自行結算窗口（秒）；省略時讀鏈上的 Vault
 * @param {()=>number} [o.now]                    Unix 秒；測試用
 */
function createProvider(o) {
  const wallet = o.wallet;
  const ctx = { chainId: Number(o.chainId), vault: ethers.getAddress(o.vault) };
  const usdc = ethers.getAddress(o.usdc);
  const network = `eip155:${ctx.chainId}`;
  if (!o.store && !o.allowMemoryStore) {
    throw new Error("a durable session store is required (pass store: new FileStore(dir)); use allowMemoryStore: true only in tests");
  }
  const store = o.store || new MemoryStore();
  const checkOnChain = o.checkOnChain || credential.checkOnChain; // 測試可替換；預設直接讀鏈上的 Vault
  const exitManager = o.exitManager ? ethers.getAddress(o.exitManager) : null;
  const checkExit = o.checkExit || credential.checkExit; // 測試可替換
  const maxTtl = o.maxCredentialTtlSeconds === undefined ? credential.MAX_MACAROON_TTL : o.maxCredentialTtlSeconds;
  const reportTimeoutMs = o.reportTimeoutMs ?? 10000;
  const now = o.now || (() => Math.floor(Date.now() / 1000));
  const doFetch = o.fetch || fetch;
  const requireSession = o.requireSession !== false;
  const delegatedSigners = o.delegatedSigners === true;
  const closeBefore = o.closeBeforeExpirySeconds ?? 60;
  const idleClose = o.idleCloseSeconds ?? 0;
  const autoSettle = o.autoSettle || null;
  if (autoSettle && !(autoSettle.wallet && autoSettle.wallet.provider)) throw new Error("autoSettle.wallet is required (a signer connected to an RPC; it pays the gas)");
  const settleDelay = autoSettle?.delaySeconds ?? 60;
  const settleRetry = autoSettle?.retrySeconds ?? 300;
  const settleLimits = autoSettle?.limits || {};
  // 送出後等待收據的時間必須短於認領期限：否則還在等的時候，認領就過期、被下一輪（或另一個行程）重新認領再送一次
  if (autoSettle && Number(settleLimits.waitTimeoutMs ?? SETTLE_DEFAULTS.waitTimeoutMs) >= settleRetry * 1000) {
    throw new Error("autoSettle.retrySeconds must be longer than the receipt wait timeout (limits.waitTimeoutMs)");
  }
  const doSelfSettle = o.selfSettle || selfSettle; // 測試可替換
  const maxBody = o.maxBodyBytes ?? 1024 * 1024;
  const handlerTimeoutMs = o.handlerTimeoutMs ?? 60000;
  const e2eePublicKey = o.e2eePrivateKey ? e2ee.publicKeyOf(o.e2eePrivateKey) : null;
  const log = o.logger || (() => {});
  const priceOf = async (req) => BigInt(typeof o.price === "function" ? await o.price(req) : o.price);

  // x402 標準 exact scheme：驗證與結算交給 facilitator；款項由 USDC 依付款人的簽名直接轉給 payTo
  const exact = o.exact || null;
  if (exact && !exact.facilitatorUrl) throw new Error("exact.facilitatorUrl is required");
  const exactPayTo = exact ? ethers.getAddress(exact.payTo || wallet.address) : null;
  const exactTimeoutMs = exact?.timeoutMs ?? 30000;
  let exactDomain = exact?.domain ? { name: exact.domain.name, version: exact.domain.version } : null;
  let exactDomainTried = 0;
  /** USDC 的 name／version（客戶端簽 TransferWithAuthorization 需要）。讀不到時這一次的 402 不提供 exact，稍後再試 */
  async function loadExactDomain() {
    if (!exact || exactDomain || Date.now() - exactDomainTried < 30000) return;
    exactDomainTried = Date.now();
    try {
      const d = await eip3009.usdcDomain(o.rpc, usdc, ctx.chainId);
      exactDomain = { name: d.name, version: d.version };
    } catch (e) {
      log("error", "could not read the USDC EIP-712 domain; exact is not offered for now", { error: shortMessage(e) });
    }
  }

  /** 付 gas 帳戶的地址（測試注入的替身可能沒有 getAddress） */
  async function _addressOf(signer) {
    return signer && typeof signer.getAddress === "function" ? signer.getAddress() : null;
  }

  /**
   * 自行結算的在途交易紀錄（settle.js 的 pendingTx 介面），保存在同一個 store：行程重啟或另一個共用 store 的行程
   * 都能接續同一筆交易（查收據、以同一個 nonce 提高手續費），不會在等待時另送一筆。每個付 gas 的帳戶一筆。
   * 以版本號比較後寫入；store 沒有刪除，結案時寫入 cleared。
   */
  function _pendingTxStore(gasAddress) {
    const id = ethers.id(`x402:self-settle-tx:${ctx.chainId}:${ctx.vault.toLowerCase()}:${gasAddress.toLowerCase()}`);
    let seen = 0;
    return {
      async load() {
        const r = await store.get(id);
        seen = r ? r._v || 0 : 0;
        return r && !r.cleared ? r : null;
      },
      async save(rec) {
        const next = { ...rec, kind: SETTLE_TX_KIND, _v: seen };
        await store.put(id, next);
        seen = next._v;
        rec._v = seen;
      },
      async clear() {
        const next = { kind: SETTLE_TX_KIND, cleared: true, clearedAt: now(), _v: seen };
        await store.put(id, next);
        seen = next._v;
      },
    };
  }

  // 每個會話一條佇列
  const locks = new Map();
  function withLock(id, fn) {
    const prev = locks.get(id) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    locks.set(id, tail);
    tail.then(() => {
      if (locks.get(id) === tail) locks.delete(id);
    });
    return next;
  }

  /** exact 的付款條件（402 的 accepts 項目，也是交給 facilitator 的 paymentRequirements） */
  function exactRequirement(price) {
    return {
      scheme: t.EXACT_SCHEME,
      network,
      asset: usdc,
      payTo: exactPayTo,
      amount: price.toString(),
      maxTimeoutSeconds: exact.maxTimeoutSeconds ?? 300,
      extra: { name: exactDomain.name, version: exactDomain.version },
    };
  }

  /** x402 v2 的付款條件 */
  function requirements(req, price, error) {
    const accepts = [
      {
        scheme: t.SCHEME,
        network,
        asset: usdc,
        payTo: wallet.address,
        // x402 v2：amount 是這次請求的價格。圈存一次可以涵蓋多次呼叫，建議的圈存額在 extra.suggestedCommitment；
        // 實際扣款是用量回報的金額，未用完的部分在結算時釋放
        amount: price.toString(),
        maxTimeoutSeconds: o.maxTimeoutSeconds ?? 600,
        extra: {
          vault: ctx.vault,
          commitmentModel: "capital-backed",
          pricePerCall: price.toString(),
          suggestedCommitment: (price * BigInt(o.suggestedCalls ?? 10)).toString(),
          session: { required: requireSession },
          // 支出委託：宣告接受委託憑證。沒有宣告的供應商，代理不會對它使用委託憑證（規格 v3 §5.1）
          ...(delegatedSigners ? { delegatedSigners: true } : {}),
          // 公鑰僅供參考：使用者必須以鏈上 Registry 登記的公鑰為準
          e2ee: e2eePublicKey ? { alg: "X25519-HKDF-SHA256-AES-256-GCM", publicKey: e2eePublicKey, required: !!o.requireE2ee } : null,
          gateway: o.gatewayUrl || null,
        },
      },
    ];
    if (exact && exactDomain) accepts.push(exactRequirement(price));
    return {
      x402Version: t.X402_VERSION,
      error,
      resource: { url: req.originalUrl || req.url, description: o.description || "", mimeType: "application/json" },
      accepts,
    };
  }

  function reject(req, res, status, reason, price) {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    let body = { error: reason };
    if (status === 402) {
      body = requirements(req, price, reason);
      res.setHeader(H.PAYMENT_REQUIRED, t.encodeHeader(body));
    }
    res.end(JSON.stringify(body));
  }

  /**
   * 公開的付款設定（掛在網域根目錄的 PAYMENT_INFO_PATH；端點帶路徑時也可以掛在端點路徑底下）：不必付款就能讀，
   * 讓 Gateway 與代理在呼叫付費端點之前，知道這個供應商接受哪些付款方式、是否接受委託憑證。
   * 內容與 402 的宣告來自同一份設定；不含價格（價格依路徑而定，以 402 為準）。
   */
  function paymentInfo(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("Allow", "GET, HEAD");
      return res.end();
    }
    const body = {
      x402Version: t.X402_VERSION,
      provider: wallet.address,
      network,
      vault: ctx.vault,
      asset: usdc,
      schemes: exact ? [t.SCHEME, t.EXACT_SCHEME] : [t.SCHEME],
      delegatedSigners,
      session: { required: requireSession },
    };
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.end(req.method === "HEAD" ? undefined : JSON.stringify(body));
  }

  const header = (req, name) => req.headers[name.toLowerCase()];

  /** 呼叫 facilitator（POST {facilitatorUrl}/{op}）；網路錯誤、逾時或非 2xx 時拋錯 */
  async function facilitator(op, payment, requirement) {
    const url = `${exact.facilitatorUrl.replace(/\/+$/, "")}/${op}`;
    const r = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x402Version: t.X402_VERSION, paymentPayload: payment, paymentRequirements: requirement }),
      signal: AbortSignal.timeout(exactTimeoutMs),
    });
    if (!r.ok) throw new Error(`facilitator ${op} returned HTTP ${r.status}`);
    return r.json();
  }

  /**
   * exact：facilitator 驗證 → 執行服務（緩衝回應）→ 服務成功才 settle；settle 成功才送出回應，否則回 402、不交付內容。
   * 沒有會話、票根與 store：款項在 settle 時即轉帳完成（x402 的 authorization flow）。
   * settle 回 settlement_pending 時（交易已廣播、尚未確認）也不交付：一份授權只換一次交付，同一份 payment 重送會被 facilitator 以
   * duplicate_settlement 拒絕；客戶端要取得內容必須簽新的授權（與官方 x402 的 authorization flow 相同）。
   */
  async function handleExact(req, res, next, payment, price) {
    if (!exact || !exactDomain) return reject(req, res, 402, "unsupported_scheme", price);
    const requirement = exactRequirement(price);
    // 與 settle402-batch 相同：中介層掛在 body parser 之前，由這裡讀出並解析內容交給處理函式
    let body;
    try {
      body = await readBody(req, maxBody);
    } catch (e) {
      return reject(req, res, e.status || 400, e.message, price);
    }
    try {
      attachBody(req, body);
    } catch {
      return reject(req, res, 400, "malformed_json", price);
    }
    let v;
    try {
      v = await facilitator("verify", payment, requirement);
    } catch (e) {
      log("error", "facilitator verify failed", { error: shortMessage(e) });
      return reject(req, res, 503, "facilitator_unavailable", price);
    }
    if (!v || v.isValid !== true) return reject(req, res, 402, (v && v.invalidReason) || "invalid_payment", price);
    req.x402 = { scheme: t.EXACT_SCHEME, payer: v.payer, price };

    await runBuffered(req, res, next, {
      timeoutMs: handlerTimeoutMs,
      finalize: async (status, body) => {
        if (status < 200 || status >= 400) return body; // 服務失敗：不收款
        let r;
        try {
          r = await facilitator("settle", payment, requirement);
        } catch (e) {
          throw Object.assign(new Error(shortMessage(e)), { settle: { success: false, errorReason: "facilitator_unavailable", transaction: "", network } });
        }
        if (!r || r.success !== true) throw Object.assign(new Error((r && r.errorReason) || "settlement_failed"), { settle: r || null });
        res.setHeader(H.PAYMENT_RESPONSE, t.encodeHeader({ success: true, transaction: r.transaction, network: r.network || network, payer: r.payer || v.payer }));
        return body;
      },
      onError: (e) => {
        const reason = e.message || "settlement_failed";
        log("warn", "exact settlement did not complete; the response was withheld", { reason, transaction: e.settle?.transaction || "" });
        const body = requirements(req, price, reason);
        const headers = { [H.PAYMENT_REQUIRED]: t.encodeHeader(body) };
        if (e.settle) headers[H.PAYMENT_RESPONSE] = t.encodeHeader({ ...e.settle, success: false });
        return { status: 402, headers, body };
      },
    });
  }

  async function handle(req, res, next) {
    const price = await priceOf(req);
    await loadExactDomain();
    const raw = header(req, H.PAYMENT_SIGNATURE);
    if (!raw) return reject(req, res, 402, "payment_required", price);
    const payment = t.decodeHeader(raw);
    if (payment?.accepted?.scheme === t.EXACT_SCHEME) return handleExact(req, res, next, payment, price);
    const macaroonId = payment?.payload?.authorization?.macaroonId;
    if (!payment || !t.isBytes32(macaroonId)) return reject(req, res, 402, "malformed_payment", price);
    const id = macaroonId.toLowerCase();

    let body;
    try {
      body = await readBody(req, maxBody);
    } catch (e) {
      return reject(req, res, e.status || 400, e.message, price);
    }
    const path = req.originalUrl || req.url;

    return withLock(id, async () => {
      // ── 憑證 ──
      let s = await store.get(id);
      if (!s) {
        const v = credential.verifyPaymentPayload(payment, {
          provider: wallet.address,
          chainId: ctx.chainId,
          vault: ctx.vault,
          asset: usdc,
          minCap: price,
          now: now(),
          delegation: delegatedSigners ? "allow" : "reject",
          maxTtlSeconds: maxTtl,
        });
        if (!v.ok) return reject(req, res, 402, v.reason, price);
        let oc;
        try {
          oc = await checkOnChain(o.rpc, ctx.vault, v);
        } catch {
          // 讀不到鏈上狀態時不接單：無法確認附署者是否有效
          return reject(req, res, 503, "chain_unavailable", price);
        }
        if (!oc.ok) return reject(req, res, 402, oc.reason, price);
        if (exitManager) {
          let ex;
          try {
            ex = await checkExit(o.rpc, exitManager, v.payer);
          } catch {
            return reject(req, res, 503, "chain_unavailable", price);
          }
          if (!ex.ok) return reject(req, res, 402, ex.reason, price);
        }
        s = {
          macaroonId: id,
          payer: v.payer, // auth.user：被扣款的帳戶
          signer: v.signer, // LockAuthorization 的簽名者；委派簽名時是委派金鑰，會話授權也必須由它簽（規格 v3 §15）
          delegated: v.delegated,
          mandateHash: (oc.mandate && oc.mandate.hash) || null,
          maxCap: v.maxCap.toString(),
          expiresAt: v.expiresAt,
          attester: v.attester,
          payment,
          sessionKey: null,
          sessionExpiresAt: null,
          sessionGrant: null,
          seq: "0",
          used: "0",
          calls: 0,
          lastVoucher: null,
          lastReceipt: null,
          status: "OPEN",
          signedReport: null,
          evidence: null,
          reportResult: null,
          createdAt: now(),
          lastActivity: now(),
        };
        await store.put(id, s);
      } else if (
        payment.payload.signature !== s.payment.payload.signature ||
        payment.payload.gatewayAttestation !== s.payment.payload.gatewayAttestation
      ) {
        // 同一個 ID 但內容不同的 payload：不沿用既有會話
        return reject(req, res, 402, "payment_mismatch", price);
      }
      if (s.status !== "OPEN") return reject(req, res, 402, "session_closed", price);
      // 到期前保留時間給用量回報（Gateway 在到期後只多等一段回報期限）
      if (now() >= s.expiresAt - closeBefore) return reject(req, res, 402, "credential_expiring", price);

      // ── 會話金鑰與 Voucher ──
      const voucherHeader = header(req, H.VOUCHER);
      let seq;
      let cumulative;
      let voucherEnvelope = null;
      // 會話金鑰一旦綁定，之後每次呼叫都必須有 Voucher（即使供應商設定為也接受持有者憑證）：
      // 否則看得到憑證的轉送者可以不帶 Voucher 直接使用
      if (voucherHeader || requireSession || s.sessionKey) {
        if (!s.sessionKey) {
          const grant = t.decodeHeader(header(req, H.SESSION));
          if (!grant) return reject(req, res, 402, "session_required", price);
          // 簽名者必須等於憑證的簽名者（舊版保存的會話沒有 signer 欄位，一律是擁有者本人簽的，退回 payer）
          const g = session.verifySessionKey(ctx, grant, { signer: s.signer || s.payer, macaroonId: id, now: now() });
          if (!g.ok) return reject(req, res, 402, g.reason, price);
          s.sessionKey = g.sessionKey;
          s.sessionExpiresAt = g.expiresAt;
          s.sessionGrant = grant;
        }
        if (now() >= s.sessionExpiresAt) return reject(req, res, 402, "session_expired", price);
        voucherEnvelope = t.decodeHeader(voucherHeader);
        if (!voucherEnvelope) return reject(req, res, 402, "voucher_required", price);
        const v = session.verifyVoucher(ctx, voucherEnvelope, {
          macaroonId: id,
          sessionKey: s.sessionKey,
          lastSeq: BigInt(s.seq),
          lastCumulative: BigInt(s.used),
          price,
          maxCap: BigInt(s.maxCap),
          requestHash: session.requestHash(req.method, path, body),
        });
        if (!v.ok) return reject(req, res, 402, v.reason, price);
        seq = v.seq;
        cumulative = v.cumulativeAmount;
      } else {
        // 單純的持有者憑證：供應商自己累計
        seq = BigInt(s.seq) + 1n;
        cumulative = BigInt(s.used) + price;
        if (cumulative > BigInt(s.maxCap)) return reject(req, res, 402, "cap_exhausted", price);
      }

      // ── 內容（必要時解密）──
      const aadContext = { macaroonId: id, seq: seq.toString(), method: req.method, path };
      const contentType = String(header(req, "content-type") || "");
      let responseKey = null;
      let plain = body;
      if (contentType.startsWith(t.E2EE_CONTENT_TYPE)) {
        if (!o.e2eePrivateKey) return reject(req, res, 415, "e2ee_not_supported", price);
        try {
          const opened = e2ee.openRequest(o.e2eePrivateKey, JSON.parse(body.toString("utf8")), aadContext);
          plain = opened.plaintext;
          responseKey = opened.responseKey;
        } catch {
          // 密文、金鑰或脈絡（憑證、序號、路徑）不符：不執行服務，也不計費
          return reject(req, res, 400, "e2ee_decrypt_failed", price);
        }
        req.headers["content-type"] = "application/json";
      } else if (o.requireE2ee) {
        return reject(req, res, 400, "e2ee_required", price);
      }
      try {
        attachBody(req, plain);
      } catch {
        return reject(req, res, 400, "malformed_json", price);
      }
      req.x402 = { payer: s.payer, signer: s.signer || s.payer, delegated: !!s.delegated, macaroonId: id, seq: Number(seq), cumulativeAmount: cumulative, price, e2ee: !!responseKey };

      // ── 執行服務：緩衝回應，成功才計費並回簽票根 ──
      await runBuffered(req, res, next, {
        timeoutMs: handlerTimeoutMs,
        finalize: async (status, body) => {
          let out = body;
          if (responseKey) {
            out = Buffer.from(JSON.stringify(e2ee.sealResponse(responseKey, out, aadContext, status)), "utf8");
            res.setHeader("Content-Type", t.E2EE_CONTENT_TYPE);
            res.removeHeader("ETag");
          }
          if (status >= 200 && status < 400) {
            const receipt = await session.signReceipt(wallet, ctx, {
              macaroonId: id,
              seq,
              cumulativeAmount: cumulative,
              responseHash: session.responseHash(status, out),
            });
            s.seq = seq.toString();
            s.used = cumulative.toString();
            s.calls += 1;
            s.lastPrice = price.toString();
            s.lastVoucher = voucherEnvelope;
            s.lastReceipt = receipt;
            s.lastActivity = now();
            // 先保存，再把回應交出去。另一個行程已動過這個會話（例如已關閉並回報）時寫不進去：這次呼叫不計費
            await store.put(id, s);
            res.setHeader(H.RECEIPT, t.encodeHeader(receipt));
            res.setHeader(
              H.PAYMENT_RESPONSE,
              t.encodeHeader({
                success: true,
                network,
                payer: s.payer,
                transaction: "", // 價值在之後的批次結算上鏈時移轉
                extra: { macaroonId: id, seq: seq.toString(), cumulativeAmount: cumulative.toString(), settlement: "deferred" },
              })
            );
          }
          return out;
        },
        onError: (e) => {
          const conflict = e instanceof StoreConflict;
          if (!conflict) log("error", "response finalization failed", { macaroonId: id, error: e.message });
          // 沒有票根、沒有計費
          return { status: conflict ? 409 : 500, removeHeaders: [H.RECEIPT, H.PAYMENT_RESPONSE], body: { error: conflict ? "session_conflict" : "internal_error" } };
        },
      });
    });
  }

  function middleware(req, res, next) {
    handle(req, res, next).catch((e) => {
      log("error", "payment middleware failed", { error: e.message });
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "internal_error" }));
      }
    });
  }

  // ── 用量回報與結算證據 ──────────────────────

  async function _report(s) {
    if (!o.gatewayUrl) return false;
    let res;
    try {
      res = await doFetch(`${o.gatewayUrl}/provider/report`, {
        method: "POST",
        signal: AbortSignal.timeout(reportTimeoutMs), // 回報期間持有會話鎖：不能無限期等待
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          macaroonId: s.macaroonId,
          actualAmount: s.signedReport.report.actualAmount,
          reportedAt: Number(s.signedReport.report.reportedAt),
          providerSignature: s.signedReport.providerSignature,
        }),
      });
    } catch (e) {
      s.lastReportError = `gateway unreachable: ${e.message}`;
      return false;
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* 非 JSON 回應 */
    }
    if (res.ok && body && body.success) {
      // Gateway 回傳的證據包含結算附署：結算寬限期內就能自行送鏈。
      // 只採用附署本身，其餘沿用本地依收到的憑證與自己簽的回報組出的證據（不讓外部回應改寫收款依據）
      const ge = body.evidence;
      if (
        ge &&
        typeof ge.settlementAttestation === "string" &&
        String(ge.macaroonId).toLowerCase() === s.macaroonId &&
        ge.providerSignature === s.signedReport.providerSignature &&
        ge.report &&
        String(ge.report.actualAmount) === s.signedReport.report.actualAmount
      ) {
        s.evidence = { ...s.evidence, settlementAttestation: ge.settlementAttestation };
      }
      s.reportResult = {
        settledAmount: body.settledAmount,
        onChainStatus: body.onChainStatus,
        selfSettleAfter: body.selfSettleAfter,
        settleDeadline: body.settleDeadline,
      };
      s.status = "REPORTED";
      s.lastReportError = null;
      return true;
    }
    s.lastReportError = `gateway responded ${res.status}${body && body.code ? ` (${body.code})` : ""}`;
    // 4xx（429 除外）：Gateway 不接受這份回報（例如回報窗口已過）。重送不會改變結果；保留本地證據自行結算
    if (res.status >= 400 && res.status < 500 && res.status !== 429) s.reportRejected = true;
    return false;
  }

  /**
   * 關閉會話並回報用量。可重複呼叫：已簽的回報只會重送，不會重簽。
   * @returns {Promise<object|null>} 更新後的會話紀錄
   */
  function close(macaroonId) {
    const id = macaroonId.toLowerCase();
    return withLock(id, async () => {
      let s = await store.get(id);
      if (!s) return null;
      // 先關閉再簽：關閉後不再接受新的呼叫，簽出的金額就是最終金額。
      // 寫入衝突表示另一個行程剛動過這個會話（多了一次呼叫，或也在關閉）：重讀後再試
      for (let i = 0; s.status === "OPEN"; i++) {
        s.status = "CLOSED";
        try {
          await store.put(id, s);
        } catch (e) {
          if (!(e instanceof StoreConflict) || i >= 5) throw e;
          s = await store.get(id);
        }
      }
      if (!s.signedReport) {
        // 這張憑證唯一的一份回報：別的行程已簽過時採用它的，這裡簽的那份直接丟棄、不會送出
        const used = s.used;
        const signed = await store.signOnce(id, () => credential.signUsageReport(wallet, ctx, { macaroonId: id, actualAmount: used, reportedAt: now() }));
        s = await _update(id, (cur) => {
          cur.signedReport = signed;
          cur.evidence = credential.buildEvidence(cur.payment, ctx, signed, null);
        });
      }
      if ((s.status === "CLOSED" || s.status === "SELF_SETTLE") && !s.reportRejected) {
        const draft = JSON.parse(JSON.stringify(s));
        const ok = await _report(draft);
        s = await _update(id, (cur) => {
          for (const k of ["evidence", "reportResult", "lastReportError", "reportRejected"]) if (draft[k] !== undefined) cur[k] = draft[k];
          // 另一個共用 store 的行程可能已把它標為終態（已在鏈上結算或已逾期）：不改回待結算
          if (!TERMINAL.has(cur.status)) cur.status = ok ? "REPORTED" : "SELF_SETTLE"; // 沒送成時證據已在本地；Gateway 恢復後 tick() 會再試
        });
      }
      return s;
    });
  }

  /** 讀取 → 修改 → 寫入；遇到寫入衝突時重讀再套用（只用於不會改變用量的欄位） */
  async function _update(id, mutate) {
    for (let i = 0; ; i++) {
      const cur = await store.get(id);
      mutate(cur);
      try {
        await store.put(id, cur);
        return cur;
      } catch (e) {
        if (!(e instanceof StoreConflict) || i >= 5) throw e;
      }
    }
  }

  /** store 裡的會話紀錄（排除自行結算的在途交易紀錄） */
  async function sessions() {
    return (await store.list()).filter((r) => r && r.kind !== SETTLE_TX_KIND);
  }

  /**
   * 巡一輪：該回報的會話回報，之前沒送成的重送。上一輪還沒結束時略過這一輪：
   * 自行結算可能在等收據，重入會讓同一批憑證被重新認領、再送一次。
   */
  let ticking = false;
  async function tick() {
    if (ticking) return { skipped: true };
    ticking = true;
    try {
      return await _tick();
    } finally {
      ticking = false;
    }
  }

  async function _tick() {
    const out = { closed: 0, reported: 0, pending: 0 };
    for (const s of await sessions()) {
      const t0 = now();
      // 到期前、閒置過久，或剩餘額度已不足以再服務一次
      const exhausted = s.calls > 0 && BigInt(s.maxCap) - BigInt(s.used) < BigInt(s.lastPrice || "0");
      const due = s.status === "OPEN" && (t0 >= s.expiresAt - closeBefore || (idleClose > 0 && t0 - s.lastActivity >= idleClose) || exhausted);
      const retry = s.status === "CLOSED" || (s.status === "SELF_SETTLE" && !s.reportRejected && !!o.gatewayUrl);
      if (!due && !retry) continue;
      const r = await close(s.macaroonId);
      if (due) out.closed++;
      if (r.status === "REPORTED") out.reported++;
      else out.pending++;
    }
    if (autoSettle) {
      // 送鏈失敗不影響回報；佔用的時間戳已寫入 store，retrySeconds 之後再試
      out.autoSettle = await _autoSettle().catch((e) => {
        const error = shortMessage(e); // RPC 網址可能帶有金鑰，不寫進日誌
        log("error", "auto self-settle failed; will retry", { error });
        return { error };
      });
    }
    return out;
  }

  let _windows = autoSettle?.windows || null;
  async function settleWindows() {
    if (!_windows) {
      const v = new ethers.Contract(ctx.vault, ["function SETTLEMENT_GRACE() view returns (uint256)", "function SELF_SETTLE_WINDOW() view returns (uint256)"], autoSettle.wallet.provider);
      const [grace, selfSettleWindow] = await Promise.all([v.SETTLEMENT_GRACE(), v.SELF_SETTLE_WINDOW()]);
      _windows = { grace: Number(grace), selfSettleWindow: Number(selfSettleWindow) };
    }
    return _windows;
  }

  /**
   * 自行結算窗口開始後，把鏈上還沒結算的憑證自己送上鏈。
   * 結算寬限期內不送：那段時間由 Gateway 的批次結算處理（沒有回報成功的憑證此時也還不能送）。結算寬限期一過仍未上鏈，
   * 代表 Gateway 沒有送（停機、積壓或拒絕回報）；自行結算窗口只有固定的長度，錯過就收不到這筆款項。
   * 多個行程共用 store 時，以寫入 store 的時間戳佔用，同一張憑證在 retrySeconds 內只有一個行程送。
   */
  let lastIoAlertAt = null;
  async function _autoSettle() {
    const out = { posted: 0, applied: 0, alreadySettled: 0, lapsed: 0, tx: null };
    const { grace } = await settleWindows();
    const t0 = now();
    const idle = (s) => !(s.settleAttemptAt && t0 - s.settleAttemptAt < settleRetry);
    const due = (await sessions()).filter((s) => isPendingSettle(s) && idle(s) && t0 >= Number(s.expiresAt) + grace + settleDelay);
    const mine = new Set();
    for (const s of due) {
      let claimed = false;
      await withLock(s.macaroonId, () =>
        _update(s.macaroonId, (cur) => {
          claimed = isPendingSettle(cur) && idle(cur);
          if (claimed) cur.settleAttemptAt = t0;
        })
      );
      if (claimed) mine.add(s.macaroonId);
    }
    // 上一輪留下的在途交易：即使這一輪沒有新認領的憑證，也要先查收據、必要時提高手續費
    const gasAddress = await _addressOf(autoSettle.wallet);
    const inflight = gasAddress ? await _pendingTxStore(gasAddress).load() : null;
    if (inflight) for (const id of inflight.items) mine.add(id.toLowerCase());
    if (mine.size === 0) return out;
    const r = await settleOnChain(autoSettle.wallet, { only: mine });
    out.posted = r.posted;
    out.applied = r.applied;
    out.tx = r.tx;
    out.alreadySettled = r.items.filter((i) => i.reason === ALREADY_SETTLED).length;
    out.lapsed = r.items.filter((i) => i.reason === DEADLINE_PASSED).length;
    if (r.pending) out.pending = r.pending.hash;
    if (r.posted > 0) log("info", "self-settled on-chain", { tx: r.tx, txs: (r.txs || []).map((x) => x.hash), posted: r.posted, applied: r.applied, rejected: r.rejected });
    if (r.pending) log("info", "self-settle transaction still pending; will check again next round", { tx: r.pending.hash, items: r.pending.items.length, lastError: r.pending.lastError || undefined });
    // 手續費到上限、替換交易被節點拒絕：交易仍在途，但可能要人處理（提高上限或補足 gas）
    for (const a of r.alerts || []) log("warn", `self-settle: ${a.type}`, a);
    if (r.alerts && r.alerts.length) out.alerts = r.alerts;
    // 簽名或 pendingTx store 讀寫失敗：selfSettle 不拋出，在途交易留到下一輪；這裡告警，
    // 同一個行程每 IO_ALERT_SECONDS 秒最多一次（避免每輪洗版），但每一輪的結果都帶著 ioErrors
    if (r.ioErrors > 0) {
      out.ioErrors = r.ioErrors;
      if (lastIoAlertAt === null || t0 - lastIoAlertAt >= IO_ALERT_SECONDS) {
        lastIoAlertAt = t0;
        const alert = { type: "io_errors", ioErrors: r.ioErrors, error: r.ioError || null, reason: r.pending ? r.pending.waiting : null, tx: r.pending ? r.pending.hash : null };
        log("error", "self-settle: io_errors", alert);
        out.alerts = [...(out.alerts || []), alert];
      }
    }
    return out;
  }

  let timer = null;
  const reporter = {
    start(intervalMs = 15000) {
      if (timer) return;
      timer = setInterval(() => tick().catch((e) => log("error", "reporter tick failed", { error: e.message })), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick,
  };

  /**
   * 還沒確認已在鏈上結算的證據包：沒送成回報的（SELF_SETTLE），以及已回報、等 Gateway 送鏈的（REPORTED）。
   * 後者也要納入：Gateway 接受回報後若一直沒有送上鏈，供應商必須在結算期限前自己送，否則這筆收入就沒了。
   */
  async function pendingEvidence() {
    return (await sessions()).filter(isPendingSettle).map((s) => s.evidence);
  }

  /**
   * 以保存的證據自行送鏈（Gateway 不需要在線）。gasWallet 必須連上 RPC。
   * @param {object} [opt]
   * @param {boolean} [opt.dryRun]
   * @param {Set<string>|string[]} [opt.only]  只處理這些 macaroonId；省略時處理所有待結算的憑證
   */
  async function settleOnChain(gasWallet, { dryRun = false, only } = {}) {
    const ids = only ? new Set([...only].map((x) => x.toLowerCase())) : null;
    const evidences = (await pendingEvidence()).filter((e) => !ids || ids.has(e.macaroonId.toLowerCase()));
    if (evidences.length === 0) return { posted: 0, applied: 0, items: [], rejected: [], tx: null };
    const gasAddress = dryRun ? null : await _addressOf(gasWallet);
    const pendingTx = gasAddress ? _pendingTxStore(gasAddress) : undefined;
    // 舊格式的在途紀錄沒有結算期限：紀錄中的憑證不一定都在這次的 evidences（例如 autoSettle 只處理認領到的），由 store 補上 expiresAt
    const expiresAtOf = async (id) => {
      const s = await store.get(String(id).toLowerCase());
      return s && s.expiresAt != null ? s.expiresAt : null;
    };
    const result = await doSelfSettle({ wallet: gasWallet, evidences, dryRun, pendingTx, limits: settleLimits, expiresAtOf });
    if (!dryRun) {
      const rejected = new Set(result.rejected.map((r) => r.macaroonId.toLowerCase()));
      for (const item of result.items) {
        const mid = item.macaroonId.toLowerCase();
        // 這次送上鏈並套用的（逐筆依事件判定；舊版的注入函式沒有 applied 欄位時依整體結果判定），或鏈上本來就已結算的
        const posted = item.applied === true || (item.applied === undefined && item.action === "post" && result.applied > 0 && !rejected.has(mid));
        const settled = posted || item.reason === ALREADY_SETTLED;
        // 鏈上沒有結算紀錄，結算期限也過了：這筆款項收不到了。標記後不再重試
        const lapsed = item.reason === DEADLINE_PASSED;
        // 委派簽名的憑證被永久拒絕（委託已撤銷、額度用完等，原因碼 11、12、14、15、16）：重試不會成功，同樣標記後不再重試。
        // 13（尚未生效）不在內，會在期限前重送
        const mandateRejected = !settled && PERMANENT_MANDATE_REASONS.has(item.reason);
        // 交易還在途：延長認領，免得在等收據的時候被重新認領、再送一次
        const inFlight = item.action === "pending";
        if (!settled && !lapsed && !mandateRejected && !inFlight) continue;
        await withLock(mid, () =>
          _update(mid, (cur) => {
            if (inFlight) {
              if (!TERMINAL.has(cur.status)) cur.settleAttemptAt = now();
              return;
            }
            cur.status = settled ? "SETTLED_ONCHAIN" : "LAPSED";
            if (mandateRejected) cur.lapsedReason = item.reason;
            if (posted) cur.settleTx = item.tx || result.tx;
          })
        );
        if (lapsed) log("error", "settlement deadline passed without an on-chain settlement; the amount is lost", { macaroonId: mid });
        if (mandateRejected) log("error", "the delegated credential was permanently rejected on-chain (the mandate no longer covers it); the amount is lost ", { macaroonId: mid, reason: item.reason });
      }
    }
    return result;
  }

  return {
    middleware,
    paymentInfo,
    requirements,
    close,
    reporter,
    pendingEvidence,
    settleOnChain,
    store,
    address: wallet.address,
    e2eePublicKey,
  };
}

/** paymentInfo 的掛載位置。Gateway 先讀 {endpointUrl}/.well-known/settle402（端點帶路徑時），讀不到再讀網域根目錄的這個路徑 */
const PAYMENT_INFO_PATH = "/.well-known/settle402";

module.exports = { createProvider, MemoryStore, FileStore, StoreConflict, selfSettle, PAYMENT_INFO_PATH };
