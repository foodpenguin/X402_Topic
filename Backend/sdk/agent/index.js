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

"use strict";

const { ethers } = require("ethers");
const t = require("../common/types");
const session = require("../common/session");
const e2ee = require("../common/e2ee");
const eip3009 = require("../common/eip3009");

const H = t.HEADERS;
const coder = ethers.AbiCoder.defaultAbiCoder();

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
   * @param {import('ethers').Wallet} o.wallet   使用者金鑰，連上目標鏈的 RPC（讀 Registry；Zap 時送交易）
   * @param {string} o.gatewayUrl                Gateway 的 API 位址（含 /v1）
   * @param {object} o.deployment                代理信任的部署（必填；不從 Gateway 取得）
   * @param {string} o.deployment.vault
   * @param {string} o.deployment.registry
   * @param {string} [o.deployment.depositRouter]  gasless-deposit／zap-deposit 需要
   * @param {object} [o.deployment.source]         gasless-burn 需要：{ chainId, router, usdc, usdcDomain: { name, version } }
   * @param {object} [o.policy]                  預算政策（見 DEFAULT_POLICY）
   * @param {(e:object)=>void} [o.onEvent]       時間軸事件
   * @param {()=>Promise<void>} [o.onWait]       等待入帳的每一輪呼叫一次（測試用來推進本機鏈與背景工作）
   */
  constructor(o) {
    this.wallet = o.wallet;
    this.address = o.wallet.address;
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
    this.fetch = o.fetch || fetch;
    this.onEvent = o.onEvent || null;
    this.onWait = o.onWait || null;
    this.now = o.now || (() => Math.floor(Date.now() / 1000));
    this.events = [];
    this.sessions = new Map(); // providerAddress → session
    this._opens = new Map(); // providerAddress → 最近開新會話的時間
    this.meta = null;
    this._t0 = Date.now();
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
    const net = await this.wallet.provider.getNetwork();
    const vault = ethers.getAddress(this.deployment.vault);
    const usdc = ethers.getAddress(await new ethers.Contract(vault, VAULT_ABI, this.wallet.provider).getUSDCAddress());
    const m = await this._api("GET", "/meta");
    if (Number(net.chainId) !== Number(m.chainId)) throw new AgentError("WRONG_CHAIN", `wallet RPC is chain ${net.chainId}, gateway is chain ${m.chainId}`);
    const gw = m.deployment && m.deployment.contracts;
    if (!gw || ethers.getAddress(gw.vault) !== vault || ethers.getAddress(gw.usdc) !== usdc) {
      throw new AgentError("GATEWAY_DEPLOYMENT_MISMATCH", "the gateway serves a different deployment than the one this agent is configured for");
    }
    this.meta = m;
    this.ctx = { chainId: Number(net.chainId), vault };
    this.usdc = usdc;
    this.registry = new ethers.Contract(ethers.getAddress(this.deployment.registry), REGISTRY_ABI, this.wallet.provider);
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
    const c = new ethers.Contract(this.usdc, USDC_ABI, this.wallet.provider);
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
    body.signature = await this.wallet.signTypedData(domain, RECEIVE_TYPES, { from: this.address, to: router, value: amount, validAfter: 0, validBefore, nonce });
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
    const tp = this.policy.topUp;
    const ethAmount = BigInt(tp.ethAmount);
    const floor = BigInt(tp.minUsdcOut);
    if (ethAmount <= 0n || floor <= 0n) throw new AgentError("BAD_POLICY", "topUp.ethAmount and topUp.minUsdcOut are required for zap-deposit");
    if (!this.deployment.depositRouter) throw new AgentError("BAD_CONFIG", "deployment.depositRouter is required for zap-deposit");
    const routerAddress = ethers.getAddress(this.deployment.depositRouter);
    const router = new ethers.Contract(routerAddress, DEPOSIT_ROUTER_ABI, this.wallet);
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
    const head = await this.wallet.provider.getBlock("latest");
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
    const res = await this.fetch(url, { method, redirect: "error" });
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

  async _openSession(provider, url, method, maxPrice) {
    // 開新會話會圈存一筆額度（可能還會補充餘額）：限制頻率，轉送者反覆回 402 也不會一直開下去
    const recent = (this._opens.get(provider.address) || []).filter((t0) => Date.now() - t0 < 60000);
    if (recent.length >= this.policy.maxSessionsPerMinute) throw new AgentError("SESSION_RATE_LIMIT", "too many new sessions with this provider in the last minute");
    // 探測之後才計入：探測失敗（例如供應商只接受 exact、價格超過政策）沒有開會話，不佔名額
    const { price, accepted, resource } = await this._probe(provider, url, method);
    recent.push(Date.now());
    this._opens.set(provider.address, recent);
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
    const userSignature = await this.wallet.signTypedData(t.domain(this.ctx.chainId, this.ctx.vault), t.LOCK_AUTHORIZATION_TYPES, auth);
    const issued = await this._api("POST", "/auth/macaroon", { lockAuthorization: a, userSignature });

    // 會話金鑰：只存在這個行程的記憶體；主金鑰之後不再參與每次呼叫
    const sessionWallet = ethers.Wallet.createRandom();
    const grant = await session.signSessionKey(this.wallet, this.ctx, { macaroonId: issued.macaroonIdHash, sessionKey: sessionWallet.address, expiresAt: issued.expiresAt });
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
    };
    this.sessions.set(provider.address, s);
    this._emit("credential", { provider: provider.address, macaroonId: s.uuid, maxCap: cap.toString(), expiresAt: s.expiresAt, sessionKey: sessionWallet.address });
    return s;
  }

  _usable(s) {
    return s && !s.broken && this.now() < s.expiresAt - 90 && s.cumulative + s.price <= s.maxCap;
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
   * @param {boolean} [o.allowNewSession=true]  false 時不開新會話：需要開新會話的情況（一開始沒有可用的會話，或沿用的會話被供應商拒絕後要換新的）都改拋 NEW_SESSION_NOT_ALLOWED；被拒的會話照舊刪除並發出 session_rejected
   */
  async call(provider, path, o = {}) {
    await this.init();
    const method = (o.method || "POST").toUpperCase();
    const target = new URL(path, provider.endpointUrl.endsWith("/") ? provider.endpointUrl : `${provider.endpointUrl}/`);
    const url = o.via ? new URL(target.pathname + target.search, o.via).toString() : target.toString();
    const hashPath = target.pathname + target.search;
    if (o.e2ee && !provider.pubKey) throw new AgentError("NO_ENCRYPTION_KEY", "the provider has not registered an X25519 key on-chain");
    if ((method === "GET" || method === "HEAD") && o.body !== undefined) throw new AgentError("BAD_REQUEST", "a GET or HEAD request cannot carry a body");

    for (let attempt = 0; ; attempt++) {
      let s = this.sessions.get(provider.address);
      const fresh = !this._usable(s);
      if (fresh && o.allowNewSession === false) {
        // 呼叫端不許再開新憑證（例如當日圈存額度已滿）：沒有可用的會話，或沿用的會話剛被供應商拒絕（上面已刪除並發出 session_rejected）
        throw new AgentError("NEW_SESSION_NOT_ALLOWED", "no usable session with this provider and the caller does not allow opening a new one");
      }
      if (fresh) {
        try {
          s = await this._openSession(provider, url, method, o.maxPrice);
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

      const started = Date.now();
      const res = await this.fetch(url, {
        method,
        redirect: "error", // 轉址會把憑證與內容送到別的主機
        headers: {
          "content-type": contentType,
          [H.PAYMENT_SIGNATURE]: t.encodeHeader(s.payment),
          [H.SESSION]: t.encodeHeader(s.grant),
          [H.VOUCHER]: t.encodeHeader(voucher),
        },
        body: method === "GET" || method === "HEAD" ? undefined : wire,
      });
      const raw = Buffer.from(await res.arrayBuffer());
      const elapsedMs = Date.now() - started;

      if (res.status === 402) {
        // 供應商不再接受這個會話（已關閉、即將到期…）：換一張憑證重試一次
        let reason = null;
        try {
          reason = JSON.parse(raw.toString("utf8")).error;
        } catch {
          /* ignore */
        }
        this.sessions.delete(provider.address);
        this._emit("session_rejected", { provider: provider.address, reason });
        if (attempt === 0 && !fresh) continue;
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
          this._emit("receipt_invalid", { provider: provider.address, seq: seq.toString(), reason: v.reason });
          throw new AgentError("INVALID_RECEIPT", `the response did not carry a valid receipt: ${v.reason}`, { reason: v.reason, voucher });
        }
        s.receipts.push(receipt);
      }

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
        status: res.status,
        ok: res.status >= 200 && res.status < 400,
        data: json ?? data,
        receipt,
        elapsedMs,
        newSession: fresh,
        session: { macaroonId: s.uuid, macaroonIdHash: s.macaroonId, seq: Number(s.seq), cumulativeAmount: s.cumulative, maxCap: s.maxCap, expiresAt: s.expiresAt },
      };
    }
  }

  /**
   * 以 x402 標準 exact scheme 付款並取得資源（D23）：從代理錢包裡的 USDC 簽 EIP-3009 TransferWithAuthorization，
   * 款項由服務指定的 facilitator 代送、直接轉給 payTo，不經過 Vault（沒有 Exit 與爭議保障）。
   * 可用於任何 x402 服務，不限於 Registry 登記的供應商。需要 policy.exact.enabled。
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
    const body = method === "GET" || method === "HEAD" ? undefined : o.body === undefined ? undefined : JSON.stringify(o.body);
    const send = (headers = {}) => this.fetch(url, { method, redirect: "error", headers: { "content-type": "application/json", ...headers }, body });

    // o._requirements：call() 已探測過這個端點（內部用），不必再送一次沒有付款的請求
    let reqs = o._requirements || null;
    if (!reqs) {
      const first = await send();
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

    const domain = await this._usdcDomain();
    const ttl = Math.max(30, Math.min(Number(accepted.maxTimeoutSeconds) || 60, Number(this.policy.exact.maxValiditySeconds)));
    const now = this.now();
    const payload = await eip3009.signTransfer(this.wallet, domain, { to: payTo, value: amount, validAfter: Math.max(0, now - 60), validBefore: now + ttl });
    const payment = { x402Version: t.X402_VERSION, ...(reqs.resource ? { resource: reqs.resource } : {}), accepted, payload };
    this._emit("exact_payment", { url, payTo, amount: amount.toString(), nonce: payload.authorization.nonce });

    const started = Date.now();
    const res = await send({ [H.PAYMENT_SIGNATURE]: t.encodeHeader(payment) });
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

  /** 目前持有的會話摘要（含最後一張票根：使用者在爭議中可出示的證據） */
  summary() {
    return [...this.sessions.values()].map((s) => ({
      provider: s.provider.address,
      macaroonId: s.uuid,
      macaroonIdHash: s.macaroonId,
      calls: Number(s.seq),
      cumulativeAmount: s.cumulative.toString(),
      maxCap: s.maxCap.toString(),
      expiresAt: s.expiresAt,
      lastReceipt: s.receipts[s.receipts.length - 1] || null,
      broken: s.broken,
    }));
  }

  /**
   * 這個會話目前保存的全部票根（複本，不含會話私鑰）。macaroonId 可以是憑證 UUID 或其 bytes32 雜湊。
   * 只找得到目前持有的會話；找不到時回傳 null。
   */
  receiptsOf(macaroonId) {
    const id = String(macaroonId).toLowerCase();
    for (const s of this.sessions.values()) {
      if (String(s.uuid).toLowerCase() === id || String(s.macaroonId).toLowerCase() === id) return JSON.parse(JSON.stringify(s.receipts));
    }
    return null;
  }
}

module.exports = { Agent, AgentError, DEFAULT_POLICY };
