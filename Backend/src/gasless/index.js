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

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const chain = require("../chain");
const abis = require("../chain/abis");
const crosschain = require("../crosschain");

const KIND = { DEPOSIT: "DEPOSIT", BURN: "BURN", WITHDRAW: "WITHDRAW" };
const coder = ethers.AbiCoder.defaultAbiCoder();

// 與合約相同的常數（DepositRouter.DEPOSIT_TAG、SourceRouter.BURN_TAG）；一致性在啟動時以鏈上的 view 核對
const DEPOSIT_TAG = ethers.id("x402.DepositRouter.depositWithAuthorization");
const BURN_TAG = ethers.id("x402.SourceRouter.burnWithAuthorization");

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
const _domains = {}; // kind → EIP-712 domain of that chain's USDC

function reset() {
  for (const k of Object.keys(_relayers)) delete _relayers[k];
  for (const k of Object.keys(_domains)) delete _domains[k];
}

function enabled(kind) {
  if (kind === KIND.DEPOSIT) return config.gasless.deposit;
  if (kind === KIND.BURN) return config.gasless.burn;
  if (kind === KIND.WITHDRAW) return config.gasless.withdraw;
  return config.gasless.enabled;
}

/** 該種代送所在的鏈、Router 與 USDC；未設定時為 null */
function target(kind) {
  if (kind === KIND.DEPOSIT) {
    if (!config.routers.deposit) return null;
    return { chainId: config.chain.chainId, router: config.routers.deposit.address, usdc: config.chain.contracts.usdc, provider: chain.getProvider() };
  }
  if (kind === KIND.BURN) {
    if (!config.routers.source) return null;
    return {
      chainId: config.crosschain.source.chainId,
      router: config.routers.source.address,
      usdc: config.crosschain.source.usdc,
      provider: crosschain.getSourceProvider(),
    };
  }
  return { chainId: config.chain.chainId, router: null, usdc: config.chain.contracts.usdc, provider: chain.getProvider() };
}

function getRouter(kind, runner) {
  const t = target(kind);
  if (!t || !t.router) return null;
  return new ethers.Contract(t.router, kind === KIND.BURN ? abis.SOURCE_ROUTER_ABI : abis.DEPOSIT_ROUTER_ABI, runner || t.provider);
}

function getUsdc(kind) {
  const t = target(kind);
  return t ? new ethers.Contract(t.usdc, abis.ERC3009_ABI, t.provider) : null;
}

function _relayerKey(kind) {
  const g = config.gasless;
  if (kind === KIND.BURN && g.sourceRelayerKey) return g.sourceRelayerKey;
  return g.relayerKey || config.signer.senderKey || null;
}

/** 目標鏈的代送是否使用專用金鑰（否則與結算共用送出者金鑰，必須經同一條佇列送出） */
function hasDedicatedRelayer() {
  return !!config.gasless.relayerKey;
}

/** 代送者的錢包（只付 gas）。 */
function getRelayer(kind) {
  const chainKey = kind === KIND.BURN ? "source" : "destination";
  if (!_relayers[chainKey]) {
    const key = _relayerKey(kind);
    if (!key) throw new Error("代送者金鑰未設定（GASLESS_RELAYER_KEY 或 SETTLEMENT_POSTER_KEY）");
    _relayers[chainKey] = new ethers.Wallet(key, kind === KIND.BURN ? crosschain.getSourceProvider() : chain.getProvider());
  }
  return _relayers[chainKey];
}

/** 代送者地址：使用者簽名中的手續費收款人就是它。未設定金鑰時為 null */
function relayerAddress(kind) {
  const key = _relayerKey(kind);
  return key ? new ethers.Wallet(key).address : null;
}

async function _read(fn, call) {
  try {
    return await call();
  } catch (e) {
    console.error(JSON.stringify({ level: "error", type: "gasless_read_failed", fn, error: e.shortMessage || e.message }));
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

/** 與 SourceRouter.burnNonce 相同 */
function burnNonce({ beneficiary, fee, feeRecipient, maxFee, minFinalityThreshold, salt }) {
  const t = target(KIND.BURN);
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
async function getUsdcDomain(kind) {
  if (_domains[kind]) return _domains[kind];
  const t = target(kind);
  if (!t) return null;
  const usdc = getUsdc(kind);
  const d = await _read("usdcDomain", async () => {
    const [name, version, separator] = await Promise.all([usdc.name(), usdc.version(), usdc.DOMAIN_SEPARATOR()]);
    const domain = { name, version, chainId: t.chainId, verifyingContract: ethers.getAddress(t.usdc) };
    if (ethers.TypedDataEncoder.hashDomain(domain) !== separator) {
      throw new Error(`USDC ${t.usdc} 的 DOMAIN_SEPARATOR 與依 name／version／chainId 計算的結果不同（不支援的代幣實作）`);
    }
    return domain;
  });
  if (d) _domains[kind] = d;
  return d;
}

/**
 * 還原 ReceiveWithAuthorization 的簽署者（EOA；D12）。domain 未知時為 null；簽名格式錯誤時拋錯。
 * @returns {Promise<string|null>}
 */
async function recoverAuthorizer(kind, { from, amount, validAfter, validBefore, nonce }, signature) {
  const domain = await getUsdcDomain(kind);
  if (!domain) return null;
  const value = { from, to: target(kind).router, value: amount, validAfter, validBefore, nonce };
  return ethers.verifyTypedData(domain, RECEIVE_TYPES, value, signature);
}

// ── 鏈上讀取（未知為 null）──────────────────

/**
 * EIP-3009 授權是否已被使用或取消：true／false／null。
 * blockTag：與同一輪讀到的區塊高度一致地讀取，避免「狀態」與「時間」來自兩個不同步的節點。
 */
function authorizationState(kind, from, nonce, blockTag) {
  return _read("authorizationState", () => getUsdc(kind).authorizationState(from, nonce, blockTag !== undefined ? { blockTag } : {}));
}

/** 該鏈目前的 gas 價格是否超過設定的上限：true／false／null（未知） */
function gasAboveLimit(kind) {
  const limit = kind === KIND.BURN ? config.gasless.sourceMaxGasPriceGwei : config.gasless.maxGasPriceGwei;
  if (!(limit > 0)) return Promise.resolve(false);
  return _read("gasPrice", async () => {
    const fee = await target(kind).provider.getFeeData();
    const price = fee.maxFeePerGas ?? fee.gasPrice;
    return price !== null && price > ethers.parseUnits(String(limit), "gwei");
  });
}

/**
 * 「已達 finality」的區塊高度：目標鏈依 Indexer 的 finality 設定；來源鏈為 head − 確認數。未知為 null
 */
function finalBlock(kind) {
  return _read("finalBlock", async () => {
    if (kind !== KIND.BURN) return (await chain.getFinalityBlocks()).final;
    return (await target(kind).provider.getBlockNumber()) - config.crosschain.source.confirmations;
  });
}

function walletBalance(kind, address) {
  return _read("balanceOf", async () => BigInt(await getUsdc(kind).balanceOf(address)));
}

/** 該鏈最新區塊的 { number, timestamp }；未知為 null */
function latestBlock(kind) {
  return _read("latestBlock", async () => {
    const b = await target(kind).provider.getBlock("latest");
    if (!b) throw new Error("latest block unavailable");
    return { number: b.number, timestamp: b.timestamp };
  });
}

/**
 * 以授權 nonce 找 Router 的事件（GaslessDeposit／GaslessBurn）。
 * @returns {Promise<{txHash:string, blockNumber:number, relayer:string}|false|null>} false：查到 toBlock 為止沒有；null：未知
 */
async function findRelayEvent(kind, r, toBlock) {
  const t = target(kind);
  const router = getRouter(kind);
  const eventName = kind === KIND.BURN ? "GaslessBurn" : "GaslessDeposit";
  const filter = kind === KIND.BURN ? router.filters.GaslessBurn(r.account) : router.filters.GaslessDeposit(r.account, r.beneficiary);
  const maxRange = kind === KIND.BURN ? config.crosschain.source.maxRange : config.indexer.maxRange;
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

async function _verifyRouterCommon(kind, problems) {
  const t = target(kind);
  const eq = (a, b) => ethers.getAddress(a) === ethers.getAddress(b);
  if ((await t.provider.getCode(t.router)) === "0x") {
    problems.push(`${kind} Router ${t.router} 在 chainId ${t.chainId} 上沒有合約`);
    return null;
  }
  const router = getRouter(kind);
  const dex = (kind === KIND.BURN ? config.routers.source : config.routers.deposit).dex;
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
  if (!(await getUsdcDomain(kind))) problems.push(`${kind}：無法取得 USDC ${t.usdc} 的 EIP-712 domain（代幣不支援 EIP-3009，或 RPC 無法讀取）`);
  return router;
}

/**
 * 啟動時核對周邊合約與代送設定。任何不一致即拋錯。必須在 chain.verifyDeployment 與 crosschain.verifyDeployment 之後呼叫。
 * 即使未啟用代送，只要設定了 Router manifest 就核對（Zap 報價也依賴它）。
 */
async function verifyDeployment() {
  const problems = [];
  const out = { depositRouter: null, sourceRouter: null, withdrawRelay: false };
  const sample = {
    beneficiary: "0x00000000000000000000000000000000000000b1",
    fee: 12345n,
    feeRecipient: "0x00000000000000000000000000000000000000f2",
    maxFee: 7n,
    minFinalityThreshold: 2000,
    salt: ethers.id("x402.verify"),
  };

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

  if (config.routers.source) {
    const x = config.crosschain;
    const router = await _verifyRouterCommon(KIND.BURN, problems);
    if (router) {
      const [tm, domain, solver] = await Promise.all([router.tokenMessenger(), router.destinationDomain(), router.destinationSolver()]);
      if (ethers.getAddress(tm) !== ethers.getAddress(x.source.tokenMessenger)) problems.push(`SourceRouter 的 TokenMessenger (${tm}) 與跨鏈設定不同`);
      if (Number(domain) !== x.localDomain) problems.push(`SourceRouter 的 destinationDomain (${domain}) 不是本鏈的 CCTP domain (${x.localDomain})`);
      if (solver.toLowerCase() !== ethers.zeroPadValue(ethers.getAddress(x.solver), 32).toLowerCase()) {
        problems.push(`SourceRouter 的 destinationSolver (${solver}) 不是本部署的 Solver 合約`);
      }
      const p = { beneficiary: sample.beneficiary, salt: sample.salt, maxFee: sample.maxFee, minFinalityThreshold: sample.minFinalityThreshold };
      const onChain = (await router.burnNonce(p, sample.fee, sample.feeRecipient)).toLowerCase();
      if (onChain !== burnNonce(sample)) problems.push("SourceRouter.burnNonce 與本服務的計算結果不同（合約版本不符）");
      out.sourceRouter = ethers.getAddress(config.routers.source.address);
    }
  }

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

  if (problems.length > 0) throw new Error(`Gasless／Zap 部署核對失敗:\n  - ${problems.join("\n  - ")}`);
  return out;
}

module.exports = {
  KIND,
  RECEIVE_TYPES,
  reset,
  enabled,
  target,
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
