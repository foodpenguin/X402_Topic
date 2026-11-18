// src/zap/service.js
// 原子化 Zap 的設定與報價（規格 v3 §14）。
//
// Zap 交易由使用者自己送出：Router 在同一筆交易內經 Uniswap v3 換成 USDC，再存入 Vault（同鏈）
// 或經 CCTP 燒毀（跨鏈）。Gateway 不代送、不經手資金，這裡只做唯讀的報價（QuoterV2 的 eth_call）。
// 報價只是試算：實際成交量以鏈上為準，並受交易中的 minUsdcOut 保護（低於即整筆 revert）。
// Vault 仍只持有 USDC（D9）；入帳只來自 Vault 的 Deposit 事件。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { ApiError } = require("../core/errors");
const chain = require("../chain");
const abis = require("../chain/abis");
const crosschain = require("../crosschain");
const gasless = require("../gasless");
const cctp = require("../crosschain/cctp");

const UINT_RE = /^[0-9]{1,40}$/;
// 兩跳路徑（代幣 → WETH → USDC）只試前幾個費率，限制每次報價的 eth_call 次數
const TWO_HOP_TIERS = 2;
const QUOTE_GAS_LIMIT = 3_000_000n;

/** 目標鏈（同鏈 Zap）的設定；未部署 Zap 時為 null */
function _destination() {
  const r = config.routers.deposit;
  if (!r || !r.dex) return null;
  return { which: "destination", chainId: config.chain.chainId, router: r.address, usdc: config.chain.contracts.usdc, dex: r.dex, provider: chain.getProvider(), method: "zapAndDeposit" };
}

/** 一條來源鏈（跨鏈 Zap）的設定 */
function _sourceSide(src) {
  return { which: "source", chainId: src.chainId, router: src.router.address, usdc: src.usdc, dex: src.router.dex, provider: crosschain.getSourceProvider(src.chainId), method: "zapAndBurn" };
}

/** 有 Zap（SourceRouter 設有 Uniswap）的來源鏈，依設定順序（規格 v3 §12.10） */
function _sources() {
  return config.crosschain.sources.filter((s) => s.router && s.router.dex).map(_sourceSide);
}

function _sideView(s) {
  if (!s) return { enabled: false };
  const tokens = [
    { address: ethers.ZeroAddress, symbol: "ETH", decimals: 18, native: true },
    { address: ethers.getAddress(s.dex.weth), symbol: "WETH", decimals: 18, native: false },
  ];
  if (s.dex.testToken) tokens.push({ address: ethers.getAddress(s.dex.testToken), symbol: "TKN", decimals: 18, native: false, test: true });
  return {
    enabled: true,
    quotable: !!s.dex.quoter, // 沒有 Quoter 時仍可自行組路徑送出 Zap，只是 Gateway 不提供報價
    chainId: s.chainId,
    router: ethers.getAddress(s.router),
    method: s.method,
    usdc: ethers.getAddress(s.usdc),
    swapRouter: ethers.getAddress(s.dex.swapRouter),
    weth: ethers.getAddress(s.dex.weth),
    quoter: s.dex.quoter ? ethers.getAddress(s.dex.quoter) : null,
    mockDex: s.dex.mock,
    // 列出的只是常用代幣；任何與 WETH 或 USDC 有 Uniswap v3 池的 ERC-20 都能報價與 Zap
    tokens,
  };
}

function getConfig() {
  const z = config.zap;
  const sources = _sources().map(_sideView);
  return {
    destination: _sideView(_destination()),
    // 每條有 Zap 的來源鏈一筆；source 是 deprecated 的舊欄位（= sources[0]）
    sources,
    source: sources[0] || { enabled: false },
    feeTiers: z.feeTiers,
    defaultSlippageBps: z.defaultSlippageBps,
    maxSlippageBps: z.maxSlippageBps,
    deadlineSeconds: z.deadlineSeconds,
  };
}

function metaSection() {
  const sources = _sources();
  return { destination: !!_destination(), source: sources.length > 0, sourceChainIds: sources.map((s) => s.chainId) };
}

function _encodePath(tokens, fees) {
  const types = ["address"];
  const values = [tokens[0]];
  for (let i = 0; i < fees.length; i++) {
    types.push("uint24", "address");
    values.push(fees[i], tokens[i + 1]);
  }
  return ethers.solidityPacked(types, values);
}

function _candidates(start, s) {
  const tiers = config.zap.feeTiers;
  const usdc = ethers.getAddress(s.usdc);
  const weth = ethers.getAddress(s.dex.weth);
  const out = tiers.map((f) => ({ tokens: [start, usdc], fees: [f] }));
  if (start !== weth) {
    for (const f1 of tiers.slice(0, TWO_HOP_TIERS)) {
      for (const f2 of tiers.slice(0, TWO_HOP_TIERS)) out.push({ tokens: [start, weth, usdc], fees: [f1, f2] });
    }
  }
  return out;
}

/**
 * 報價。
 * @param {object} q
 * @param {string|number} q.chainId   目標鏈（同鏈 Zap）或來源鏈（跨鏈 Zap）
 * @param {string|number} [q.sourceChainId]  跨鏈 Zap 的來源鏈（與 chainId 同義；兩者都給時必須相同）
 * @param {string} q.tokenIn          代幣位址；零位址或 "ETH" 表示原生代幣
 * @param {string} q.amountIn         最小單位字串
 * @param {string|number} [q.slippageBps]
 * @param {string} [q.mode]           跨鏈 Zap：solver（預設，標準 finality）或 fast（Circle 快速轉帳）
 */
async function getQuote({ chainId, sourceChainId, tokenIn, amountIn, slippageBps, mode = "solver" }) {
  const z = config.zap;
  const has = (v) => v !== undefined && v !== null && v !== "";
  if (has(sourceChainId) && has(chainId) && Number(sourceChainId) !== Number(chainId)) {
    throw new ApiError("BAD_REQUEST", "sourceChainId and chainId must be the same chain when both are given");
  }
  let s;
  if (has(sourceChainId)) {
    // 明確指定來源鏈：只找跨鏈 Zap
    const id = Number(sourceChainId);
    s = _sources().find((x) => x.chainId === id) || null;
    if (!s) {
      if (crosschain.getSource(id)) throw new ApiError("FEATURE_DISABLED", "Zap is not deployed on this source chain");
      throw new ApiError("UNKNOWN_SOURCE_CHAIN");
    }
  } else {
    const id = Number(chainId);
    const dest = _destination();
    s = dest && id === dest.chainId ? dest : _sources().find((x) => x.chainId === id) || null;
    if (!s) {
      if (id === config.chain.chainId || (config.crosschain.enabled && crosschain.getSource(id))) {
        throw new ApiError("FEATURE_DISABLED", "Zap is not deployed on this chain");
      }
      throw new ApiError("UNSUPPORTED_CHAIN");
    }
  }
  // 來源鏈未通過核對（RPC 讀不到或已停用）時不報價：Router 位址與報價都依賴該鏈
  if (s.which === "source" && !(await gasless.ensureBurnRouter(s.chainId))) {
    const st = gasless.burnRouterState(s.chainId);
    throw new ApiError("SOURCE_CHAIN_UNAVAILABLE", undefined, { sourceChainId: s.chainId, status: st.status, reason: st.reason });
  }
  if (!s.dex.quoter) throw new ApiError("FEATURE_DISABLED", "No quoter is configured for this chain");

  if (!UINT_RE.test(String(amountIn || "")) || BigInt(amountIn) <= 0n) throw new ApiError("INVALID_AMOUNT", "amountIn must be a positive integer string");
  const amt = BigInt(amountIn);
  if (amt >= 2n ** 128n) throw new ApiError("INVALID_AMOUNT");
  const slip = slippageBps === undefined || slippageBps === "" ? z.defaultSlippageBps : Number(slippageBps);
  if (!Number.isInteger(slip) || slip < 0 || slip > z.maxSlippageBps) {
    throw new ApiError("BAD_REQUEST", `slippageBps must be an integer between 0 and ${z.maxSlippageBps}`);
  }
  if (s.which === "source" && !["solver", "fast"].includes(mode)) throw new ApiError("BAD_REQUEST", "mode must be 'solver' or 'fast'");

  const native = tokenIn === "ETH" || tokenIn === ethers.ZeroAddress;
  if (!native && (typeof tokenIn !== "string" || !ethers.isAddress(tokenIn))) throw new ApiError("INVALID_ADDRESS", "tokenIn is not a valid address");
  const token = native ? ethers.ZeroAddress : ethers.getAddress(tokenIn);
  const usdc = ethers.getAddress(s.usdc);

  let route;
  let amountOut;
  if (token === usdc) {
    // 已經是 USDC：不換幣，路徑為空（Router 直接收取）
    route = { path: "0x", tokens: [usdc], fees: [] };
    amountOut = amt;
  } else {
    const start = native ? ethers.getAddress(s.dex.weth) : token;
    const quoter = new ethers.Contract(s.dex.quoter, abis.QUOTER_V2_ABI, s.provider);
    const candidates = _candidates(start, s);
    const results = await Promise.allSettled(
      // 任意代幣的 balanceOf／transfer 可能很耗 gas：每個試算呼叫設上限，避免被拿來消耗 RPC 的額度
      candidates.map((c) => quoter.quoteExactInput.staticCall(_encodePath(c.tokens, c.fees), amt, { gasLimit: QUOTE_GAS_LIMIT }).then((r) => BigInt(r.amountOut ?? r[0])))
    );
    let best = -1;
    let rpcErrors = 0;
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        if (r.value > 0n && (best < 0 || r.value > results[best].value)) best = i;
      } else if (r.reason?.code !== "CALL_EXCEPTION") {
        rpcErrors++;
      }
    });
    if (best < 0) {
      // 全部都是 RPC 層的錯誤：無法判斷有沒有路徑
      if (rpcErrors === results.length) throw new ApiError("CHAIN_UNAVAILABLE");
      throw new ApiError("NO_ROUTE");
    }
    const c = candidates[best];
    route = { path: _encodePath(c.tokens, c.fees), tokens: c.tokens, fees: c.fees };
    amountOut = results[best].value;
  }

  const minUsdcOut = (amountOut * BigInt(10000 - slip)) / 10000n;
  if (minUsdcOut <= 0n) throw new ApiError("INVALID_AMOUNT", "amountIn is too small to produce any USDC");

  const head = await s.provider.getBlock("latest").catch(() => null);
  if (!head) throw new ApiError("CHAIN_UNAVAILABLE");

  const out = {
    chainId: s.chainId,
    kind: s.which === "destination" ? "deposit" : "burn",
    router: ethers.getAddress(s.router),
    method: s.method,
    tokenIn: token,
    native,
    amountIn: amt.toString(),
    route: { path: route.path, tokens: route.tokens, fees: route.fees, hops: route.fees.length },
    amountOut: amountOut.toString(),
    minUsdcOut: minUsdcOut.toString(),
    slippageBps: slip,
    // 交易參數：swaps 可直接帶入 Router；ETH 輸入時 msg.value 必須等於 value
    swaps: [{ tokenIn: token, amountIn: amt.toString(), path: route.path }],
    value: native ? amt.toString() : "0",
    deadline: head.timestamp + z.deadlineSeconds,
    // ERC-20 輸入需要先授權 Router 動用恰好這個金額；ETH 輸入不需要
    approval: native ? null : { token, spender: ethers.getAddress(s.router), amount: amt.toString() },
    quotedAtBlock: head.number,
    indicative: true,
  };

  if (s.which === "source") {
    // 燒毀金額是實際換得的 USDC，送出前無法確知；Circle 的費用上限依試算值估計並留一點餘量。
    // 實際成交量高於試算而費用上限不足時，Circle 可能改以標準 finality 處理（較慢，不會損失款項）。
    // 費率與 /crosschain/quote 相同：快速與標準各用 Circle 回報的費率（標準目前為 0，此時上限為 0）
    const x = config.crosschain;
    const fast = mode === "fast";
    const rates = await cctp.getFeeRates(crosschain.getSource(s.chainId).domain);
    const base = cctp.feeFor(amountOut, fast ? rates.fastFeeBps : rates.standardFeeBps);
    const maxFee = base === 0n ? 0n : base + base / 50n + 1n;
    if (maxFee > 0n && maxFee >= minUsdcOut) throw new ApiError("INVALID_AMOUNT", "amountIn is too small to cover the CCTP fee");
    out.burn = {
      mode,
      minFinalityThreshold: fast ? x.fastFinalityThreshold : x.standardFinalityThreshold,
      maxFee: maxFee.toString(),
      destinationChainId: config.chain.chainId,
      // 入帳金額與 Solver 墊付的條件依實際燒毀金額而定；可用 GET /crosschain/quote?amount=<minUsdcOut> 取得下限
    };
  }
  return out;
}

module.exports = { getConfig, getQuote, metaSection };
