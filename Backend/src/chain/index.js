// src/chain/index.js
// 鏈上讀取與部署核對（v3）
//
// 約定（資金決策的 fail-closed 原則）：
//   讀取函式在 RPC 錯誤、逾時、合約不存在時一律回傳 **null（未知）**，絕不回傳 false／0 之類
//   看起來像「確定答案」的值。呼叫端遇到 null 必須停止資金動作，而不是當成「未使用／無餘額」。
//   （CR-WD-01：舊版 isNonceUsed 在錯誤時回傳 false，導致已出金的款項被回收再入帳。）

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { shortMessage } = require("../../sdk/common/redact");
const abis = require("./abis");

let _provider = null;
const _contracts = {};

/** 單一端點的 provider；每個請求都有網路逾時（ethers 預設 300 秒會讓讀鏈的 HTTP 請求整個卡住） */
function _one(url) {
  const req = new ethers.FetchRequest(url);
  req.timeout = config.chain.rpcTimeoutMs;
  // staticNetwork：chainId 已由設定與 verifyDeployment 核對，避免每次呼叫前重複偵測網路
  return new ethers.JsonRpcProvider(req, config.chain.chainId, {
    staticNetwork: true,
    cacheTimeout: config.chain.rpcCacheMs, // ethers 對相同請求的短暫快取；-1 = 停用
    batchMaxCount: config.chain.rpcBatchMax,
  });
}

function getProvider() {
  const urls = config.chain.rpcUrls;
  if (urls.length === 0) return null;
  if (!_provider) {
    if (urls.length === 1) {
      _provider = _one(urls[0]);
    } else {
      // 多端點：quorum 1 + 依設定順序的 priority，所以平常只打第一個，逾時或被節流才換下一個。
      // 注意這表示連續兩次讀取可能來自不同節點，彼此的區塊視角會有落差；Indexer 已經會核對
      // log 與區塊標頭的 blockHash 是否一致（不一致就放棄本輪重掃），所以這只會變成重試，
      // 不會讓錯誤的資料被套用。D20 的 safe 標籤與重組偵測也維持不變。
      _provider = new ethers.FallbackProvider(
        urls.map((u, i) => ({ provider: _one(u), priority: i + 1, stallTimeout: config.chain.rpcStallTimeoutMs, weight: 1 })),
        config.chain.chainId,
        { quorum: 1 }
      );
    }
  }
  return _provider;
}

/** 測試用：更換 RPC（例如切到故障注入代理）後重建連線 */
function resetProvider() {
  if (_provider) _provider.destroy();
  _provider = null;
  for (const k of Object.keys(_contracts)) delete _contracts[k];
}

function _contract(name, address, abi, runner) {
  const p = runner || getProvider();
  if (!p || !address) return null;
  if (runner) return new ethers.Contract(address, abi, runner);
  if (!_contracts[name]) _contracts[name] = new ethers.Contract(address, abi, p);
  return _contracts[name];
}

const getVault = (runner) => _contract("vault", config.chain.contracts.vault, abis.VAULT_ABI, runner);
const getDispute = (runner) => _contract("dispute", config.chain.contracts.dispute, abis.DISPUTE_ABI, runner);
const getExitManager = (runner) =>
  _contract("exitManager", config.chain.contracts.exitManager, abis.EXIT_MANAGER_ABI, runner);
const getUsdc = (runner) => _contract("usdc", config.chain.contracts.usdc, abis.ERC20_ABI, runner);

function _logReadFailure(fn, e) {
  // shortMessage 會遮掉網址：ethers 的錯誤訊息內嵌 requestUrl，RPC 網址帶有 API key
  console.error(JSON.stringify({ level: "error", type: "chain_read_failed", fn, error: shortMessage(e) }));
}

/**
 * 包裝唯讀呼叫：任何錯誤或逾時 → null（未知）。
 *
 * 逾時是必要的：ethers 遇 429 會自行退避重試，單次呼叫可以耗上數分鐘，而這些函式被 HTTP 路由
 * 直接 await。沒有上限時「讀不到就回 null、標成 degraded」這條路永遠走不到，請求會先卡死。
 * @param {{timeoutMs?: number}} [opts] timeoutMs 省略時用 config.chain.readTimeoutMs
 */
async function _read(fn, call, opts = {}) {
  const ms = opts.timeoutMs === undefined ? config.chain.readTimeoutMs : opts.timeoutMs;
  let timer = null;
  try {
    if (!(ms > 0)) return await call();
    return await Promise.race([
      call(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`chain read timed out after ${ms}ms`)), ms);
      }),
    ]);
  } catch (e) {
    _logReadFailure(fn, e);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Vault 鏈上餘額；未知時為 null */
function getVaultBalance(account, blockTag) {
  const vault = getVault();
  if (!vault) return Promise.resolve(null);
  return _read("getUserBalance", () => vault.getUserBalance(account, blockTag !== undefined ? { blockTag } : {}));
}

/** Vault 可動用餘額（已扣爭議保留）；未知時為 null */
function getAvailableBalance(account) {
  const vault = getVault();
  if (!vault) return Promise.resolve(null);
  return _read("getAvailableBalance", () => vault.getAvailableBalance(account));
}

/** 出金 nonce 是否已使用：true／false／null（未知） */
function isNonceUsed(account, nonce, blockTag) {
  const vault = getVault();
  if (!vault) return Promise.resolve(null);
  return _read("isNonceUsed", () => vault.isNonceUsed(account, nonce, blockTag !== undefined ? { blockTag } : {}));
}

/** 鏈上逐筆結算紀錄；未結算回傳 { settled: false }；未知為 null */
async function getSettlement(macaroonIdHash, blockTag) {
  const vault = getVault();
  if (!vault) return null;
  return _read("getSettlement", async () => {
    const r = await vault.getSettlement(macaroonIdHash, blockTag !== undefined ? { blockTag } : {});
    if (r.postedAt === 0n) return { settled: false };
    return { settled: true, user: r.user, provider: r.provider, amount: r.amount, postedAt: Number(r.postedAt) };
  });
}

/**
 * Dispute 已因雙簽補償的金額（規格 v3 §6.4）。openDispute 的可爭議額是 `record.amount − 此值`；未知為 null
 */
function getCompensated(macaroonIdHash) {
  const dispute = getDispute();
  if (!dispute) return Promise.resolve(null);
  return _read("getCompensated", () => dispute.getCompensated(macaroonIdHash));
}

function getSettlementFeeBps(opts) {
  const vault = getVault();
  if (!vault) return Promise.resolve(null);
  return _read("getSettlementFeeBps", () => vault.getSettlementFeeBps(), opts);
}

/**
 * 取得依 finality 設定的「可套用」區塊（D20）。
 * safe／finalized 由 RPC 的區塊標籤提供；RPC 不支援時**拋錯**，不降級為 latest。
 * latest 只在明確設定 INDEXER_FINALITY=latest 時使用。
 * @returns {Promise<{head:number, final:number}>}
 */
async function getFinalityBlocks() {
  const provider = getProvider();
  if (!provider) throw new Error("RPC 未設定");
  const head = await provider.getBlockNumber();
  const tag = config.indexer.finality;
  if (tag === "latest") return { head, final: head };
  const block = await provider.getBlock(tag);
  if (!block) throw new Error(`RPC 不支援 "${tag}" 區塊標籤；不會自動降級為 latest（D20）`);
  return { head, final: block.number };
}

/**
 * finality 區塊的標頭（number、timestamp）。用於「期限是否確定已過」的判斷：
 * 只有 finality 區塊的時間已超過期限，才能確定之後不會再有期限內的交易被納入。
 * RPC 錯誤或不支援時回傳 null（未知）—— 呼叫端必須停止動作。
 */
async function getFinalityHeader() {
  const provider = getProvider();
  if (!provider) return null;
  return _read("getFinalityHeader", async () => {
    const block = await provider.getBlock(config.indexer.finality);
    if (!block) throw new Error(`RPC 不支援 "${config.indexer.finality}" 區塊標籤`);
    return { number: block.number, timestamp: block.timestamp, hash: block.hash };
  });
}

/**
 * 啟動時核對部署（TASK-OPS-02）：RPC chainId、USDC decimals、合約間的參照、簽署者與協議常數。
 * 任何不一致即拋錯，服務不啟動 —— 避免對錯誤的鏈或舊部署簽發憑證。
 * @param {{attestationSigner?:string|null, withdrawSigner?:string|null}} [signers]
 */
async function verifyDeployment(signers = {}) {
  const provider = getProvider();
  if (!provider) throw new Error("RPC 未設定，無法核對部署");

  const rpcChainId = Number((await provider.send("eth_chainId", [])));
  if (rpcChainId !== config.chain.chainId) {
    throw new Error(`RPC 的 chainId (${rpcChainId}) 與設定 (${config.chain.chainId}) 不一致`);
  }

  const c = config.chain.contracts;
  for (const [name, address] of Object.entries(c)) {
    const code = await provider.getCode(address);
    if (code === "0x") throw new Error(`${name} 地址 ${address} 在 chainId ${rpcChainId} 上沒有合約`);
  }

  const vault = getVault();
  const eq = (a, b) => ethers.getAddress(a) === ethers.getAddress(b);
  const problems = [];

  const [usdcAddr, decimals, maxTtl, grace, selfWindow, roleDispute, roleExit, rolePg, roleXc] = await Promise.all([
    vault.getUSDCAddress(),
    getUsdc().decimals(),
    vault.MAX_MACAROON_TTL(),
    vault.SETTLEMENT_GRACE(),
    vault.SELF_SETTLE_WINDOW(),
    vault.ROLE_DISPUTE().then((r) => vault.getAuthorizedContract(r)),
    vault.ROLE_EXIT().then((r) => vault.getAuthorizedContract(r)),
    vault.ROLE_PAYMENT_GATEWAY().then((r) => vault.getAuthorizedContract(r)),
    vault.ROLE_CROSS_CHAIN().then((r) => vault.getAuthorizedContract(r)),
  ]);

  if (!eq(usdcAddr, c.usdc)) problems.push(`Vault 的 USDC (${usdcAddr}) 與設定 (${c.usdc}) 不同`);
  if (Number(decimals) !== config.chain.usdcDecimals) problems.push(`USDC decimals 為 ${decimals}，預期 6`);
  if (BigInt(config.macaroon.maxTtlSeconds) > maxTtl) {
    problems.push(`MACAROON_MAX_TTL (${config.macaroon.maxTtlSeconds}) 大於鏈上 MAX_MACAROON_TTL (${maxTtl})`);
  }
  if (BigInt(config.macaroon.reportGraceSeconds) >= grace) {
    problems.push(`REPORT_GRACE_SECONDS (${config.macaroon.reportGraceSeconds}) 必須小於鏈上 SETTLEMENT_GRACE (${grace})`);
  }
  if (!eq(roleDispute, c.dispute)) problems.push(`ROLE_DISPUTE 持有者 (${roleDispute}) 不是設定的 Dispute 合約`);
  if (!eq(roleExit, c.exitManager)) problems.push(`ROLE_EXIT 持有者 (${roleExit}) 不是設定的 ExitManager 合約`);
  // D10／D11：這兩個角色不得被授權。跨鏈入金（規格 §12）不使用 ROLE_CROSS_CHAIN，入帳只經 Vault.depositFor
  if (rolePg !== ethers.ZeroAddress) problems.push(`ROLE_PAYMENT_GATEWAY 已被授予 ${rolePg}（本階段應停用 Gas 代付）`);
  if (roleXc !== ethers.ZeroAddress) problems.push(`ROLE_CROSS_CHAIN 已被授予 ${roleXc}（此角色可直接改動 Vault 餘額；跨鏈入金不需要它，必須維持未授予）`);

  if (signers.attestationSigner && !(await vault.isValidAttestationSigner(signers.attestationSigner))) {
    problems.push(`本服務的附署金鑰 ${signers.attestationSigner} 不在 Vault 的有效附署者集合`);
  }
  if (signers.withdrawSigner && !eq(await vault.getWithdrawSigner(), signers.withdrawSigner)) {
    problems.push(`本服務的出金簽署金鑰 ${signers.withdrawSigner} 不是 Vault 的 withdrawSigner`);
  }

  // 後端的 ABI 必須是部署時的版本：否則新事件會被當成無法解碼而進死信、新函式呼叫失敗（FIX_PLAN CP-8）
  if (config.chain.abiVersion && config.chain.abiVersion !== abis.ABI_VERSION) {
    problems.push(
      `部署 manifest 的 abiVersion (${config.chain.abiVersion}) 與本服務的 ABI (${abis.ABI_VERSION}) 不同：合約與後端不是同一版，請重新部署或更新後端`
    );
  }

  if (problems.length > 0) {
    throw new Error(`部署核對失敗（chainId ${rpcChainId}）:\n  - ${problems.join("\n  - ")}`);
  }

  return {
    chainId: rpcChainId,
    maxMacaroonTtl: Number(maxTtl),
    settlementGrace: Number(grace),
    selfSettleWindow: Number(selfWindow),
  };
}

/** 協議常數（啟動核對後快取）；settleSpan = GRACE + SELF_WINDOW */
let _params = null;
async function loadParams() {
  if (_params) return _params;
  const vault = getVault();
  const dispute = getDispute();
  const exitManager = getExitManager();
  const [grace, selfWindow, maxTtl, disputeWindow, challengePeriod] = await Promise.all([
    vault.SETTLEMENT_GRACE(),
    vault.SELF_SETTLE_WINDOW(),
    vault.MAX_MACAROON_TTL(),
    dispute.getDisputeWindow(),
    exitManager.getChallengePeriod(),
  ]);
  _params = {
    settlementGrace: Number(grace),
    selfSettleWindow: Number(selfWindow),
    settleSpan: Number(grace + selfWindow),
    maxMacaroonTtl: Number(maxTtl),
    disputeWindow: Number(disputeWindow),
    challengePeriod: Number(challengePeriod),
  };
  return _params;
}

function getParams() {
  if (!_params) throw new Error("協議參數尚未載入（需先呼叫 chain.loadParams）");
  return _params;
}

module.exports = {
  getProvider,
  resetProvider,
  getVault,
  getDispute,
  getExitManager,
  getUsdc,
  getVaultBalance,
  getAvailableBalance,
  isNonceUsed,
  getSettlement,
  getCompensated,
  getSettlementFeeBps,
  getFinalityBlocks,
  getFinalityHeader,
  verifyDeployment,
  loadParams,
  getParams,
  // 測試用：驗證唯讀包裝的逾時與遮蔽行為，不必起一個真的節點
  _test: { read: _read },
};
