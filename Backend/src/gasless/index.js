// src/gasless/index.js
// Gasless 代送的鏈上存取與啟動核對（規格 v3 §13）。
//
// 代送者沒有任何鏈上特權，也不能更改使用者簽名涵蓋的條件：
//   - 入金、跨鏈燒毀：使用者簽 USDC 的 EIP-3009 ReceiveWithAuthorization，收款人是 Router 合約。
//     EIP-3009 的 nonce 由 Router 依（受益人、手續費、手續費收款人、跨鏈參數、salt）重算，改任何一項簽名即失效。
//     手續費付給簽名指定的收款人（本服務的代送者地址），不是「誰送出就給誰」：抄走交易的人拿不到。
//   - 出金：既有的 WithdrawProof 經 Vault.userWithdrawFor／providerWithdrawFor 送出，款項只付給帳戶本人；
//     Vault 另驗證帳戶本人對 WithdrawRequest 的簽名（與向 Gateway 申請出金時簽的是同一份）。
//
// 帳本原則不變：本模組不寫 Account／LedgerOp。入帳只來自 Vault 的 Deposit 事件，出金由 Withdrawn 事件銷帳。
// 與 src/chain 相同的約定：鏈上讀取在錯誤時回傳 null（未知），呼叫端遇到 null 只重查、不改狀態。
//
// 多條來源鏈（規格 v3 §12.10）：每條來源鏈可各有一個 SourceRouter。本模組的函式第一個參數 k 可以是
// 種類字串（KIND.*；BURN 時為第一條有 Router 的來源鏈），或 { kind, chainId }（例如 RelayRequest 的一列；BURN 時 chainId 是來源鏈）。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const chain = require("../chain");
const abis = require("../chain/abis");
const { shortMessage } = require("../../sdk/common/redact");
const crosschain = require("../crosschain");
const { makeReadiness, SourceMismatch } = require("../crosschain/readiness");

// EXACT：x402 標準 `exact` scheme 的代送（D23）。使用者簽 USDC 的 TransferWithAuthorization，款項直接轉給 payTo，
// 不經過 Router 或 Vault；與入金同在目標鏈、共用代送者金鑰。驗證與受理見 src/x402/exact.js
// MANDATE_REGISTER／MANDATE_REVOKE：支出委託的登記與撤銷代送（AGENT_MANDATE_PLAN 第 5.5 節）。擁有者（登記時另有委派金鑰）簽的是 Vault 的
// EIP-712 型別；代送者送出 Vault.registerMandate／revokeMandateFor 並付 gas，沒有任何 Vault 角色，也不能更改簽名涵蓋的欄位。手續費為 0。
// authNonce 欄位放 mandateHash（與帳戶合起來唯一：同一份委託只有一列）。
const KIND = { DEPOSIT: "DEPOSIT", BURN: "BURN", WITHDRAW: "WITHDRAW", EXACT: "EXACT", MANDATE_REGISTER: "MANDATE_REGISTER", MANDATE_REVOKE: "MANDATE_REVOKE" };
const MANDATE_KINDS = [KIND.MANDATE_REGISTER, KIND.MANDATE_REVOKE];
const isMandateKind = (kind) => MANDATE_KINDS.includes(kind);
const coder = ethers.AbiCoder.defaultAbiCoder();

// 與合約相同的常數（DepositRouter.DEPOSIT_TAG、SourceRouter.BURN_TAG）；一致性在啟動時以鏈上的 view 核對
const DEPOSIT_TAG = ethers.id("x402.DepositRouter.depositWithAuthorization");
const BURN_TAG = ethers.id("x402.SourceRouter.burnWithAuthorization");

const TRANSFER_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

const RECEIVE_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

// ERC-1967 implementation slot（Vault 為 UUPS proxy）
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const _relayers = {};
const _domains = {}; // "<kind>:<chainId>" → EIP-712 domain of that chain's USDC

function reset() {
  for (const k of Object.keys(_relayers)) delete _relayers[k];
  for (const k of Object.keys(_domains)) delete _domains[k];
  routerReadiness.reset();
}

/** k → { kind, chainId } */
function _ref(k) {
  return typeof k === "string" ? { kind: k, chainId: undefined } : { kind: k.kind, chainId: k.chainId };
}

/** 有 SourceRouter 的來源鏈 */
function burnSources() {
  return config.crosschain.sources.filter((s) => s.router);
}

/** 代送燒毀所在的來源鏈；chainId 省略時為第一條有 Router 的來源鏈。沒有時為 null */
function burnSource(chainId) {
  const list = burnSources();
  if (chainId === undefined || chainId === null) return list[0] || null;
  return list.find((s) => s.chainId === Number(chainId)) || null;
}

function enabled(kind) {
  if (kind === KIND.DEPOSIT) return config.gasless.deposit;
  if (kind === KIND.BURN) return config.gasless.burn;
  if (kind === KIND.WITHDRAW) return config.gasless.withdraw;
  if (kind === KIND.EXACT) return config.x402.exact.enabled;
  if (isMandateKind(kind)) return config.mandate.relay.enabled;
  return config.gasless.enabled;
}

/** 該種代送所在的鏈、Router 與 USDC；未設定時為 null */
function target(k) {
  const { kind, chainId } = _ref(k);
  if (kind === KIND.DEPOSIT) {
    if (!config.routers.deposit) return null;
    return { chainId: config.chain.chainId, router: config.routers.deposit.address, usdc: config.chain.contracts.usdc, provider: chain.getProvider() };
  }
  if (kind === KIND.BURN) {
    const src = burnSource(chainId);
    if (!src) return null;
    return { chainId: src.chainId, router: src.router.address, usdc: src.usdc, provider: crosschain.getSourceProvider(src.chainId), source: src };
  }
  return { chainId: config.chain.chainId, router: null, usdc: config.chain.contracts.usdc, provider: chain.getProvider() };
}

function getRouter(k, runner) {
  const { kind } = _ref(k);
  const t = target(k);
  if (!t || !t.router) return null;
  return new ethers.Contract(t.router, kind === KIND.BURN ? abis.SOURCE_ROUTER_ABI : abis.DEPOSIT_ROUTER_ABI, runner || t.provider);
}

function getUsdc(k) {
  const t = target(k);
  return t ? new ethers.Contract(t.usdc, abis.ERC3009_ABI, t.provider) : null;
}

function _relayerKey(k) {
  const { kind } = _ref(k);
  const g = config.gasless;
  if (kind === KIND.BURN && g.sourceRelayerKey) return g.sourceRelayerKey;
  return g.relayerKey || config.signer.senderKey || null;
}

/** 目標鏈的代送是否使用專用金鑰（否則與結算共用送出者金鑰，必須經同一條佇列送出） */
function hasDedicatedRelayer() {
  return !!config.gasless.relayerKey;
}

/** 代送者的錢包（只付 gas）。來源鏈各條共用同一把金鑰（各鏈的 nonce 互不相干），各自連該鏈的 RPC */
function getRelayer(k) {
  const { kind } = _ref(k);
  const t = kind === KIND.BURN ? target(k) : null;
  if (kind === KIND.BURN && !t) throw new Error("該來源鏈沒有設定 SourceRouter");
  const chainKey = kind === KIND.BURN ? `source:${t.chainId}` : "destination";
  if (!_relayers[chainKey]) {
    const key = _relayerKey(k);
    if (!key) throw new Error("代送者金鑰未設定（GASLESS_RELAYER_KEY 或 SETTLEMENT_POSTER_KEY）");
    _relayers[chainKey] = new ethers.Wallet(key, kind === KIND.BURN ? t.provider : chain.getProvider());
  }
  return _relayers[chainKey];
}

/** 代送者地址：使用者簽名中的手續費收款人就是它。未設定金鑰時為 null */
function relayerAddress(k) {
  const key = _relayerKey(k);
  return key ? new ethers.Wallet(key).address : null;
}

async function _read(fn, call) {
  try {
    return await call();
  } catch (e) {
    console.error(JSON.stringify({ level: "error", type: "gasless_read_failed", fn, error: shortMessage(e) }));
    return null;
  }
}

// ── nonce 與簽名 ────────────────────────────

/** 與 DepositRouter.depositNonce 相同 */
function depositNonce({ beneficiary, fee, feeRecipient, salt }) {
  const t = target(KIND.DEPOSIT);
  return ethers
    .keccak256(
      coder.encode(["bytes32", "uint256", "address", "address", "uint256", "address", "bytes32"], [DEPOSIT_TAG, t.chainId, t.router, beneficiary, fee, feeRecipient, salt])
    )
    .toLowerCase();
}

/** 與 SourceRouter.burnNonce 相同（chainId：來源鏈；省略時為第一條有 Router 的來源鏈） */
function burnNonce({ beneficiary, fee, feeRecipient, maxFee, minFinalityThreshold, salt }, chainId) {
  const t = target({ kind: KIND.BURN, chainId });
  return ethers
    .keccak256(
      coder.encode(
        ["bytes32", "uint256", "address", "address", "uint256", "address", "uint256", "uint32", "bytes32"],
        [BURN_TAG, t.chainId, t.router, beneficiary, fee, feeRecipient, maxFee, minFinalityThreshold, salt]
      )
    )
    .toLowerCase();
}

/** 與 SourceRouter.hookSaltOf 相同：經 Router 的燒毀，目標鏈看到的 salt */
function hookSaltOf(payer, salt) {
  return ethers.keccak256(coder.encode(["address", "bytes32"], [payer, salt])).toLowerCase();
}

/** 該鏈 USDC 的 EIP-712 domain（讀鏈後快取）；未知為 null */
async function getUsdcDomain(k) {
  const t = target(k);
  if (!t) return null;
  const cacheKey = `${_ref(k).kind}:${t.chainId}`;
  if (_domains[cacheKey]) return _domains[cacheKey];
  const usdc = getUsdc(k);
  const d = await _read("usdcDomain", async () => {
    const [name, version, separator] = await Promise.all([usdc.name(), usdc.version(), usdc.DOMAIN_SEPARATOR()]);
    const domain = { name, version, chainId: t.chainId, verifyingContract: ethers.getAddress(t.usdc) };
    if (ethers.TypedDataEncoder.hashDomain(domain) !== separator) {
      throw new Error(`USDC ${t.usdc} 的 DOMAIN_SEPARATOR 與依 name／version／chainId 計算的結果不同（不支援的代幣實作）`);
    }
    return domain;
  });
  if (d) _domains[cacheKey] = d;
  return d;
}

/**
 * 還原 ReceiveWithAuthorization 的簽署者（EOA；D12）。domain 未知時為 null；簽名格式錯誤時拋錯。
 * @returns {Promise<string|null>}
 */
async function recoverAuthorizer(k, { from, amount, validAfter, validBefore, nonce }, signature) {
  const domain = await getUsdcDomain(k);
  if (!domain) return null;
  const value = { from, to: target(k).router, value: amount, validAfter, validBefore, nonce };
  return ethers.verifyTypedData(domain, RECEIVE_TYPES, value, signature);
}

/**
 * 還原 TransferWithAuthorization 的簽署者（x402 exact；EOA，D12）。domain 未知時為 null；簽名格式錯誤時拋錯。
 * 與 ReceiveWithAuthorization 不同，`to` 是使用者簽名指定的收款方，不是 Router。
 * @returns {Promise<string|null>}
 */
async function recoverTransferAuthorizer({ from, to, value, validAfter, validBefore, nonce }, signature) {
  const domain = await getUsdcDomain(KIND.EXACT);
  if (!domain) return null;
  return ethers.verifyTypedData(domain, TRANSFER_TYPES, { from, to, value, validAfter, validBefore, nonce }, signature);
}

/**
 * x402 exact：這份授權是否由某筆交易使用（USDC 的 AuthorizationUsed 事件）。
 * 回傳 { txHash, blockNumber, relayer }（relayer 是送出交易的地址）、false（範圍內沒有）或 null（未知）。
 * 找不到 AuthorizationUsed 而授權已是「已使用」狀態時，代表使用者在代幣合約上取消了（AuthorizationCanceled）。
 */
async function findAuthorizationUsed(r, toBlock) {
  const t = target(KIND.EXACT);
  const iface = getUsdc(KIND.EXACT).interface;
  const ev = iface.getEvent("AuthorizationUsed");
  // topics 明確組出（ethers v6 的 contract.filters.X() 是延遲求值的物件，不能直接展開當 getLogs 的參數）
  const topics = [ev.topicHash, ethers.zeroPadValue(r.account, 32), r.authNonce];
  return _read("findAuthorizationUsed", async () => {
    for (let from = Number(r.fromBlock); from <= toBlock; from += config.indexer.maxRange) {
      const logs = await t.provider.getLogs({ address: t.usdc, topics, fromBlock: from, toBlock: Math.min(toBlock, from + config.indexer.maxRange - 1) });
      // 再以解析結果核對一次（節點不一定依 topics 過濾）
      const l = logs.find((x) => {
        const p = iface.parseLog({ topics: [...x.topics], data: x.data });
        return p && p.name === "AuthorizationUsed" && ethers.getAddress(p.args.authorizer) === ethers.getAddress(r.account) && p.args.nonce.toLowerCase() === r.authNonce;
      });
      if (l) {
        const tx = await t.provider.getTransaction(l.transactionHash);
        if (!tx) throw new Error(`transaction ${l.transactionHash} not available`);
        return { txHash: l.transactionHash.toLowerCase(), blockNumber: l.blockNumber, relayer: ethers.getAddress(tx.from) };
      }
    }
    return false;
  });
}

// ── 鏈上讀取（未知為 null）──────────────────

/**
 * 委託代送的請求在鏈上是否已生效：登記 = 委託已登記；撤銷 = 已有撤銷時間。true／false／null（未知）。
 * blockTag：與同一輪讀到的區塊高度一致地讀取（同 authorizationState）。
 */
function mandateConsumed(r, blockTag) {
  const vault = chain.getVault();
  if (!vault) return Promise.resolve(null);
  const opts = blockTag !== undefined ? { blockTag } : {};
  return _read("mandateConsumed", async () => {
    if (r.kind === KIND.MANDATE_REGISTER) return (await vault.getMandate(r.authNonce, opts)).owner !== ethers.ZeroAddress;
    return BigInt(await vault.getMandateRevokedAt(r.authNonce, opts)) !== 0n;
  });
}

/**
 * EIP-3009 授權是否已被使用或取消：true／false／null。
 * blockTag：與同一輪讀到的區塊高度一致地讀取，避免「狀態」與「時間」來自兩個不同步的節點。
 */
function authorizationState(k, from, nonce, blockTag) {
  return _read("authorizationState", () => getUsdc(k).authorizationState(from, nonce, blockTag !== undefined ? { blockTag } : {}));
}

/** 該鏈目前的 gas 價格是否超過設定的上限：true／false／null（未知） */
function gasAboveLimit(k) {
  const { kind } = _ref(k);
  const t = target(k);
  if (!t) return Promise.resolve(null);
  // 來源鏈各自的上限（CROSSCHAIN_SOURCE_<chainId>_MAX_GAS_PRICE_GWEI；預設 GASLESS_SOURCE_MAX_GAS_PRICE_GWEI）
  const limit = kind === KIND.BURN ? t.source.maxGasPriceGwei : config.gasless.maxGasPriceGwei;
  if (!(limit > 0)) return Promise.resolve(false);
  return _read("gasPrice", async () => {
    const fee = await t.provider.getFeeData();
    const price = fee.maxFeePerGas ?? fee.gasPrice;
    return price !== null && price > ethers.parseUnits(String(limit), "gwei");
  });
}

/**
 * 「已達 finality」的區塊高度：目標鏈依 Indexer 的 finality 設定；來源鏈為 head − 確認數。未知為 null
 */
function finalBlock(k) {
  const { kind } = _ref(k);
  return _read("finalBlock", async () => {
    if (kind !== KIND.BURN) return (await chain.getFinalityBlocks()).final;
    const t = target(k);
    if (!t) throw new Error("該來源鏈沒有設定 SourceRouter");
    return (await t.provider.getBlockNumber()) - t.source.confirmations;
  });
}

function walletBalance(k, address) {
  return _read("balanceOf", async () => BigInt(await getUsdc(k).balanceOf(address)));
}

/** 該鏈最新區塊的 { number, timestamp }；未知為 null */
function latestBlock(k) {
  return _read("latestBlock", async () => {
    const t = target(k);
    if (!t) throw new Error("該來源鏈沒有設定 SourceRouter");
    const b = await t.provider.getBlock("latest");
    if (!b) throw new Error("latest block unavailable");
    return { number: b.number, timestamp: b.timestamp };
  });
}

/**
 * 以授權 nonce 找 Router 的事件（GaslessDeposit／GaslessBurn）。
 * @returns {Promise<{txHash:string, blockNumber:number, relayer:string}|false|null>} false：查到 toBlock 為止沒有；null：未知
 */
async function findRelayEvent(k, r, toBlock) {
  const { kind } = _ref(k);
  const t = target(k);
  if (!t) return null;
  const router = getRouter(k);
  const eventName = kind === KIND.BURN ? "GaslessBurn" : "GaslessDeposit";
  const filter = kind === KIND.BURN ? router.filters.GaslessBurn(r.account) : router.filters.GaslessDeposit(r.account, r.beneficiary);
  const maxRange = kind === KIND.BURN ? t.source.maxRange : config.indexer.maxRange;
  return _read("findRelayEvent", async () => {
    for (let from = Number(r.fromBlock); from <= toBlock; from += maxRange) {
      const logs = await t.provider.getLogs({ ...filter, address: t.router, fromBlock: from, toBlock: Math.min(toBlock, from + maxRange - 1) });
      for (const l of logs) {
        const ev = router.interface.parseLog({ topics: [...l.topics], data: l.data });
        if (ev && ev.name === eventName && ev.args.nonce.toLowerCase() === r.authNonce) {
          return { txHash: l.transactionHash.toLowerCase(), blockNumber: l.blockNumber, relayer: ethers.getAddress(ev.args.relayer) };
        }
      }
    }
    return false;
  });
}

// ── 啟動核對 ────────────────────────────────

async function _verifyRouterCommon(k, problems) {
  const { kind } = _ref(k);
  const t = target(k);
  const eq = (a, b) => ethers.getAddress(a) === ethers.getAddress(b);
  if ((await t.provider.getCode(t.router)) === "0x") {
    problems.push(`${kind} Router ${t.router} 在 chainId ${t.chainId} 上沒有合約`);
    return null;
  }
  const router = getRouter(k);
  const dex = (kind === KIND.BURN ? t.source.router : config.routers.deposit).dex;
  const [usdc, swapRouter, weth] = await Promise.all([router.usdc(), router.swapRouter(), router.weth()]);
  if (!eq(usdc, t.usdc)) problems.push(`${kind} Router 的 USDC (${usdc}) 不是設定的 USDC`);
  if (dex) {
    if (!eq(swapRouter, dex.swapRouter)) problems.push(`${kind} Router 的 SwapRouter (${swapRouter}) 與 manifest 不同`);
    if (!eq(weth, dex.weth)) problems.push(`${kind} Router 的 WETH (${weth}) 與 manifest 不同`);
    if (dex.quoter && (await t.provider.getCode(dex.quoter)) === "0x") problems.push(`${kind} 的 Quoter ${dex.quoter} 沒有合約`);
  } else if (swapRouter !== ethers.ZeroAddress) {
    problems.push(`${kind} Router 設有 SwapRouter (${swapRouter})，但 manifest 沒有記錄`);
  }
  // 代幣必須支援 EIP-3009，且 domain 可由 name／version／chainId 重建
  if (!(await getUsdcDomain(k))) problems.push(`${kind}：無法取得 USDC ${t.usdc} 的 EIP-712 domain（代幣不支援 EIP-3009，或 RPC 無法讀取）`);
  return router;
}

const VERIFY_SAMPLE = {
  beneficiary: "0x00000000000000000000000000000000000000b1",
  fee: 12345n,
  feeRecipient: "0x00000000000000000000000000000000000000f2",
  maxFee: 7n,
  minFinalityThreshold: 2000,
  salt: ethers.id("x402.verify"),
};

/**
 * 一條來源鏈的 SourceRouter 核對（讀該來源鏈的 RPC）。不一致時拋 SourceMismatch；RPC 錯誤直接拋出（記為 unverified 並稍後重試）。
 * getUsdcDomain 讀不到時回 null（不拋錯），這裡先以一次直接讀取區分「RPC 讀不到」與「代幣不支援」。
 */
async function verifyBurnRouter(chainId) {
  const ref = { kind: KIND.BURN, chainId };
  const t = target(ref);
  if (!t) throw new SourceMismatch([`來源鏈 ${chainId} 沒有設定 SourceRouter`]);
  await t.provider.getBlockNumber(); // RPC 讀不到時在這裡拋出（unverified），不誤判為設定不一致
  const x = config.crosschain;
  const problems = [];
  const router = await _verifyRouterCommon(ref, problems);
  if (router) {
    const [tm, domain, solver] = await Promise.all([router.tokenMessenger(), router.destinationDomain(), router.destinationSolver()]);
    if (ethers.getAddress(tm) !== ethers.getAddress(t.source.tokenMessenger)) problems.push(`來源鏈 ${chainId} 的 SourceRouter 的 TokenMessenger (${tm}) 與跨鏈設定不同`);
    if (Number(domain) !== x.localDomain) problems.push(`來源鏈 ${chainId} 的 SourceRouter 的 destinationDomain (${domain}) 不是本鏈的 CCTP domain (${x.localDomain})`);
    if (solver.toLowerCase() !== ethers.zeroPadValue(ethers.getAddress(x.solver), 32).toLowerCase()) {
      problems.push(`來源鏈 ${chainId} 的 SourceRouter 的 destinationSolver (${solver}) 不是本部署的 Solver 合約`);
    }
    const s = VERIFY_SAMPLE;
    const onChain = (await router.burnNonce({ beneficiary: s.beneficiary, salt: s.salt, maxFee: s.maxFee, minFinalityThreshold: s.minFinalityThreshold }, s.fee, s.feeRecipient)).toLowerCase();
    if (onChain !== burnNonce(s, chainId)) problems.push(`來源鏈 ${chainId} 的 SourceRouter.burnNonce 與本服務的計算結果不同（合約版本不符）`);
  }
  if (problems.length > 0) throw new SourceMismatch(problems);
}

// 每條來源鏈的 SourceRouter 是否可用（與 crosschain 的來源鏈狀態相同的規則；見 crosschain/readiness.js）
const routerReadiness = makeReadiness("gasless", verifyBurnRouter, () => config.crosschain.sourceVerifyRetryMs);

/** 該來源鏈的 SourceRouter 可否使用（代送燒毀與跨鏈 Zap）；來源鏈本身也必須可用 */
async function ensureBurnRouter(chainId) {
  if (!burnSource(chainId)) return false;
  if (!(await crosschain.ensureSource(chainId))) return false;
  return routerReadiness.ensure(Number(chainId));
}

/** 該來源鏈 SourceRouter 的狀態（來源鏈本身不可用時回報來源鏈的狀態） */
function burnRouterState(chainId) {
  const src = crosschain.sourceState(chainId);
  if (src.status !== "ok") return src;
  const r = routerReadiness.state(Number(chainId));
  return { status: r.status, reason: r.reason };
}

/**
 * 啟動時核對周邊合約與代送設定。任何不一致即拋錯。必須在 chain.verifyDeployment 與 crosschain.verifyDeployment 之後呼叫。
 * 即使未啟用代送，只要設定了 Router manifest 就核對（Zap 報價也依賴它）。
 */
async function verifyDeployment() {
  const problems = [];
  const out = { depositRouter: null, sourceRouter: null, sourceRouters: [], withdrawRelay: false };
  const sample = VERIFY_SAMPLE;

  if (config.routers.deposit) {
    const router = await _verifyRouterCommon(KIND.DEPOSIT, problems);
    if (router) {
      const vault = await router.vault();
      if (ethers.getAddress(vault) !== ethers.getAddress(config.chain.contracts.vault)) problems.push(`DepositRouter 的 Vault (${vault}) 不是設定的 Vault`);
      const onChain = (await router.depositNonce(sample.beneficiary, sample.fee, sample.feeRecipient, sample.salt)).toLowerCase();
      if (onChain !== depositNonce(sample)) problems.push("DepositRouter.depositNonce 與本服務的計算結果不同（合約版本不符）");
      out.depositRouter = ethers.getAddress(config.routers.deposit.address);
    }
  }

  // 來源鏈的 SourceRouter：各自核對。不一致即拒絕啟動；該來源鏈的 RPC 讀不到時不擋啟動（unverified，稍後重試）
  for (const s of burnSources()) {
    try {
      const st = await routerReadiness.check(s.chainId, { startup: true });
      out.sourceRouters.push({ chainId: s.chainId, router: ethers.getAddress(s.router.address), status: st.status, reason: st.reason });
    } catch (e) {
      problems.push(...(e.problems || [e.message]));
    }
  }
  if (out.sourceRouters.length > 0) out.sourceRouter = out.sourceRouters[0].router;

  if (config.gasless.withdraw) {
    // Vault 必須是含 *WithdrawFor 的版本；較早的部署沒有這兩個函式
    const provider = chain.getProvider();
    const vault = config.chain.contracts.vault;
    const slot = await provider.getStorage(vault, IMPLEMENTATION_SLOT);
    const impl = BigInt(slot) === 0n ? vault : ethers.getAddress(ethers.dataSlice(slot, 12));
    const code = (await provider.getCode(impl)).toLowerCase();
    const iface = new ethers.Interface(abis.VAULT_ABI);
    for (const fn of ["userWithdrawFor", "providerWithdrawFor"]) {
      // selector 含參數型別：較早、不驗證帳戶同意的版本不會通過
      if (!code.includes(iface.getFunction(fn).selector.slice(2))) {
        problems.push(`Vault 的實作 ${impl} 沒有 ${fn}（此部署早於代送出金；請重新部署或設定 GASLESS_WITHDRAW_ENABLED=false）`);
      }
    }
    // 代送出金的同意可容許的未來時間（FIX_PLAN C-7 的 RELAY_CONSENT_MAX_SKEW）：與 Gateway 的檢查一致（審查 R-5）。
    // 較早的部署沒有這個常數（也不檢查未來時間），略過
    if (code.includes(iface.getFunction("RELAY_CONSENT_MAX_SKEW").selector.slice(2))) {
      const skew = Number(await new ethers.Contract(vault, abis.VAULT_ABI, provider).RELAY_CONSENT_MAX_SKEW());
      if (skew !== config.gasless.relayConsentMaxSkewSeconds) {
        problems.push(`Vault.RELAY_CONSENT_MAX_SKEW (${skew}) 與 Gateway 的設定 (${config.gasless.relayConsentMaxSkewSeconds}) 不同`);
      }
      if (config.gasless.relayConsentSafetySeconds >= skew) problems.push("代送出金的時間安全邊際必須小於 Vault.RELAY_CONSENT_MAX_SKEW");
    }
    out.withdrawRelay = true;
  }

  // 支出委託的代送：Vault 必須是含 registerMandate／revokeMandateFor 的版本（較早的部署沒有，且委託不能登記）
  if (config.mandate.relay.enabled) {
    const provider = chain.getProvider();
    const vault = config.chain.contracts.vault;
    const slot = await provider.getStorage(vault, IMPLEMENTATION_SLOT);
    const impl = BigInt(slot) === 0n ? vault : ethers.getAddress(ethers.dataSlice(slot, 12));
    const code = (await provider.getCode(impl)).toLowerCase();
    const iface = new ethers.Interface(abis.VAULT_ABI);
    for (const fn of ["registerMandate", "revokeMandateFor"]) {
      if (!code.includes(iface.getFunction(fn).selector.slice(2))) {
        problems.push(`Vault 的實作 ${impl} 沒有 ${fn}（此部署早於支出委託；請重新部署或設定 MANDATE_RELAY_ENABLED=false）`);
      }
    }
    out.mandateRelay = true;
  }

  // x402 exact（D23）：部署鏈的 USDC 必須支援 EIP-3009，且 domain 可由 name／version／chainId 重建
  if (config.x402.exact.enabled) {
    if (!(await getUsdcDomain(KIND.EXACT))) problems.push(`x402 exact：無法取得 USDC ${config.chain.contracts.usdc} 的 EIP-712 domain（代幣不支援 EIP-3009，或 RPC 無法讀取）`);
    else out.x402Exact = true;
  }

  if (problems.length > 0) throw new Error(`Gasless／Zap 部署核對失敗:\n  - ${problems.join("\n  - ")}`);
  return out;
}

module.exports = {
  KIND,
  MANDATE_KINDS,
  isMandateKind,
  mandateConsumed,
  RECEIVE_TYPES,
  TRANSFER_TYPES,
  recoverTransferAuthorizer,
  findAuthorizationUsed,
  reset,
  enabled,
  target,
  burnSources,
  burnSource,
  ensureBurnRouter,
  burnRouterState,
  getRouter,
  getUsdc,
  getRelayer,
  relayerAddress,
  hasDedicatedRelayer,
  gasAboveLimit,
  finalBlock,
  depositNonce,
  burnNonce,
  hookSaltOf,
  getUsdcDomain,
  recoverAuthorizer,
  authorizationState,
  walletBalance,
  latestBlock,
  findRelayEvent,
  verifyDeployment,
};
