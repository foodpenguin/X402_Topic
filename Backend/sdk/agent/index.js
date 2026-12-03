// sdk/agent/index.js
// 無頭代理（headless agent）：沒有人介入的情況下完成「發現服務 → 得知價格 → 取得憑證 → 呼叫 → 核對票根」。
// 參考實作：只依賴 ethers 與 Node 內建模組；金鑰只在本機使用，不會送給 Gateway 或供應商。
//
// 流程：
//   discover()        從鏈上的 Registry（或 Gateway 的 /providers）取得供應商；端點與加密公鑰一律以鏈上為準
//   call()            第一次呼叫時不帶內容探測端點，取得 402 的付款條件 → 依預算政策決定圈存額度 →
//                     餘額不足時自動補充（Gasless 入金、Zap、跨鏈）→ prepare／簽名／簽發憑證 → 建立會話金鑰 →
//                     帶著憑證、會話授權與 Voucher 送出請求 → 核對供應商回簽的票根。之後的呼叫重用同一個會話。
//
// 信任的起點是代理自己的設定（deployment）與自己的 RPC，不是 Gateway：
//   - Vault 與 Registry 的位址由使用者在設定中給定；USDC 的位址由代理自己讀鏈上的 Vault 取得。
//   - 補充餘額用到的 Router 位址同樣來自設定。Gateway 回傳的位址只用來核對，不一致就停止。
//   - 要簽的 EIP-3009 授權（型別、domain、收款的 Router、nonce）全部由代理依固定的規則與自己的設定組出；
//     Gateway 只提供手續費的下限與收款人，而手續費與補充金額都受預算政策的上限約束。
//   - Zap 的交易由代理自己組：送往設定中的 Router、金額是政策指定的 ETH 數量、路徑的起點與終點必須是 WETH 與 USDC、
//     最低換得的 USDC 不得低於政策的下限。Gateway 的報價只用來挑路徑。
//
// 代理會自己核對、不盲目信任的事項：
//   - 收款人必須是鏈上登記的那個供應商；Vault 與 USDC 必須是代理已知的部署。
//   - 要簽的圈存授權逐欄與自己的要求相符才簽（Gateway 回傳的 typed data 不直接簽）。
//   - 每次呼叫的價格與單一會話的額度不超過預算政策。
//   - 票根必須是供應商簽的，且序號、累計金額、回應內容與自己看到的相同；不符就停用這個會話。
//   - 加密用的公鑰取自鏈上的 Registry，不採信 402 回應或轉送者提供的公鑰。
//
// 兩種使用方式：
//   自架模式    傳入 wallet（金鑰在本機）：代理自己簽圈存授權、會話授權與 Voucher，會話存在行程的記憶體。
//   代管模式    只傳入 payer 與唯讀的 provider（沒有擁有者的私鑰）：擁有者在主控台簽好憑證（LockAuthorization）、
//               SessionKey 授權與 EIP-3009，代理以 adoptSession()／buildExact()／submitExact() 匯入，之後只用
//               會話金鑰簽 Voucher。沒有 signer 時，任何需要擁有者簽名的路徑都拋 signer_required，不會送出付款。
//               代管模式建議固定：call(..., { allowNewSession: false })、policy.exact.enabled=false、policy.topUp.mode="none"。
//   委託模式    傳入 delegate: { signer, mandateHash }（支出委託，AGENT_MANDATE_PLAN_2026-12 §5.4）：沒有擁有者的 signer，
//               只有一把已在 Vault 登記的委派金鑰。它**只**用來簽開新會話時的 LockAuthorization（user 必須是 payer）與 SessionKey；
//               payExact、補充餘額（Gasless、Zap）一律仍要擁有者的 signer，沒有就拋 signer_required，委派金鑰永遠不會被這些路徑取用。
//               只對宣告 extra.delegatedSigners 的供應商開委託憑證；被拒原因是簽名不符時不自動重開。

"use strict";

const { ethers } = require("ethers");
const t = require("../common/types");
const session = require("../common/session");
const e2ee = require("../common/e2ee");
const eip3009 = require("../common/eip3009");
const credential = require("../common/credential");
const { MemorySessionStore, foldEvidence, DEFAULT_CLIENT } = require("./store");

const H = t.HEADERS;
const coder = ethers.AbiCoder.defaultAbiCoder();

// 供應商以這些原因拒絕委派簽名的憑證時，代表它不接受委派簽名（沒有宣告支援、驗不過簽名者、會話授權不是同一把金鑰簽的）：
// 重開一張同樣由委派金鑰簽的憑證只會再被拒，還白白占用委託的額度，所以不自動重開（AGENT_MANDATE_PLAN §5.4）
const DELEGATION_REFUSED_REASONS = new Set(["invalid_user_signature", "session_not_signed_by_payer"]);
const DELEGATION_REFUSED_SECONDS = 3600; // 被拒之後，這個行程多久內不再對同一個供應商開委託憑證

const REGISTRY_ABI = [
  "function getProvider(address provider) view returns (tuple(string endpointUrl, bytes pubKey, address stakeToken, uint256 stakeAmount, bool isActive, string openapiURI, uint256 registeredAt, uint256 cooldownEnd))",
  "function getActiveProviders(uint256 offset, uint256 limit) view returns (address[] providers, uint256 total)",
];
const VAULT_ABI = ["function getUSDCAddress() view returns (address)"];
const USDC_ABI = ["function name() view returns (string)", "function version() view returns (string)", "function DOMAIN_SEPARATOR() view returns (bytes32)"];
const DEPOSIT_ROUTER_ABI = [
  "function weth() view returns (address)",
  "function zapAndDeposit(tuple(address tokenIn, uint256 amountIn, bytes path)[] swaps, uint256 minUsdcOut, uint256 deadline, address beneficiary) payable returns (uint256)",
];

// 與合約相同的固定值（DepositRouter／SourceRouter 的 nonce 標籤，以及 USDC 的 EIP-3009 型別）。不從 Gateway 取得
const DEPOSIT_TAG = ethers.id("x402.DepositRouter.depositWithAuthorization");
const BURN_TAG = ethers.id("x402.SourceRouter.burnWithAuthorization");
const { RECEIVE_TYPES } = eip3009;
const FINALITY_STANDARD = 2000;

// 「請求確定沒有送出任何位元組」的錯誤碼：fetch 在連線建立之前就失敗。這些情況下 Voucher 沒有被供應商看到，序號可以沿用。
//   - Node／undici 的連線錯誤：ECONNREFUSED、ENOTFOUND、EAI_AGAIN、ERR_INVALID_URL。
//   - agent-service 的 safeFetch（SSRF 防護）在連線之前拋出的 SafeFetchError：網址或目的地被擋下、DNS 解析失敗、
//     請求本身不合法。它們都發生在 `http.request()` 建立之前（validateUrl／resolveAndCheck／toBuffer）。
//     ssrf_blocked 另有一處發生在 socket 連上之後的複查（遠端位址不在檢查過的清單內，縱深防禦）：此時目的地不是
//     供應商登記的位址，供應商不可能把這張 Voucher 計入，所以同樣視為沒送出。
//   connection_failed 本身不算（可能在送出之後才斷線），但 safeFetch 把 Node 的原始原因放在 detail.cause：
//   原因是 ECONNREFUSED／ENOTFOUND／EAI_AGAIN（連線建立之前才會有的錯誤）就等同沒送出（見 errorCauseCode）。
//   刻意不列入：connection_failed 的其他原因（ECONNRESET、TLS 中斷…）、timeout（整體逾時，也可能是等回應逾時）、
//   redirect_blocked／response_too_large／unsupported_encoding（都發生在收到回應之後）。這些一律當作結果不明。
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_INVALID_URL",
  "ssrf_blocked",
  "port_not_allowed",
  "protocol_not_allowed",
  "credentials_not_allowed",
  "invalid_url",
  "dns_failed",
  "invalid_request",
  "unsupported_body",
]);

/**
 * 錯誤的連線層原因碼，用來判斷「請求有沒有送出」（對照 NOT_SENT_CODES）：
 *   - safeFetch 的 connection_failed：原因（Node 的 code 字串）在 detail.cause，沒有 e.cause；
 *   - 其他：e.code，或 undici／fetch 包起來的 e.cause.code。
 */
function errorCauseCode(e) {
  if (!e) return undefined;
  if (e.code === "connection_failed" && e.detail && typeof e.detail.cause === "string") return e.detail.cause;
  return e.code || (e.cause && e.cause.code);
}

const DEFAULT_POLICY = {
  maxPricePerCall: 1_000000n, // 單次呼叫願意付的上限（USDC 最小單位）
  callsPerSession: 10, // 一張憑證預計涵蓋幾次呼叫
  maxCapPerSession: 5_000000n, // 單一憑證的圈存上限
  ttlSeconds: 600,
  minProviderStake: 0n, // 低於這個質押的供應商不使用
  // 餘額不足時的補充方式：
  //   none             不補充，直接失敗
  //   gasless-deposit  錢包裡的 USDC 以簽名授權入金（不需要 gas）
  //   zap-deposit      以 ETH 經 Uniswap 換成 USDC 入金（一筆交易；需要 gas）
  //   gasless-burn     來源鏈錢包裡的 USDC 以簽名授權跨鏈入金（不需要 gas）
  topUp: {
    mode: "none",
    amount: 0n, // gasless：每次補充的金額（不足以補到需要的額度時會提高，但不超過 maxAmount）
    maxAmount: 10_000000n, // gasless：單次補充願意簽的上限
    maxFee: 100000n, // gasless：願意付給代送者的手續費上限（Gateway 的下限高於它時不補充）
    ethAmount: 0n, // zap：每次投入的 ETH（wei）
    minUsdcOut: 0n, // zap：這些 ETH 至少要換到的 USDC（必填；Gateway 的報價不能把它壓低）
    slippageBps: 100,
  },
  maxSessionsPerMinute: 4, // 對同一個供應商開新會話的頻率上限（轉送者反覆回 402 也不會一直圈存）
  // x402 標準 exact scheme（D23）：從代理錢包裡的 USDC 直接付款給服務（不經過 Vault，沒有 Exit 與爭議保障）。
  // 預設關閉；開啟後 payExact() 可付款給任何接受 exact 的 x402 服務，call() 遇到只接受 exact 的供應商也改用它
  exact: {
    enabled: false,
    maxAmount: 1_000000n, // 單次付款的上限（USDC 最小單位）
    maxValiditySeconds: 600, // 授權的有效期上限（實際取服務的 maxTimeoutSeconds 與它的較小者）
  },
  pollMs: 1000,
  timeoutMs: 180000,
};

class AgentError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.code = code;
    this.detail = detail;
  }
}

class Agent {
  /**
   * @param {object} o
   * @param {import('ethers').Wallet} [o.wallet]  使用者金鑰，連上目標鏈的 RPC（讀 Registry；Zap 時送交易）。等同 signer + provider + payer
   * @param {string} [o.payer]                   付款人（擁有者）的地址；沒有 wallet 時必填
   * @param {import('ethers').Provider} [o.provider]  唯讀的 RPC（讀 Registry、Vault、USDC）；省略時用 wallet.provider
   * @param {import('ethers').Signer} [o.signer] 擁有者的簽名者（可選）。沒有時所有需要擁有者簽名的路徑都拋 signer_required
   * @param {{signer: import('ethers').Signer, mandateHash: string}} [o.delegate]
   *        委派簽名者（支出委託）：已在 Vault 登記的委派金鑰與它的委託編號（mandateHash）。**只**用於開新會話的 LockAuthorization
   *        （user 必須是 payer）與 SessionKey；有擁有者的 signer 時優先用擁有者的。地址必須不同於 payer。
   *        payExact、補充餘額仍需要擁有者的 signer，不會用到它
   * @param {string} [o.clientId]                預設的客戶端識別（代管模式每個請求的客戶端不同，改在每次呼叫傳 clientId）；預設 "default"
   * @param {object} [o.store]                   會話與證據的 store（介面見 store.js）；預設記憶體
   * @param {string} o.gatewayUrl                Gateway 的 API 位址（含 /v1）
   * @param {object} o.deployment                代理信任的部署（必填；不從 Gateway 取得）
   * @param {string} o.deployment.vault
   * @param {string} o.deployment.registry
   * @param {string} [o.deployment.depositRouter]  gasless-deposit／zap-deposit 需要
   * @param {object} [o.deployment.source]         gasless-burn 需要：{ chainId, router, usdc, usdcDomain: { name, version } }
   * @param {typeof fetch} [o.fetch]            呼叫 Gateway 的 fetch（預設全域 fetch）
   * @param {typeof fetch} [o.providerFetch]    連往供應商與 x402 服務的 fetch（預設等於 fetch）
   * @param {object} [o.policy]                  預算政策（見 DEFAULT_POLICY）
   * @param {(e:object)=>void} [o.onEvent]       時間軸事件
   * @param {()=>Promise<void>} [o.onWait]       等待入帳的每一輪呼叫一次（測試用來推進本機鏈與背景工作）
   */
  constructor(o) {
    this.wallet = o.wallet || null;
    this.signer = o.signer || o.wallet || null;
    this.rpc = o.provider || (this.wallet && this.wallet.provider) || (this.signer && this.signer.provider) || null;
    // 沒連 RPC 的 signer 補上唯讀 RPC（Zap 要送交易）
    if (this.signer && !this.signer.provider && this.rpc && typeof this.signer.connect === "function") this.signer = this.signer.connect(this.rpc);
    const own = this.signer && this.signer.address; // Wallet 同步知道自己的地址；一般的 Signer 在第一次簽名前核對
    if (o.payer !== undefined && o.payer !== null && !ethers.isAddress(o.payer)) throw new AgentError("BAD_CONFIG", "payer must be an address");
    const payer = o.payer ? ethers.getAddress(o.payer) : own ? ethers.getAddress(own) : null;
    if (!payer) throw new AgentError("BAD_CONFIG", "payer (or a wallet / signer) is required");
    if (own && ethers.getAddress(own) !== payer) throw new AgentError("BAD_CONFIG", "the signer is not the payer");
    this.address = payer;
    // 委派簽名者（支出委託）：獨立於 this.signer，只在 _requireSessionSigner 取用，_requireSigner 永遠看不到它
    this.delegate = null;
    this._delegateSigner = null;
    this._delegationRefused = new Map(); // clientId\n供應商 → 被拒的時間（秒）
    if (o.delegate) {
      const d = o.delegate;
      if (!d.signer || typeof d.signer.signTypedData !== "function") throw new AgentError("BAD_CONFIG", "delegate.signer must be a signer that can sign typed data");
      if (!t.isBytes32(d.mandateHash)) throw new AgentError("BAD_CONFIG", "delegate.mandateHash must be a bytes32 hex string");
      if (d.signer.address && ethers.getAddress(d.signer.address) === payer) throw new AgentError("BAD_CONFIG", "the delegate signer must differ from the payer");
      this.delegate = { signer: d.signer, mandateHash: d.mandateHash.toLowerCase() };
    }
    this.clientId = o.clientId || DEFAULT_CLIENT;
    this.store = o.store || new MemorySessionStore();
    this.gatewayUrl = o.gatewayUrl.replace(/\/$/, "");
    const d = o.deployment || {};
    if (!d.vault || !ethers.isAddress(d.vault) || !d.registry || !ethers.isAddress(d.registry)) {
      throw new AgentError("BAD_CONFIG", "deployment.vault and deployment.registry are required: the agent does not take contract addresses from the gateway");
    }
    this.deployment = d;
    this.policy = {
      ...DEFAULT_POLICY,
      ...(o.policy || {}),
      topUp: { ...DEFAULT_POLICY.topUp, ...((o.policy || {}).topUp || {}) },
      exact: { ...DEFAULT_POLICY.exact, ...((o.policy || {}).exact || {}) },
    };
    // 兩條對外連線分開：fetch 只用於 Gateway（_api），providerFetch 用於連往供應商（探測 402、付費呼叫、exact 的探測與送出）。
    // 代管模式的供應商端點不可信，providerFetch 可以換成有 SSRF 防護的版本；Gateway 在 loopback，不能走那一條
    this.fetch = o.fetch || fetch;
    this.providerFetch = o.providerFetch || this.fetch;
    this.onEvent = o.onEvent || null;
    this.onWait = o.onWait || null;
    this.now = o.now || (() => Math.floor(Date.now() / 1000));
    this.events = [];
    // providerAddress → session（預設客戶端；記憶體 store 提供與 Map 相同的同步檢視。其他 store 請用 listSessions()）
    this.sessions = typeof this.store.sessionsView === "function" ? this.store.sessionsView(this.clientId) : null;
    this._opens = new Map(); // providerAddress → 最近開新會話的時間
    this.meta = null;
    this._t0 = Date.now();
  }

  /**
   * 需要擁有者簽名的路徑一律先過這裡：沒有 signer 就停止，不會送出任何付款。
   * 一般的 Signer（不是 Wallet）在第一次簽名前核對它的地址就是付款人。
   */
  async _requireSigner(what) {
    if (!this.signer) throw new AgentError("signer_required", `${what} needs the owner's signature, and this agent has no signer`, { action: what });
    if (!this._signerChecked) {
      const a = ethers.getAddress(await this.signer.getAddress());
      if (a !== this.address) throw new AgentError("BAD_CONFIG", "the signer is not the payer");
      this._signerChecked = true;
    }
    return this.signer;
  }

  /**
   * 開新會話（LockAuthorization 與 SessionKey）用的簽名者：有擁有者的 signer 就用它，否則用委派簽名者（支出委託）。
   * 兩者都沒有就停止（signer_required），不會送出任何付款。
   * 委派簽名者包了一層：只簽 LockAuthorization（user 必須是 payer）與 SessionKey，其他型別一律拋 DELEGATE_SCOPE。
   * 只有開新會話走這裡；payExact、補充餘額仍走 _requireSigner，所以委派簽名者永遠不會簽出擁有者的 EIP-3009 或入金授權。
   * @returns {Promise<{signer: object, delegated: boolean, address: string}>}
   */
  async _requireSessionSigner(what) {
    if (this.signer) return { signer: await this._requireSigner(what), delegated: false, address: this.address };
    if (!this.delegate) throw new AgentError("signer_required", `${what} needs the owner's signature, and this agent has no signer`, { action: what });
    if (!this._delegateSigner) {
      const raw = this.delegate.signer;
      const address = ethers.getAddress(await raw.getAddress());
      if (address === this.address) throw new AgentError("BAD_CONFIG", "the delegate signer must differ from the payer");
      this._delegateSigner = this._scopeDelegateSigner(raw, address);
    }
    return { signer: this._delegateSigner, delegated: true, address: this._delegateSigner.address };
  }

  /** 把委派簽名者限縮成只能簽兩種 typed data（見 _requireSessionSigner） */
  _scopeDelegateSigner(raw, address) {
    const agent = this;
    const deny = (why) => new AgentError("DELEGATE_SCOPE", `the delegate signer only signs LockAuthorization (user = payer) and SessionKey: ${why}`);
    return Object.freeze({
      address,
      getAddress: async () => address,
      async signTypedData(domain, types, value) {
        const names = Object.keys(types || {});
        if (names.length !== 1) throw deny("unexpected type set");
        const want = t.domain(agent.ctx.chainId, agent.ctx.vault);
        const same =
          domain && domain.name === want.name && domain.version === want.version && Number(domain.chainId) === want.chainId && ethers.isAddress(domain.verifyingContract) && ethers.getAddress(domain.verifyingContract) === want.verifyingContract;
        if (!same) throw deny("wrong domain");
        if (names[0] === "LockAuthorization") {
          if (JSON.stringify(types) !== JSON.stringify(t.LOCK_AUTHORIZATION_TYPES)) throw deny("LockAuthorization has an unexpected shape");
          if (!value || !ethers.isAddress(value.user) || ethers.getAddress(value.user) !== agent.address) throw deny("LockAuthorization.user must be the payer");
        } else if (names[0] === "SessionKey") {
          if (JSON.stringify(types) !== JSON.stringify(t.SESSION_KEY_TYPES)) throw deny("SessionKey has an unexpected shape");
        } else {
          throw deny(names[0]);
        }
        return raw.signTypedData(domain, types, value);
      },
    });
  }

  /**
   * 這張會話的憑證是不是委派簽名的。有 delegated 欄位就用它；store 沒有保存這個欄位時（例如資料庫版本的欄位表沒有它），
   * 退而由憑證本身的簽名還原簽名者判斷（簽名者不是 auth.user 就是委派簽名）。判斷不出來時當成不是（維持原本的行為）。
   */
  _sessionDelegated(s) {
    if (s.delegated !== undefined && s.delegated !== null) return !!s.delegated;
    try {
      const p = s.payment.payload;
      const auth = t.normalizeLockAuth(p.authorization);
      const digest = ethers.TypedDataEncoder.hash(t.domain(this.ctx.chainId, this.ctx.vault), t.LOCK_AUTHORIZATION_TYPES, auth);
      return ethers.recoverAddress(digest, t.normalizeSignature(p.signature)) !== auth.user;
    } catch {
      return false;
    }
  }

  /** 這個供應商近期以簽名不符拒絕過委派簽名的憑證：不再對它開委託憑證（避免每次呼叫都占用一次額度） */
  _delegationRefusedFor(clientId, providerAddress) {
    const k = `${clientId}\n${providerAddress}`;
    const at = this._delegationRefused.get(k);
    if (at === undefined) return false;
    if (this.now() - at < DELEGATION_REFUSED_SECONDS) return true;
    this._delegationRefused.delete(k);
    return false;
  }

  _emit(step, detail = {}) {
    const e = { ms: Date.now() - this._t0, step, ...detail };
    this.events.push(e);
    if (this.onEvent) this.onEvent(e);
    return e;
  }

  async _api(method, path, body) {
    const res = await this.fetch(`${this.gatewayUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* 非 JSON */
    }
    if (!res.ok) throw new AgentError("GATEWAY_ERROR", `${method} ${path} → ${res.status}${json?.code ? ` (${json.code}: ${json.message})` : ""}`, { status: res.status, body: json });
    return json;
  }

  async _waitFor(what, fn) {
    const end = Date.now() + this.policy.timeoutMs;
    for (;;) {
      if (this.onWait) await this.onWait();
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new AgentError("TIMEOUT", `timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, this.policy.pollMs));
    }
  }

  /**
   * 確立部署資訊：Vault 與 Registry 來自設定，USDC 由代理自己讀鏈上的 Vault。
   * Gateway 回報的鏈與 Vault 只用來核對；不一致表示接到的不是這個部署的 Gateway，停止。
   */
  async init() {
    if (this.meta) return this.meta;
    if (!this.rpc) throw new AgentError("BAD_CONFIG", "a provider (RPC) is required: pass provider, or a wallet connected to one");
    const net = await this.rpc.getNetwork();
    const vault = ethers.getAddress(this.deployment.vault);
    const usdc = ethers.getAddress(await new ethers.Contract(vault, VAULT_ABI, this.rpc).getUSDCAddress());
    const m = await this._api("GET", "/meta");
    if (Number(net.chainId) !== Number(m.chainId)) throw new AgentError("WRONG_CHAIN", `the RPC is chain ${net.chainId}, gateway is chain ${m.chainId}`);
    const gw = m.deployment && m.deployment.contracts;
    if (!gw || ethers.getAddress(gw.vault) !== vault || ethers.getAddress(gw.usdc) !== usdc) {
      throw new AgentError("GATEWAY_DEPLOYMENT_MISMATCH", "the gateway serves a different deployment than the one this agent is configured for");
    }
    this.meta = m;
    this.ctx = { chainId: Number(net.chainId), vault };
    this.usdc = usdc;
    this.registry = new ethers.Contract(ethers.getAddress(this.deployment.registry), REGISTRY_ABI, this.rpc);
    this._emit("init", { chainId: this.ctx.chainId, vault });
    return m;
  }

  // ── 發現 ──────────────────────────────────

  /** 鏈上登記的供應商資料（端點、X25519 公鑰、質押）。這是代理信任的來源，不經 Gateway。 */
  async resolveProvider(address) {
    await this.init();
    const addr = ethers.getAddress(address);
    const p = await this.registry.getProvider(addr);
    const pubKey = ethers.dataLength(p.pubKey) === 32 ? ethers.hexlify(p.pubKey) : null;
    return { address: addr, endpointUrl: p.endpointUrl, pubKey, stakeAmount: BigInt(p.stakeAmount), isActive: p.isActive };
  }

  /**
   * 列出可用的供應商。預設直接讀鏈上的 Registry；source="gateway" 時用 Gateway 的索引找地址，資料仍以鏈上為準。
   */
  async discover({ source = "chain", limit = 50 } = {}) {
    await this.init();
    let addresses;
    if (source === "gateway") {
      const r = await this._api("GET", `/providers?pageSize=${Math.min(limit, 100)}`);
      addresses = r.data.map((p) => p.address);
    } else {
      const r = await this.registry.getActiveProviders(0, limit);
      addresses = [...r.providers];
    }
    const out = [];
    for (const a of addresses) {
      const p = await this.resolveProvider(a);
      if (p.isActive && p.stakeAmount >= BigInt(this.policy.minProviderStake)) out.push(p);
    }
    this._emit("discover", { source, found: out.length });
    return out;
  }

  // ── 餘額 ──────────────────────────────────

  async balance() {
    const b = await this._api("GET", `/user/${this.address}/balance`);
    return BigInt(b.availableBalance);
  }

  /** Gateway 帳本中這個帳戶的完整餘額（GET /user/{address}/balance 的回應，欄位依 OpenAPI 的 UserBalance） */
  async ledger() {
    return this._api("GET", `/user/${this.address}/balance`);
  }

  async ensureBalance(required) {
    const have = await this.balance();
    if (have >= required) return have;
    const mode = this.policy.topUp.mode;
    this._emit("balance_low", { have: have.toString(), required: required.toString(), topUp: mode });
    if (mode === "none") throw new AgentError("INSUFFICIENT_BALANCE", `ledger balance ${have} is below the required ${required}`);
    if (mode === "gasless-deposit") await this._topUpGasless("deposit", required - have);
    else if (mode === "gasless-burn") await this._topUpGasless("burn", required - have);
    else if (mode === "zap-deposit") await this._topUpZap();
    else throw new AgentError("BAD_POLICY", `unknown top-up mode: ${mode}`);
    // 鏈上入帳後，Gateway 的帳本要等 Indexer 套用才會增加
    const after = await this._waitFor("ledger balance", async () => {
      const b = await this.balance();
      return b >= required ? b : null;
    });
    this._emit("balance_ready", { balance: after.toString() });
    return after;
  }

  /** 目標鏈 USDC 的 EIP-712 domain：由代理自己讀鏈重建，並與合約回報的 DOMAIN_SEPARATOR 核對 */
  async _usdcDomain() {
    if (this._domain) return this._domain;
    const c = new ethers.Contract(this.usdc, USDC_ABI, this.rpc);
    const [name, version, separator] = await Promise.all([c.name(), c.version(), c.DOMAIN_SEPARATOR()]);
    const domain = { name, version, chainId: this.ctx.chainId, verifyingContract: this.usdc };
    if (ethers.TypedDataEncoder.hashDomain(domain) !== separator) throw new AgentError("UNSUPPORTED_TOKEN", "cannot rebuild the USDC EIP-712 domain");
    this._domain = domain;
    return domain;
  }

  /**
   * 以 EIP-3009 簽名授權入金（kind = deposit）或跨鏈入金（kind = burn）；代理不送任何交易。
   * 簽名的內容由代理自己組：Router 與 USDC 來自設定與鏈上，型別與 nonce 的算法是固定的。
   * Gateway 只決定手續費的下限與收款人（付給誰是 Gateway 的事；付多少受政策上限約束）。
   */
  async _topUpGasless(kind, shortfall) {
    const signer = await this._requireSigner(`gasless-${kind} top-up`);
    const tp = this.policy.topUp;
    const all = await this._api("GET", "/gasless/config");
    // 多條來源鏈的 Gateway（規格 v3 §12.10）：代送燒毀的設定在 burns[]，依設定的來源鏈取；舊版 Gateway 只有 burn
    const srcChainId = kind === "burn" && this.deployment.source ? Number(this.deployment.source.chainId) : null;
    const cfg = kind === "burn" && Array.isArray(all.burns) ? all.burns.find((b) => Number(b.chainId) === srcChainId) || all.burn : all[kind];
    if (!cfg || !cfg.enabled) throw new AgentError("TOPUP_UNAVAILABLE", `gasless ${kind} is not enabled on this deployment`);

    let router;
    let chainId;
    let domain;
    if (kind === "deposit") {
      if (!this.deployment.depositRouter) throw new AgentError("BAD_CONFIG", "deployment.depositRouter is required for gasless-deposit");
      router = ethers.getAddress(this.deployment.depositRouter);
      chainId = this.ctx.chainId;
      domain = await this._usdcDomain();
    } else {
      const src = this.deployment.source;
      if (!src || !src.router || !src.usdc || !src.chainId || !src.usdcDomain) throw new AgentError("BAD_CONFIG", "deployment.source { chainId, router, usdc, usdcDomain } is required for gasless-burn");
      router = ethers.getAddress(src.router);
      chainId = Number(src.chainId);
      domain = { name: src.usdcDomain.name, version: src.usdcDomain.version, chainId, verifyingContract: ethers.getAddress(src.usdc) };
    }
    // Gateway 所說的 Router 必須就是設定中的那一個
    if (!cfg.router || ethers.getAddress(cfg.router) !== router || Number(cfg.chainId) !== chainId) {
      throw new AgentError("GATEWAY_DEPLOYMENT_MISMATCH", `the gateway's ${kind} router does not match the configured one`);
    }
    if (!cfg.feeRecipient || !ethers.isAddress(cfg.feeRecipient)) throw new AgentError("TOPUP_UNAVAILABLE", "the gateway did not name a fee recipient");
    const feeRecipient = ethers.getAddress(cfg.feeRecipient);

    const fee = BigInt(cfg.minFee);
    if (fee > BigInt(tp.maxFee)) throw new AgentError("TOPUP_ABOVE_POLICY", `relay fee ${fee} exceeds the policy limit ${tp.maxFee}`);
    let amount = BigInt(tp.amount);
    if (amount - fee < shortfall) amount = shortfall + fee;
    if (amount - fee < BigInt(cfg.minAmount)) amount = BigInt(cfg.minAmount) + fee;
    if (amount > BigInt(tp.maxAmount)) throw new AgentError("TOPUP_ABOVE_POLICY", `top-up of ${amount} exceeds the policy limit ${tp.maxAmount}`);

    const salt = ethers.hexlify(ethers.randomBytes(32));
    const validBefore = this.now() + 3600;
    const body = { from: this.address, beneficiary: this.address, amount, fee, feeRecipient, validAfter: 0, validBefore, salt };
    let nonce;
    if (kind === "burn") {
      body.sourceChainId = chainId; // 多條來源鏈時必填；只有一條時 Gateway 也接受
      body.maxFee = 0n;
      body.minFinalityThreshold = FINALITY_STANDARD;
      nonce = ethers.keccak256(
        coder.encode(
          ["bytes32", "uint256", "address", "address", "uint256", "address", "uint256", "uint32", "bytes32"],
          [BURN_TAG, chainId, router, this.address, fee, feeRecipient, 0n, FINALITY_STANDARD, salt]
        )
      );
    } else {
      nonce = ethers.keccak256(
        coder.encode(["bytes32", "uint256", "address", "address", "uint256", "address", "bytes32"], [DEPOSIT_TAG, chainId, router, this.address, fee, feeRecipient, salt])
      );
    }
    body.signature = await signer.signTypedData(domain, RECEIVE_TYPES, { from: this.address, to: router, value: amount, validAfter: 0, validBefore, nonce });
    const req = await this._api("POST", `/gasless/${kind}`, body);
    this._emit("topup_submitted", { kind: `gasless-${kind}`, requestId: req.id, amount: amount.toString(), fee: fee.toString() });
    const done = await this._waitFor("relay confirmation", async () => {
      const r = await this._api("GET", `/gasless/requests/${req.id}`);
      if (["FAILED", "EXPIRED", "CANCELLED"].includes(r.status)) throw new AgentError("TOPUP_FAILED", `relay request ${r.status}: ${r.lastError || ""}`);
      return r.status === "CONFIRMED" ? r : null;
    });
    this._emit("topup_confirmed", { kind: `gasless-${kind}`, txHash: done.txHash });
  }

  /**
   * 以 ETH 經 Uniswap 換成 USDC 後入金（代理自己送一筆交易）。
   * 交易由代理自己組：送往設定中的 Router、金額是政策指定的 ETH 數量。Gateway 的報價只提供路徑，
   * 而且路徑必須從 WETH 開始、以 USDC 結束；最低換得的 USDC 不得低於政策的下限。
   */
  async _topUpZap() {
    const signer = await this._requireSigner("zap-deposit top-up");
    const tp = this.policy.topUp;
    const ethAmount = BigInt(tp.ethAmount);
    const floor = BigInt(tp.minUsdcOut);
    if (ethAmount <= 0n || floor <= 0n) throw new AgentError("BAD_POLICY", "topUp.ethAmount and topUp.minUsdcOut are required for zap-deposit");
    if (!this.deployment.depositRouter) throw new AgentError("BAD_CONFIG", "deployment.depositRouter is required for zap-deposit");
    const routerAddress = ethers.getAddress(this.deployment.depositRouter);
    const router = new ethers.Contract(routerAddress, DEPOSIT_ROUTER_ABI, signer);
    const weth = ethers.getAddress(await router.weth());

    const q = await this._api("GET", `/zap/quote?chainId=${this.ctx.chainId}&tokenIn=ETH&amountIn=${ethAmount}&slippageBps=${tp.slippageBps}`);
    const path = String(q.route && q.route.path);
    const bytes = ethers.dataLength(path);
    if (bytes < 43 || (bytes - 20) % 23 !== 0) throw new AgentError("BAD_QUOTE", "the quoted path is malformed");
    const first = ethers.getAddress(ethers.dataSlice(path, 0, 20));
    const last = ethers.getAddress(ethers.dataSlice(path, bytes - 20));
    if (first !== weth || last !== this.usdc) throw new AgentError("BAD_QUOTE", "the quoted path does not go from WETH to USDC");
    let minUsdcOut = BigInt(q.minUsdcOut);
    if (minUsdcOut < floor) {
      // 報價低於政策下限：不照報價的數字送出（那會讓交易可以被壓到很差的價格成交）
      throw new AgentError("TOPUP_ABOVE_POLICY", `quoted output ${minUsdcOut} is below the policy floor ${floor}`);
    }
    const head = await this.rpc.getBlock("latest");
    const deadline = head.timestamp + 600;
    const swaps = [{ tokenIn: ethers.ZeroAddress, amountIn: ethAmount, path }];
    const tx = await router.zapAndDeposit(swaps, minUsdcOut, deadline, this.address, { value: ethAmount });
    this._emit("topup_submitted", { kind: "zap-deposit", txHash: tx.hash, ethAmount: ethAmount.toString(), minUsdcOut: minUsdcOut.toString() });
    const receipt = await tx.wait();
    if (receipt.status !== 1) throw new AgentError("TOPUP_FAILED", `zap transaction reverted: ${tx.hash}`);
    this._emit("topup_confirmed", { kind: "zap-deposit", txHash: tx.hash });
  }

  // ── 會話 ──────────────────────────────────

  /** 不帶內容探測端點，讀出 402 的付款條件並核對收款人與 Vault；價格是否在政策內由呼叫端決定 */
  async _readRequirements(provider, url, method) {
    const res = await this.providerFetch(url, { method, redirect: "error" });
    if (res.status !== 402) throw new AgentError("UNEXPECTED_RESPONSE", `expected 402 from ${url}, got ${res.status}`);
    const reqs = t.decodeHeader(res.headers.get(H.PAYMENT_REQUIRED)) || (await res.json().catch(() => null));
    const ours = (a) => a.network === `eip155:${this.ctx.chainId}` && ethers.isAddress(a.asset) && ethers.getAddress(a.asset) === this.usdc;
    const accepted = (reqs?.accepts || []).find((a) => t.isSettleScheme(a.scheme) && ours(a));
    if (!accepted) {
      // 只接受 x402 標準 exact 的服務：由 call() 依政策決定是否改用 payExact()
      if ((reqs?.accepts || []).some((a) => a.scheme === t.EXACT_SCHEME && ours(a))) {
        // 附上這次讀到的付款條件：call() 改用 payExact() 時不必再探測一次
        throw new AgentError("EXACT_ONLY", "the provider only accepts the x402 exact scheme on this deployment", { requirements: reqs });
      }
      throw new AgentError("NO_ACCEPTABLE_PAYMENT", `the provider does not accept ${t.SCHEME} on this deployment`);
    }
    if (ethers.getAddress(accepted.payTo) !== provider.address) throw new AgentError("PAYEE_MISMATCH", "payTo is not the provider registered on-chain");
    if (!accepted.extra?.vault || ethers.getAddress(accepted.extra.vault) !== this.ctx.vault) throw new AgentError("VAULT_MISMATCH", "the provider expects a different Vault");
    const price = BigInt(accepted.extra.pricePerCall ?? accepted.amount);
    return { accepted, price, resource: reqs.resource || null };
  }

  _priceWithinPolicy(price) {
    return price > 0n && price <= BigInt(this.policy.maxPricePerCall);
  }

  /** 不帶內容探測端點，取得付款條件（402），價格超過政策時拋出 PRICE_ABOVE_POLICY */
  async _probe(provider, url, method) {
    const r = await this._readRequirements(provider, url, method);
    if (!this._priceWithinPolicy(r.price)) {
      throw new AgentError("PRICE_ABOVE_POLICY", `price ${r.price} exceeds the policy limit ${this.policy.maxPricePerCall}`);
    }
    return r;
  }

  /**
   * 詢價：不圈存、不簽名、不補充餘額。回傳每次呼叫的價格與付款條件；價格超過政策時不拋錯，以 withinPolicy: false 表示。
   * 收款人、Vault、付款方式等核對與 call() 相同，不符時照樣拋錯。
   * @param {object} provider  resolveProvider()／discover() 的結果
   * @param {string} path      相對於供應商端點的路徑
   * @param {object} [o]
   * @param {string} [o.method="POST"]
   * @returns {Promise<{price: bigint, accepted: object, withinPolicy: boolean}>}
   */
  async quote(provider, path, o = {}) {
    await this.init();
    const method = (o.method || "POST").toUpperCase();
    const target = new URL(path, provider.endpointUrl.endsWith("/") ? provider.endpointUrl : `${provider.endpointUrl}/`);
    const { accepted, price } = await this._readRequirements(provider, target.toString(), method);
    return { price, accepted, withinPolicy: this._priceWithinPolicy(price) };
  }

  async _openSession(provider, url, method, maxPrice, clientId = this.clientId) {
    // 開新會話要擁有者（或委派金鑰）簽圈存授權與會話授權：都沒有就在探測之前停止（不佔頻率名額、不碰 Gateway）
    const { signer, delegated, address: signerAddress } = await this._requireSessionSigner("opening a new session");
    if (delegated && this._delegationRefusedFor(clientId, provider.address)) {
      throw new AgentError("DELEGATION_REFUSED", "this provider recently rejected a delegated signature; not opening another delegated credential with it", { provider: provider.address });
    }
    // 開新會話會圈存一筆額度（可能還會補充餘額）：限制頻率，轉送者反覆回 402 也不會一直開下去
    const rateKey = `${clientId}\n${provider.address}`;
    const recent = (this._opens.get(rateKey) || []).filter((t0) => Date.now() - t0 < 60000);
    if (recent.length >= this.policy.maxSessionsPerMinute) throw new AgentError("SESSION_RATE_LIMIT", "too many new sessions with this provider in the last minute");
    // 探測之後才計入：探測失敗（例如供應商只接受 exact、價格超過政策）沒有開會話，不佔名額
    const { price, accepted, resource } = await this._probe(provider, url, method);
    // 委派簽名的憑證只給有宣告支援的供應商（決定 5）：沒宣告就停在簽發之前，不佔頻率名額、不占用委託的額度
    if (delegated && accepted.extra?.delegatedSigners !== true) {
      throw new AgentError("DELEGATION_NOT_SUPPORTED", "the provider did not declare delegatedSigners; a delegated credential would be rejected", { provider: provider.address });
    }
    recent.push(Date.now());
    this._opens.set(rateKey, recent);
    // 呼叫端這一次願意付的上限（選填）：價格以這次探測的為準，所以要在這裡核對，不能只信呼叫前的詢價
    if (maxPrice !== undefined && maxPrice !== null && price > BigInt(maxPrice)) {
      throw new AgentError("PRICE_ABOVE_POLICY", `price ${price} exceeds the limit for this call ${maxPrice}`);
    }
    this._emit("quote", { provider: provider.address, pricePerCall: price.toString() });
    let cap = price * BigInt(this.policy.callsPerSession);
    if (cap > BigInt(this.policy.maxCapPerSession)) cap = BigInt(this.policy.maxCapPerSession);
    if (cap < price) throw new AgentError("PRICE_ABOVE_POLICY", "the session cap in the policy does not cover a single call");
    await this.ensureBalance(cap);

    const prep = await this._api("POST", "/auth/macaroon/prepare", {
      userAddress: this.address,
      providerAddress: provider.address,
      maxCapAmount: cap,
      ttlSeconds: this.policy.ttlSeconds,
    });
    // 不盲簽：以自己的要求重建要簽的內容，Gateway 只提供 macaroonId、期限與 nonce
    const a = prep.lockAuthorization;
    const ok =
      ethers.getAddress(a.user) === this.address &&
      ethers.getAddress(a.provider) === provider.address &&
      BigInt(a.maxCap) === cap &&
      Number(a.chainId) === this.ctx.chainId &&
      Number(a.expiresAt) <= this.now() + this.policy.ttlSeconds + 120;
    if (!ok) throw new AgentError("AUTHORIZATION_MISMATCH", "the prepared authorization does not match the request");
    const auth = t.normalizeLockAuth(a);
    const userSignature = await signer.signTypedData(t.domain(this.ctx.chainId, this.ctx.vault), t.LOCK_AUTHORIZATION_TYPES, auth);
    const issued = await this._api("POST", "/auth/macaroon", { lockAuthorization: a, userSignature });

    // 會話金鑰：只存在這個行程的記憶體；主金鑰之後不再參與每次呼叫
    const sessionWallet = ethers.Wallet.createRandom();
    const grant = await session.signSessionKey(signer, this.ctx, { macaroonId: issued.macaroonIdHash, sessionKey: sessionWallet.address, expiresAt: issued.expiresAt });
    // x402 v2：PaymentPayload.accepted 是客戶端選中的付款條件。Gateway 簽發時不知道供應商的條件，
    // 這裡換成供應商 402 回應中的那一項（amount 是單次價格，圈存上限涵蓋它）；accepted 不在任何簽名內
    const payment = { ...issued.paymentPayload, accepted: { ...accepted }, ...(resource ? { resource } : {}) };
    const s = {
      provider,
      payment,
      macaroonId: issued.macaroonIdHash,
      uuid: issued.macaroonId,
      maxCap: cap,
      expiresAt: issued.expiresAt,
      price,
      sessionWallet,
      grant,
      seq: 0n,
      cumulative: 0n,
      receipts: [],
      broken: null,
      ...(delegated ? { delegated: true, signerAddress, mandateHash: this.delegate.mandateHash } : {}),
    };
    await this._register(s, clientId);
    this._emit("credential", { provider: provider.address, macaroonId: s.uuid, maxCap: cap.toString(), expiresAt: s.expiresAt, sessionKey: sessionWallet.address });
    return s;
  }

  /**
   * 把新會話放進 store 並設為這個客戶端對這個供應商目前使用的會話。證據（憑證摘要與 SessionKey 授權）同時寫入。
   * 先前的會話（被取代）：會話金鑰丟棄，證據保留。
   */
  async _register(s, clientId, extra = {}) {
    await this.store.putSession(s);
    await this._registerRest(s, clientId, extra);
  }

  /** _register 的後半：證據（憑證摘要與 SessionKey 授權）與索引。putSession 之後失敗時，adoptSession 的重試只補這一段 */
  async _registerRest(s, clientId, extra = {}, { skipEvidence = false } = {}) {
    if (!skipEvidence) {
      await this.store.appendEvidence(s.macaroonId, {
        kind: "session",
        meta: {
          macaroonId: s.macaroonId,
          uuid: s.uuid ?? null,
          clientId,
          provider: s.provider.address,
          payer: this.address,
          chainId: this.ctx.chainId,
          vault: this.ctx.vault,
          maxCap: s.maxCap.toString(),
          price: s.price.toString(),
          expiresAt: s.expiresAt,
          sessionKey: s.sessionWallet.address,
          adopted: !!extra.adopted,
          // 委派簽名（支出委託）的憑證：證據包 v2 需要知道簽名者與委託編號（AGENT_MANDATE_PLAN §5.4）；其他憑證的 meta 不變
          ...(s.delegated ? { delegated: true, signer: s.signerAddress, mandateHash: s.mandateHash ?? null } : {}),
        },
        grant: s.grant,
      });
    }
    await this._replaceCurrent(clientId, s);
  }

  /**
   * 把 s 設為 (clientId, 供應商) 目前使用的會話；原本的那一張被取代（金鑰丟棄、證據保留）。
   * 呼叫端持有 `open:${clientId}:${供應商}` 鎖。
   */
  async _replaceCurrent(clientId, s) {
    const prev = await this.store.setCurrent(clientId, s.provider.address, s.macaroonId);
    if (prev && String(prev).toLowerCase() !== String(s.macaroonId).toLowerCase()) {
      // 被取代的會話上可能還有呼叫在等回應（它持有 session 鎖）：等它結束再下線，否則會把「進行中」誤記為結果不明。
      // 等不到鎖（例如資料庫版本的等待逾時）就照樣下線；_sendOn 不會把已刪除的會話寫回去（_putIfLive）
      const id = String(prev).toLowerCase();
      let entered = false;
      try {
        await this.store.withLock(`session:${id}`, async () => {
          entered = true;
          await this._retire(id, "replaced");
        });
      } catch (e) {
        if (entered) throw e;
        await this._retire(id, "replaced");
      }
    }
  }

  /**
   * 把一張已匯入、還有額度的會話升為 clientId 對這個供應商「目前使用」的會話（取代原本的那一張）。
   * 代管模式用：每個核准的請求先在自己的槽位（獨立的 clientId）以它自己的憑證執行，執行完才把有剩餘額度的憑證放給整個客戶端用；
   * 這樣兩個並行的請求不會互相取代對方還沒用到的憑證。
   * 這張會話已不可用（壞掉、用完、將到期、已下線）就不升，回傳 { promoted: false, reason }。
   * @param {string} macaroonId  憑證的 bytes32 雜湊（或 UUID）
   * @param {{ clientId?: string }} [o]  升到哪個客戶端；預設是建構時的 clientId
   * @returns {Promise<{promoted: boolean, reason?: string}>}
   */
  async promoteSession(macaroonId, o = {}) {
    const clientId = o.clientId || this.clientId;
    const first = await this.store.findSession(String(macaroonId).toLowerCase());
    if (!first) return { promoted: false, reason: "gone" };
    return this.store.withLock(`open:${clientId}:${String(first.provider.address).toLowerCase()}`, async () => {
      const s = await this.store.getSession(first.macaroonId);
      if (!s) return { promoted: false, reason: "gone" };
      if (s.broken) return { promoted: false, reason: "broken" };
      if (!this._usable(s)) return { promoted: false, reason: "exhausted_or_expiring" };
      await this._replaceCurrent(clientId, s);
      return { promoted: true };
    });
  }

  /** 會話狀態寫回 store，但它若已被下線（刪除）就不寫：避免把已銷毀的會話與會話金鑰復活 */
  async _putIfLive(s) {
    if (await this.store.getSession(s.macaroonId)) await this.store.putSession(s);
  }

  /** 會話下線（被拒絕、被取代…）：進行中的紀錄與會話金鑰丟棄，證據保留並記下原因 */
  async _retire(id, reason) {
    const f = await this.store.getInFlight(id);
    if (f) await this.store.appendEvidence(id, { kind: "event", event: "unknown_in_flight", reason, seq: f.seq });
    await this.store.appendEvidence(id, { kind: "event", event: "retired", reason });
    await this.store.clearInFlight(id);
    await this.store.deleteSession(id);
  }

  /** 結果不明（送出後沒有收到回應，或重啟時留有進行中紀錄）：停用這個會話、保留證據，不猜序號 */
  async _markUnknown(s, seq, reason) {
    s.broken = "unknown_in_flight";
    await this._putIfLive(s);
    await this.store.appendEvidence(s.macaroonId, { kind: "event", event: "unknown_in_flight", reason, seq: seq === undefined || seq === null ? undefined : String(seq) });
    await this.store.clearInFlight(s.macaroonId);
    this._emit("session_unknown", { provider: s.provider.address, macaroonId: s.uuid ?? s.macaroonId, seq: seq === undefined || seq === null ? null : String(seq), reason });
  }

  /**
   * 重啟後呼叫一次：store 裡還留著進行中紀錄的會話（送出 Voucher 後行程結束，不知道供應商有沒有計入），
   * 一律停用並標為 unknown_in_flight，不重送、不猜序號；證據保留。不要在有呼叫進行中時呼叫。
   * @returns {Promise<{macaroonId:string, seq:string}[]>}
   */
  async recoverInFlight() {
    const out = [];
    for (const f of await this.store.listInFlight()) {
      const s = await this.store.getSession(f.macaroonId);
      if (s) await this._markUnknown(s, f.seq, "recovered after restart");
      else {
        await this.store.appendEvidence(f.macaroonId, { kind: "event", event: "unknown_in_flight", reason: "recovered after restart (session already gone)", seq: String(f.seq) });
        await this.store.clearInFlight(f.macaroonId);
      }
      out.push({ macaroonId: f.macaroonId, seq: String(f.seq) });
    }
    return out;
  }

  _usable(s) {
    return s && !s.broken && this.now() < s.expiresAt - 90 && s.cumulative + s.price <= s.maxCap;
  }

  /**
   * 匯入擁有者在主控台簽好的憑證與會話授權，建立一個會話（代管模式：代理沒有擁有者的私鑰）。
   * 之後 call() 走與自己開的會話相同的路徑：以 sessionSigner 簽 Voucher、核對票根。
   *
   * 驗證（任何一項不符都拋 AgentError，不建立會話）：
   *   - 憑證：以 sdk/common/credential.js 驗證；付款人（auth.user）必須是這個代理的 payer、收款人是這個供應商、鏈與 Vault 相符、
   *     USDC 相符、未過期；有 RPC 時另讀鏈確認附署者有效且尚未結算（checkOnChain: false 可略過）。
   *     簽名者預設必須是付款人本人；建構時設定了 delegate（支出委託）才接受委派簽名，此時簽名者必須是那把委派金鑰、
   *     供應商必須宣告 extra.delegatedSigners，有 RPC 時另讀鏈確認委託可用（輔助判斷，不是保證）。
   *   - SessionKey 授權：簽名者必須等於憑證的簽名者（擁有者本人簽的憑證由付款人簽；委派簽的憑證由同一把委派金鑰簽）、
   *     macaroonId 與憑證相同、授權的會話金鑰就是 sessionSigner、授權的期限不得晚於憑證的期限。
   *   - 同一張憑證（macaroonId）不能匯入兩次：它的序號已經用過，重來會讓 Voucher 重放。
   * 這個客戶端對這個供應商原本使用的會話被取代（金鑰丟棄、證據保留）。
   *
   * @param {object|string} provider  resolveProvider() 的結果（或供應商地址）
   * @param {object} o
   * @param {object} o.paymentPayload  主控台簽發的憑證（POST /auth/macaroon 回傳的 paymentPayload）
   * @param {object} [o.accepted]      供應商 402 的付款條件（取代 paymentPayload.accepted）；省略時用 paymentPayload.accepted
   * @param {{grant:object, signature:string}} o.grant  付款人簽的 SessionKey 授權
   * @param {import('ethers').Wallet} o.sessionSigner  會話金鑰（代理服務自己產生；授權的 sessionKey 必須是它的地址）
   * @param {bigint|string|number} [o.price]  每次呼叫的價格；省略時取 accepted.extra.pricePerCall。兩者都有時必須相同
   * @param {bigint|string|number} [o.maxCap]     交叉核對用：與憑證內的圈存上限不同就拒絕
   * @param {number} [o.expiresAt]    交叉核對用：與憑證內的期限不同就拒絕
   * @param {string} [o.uuid]         憑證的 UUID（核對雜湊相符；顯示與查詢用）
   * @param {object} [o.resource]     x402 的 resource
   * @param {string} [o.clientId]     這張憑證屬於哪個客戶端；預設是建構時的 clientId
   * @param {boolean} [o.checkOnChain=true]
   * @returns {Promise<{macaroonId:string, macaroonIdHash:string, provider:string, clientId:string, price:bigint, maxCap:bigint, expiresAt:number, sessionKey:string, payer:string, signer:string, delegated:boolean}>}
   *          payer 是憑證的 auth.user；signer 是憑證的簽名者（擁有者本人簽時等於 payer，委派簽名時是委派金鑰）
   */
  async adoptSession(provider, o = {}) {
    await this.init();
    const clientId = o.clientId || this.clientId;
    const bad = (code, reason, detail) => new AgentError(code, `${code}: ${reason}`, { reason, ...(detail || {}) });
    const p = typeof provider === "string" ? { address: provider } : provider;
    if (!p || !ethers.isAddress(p.address)) throw new AgentError("BAD_REQUEST", "provider must be an address or a resolveProvider() result");
    const addr = ethers.getAddress(p.address);
    const pp = o.paymentPayload;
    if (!pp || typeof pp !== "object") throw bad("CREDENTIAL_INVALID", "paymentPayload is required");
    const accepted = o.accepted || pp.accepted;
    if (!accepted) throw bad("CREDENTIAL_INVALID", "accepted is required");
    const payment = { ...pp, accepted: { ...accepted }, ...(o.resource ? { resource: o.resource } : {}) };
    const now = this.now();

    // 憑證。有設定委派簽名者（支出委託）時才接受委派簽名，而且簽名者必須就是它；否則簽名者必須是擁有者本人（原本的行為）
    const v = credential.verifyPaymentPayload(payment, { provider: addr, chainId: this.ctx.chainId, vault: this.ctx.vault, asset: this.usdc, now, delegation: this.delegate ? "allow" : "reject" });
    if (!v.ok) throw bad("CREDENTIAL_INVALID", v.reason);
    if (v.payer !== this.address) throw bad("CREDENTIAL_INVALID", "wrong_payer");
    if (v.delegated) {
      const want = ethers.getAddress(await this.delegate.signer.getAddress());
      if (v.signer !== want) throw bad("CREDENTIAL_INVALID", "wrong_delegate_signer");
      if (!accepted.extra || accepted.extra.delegatedSigners !== true) throw bad("CREDENTIAL_INVALID", "provider_did_not_declare_delegated_signers");
    }
    if (!accepted.extra || !accepted.extra.vault) throw bad("CREDENTIAL_INVALID", "wrong_vault");
    if (o.maxCap !== undefined && o.maxCap !== null && BigInt(o.maxCap) !== v.maxCap) throw bad("CREDENTIAL_MISMATCH", "maxCap differs from the credential");
    if (o.expiresAt !== undefined && o.expiresAt !== null && Number(o.expiresAt) !== v.expiresAt) throw bad("CREDENTIAL_MISMATCH", "expiresAt differs from the credential");
    if (o.uuid && t.macaroonIdToBytes32(o.uuid) !== v.macaroonId) throw bad("CREDENTIAL_MISMATCH", "uuid does not hash to the credential's macaroonId");

    // 價格
    const declared = accepted.extra.pricePerCall;
    let price;
    try {
      price = BigInt(o.price ?? declared);
      if (o.price !== undefined && o.price !== null && declared !== undefined && declared !== null && BigInt(declared) !== price) throw bad("CREDENTIAL_MISMATCH", "price differs from accepted.extra.pricePerCall");
    } catch (e) {
      if (e instanceof AgentError) throw e;
      throw bad("CREDENTIAL_INVALID", "price is required (o.price or accepted.extra.pricePerCall)");
    }
    if (price <= 0n || price > v.maxCap) throw bad("CREDENTIAL_INVALID", "price must be positive and within the credential's maxCap");

    // SessionKey 授權
    const sk = o.sessionSigner;
    if (!sk || typeof sk.signTypedData !== "function" || !ethers.isAddress(sk.address)) throw bad("SESSION_KEY_INVALID", "sessionSigner must be a wallet that can sign typed data");
    // 會話授權的簽名者必須等於憑證的簽名者（擁有者本人簽的憑證由擁有者簽，委派簽的憑證由同一把委派金鑰簽，規格 §15）
    const g = session.verifySessionKey(this.ctx, o.grant, { signer: v.signer, macaroonId: v.macaroonId, now });
    if (!g.ok) throw bad("SESSION_KEY_INVALID", g.reason);
    if (g.sessionKey !== ethers.getAddress(sk.address)) throw bad("SESSION_KEY_INVALID", "session_key_mismatch");
    if (g.expiresAt > v.expiresAt) throw bad("SESSION_KEY_INVALID", "session_outlives_credential");
    const expiresAt = Math.min(v.expiresAt, g.expiresAt);
    if (now >= expiresAt - 90) throw bad("CREDENTIAL_INVALID", "expires_too_soon");

    // 鎖的順序固定是 open → adopt → session（_register 退役前一張時取 session 鎖），不會反向
    return this.store.withLock(`open:${clientId}:${addr.toLowerCase()}`, () => this.store.withLock(`adopt:${String(v.macaroonId).toLowerCase()}`, async () => {
      // 這張憑證用過（或正在用）就不能再匯入：序號會從 0 重來。adopt 鎖以憑證為鍵，不同 clientId 同時匯入同一張也只有一個成功。
      // 唯一的例外是「上一次匯入做到一半」：會話已寫入、但證據或索引還沒寫完（暫時性的儲存錯誤，呼叫端會重試）。
      // 同一張憑證、同一把會話金鑰、同一份授權、同一個 clientId，而且從沒用過（沒有 Voucher、票根、事件）：補完註冊，不重建會話
      const existing = await this.store.getSession(v.macaroonId);
      const entries = await this.store.getEvidence(v.macaroonId);
      let resume = null;
      if (existing || entries.length > 0) {
        resume = await this._resumableAdoption(existing, entries, { v, sk, o, clientId, addr, price, expiresAt });
        if (!resume) throw bad("SESSION_EXISTS", "this credential was already adopted");
      }
      if (this.rpc && o.checkOnChain !== false) {
        const c = await credential.checkOnChain(this.rpc, this.ctx.vault, { attester: v.attester, macaroonId: v.macaroonId, delegated: v.delegated, signer: v.signer, authorization: v.authorization });
        if (!c.ok) throw bad("CREDENTIAL_INVALID", c.reason);
      }
      if (resume) {
        await this._registerRest(resume.session, clientId, { adopted: true }, { skipEvidence: resume.hasSessionEvidence });
        this._emit("credential", { provider: addr, macaroonId: resume.session.uuid, maxCap: resume.session.maxCap.toString(), expiresAt, sessionKey: sk.address, adopted: true, resumed: true });
        return { macaroonId: resume.session.uuid, macaroonIdHash: resume.session.macaroonId, provider: addr, clientId, price, maxCap: resume.session.maxCap, expiresAt, sessionKey: ethers.getAddress(sk.address), payer: v.payer, signer: v.signer, delegated: v.delegated };
      }
      const s = {
        provider: { ...p, address: addr },
        payment,
        macaroonId: v.macaroonId,
        uuid: o.uuid || v.macaroonId,
        maxCap: v.maxCap,
        expiresAt,
        price,
        sessionWallet: sk,
        grant: { grant: { ...o.grant.grant }, signature: o.grant.signature },
        seq: 0n,
        cumulative: 0n,
        receipts: [],
        broken: null,
        adopted: true,
        ...(v.delegated ? { delegated: true, signerAddress: v.signer, mandateHash: this.delegate.mandateHash } : {}),
      };
      await this._register(s, clientId, { adopted: true });
      this._emit("credential", { provider: addr, macaroonId: s.uuid, maxCap: s.maxCap.toString(), expiresAt, sessionKey: sk.address, adopted: true });
      return { macaroonId: s.uuid, macaroonIdHash: s.macaroonId, provider: addr, clientId, price, maxCap: s.maxCap, expiresAt, sessionKey: ethers.getAddress(sk.address), payer: v.payer, signer: v.signer, delegated: v.delegated };
    }));
  }

  /**
   * adoptSession 發現這張憑證已有會話或證據時，判斷它是不是「上一次匯入做到一半」（可以補完），或是真的已匯入過（要拒絕）。
   * 可補完 = 全部成立：
   *   - 會話還在（金鑰沒銷毀）、沒有壞掉或停用、序號與累計金額都是 0、沒有票根、沒有進行中紀錄；
   *   - 同一把會話金鑰、同一份 SessionKey 授權簽名，價格、圈存上限、期限都與這次匯入的相同；
   *   - 證據裡只有（最多一筆）這個 clientId 的 session 紀錄，沒有 Voucher、票根或任何事件（沒有用過、沒有退役過）；
   *   - 註冊還沒做完：沒有 session 證據，或這個 clientId 對這個供應商的目前索引還沒指向它。
   * 其餘一律是 SESSION_EXISTS（包含已完整註冊的重複匯入）。
   * @returns {Promise<{session: object, hasSessionEvidence: boolean}|null>}
   */
  async _resumableAdoption(existing, entries, { v, sk, o, clientId, addr, price, expiresAt }) {
    if (!existing) return null; // 只有證據、會話已不在（退役、金鑰銷毀）：這張憑證已經用完或作廢
    if (existing.broken || BigInt(existing.seq) !== 0n || BigInt(existing.cumulative) !== 0n || (existing.receipts && existing.receipts.length > 0)) return null;
    if (await this.store.getInFlight(existing.macaroonId)) return null;
    if (!existing.sessionWallet || ethers.getAddress(existing.sessionWallet.address) !== ethers.getAddress(sk.address)) return null;
    const sameSig = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
    if (!existing.grant || !sameSig(existing.grant.signature, o.grant.signature)) return null;
    if (BigInt(existing.price) !== price || BigInt(existing.maxCap) !== v.maxCap || Number(existing.expiresAt) !== expiresAt) return null;
    if (!existing.provider || ethers.getAddress(existing.provider.address) !== addr) return null;
    if (entries.some((e) => e.kind !== "session")) return null;
    const sessions = entries.filter((e) => e.kind === "session");
    if (sessions.length > 1) return null;
    if (sessions.length === 1) {
      const meta = sessions[0].meta || {};
      if (meta.clientId !== clientId) return null;
      const cur = await this.store.getCurrent(clientId, addr);
      if (cur && String(cur.macaroonId).toLowerCase() === String(existing.macaroonId).toLowerCase()) return null; // 已完整註冊：真的重複匯入
    }
    return { session: existing, hasSessionEvidence: sessions.length === 1 };
  }

  /**
   * 呼叫供應商的端點。
   * @param {object} provider  resolveProvider()／discover() 的結果
   * @param {string} path      相對於供應商端點的路徑
   * @param {object} [o]
   * @param {string} [o.method="POST"]
   * @param {any} [o.body]     會以 JSON 送出
   * @param {boolean} [o.e2ee] 以供應商在鏈上登記的公鑰加密請求，回應也會是加密的
   * @param {string} [o.via]   經由轉送者（例如 API 聚合器）時的位址；路徑不變
   * @param {bigint|string|number} [o.maxPrice]  這一次呼叫願意付的價格上限（選填）。開新會話時，探測到的價格超過它就拋 PRICE_ABOVE_POLICY；沿用既有會話時不檢查（價格是開會話時定的）
   * @param {boolean} [o.allowNewSession=true]  false 時不開新會話：需要開新會話的情況（一開始沒有可用的會話，或沿用的會話被供應商拒絕後要換新的）都改拋 NEW_SESSION_NOT_ALLOWED；被拒的會話照舊刪除（金鑰丟棄、證據保留）並發出 session_rejected
   * @param {string} [o.clientId]  代管模式：這次呼叫屬於哪個客戶端。只用得到這個客戶端自己的會話；預設是建構時的 clientId
   * @param {number} [o.timeoutMs] 送出請求後等待回應的上限；逾時視為結果不明（會話停用為 unknown_in_flight）。省略時不設上限
   */
  async call(provider, path, o = {}) {
    await this.init();
    const clientId = o.clientId || this.clientId;
    const method = (o.method || "POST").toUpperCase();
    const target = new URL(path, provider.endpointUrl.endsWith("/") ? provider.endpointUrl : `${provider.endpointUrl}/`);
    const url = o.via ? new URL(target.pathname + target.search, o.via).toString() : target.toString();
    const hashPath = target.pathname + target.search;
    if (o.e2ee && !provider.pubKey) throw new AgentError("NO_ENCRYPTION_KEY", "the provider has not registered an X25519 key on-chain");
    if ((method === "GET" || method === "HEAD") && o.body !== undefined) throw new AgentError("BAD_REQUEST", "a GET or HEAD request cannot carry a body");

    // spins：等鎖後發現會話已用完或下線而重來的次數（並行時正常會發生）；rejectedOnce：沿用的會話被供應商 402 拒絕後已換新重試過一次。
    // 兩者分開計：鎖競爭不應吃掉「被拒絕後重試一次」的機會
    let rejectedOnce = false;
    for (let spins = 0; ; spins++) {
      if (spins > 20) throw new AgentError("SESSION_UNUSABLE", "could not get a usable session after several attempts");
      let s = await this.store.getCurrent(clientId, provider.address);
      let fresh = false;
      if (!this._usable(s)) {
        if (o.allowNewSession === false) {
          // 呼叫端不許再開新憑證（例如當日圈存額度已滿，或代管模式只用擁有者簽好的憑證）：沒有可用的會話，
          // 或沿用的會話剛被供應商拒絕（上面已刪除並發出 session_rejected）
          throw new AgentError("NEW_SESSION_NOT_ALLOWED", "no usable session with this provider and the caller does not allow opening a new one");
        }
        try {
          // 同一個客戶端對同一個供應商同時只開一張：等鎖的呼叫看到別人開好的就直接用
          const r = await this.store.withLock(`open:${clientId}:${String(provider.address).toLowerCase()}`, async () => {
            const cur = await this.store.getCurrent(clientId, provider.address);
            if (this._usable(cur)) return { s: cur, fresh: false };
            return { s: await this._openSession(provider, url, method, o.maxPrice, clientId), fresh: true };
          });
          s = r.s;
          fresh = r.fresh;
        } catch (e) {
          if (e.code === "EXACT_ONLY" && this.policy.exact.enabled && !o.e2ee) {
            // 單次價格上限沿用 settle402-batch 的政策（maxPricePerCall），再取呼叫端這次的上限中較小者
            const caps = [BigInt(this.policy.maxPricePerCall), ...(o.maxPrice !== undefined && o.maxPrice !== null ? [BigInt(o.maxPrice)] : [])];
            const maxPrice = caps.reduce((a, b) => (a < b ? a : b));
            return this.payExact(url, { method, body: o.body, maxPrice, payTo: provider.address, _requirements: e.detail && e.detail.requirements });
          }
          throw e;
        }
      }

      // 同一張憑證的呼叫排隊：序號與累計金額只能一個一個往前
      const outcome = await this.store.withLock(`session:${String(s.macaroonId).toLowerCase()}`, async () => {
        const cur = await this.store.getSession(s.macaroonId); // 等鎖期間可能已被別的呼叫用掉額度或下線
        if (!cur || !this._usable(cur)) return { retry: true };
        const pending = await this.store.getInFlight(cur.macaroonId);
        if (pending) {
          // 上一次送出後沒有記下結果（例如重啟前當機）：不知道供應商有沒有計入，不沿用這個序號
          await this._markUnknown(cur, pending.seq, "an earlier call has no recorded outcome");
          return { retry: true };
        }
        return this._sendOn(cur, { provider, url, method, hashPath, o, fresh, canRetryRejected: !rejectedOnce && !fresh, clientId });
      });
      if (outcome.rejected) rejectedOnce = true;
      if (outcome.retry) continue;
      return outcome.result;
    }
  }

  /** 在已鎖定的會話上送出一次呼叫（序號、Voucher、票根）。回傳 { result } 或 { retry: true } */
  async _sendOn(s, { provider, url, method, hashPath, o, fresh, canRetryRejected, clientId }) {
    const id = s.macaroonId;
    const seq = s.seq + 1n;
    const cumulative = s.cumulative + s.price;
    const context = { macaroonId: s.macaroonId, seq: seq.toString(), method, path: hashPath };
    const plaintext = o.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(o.body), "utf8");
    let wire = plaintext;
    let responseKey = null;
    let contentType = "application/json";
    if (o.e2ee) {
      const sealed = e2ee.sealRequest(provider.pubKey, plaintext, context);
      wire = Buffer.from(JSON.stringify(sealed.envelope), "utf8");
      responseKey = sealed.responseKey;
      contentType = t.E2EE_CONTENT_TYPE;
    }
    const voucher = await session.signVoucher(s.sessionWallet, this.ctx, {
      macaroonId: s.macaroonId,
      seq,
      cumulativeAmount: cumulative,
      requestHash: session.requestHash(method, hashPath, wire),
    });
    // 送出前先存證據、再記下「進行中」：行程在這之後當機，重啟時知道有一張 Voucher 結果不明
    await this.store.appendEvidence(id, { kind: "voucher", seq: seq.toString(), voucher, method, path: hashPath });
    await this.store.markInFlight(id, seq);

    const started = Date.now();
    let res;
    let raw;
    try {
      res = await this.providerFetch(url, {
        method,
        redirect: "error", // 轉址會把憑證與內容送到別的主機
        headers: {
          "content-type": contentType,
          [H.PAYMENT_SIGNATURE]: t.encodeHeader(s.payment),
          [H.SESSION]: t.encodeHeader(s.grant),
          [H.VOUCHER]: t.encodeHeader(voucher),
        },
        body: method === "GET" || method === "HEAD" ? undefined : wire,
        ...(o.timeoutMs ? { signal: AbortSignal.timeout(Number(o.timeoutMs)) } : {}),
      });
      raw = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      const code = errorCauseCode(e);
      if (NOT_SENT_CODES.has(code)) {
        // 連線都沒建立，請求不可能送到供應商：這個序號沒有用掉
        await this.store.appendEvidence(id, { kind: "event", event: "not_sent", reason: String(code), seq: seq.toString() });
        await this.store.clearInFlight(id);
      } else {
        // 送出後沒有拿到回應：供應商可能已把這張 Voucher 計入。不用同一個序號改送別的請求：停用會話、保留證據
        await this._markUnknown(s, seq, `no response: ${e && e.message}`);
      }
      throw e;
    }
    const elapsedMs = Date.now() - started;

    if (res.status === 402) {
      // 供應商不再接受這個會話（已關閉、即將到期…）：換一張憑證重試一次
      let reason = null;
      try {
        reason = JSON.parse(raw.toString("utf8")).error;
      } catch {
        /* ignore */
      }
      await this.store.clearInFlight(id);
      await this.store.clearCurrent(clientId, provider.address, id);
      await this._retire(id, `rejected: ${reason}`);
      this._emit("session_rejected", { provider: provider.address, reason });
      // 委派簽名的憑證被以簽名不符拒絕：不自動重開（同樣的委派簽名只會再被拒），記下這個供應商，回報錯誤
      const refusedDelegation = this._sessionDelegated(s) && DELEGATION_REFUSED_REASONS.has(reason);
      if (refusedDelegation) this._delegationRefused.set(`${clientId}\n${provider.address}`, this.now());
      if (canRetryRejected && !refusedDelegation) return { retry: true, rejected: true };
      throw new AgentError("PAYMENT_REJECTED", `the provider rejected the payment: ${reason}`, { reason });
    }

    let receipt = null;
    if (res.status >= 200 && res.status < 400) {
      receipt = t.decodeHeader(res.headers.get(H.RECEIPT));
      const v = session.verifyReceipt(this.ctx, receipt, {
        provider: provider.address,
        macaroonId: s.macaroonId,
        seq,
        cumulativeAmount: cumulative,
        responseHash: session.responseHash(res.status, raw),
      });
      // 供應商已把這次呼叫計入用量（它持有我們簽的 Voucher）
      s.seq = seq;
      s.cumulative = cumulative;
      if (!v.ok) {
        // 沒有有效的票根：回應可能被改動，或供應商不肯簽。停用這個會話，保留手上的證據
        s.broken = v.reason;
        await this.store.appendEvidence(id, { kind: "receipt_invalid", seq: seq.toString(), reason: v.reason, receipt });
        await this._putIfLive(s);
        await this.store.clearInFlight(id);
        this._emit("receipt_invalid", { provider: provider.address, seq: seq.toString(), reason: v.reason });
        throw new AgentError("INVALID_RECEIPT", `the response did not carry a valid receipt: ${v.reason}`, { reason: v.reason, voucher });
      }
      s.receipts.push(receipt);
      await this.store.appendEvidence(id, { kind: "receipt", seq: seq.toString(), receipt });
      await this._putIfLive(s);
    }
    await this.store.clearInFlight(id);

    let data = raw;
    const resType = String(res.headers.get("content-type") || "");
    if (resType.startsWith(t.E2EE_CONTENT_TYPE)) {
      if (!responseKey) throw new AgentError("UNEXPECTED_RESPONSE", "received an encrypted response to a plaintext request");
      data = e2ee.openResponse(responseKey, JSON.parse(raw.toString("utf8")), context, res.status);
    } else if (o.e2ee && res.status >= 200 && res.status < 400) {
      throw new AgentError("UNEXPECTED_RESPONSE", "the provider answered an encrypted request in plaintext");
    }
    let json = null;
    try {
      json = JSON.parse(data.toString("utf8"));
    } catch {
      /* 非 JSON */
    }
    this._emit("call", {
      provider: provider.address,
      status: res.status,
      seq: seq.toString(),
      cumulative: s.cumulative.toString(),
      elapsedMs,
      newSession: fresh,
      e2ee: !!o.e2ee,
    });
    return {
      result: {
        status: res.status,
        ok: res.status >= 200 && res.status < 400,
        data: json ?? data,
        receipt,
        elapsedMs,
        newSession: fresh,
        session: { macaroonId: s.uuid, macaroonIdHash: s.macaroonId, seq: Number(s.seq), cumulativeAmount: s.cumulative, maxCap: s.maxCap, expiresAt: s.expiresAt },
      },
    };
  }

  // ── x402 exact（D23）──

  /** 這份付款條件（accepted）能不能簽：網路與 USDC 是代理已知的部署、金額在政策內、收款地址符合預期 */
  _checkExactAccepted(accepted, o = {}) {
    if (!accepted || accepted.scheme !== t.EXACT_SCHEME || accepted.network !== `eip155:${this.ctx.chainId}` || !ethers.isAddress(accepted.asset) || ethers.getAddress(accepted.asset) !== this.usdc) {
      throw new AgentError("NO_ACCEPTABLE_PAYMENT", "the service does not accept the exact scheme with this deployment's USDC");
    }
    const method3009 = accepted.extra?.assetTransferMethod;
    if (method3009 !== undefined && method3009 !== "eip3009") throw new AgentError("NO_ACCEPTABLE_PAYMENT", `unsupported assetTransferMethod ${method3009}`);
    if (!ethers.isAddress(accepted.payTo)) throw new AgentError("UNEXPECTED_RESPONSE", "payTo is not an address");
    const payTo = ethers.getAddress(accepted.payTo);
    if (o.payTo && payTo !== ethers.getAddress(o.payTo)) throw new AgentError("PAYEE_MISMATCH", "payTo is not the expected recipient");
    const amount = BigInt(accepted.amount);
    const limit = o.maxPrice !== undefined && o.maxPrice !== null ? BigInt(o.maxPrice) : null;
    if (amount <= 0n || amount > BigInt(this.policy.exact.maxAmount) || (limit !== null && amount > limit)) {
      throw new AgentError("PRICE_ABOVE_POLICY", `price ${amount} exceeds the exact payment limit`);
    }
    return { payTo, amount };
  }

  /** 授權的有效期上限：服務的 maxTimeoutSeconds 與政策的 maxValiditySeconds 中較小者（至少 30 秒） */
  _exactTtl(accepted, o = {}) {
    const caps = [Number(accepted.maxTimeoutSeconds) || 60, Number(this.policy.exact.maxValiditySeconds)];
    if (o.validitySeconds !== undefined && o.validitySeconds !== null) caps.push(Number(o.validitySeconds));
    return Math.max(30, Math.min(...caps));
  }

  /**
   * exact 付款的第一步（不簽名）：探測服務的 402，回傳付款條件與要由擁有者簽的 EIP-3009 TransferWithAuthorization。
   * 代管模式：把 typedData 交給主控台讓擁有者簽，再用 submitExact() 送出。不需要 signer，也不需要 policy.exact.enabled
   * （那個開關管的是代理自己簽名付款）；但金額、收款地址的政策檢查照樣執行。
   *
   * @param {string} url
   * @param {object} [o]
   * @param {string} [o.method="GET"]   探測用的方法（之後 submitExact 要用同一個）
   * @param {any} [o.body]
   * @param {bigint|string|number} [o.maxPrice]
   * @param {string} [o.payTo]          要求的收款地址
   * @param {number} [o.validitySeconds]  授權的有效期（秒），取它與服務、政策的較小者
   * @returns {Promise<{requirements:{x402Version:number, resource?:object, accepted:object},
   *   typedData:{domain:object, types:object, primaryType:string, message:object}, url:string, method:string, payTo:string, amount:string, validBefore:string}>}
   */
  async buildExact(url, o = {}) {
    await this.init();
    const method = (o.method || "GET").toUpperCase();
    if ((method === "GET" || method === "HEAD") && o.body !== undefined) throw new AgentError("BAD_REQUEST", "a GET or HEAD request cannot carry a body");
    const body = method === "GET" || method === "HEAD" ? undefined : o.body === undefined ? undefined : JSON.stringify(o.body);

    // o._requirements：call() 已探測過這個端點（內部用），不必再送一次沒有付款的請求
    let reqs = o._requirements || null;
    if (!reqs) {
      const first = await this.providerFetch(url, { method, redirect: "error", headers: { "content-type": "application/json" }, body });
      if (first.status !== 402) {
        const raw = Buffer.from(await first.arrayBuffer());
        throw new AgentError("UNEXPECTED_RESPONSE", `expected 402 from ${url}, got ${first.status}`, { status: first.status, body: raw.toString("utf8").slice(0, 200) });
      }
      reqs = t.decodeHeader(first.headers.get(H.PAYMENT_REQUIRED)) || (await first.json().catch(() => null));
    }
    const accepted = (reqs?.accepts || []).find(
      (a) => a.scheme === t.EXACT_SCHEME && a.network === `eip155:${this.ctx.chainId}` && ethers.isAddress(a.asset) && ethers.getAddress(a.asset) === this.usdc
    );
    if (!accepted) throw new AgentError("NO_ACCEPTABLE_PAYMENT", "the service does not accept the exact scheme with this deployment's USDC");
    const { payTo, amount } = this._checkExactAccepted(accepted, o);

    const domain = await this._usdcDomain();
    const now = this.now();
    const message = {
      from: this.address,
      to: payTo,
      value: amount.toString(),
      validAfter: String(Math.max(0, now - 60)),
      validBefore: String(now + this._exactTtl(accepted, o)),
      nonce: ethers.hexlify(ethers.randomBytes(32)).toLowerCase(),
    };
    return {
      requirements: { x402Version: t.X402_VERSION, ...(reqs.resource ? { resource: reqs.resource } : {}), accepted },
      typedData: { domain, types: eip3009.TRANSFER_TYPES, primaryType: "TransferWithAuthorization", message },
      url,
      method,
      payTo,
      amount: amount.toString(),
      validBefore: message.validBefore,
    };
  }

  /**
   * exact 付款的第二步：送出擁有者已簽好的授權並回傳結果。送出前在本機核對：付款人是 payer、收款人與金額與付款條件相同、
   * 簽名者就是 payer、授權尚未過期且有效期沒有長過政策的上限；任何一項不符都拋 AgentError 且不送出。
   * 不需要 signer。款項只依這一份授權付出；失敗後不要重送同一份（一份授權只換一次交付），要再付就重新 buildExact。
   *
   * @param {string} url
   * @param {{requirements:object, authorization:object, signature:string}} p  buildExact() 的 requirements、擁有者簽的 message、簽名
   * @param {object} [o]
   * @param {string} [o.method="GET"]
   * @param {any} [o.body]       以 JSON 送出
   * @param {bigint|string|number} [o.maxPrice]
   * @param {string} [o.payTo]
   * @returns {Promise<{status:number, ok:boolean, data:any, payment:{scheme:string, payTo:string, amount:string, transaction:string|null, payer:string|null}, elapsedMs:number}>}
   */
  async submitExact(url, p = {}, o = {}) {
    // 失敗時在錯誤上標記 sendStarted：false = 在送出付款請求之前就失敗（初始化、讀鏈、本機核對），款項不可能付出；
    // true = 已經（或正要）送出，結果要依錯誤碼判斷。呼叫端（代管服務）據此區分 FAILED 與 UNKNOWN
    const state = { sendStarted: false };
    try {
      return await this._submitExact(url, p, o, state);
    } catch (e) {
      if (e && typeof e === "object" && !Object.isFrozen(e)) {
        try {
          e.sendStarted = state.sendStarted;
        } catch {
          /* 唯讀的錯誤物件：不標記，呼叫端當作結果不明 */
        }
      }
      throw e;
    }
  }

  async _submitExact(url, p, o, state) {
    await this.init();
    const method = (o.method || "GET").toUpperCase();
    if ((method === "GET" || method === "HEAD") && o.body !== undefined) throw new AgentError("BAD_REQUEST", "a GET or HEAD request cannot carry a body");
    const bad = (reason) => new AgentError("EXACT_AUTHORIZATION_INVALID", `EXACT_AUTHORIZATION_INVALID: ${reason}`, { reason });
    const reqs = p.requirements;
    const accepted = reqs && reqs.accepted;
    const { payTo, amount } = this._checkExactAccepted(accepted, o);
    const a = p.authorization;
    if (!a || typeof p.signature !== "string") throw bad("authorization and signature are required");
    let authorization;
    try {
      authorization = {
        from: ethers.getAddress(a.from),
        to: ethers.getAddress(a.to),
        value: BigInt(a.value).toString(),
        validAfter: BigInt(a.validAfter ?? 0).toString(),
        validBefore: BigInt(a.validBefore).toString(),
        nonce: String(a.nonce).toLowerCase(),
      };
      if (!t.isBytes32(authorization.nonce)) throw new Error("nonce must be bytes32");
    } catch (e) {
      throw bad(`malformed authorization: ${e.message}`);
    }
    if (authorization.from !== this.address) throw bad("from is not the payer");
    if (authorization.to !== payTo) throw bad("to is not the payee in the requirements");
    if (BigInt(authorization.value) !== amount) throw bad("value is not the price in the requirements");
    const now = this.now();
    const validBefore = BigInt(authorization.validBefore);
    if (validBefore <= BigInt(now)) throw bad("the authorization has expired");
    if (validBefore > BigInt(now + this._exactTtl(accepted, o) + 60)) throw bad("the authorization is valid for longer than the policy allows");
    const domain = await this._usdcDomain();
    let signer;
    try {
      signer = ethers.verifyTypedData(domain, eip3009.TRANSFER_TYPES, authorization, t.normalizeSignature(p.signature));
    } catch (e) {
      throw bad(`malformed signature: ${e.message}`);
    }
    if (signer !== this.address) throw bad("the signature is not the payer's");
    const payload = { signature: t.normalizeSignature(p.signature), authorization };
    const payment = { x402Version: t.X402_VERSION, ...(reqs.resource ? { resource: reqs.resource } : {}), accepted, payload };
    this._emit("exact_payment", { url, payTo, amount: amount.toString(), nonce: authorization.nonce });

    const body = method === "GET" || method === "HEAD" ? undefined : o.body === undefined ? undefined : JSON.stringify(o.body);
    const started = Date.now();
    state.sendStarted = true;
    const res = await this.providerFetch(url, { method, redirect: "error", headers: { "content-type": "application/json", [H.PAYMENT_SIGNATURE]: t.encodeHeader(payment) }, body });
    const raw = Buffer.from(await res.arrayBuffer());
    const elapsedMs = Date.now() - started;
    const pr = t.decodeHeader(res.headers.get(H.PAYMENT_RESPONSE));
    let json = null;
    try {
      json = JSON.parse(raw.toString("utf8"));
    } catch {
      /* 非 JSON */
    }
    if (res.status === 402) {
      throw new AgentError("PAYMENT_REJECTED", `the service rejected the payment: ${json?.error || pr?.errorReason || "unknown"}`, {
        reason: json?.error || pr?.errorReason || null,
        transaction: pr?.transaction || null,
        // settlement_pending／settlement_queued：交易可能稍後才確認，這筆款項可能已經付出，但這次沒有拿到內容。
        // 不要以同一份 payment 重送（一份授權只換一次交付，facilitator 會回 duplicate_settlement）；
        // 以 transaction 查證款項，要取得內容必須再付一次（新的授權）
        payment,
      });
    }
    this._emit("call", { url, status: res.status, scheme: t.EXACT_SCHEME, transaction: pr?.transaction || null, elapsedMs });
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 400,
      data: json ?? raw,
      payment: { scheme: t.EXACT_SCHEME, payTo, amount: amount.toString(), transaction: pr?.transaction || null, payer: pr?.payer || null },
      elapsedMs,
    };
  }

  /**
   * 以 x402 標準 exact scheme 付款並取得資源（D23）：從代理錢包裡的 USDC 簽 EIP-3009 TransferWithAuthorization，
   * 款項由服務指定的 facilitator 代送、直接轉給 payTo，不經過 Vault（沒有 Exit 與爭議保障）。
   * 可用於任何 x402 服務，不限於 Registry 登記的供應商。需要 policy.exact.enabled 與 signer；
   * 沒有 signer 的代管模式改用 buildExact()＋擁有者簽名＋submitExact()。
   *
   * 代理核對的事項：網路與 USDC 必須是代理已知的部署；金額不超過 policy.exact.maxAmount 與 o.maxPrice；
   * 指定 o.payTo 時收款地址必須相同。簽名的 domain 由代理自己讀鏈重建（不採信 402 回應的 name／version）。
   * @param {string} url
   * @param {object} [o]
   * @param {string} [o.method="GET"]
   * @param {any} [o.body]       以 JSON 送出
   * @param {bigint|string|number} [o.maxPrice]
   * @param {string} [o.payTo]   要求的收款地址（例如鏈上登記的供應商地址）
   * @returns {Promise<{status:number, ok:boolean, data:any, payment:{scheme:string, payTo:string, amount:string, transaction:string|null, payer:string|null}, elapsedMs:number}>}
   */
  async payExact(url, o = {}) {
    await this.init();
    if (!this.policy.exact.enabled) throw new AgentError("EXACT_DISABLED", "policy.exact.enabled is false");
    const method = (o.method || "GET").toUpperCase();
    if ((method === "GET" || method === "HEAD") && o.body !== undefined) throw new AgentError("BAD_REQUEST", "a GET or HEAD request cannot carry a body");
    const signer = await this._requireSigner("an exact payment");
    const built = await this.buildExact(url, o);
    const { domain, types, message } = built.typedData;
    const signature = await signer.signTypedData(domain, types, message);
    return this.submitExact(url, { requirements: built.requirements, authorization: message, signature }, { method, body: o.body, maxPrice: o.maxPrice, payTo: o.payTo });
  }

  // ── 查詢 ──

  _sessionList(clientId) {
    if (typeof this.store.sessionsView !== "function") throw new AgentError("SYNC_UNSUPPORTED", "this store has no synchronous view; use listSessions()");
    return [...this.store.sessionsView(clientId || this.clientId).values()];
  }

  _summaryOf(s) {
    return {
      provider: s.provider.address,
      macaroonId: s.uuid,
      macaroonIdHash: s.macaroonId,
      calls: Number(s.seq),
      cumulativeAmount: s.cumulative.toString(),
      maxCap: s.maxCap.toString(),
      expiresAt: s.expiresAt,
      lastReceipt: s.receipts[s.receipts.length - 1] || null,
      broken: s.broken,
    };
  }

  /** 目前持有的會話摘要（含最後一張票根：使用者在爭議中可出示的證據）。預設只含建構時 clientId 的會話（同步；需要記憶體 store） */
  summary(o = {}) {
    return this._sessionList(o.clientId).map((s) => this._summaryOf(s));
  }

  /** 同 summary()，但可用於任何 store */
  async listSessions(o = {}) {
    return (await this.store.listSessions({ clientId: o.clientId || this.clientId })).map((s) => this._summaryOf(s));
  }

  /**
   * 這個會話的證據，摺成一份：{ macaroonId, meta, grant（SessionKey 授權）, vouchers, receipts, invalidReceipts, events }。
   * 會話被拒絕、被取代或停用後仍查得到（證據不隨會話刪除）。macaroonId 可以是憑證 UUID 或其 bytes32 雜湊。
   * 傳入 clientId 時，只回傳屬於這個客戶端的；沒有任何紀錄時回傳 null。
   */
  async evidenceOf(macaroonId, o = {}) {
    const live = await this.store.findSession(macaroonId);
    const entries = await this.store.getEvidence(live ? live.macaroonId : macaroonId);
    if (!entries || entries.length === 0) return null;
    const f = foldEvidence(entries);
    if (o.clientId && f.meta && f.meta.clientId !== o.clientId) return null;
    return f;
  }

  /**
   * 這個會話保存的全部票根（複本，不含會話私鑰）。macaroonId 可以是憑證 UUID 或其 bytes32 雜湊。
   * 會話已下線時從證據取；完全沒有紀錄時回傳 null。傳入 clientId 時，只回傳屬於這個客戶端的。
   * 同步版本需要記憶體 store；其他 store 用 evidenceOf()。
   */
  receiptsOf(macaroonId, o = {}) {
    const st = this.store;
    if (typeof st.findSessionSync !== "function") throw new AgentError("SYNC_UNSUPPORTED", "this store has no synchronous view; use evidenceOf()");
    const s = st.findSessionSync(macaroonId);
    if (s) {
      if (o.clientId && st.sessionsView(o.clientId).get(s.provider.address) !== s) return null;
      return JSON.parse(JSON.stringify(s.receipts));
    }
    const entries = st.evidenceSync(macaroonId);
    if (!entries) return null;
    const f = foldEvidence(entries);
    if (o.clientId && f.meta && f.meta.clientId !== o.clientId) return null;
    return JSON.parse(JSON.stringify(f.receipts));
  }
}

module.exports = { Agent, AgentError, DEFAULT_POLICY, MemorySessionStore, foldEvidence, DEFAULT_CLIENT, NOT_SENT_CODES, errorCauseCode };
