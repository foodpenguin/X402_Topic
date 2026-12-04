// src/chain/index.js
// 鏈上讀取與部署核對（v3）
//
// 約定（資金決策的 fail-closed 原則）：
//   讀取函式在 RPC 錯誤、逾時、合約不存在時一律回傳 **null（未知）**，絕不回傳 false／0 之類
//   看起來像「確定答案」的值。呼叫端遇到 null 必須停止資金動作，而不是當成「未使用／無餘額」。
//   （舊版 isNonceUsed 在錯誤時回傳 false，導致已出金的款項被回收再入帳。）

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { shortMessage } = require("../../sdk/common/redact");
const abis = require("./abis");

// 兩種 provider，用途刻意分開（2026-11-18 的設計）：
//
//   getProvider()      單一 JsonRpcProvider，固定在主要端點（RPC_URL）。
//                      送交易與一切資金判斷都用它：txpool 的規則（nonce、收據、交易池、加價）
//                      依「同一個節點的一致視角」設計與測試，交易池與 pending nonce 是節點各自的。
//
//   pickScanEndpoint() 只給 Indexer 的區塊掃描：每一輪固定用同一個端點（平常是主要端點），
//                      該端點在一輪中出 RPC 錯誤時由 markScanFailure() 讓它冷卻，下一輪改用下一個端點。
//                      2026-11-19 以前這裡是 ethers.FallbackProvider（每個請求各自挑節點），
//                      落後的備援節點可能對 getLogs 回空結果而漏掉事件；理由見 ./scanEndpoints.js。
let _provider = null;
const { ScanEndpoints } = require("./scanEndpoints");
const _scan = new ScanEndpoints(() => getEndpoints(), { cooldownMs: config.chain.rpcScanCooldownMs });
// 每個端點各自的 JsonRpcProvider。_endpoints[0].provider 就是 _provider；
// 核對 chainId 時逐一問節點
let _endpoints = [];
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

function _ensureEndpoints() {
  if (_endpoints.length === 0) _endpoints = config.chain.rpcUrls.map((url) => ({ url, provider: _one(url) }));
  return _endpoints;
}

/** 主要端點的單一 JsonRpcProvider：送交易與所有資金判斷用這個（見檔頭的說明） */
function getProvider() {
  if (config.chain.rpcUrls.length === 0) return null;
  if (!_provider) _provider = _ensureEndpoints()[0].provider;
  return _provider;
}

/**
 * 區塊掃描用：這一輪要用的端點 { index, provider, url }（provider 是該端點自己的 JsonRpcProvider）。
 * 一輪內所有掃描讀取都必須用同一個 provider；只能用在唯讀掃描（見檔頭的說明）。
 * 沒有設定 RPC 時為 null。只有一個端點時永遠是主要端點，行為與單一 provider 相同。
 */
function pickScanEndpoint() {
  if (config.chain.rpcUrls.length === 0) return null;
  return _scan.pick();
}

/** 這一輪用的端點出了 RPC 錯誤：冷卻 RPC_SCAN_COOLDOWN_MS，下一輪改用下一個端點 */
function markScanFailure(picked) {
  _scan.fail(picked);
}

/** 目前設定的每個端點：[{ url, provider }]。provider 是該端點自己的 JsonRpcProvider */
function getEndpoints() {
  return config.chain.rpcUrls.length === 0 ? [] : _ensureEndpoints();
}

/** 測試用：更換 RPC（例如切到故障注入代理）後重建連線 */
function resetProvider() {
  for (const e of _endpoints) e.provider.destroy();
  _provider = null;
  _endpoints = [];
  _scan.reset();
  for (const k of Object.keys(_contracts)) delete _contracts[k];
}

/** 端點的顯示名稱：只有主機名（網址的路徑與 query 帶有 API key） */
function endpointLabel(url) {
  try {
    return new URL(url).host;
  } catch {
    return "(無法解析的網址)";
  }
}

/**
 * 逐一問每個端點的節點：「你實際上是哪條鏈」（原始 eth_chainId）。
 *
 * 不能改用 provider.getNetwork()：provider 設了 staticNetwork，它直接回傳設定值、不會問節點，
 * 核對會變成恆真。
 *
 * 多端點時每一個都要核對 —— 備援清單裡混進錯鏈的網址，平常用不到所以不會被發現，
 * 主要端點一掛就會在不知情的情況下開始讀錯的鏈。
 *
 * @param {{url:string, provider:{send:Function}}[]} endpoints
 * @param {number} expected
 * @returns {Promise<{results:object[], ok:object[], wrong:object[], unreachable:object[]}>}
 *   results 與 endpoints 同順序（results[0] 就是主要端點）；每一項
 *   { index, label, chainId, error, status }：label 只有主機名，error 已遮蔽網址，
 *   status 是 "ok"／"wrong"／"unreachable"
 */
async function checkEndpointChainIds(endpoints, expected) {
  const results = await Promise.all(
    endpoints.map(async (e, index) => {
      const label = endpointLabel(e.url);
      try {
        const chainId = Number(await e.provider.send("eth_chainId", []));
        return { index, label, chainId, error: null, status: chainId === expected ? "ok" : "wrong" };
      } catch (err) {
        return { index, label, chainId: null, error: shortMessage(err), status: "unreachable" };
      }
    })
  );
  return {
    results,
    ok: results.filter((r) => r.status === "ok"),
    wrong: results.filter((r) => r.status === "wrong"),
    unreachable: results.filter((r) => r.status === "unreachable"),
  };
}

function _contract(name, address, abi, runner) {
  const p = runner || getProvider();
  if (!p || !address) return null;
  if (runner) return new ethers.Contract(address, abi, runner);
  if (!_contracts[name]) _contracts[name] = new ethers.Contract(address, abi, p);
  return _contracts[name];
}

const getRegistry = (runner) => _contract("registry", config.chain.contracts.registry, abis.REGISTRY_ABI, runner);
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

/** 供應商是否已在 Registry 註冊（鏈上目前狀態）：true／false／null（未知） */
function isProviderRegistered(address) {
  const registry = getRegistry();
  if (!registry) return Promise.resolve(null);
  return _read("isRegistered", () => registry.isRegistered(address));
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
 * 取得依 finality 設定的「可套用」區塊。
 * safe／finalized 由 RPC 的區塊標籤提供；RPC 不支援時**拋錯**，不降級為 latest。
 * latest 只在明確設定 INDEXER_FINALITY=latest 時使用。
 * @returns {Promise<{head:number, final:number}>}
 */
async function getFinalityBlocks(provider = getProvider()) {
  // provider 預設是主要端點（gasless 用它判斷代送的 finality，屬於資金判斷）；
  // Indexer 的掃描傳入這一輪的掃描端點（pickScanEndpoint().provider）
  if (!provider) throw new Error("RPC 未設定");
  const head = await provider.getBlockNumber();
  const tag = config.indexer.finality;
  if (tag === "latest") return { head, final: head };
  const block = await provider.getBlock(tag);
  if (!block) throw new Error(`RPC 不支援 "${tag}" 區塊標籤；不會自動降級為 latest`);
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
 * 啟動時核對部署：RPC chainId、USDC decimals、合約間的參照、簽署者與協議常數。
 * 任何不一致即拋錯，服務不啟動 —— 避免對錯誤的鏈或舊部署簽發憑證。
 * @param {{attestationSigner?:string|null, withdrawSigner?:string|null}} [signers]
 */
async function verifyDeployment(signers = {}) {
  const provider = getProvider();
  if (!provider) throw new Error("RPC 未設定，無法核對部署");

  // 每個端點都要回報正確的 chainId。規則：
  //   - 主要端點（RPC_URL）讀不到或是錯的鏈 → 拒絕啟動。它是送交易與資金判斷的唯一節點，
  //     與修改前只有單一端點時的行為相同
  //   - 任何備援端點讀得到但是錯的鏈 → 拒絕啟動（fail-closed）：它會在主要端點逾時時餵資料給 Indexer
  //   - 備援端點讀不到 → 只記警告、不擋：額度用盡的備援不該讓整個服務起不來
  const ids = await checkEndpointChainIds(getEndpoints(), config.chain.chainId);
  if (ids.wrong.length > 0) {
    throw new Error(
      `RPC 端點回報的 chainId 與設定 (${config.chain.chainId}) 不一致：${ids.wrong.map((r) => `${r.label}=${r.chainId}`).join("、")}`
    );
  }
  const primary = ids.results[0];
  if (primary.status !== "ok") {
    throw new Error(`主要 RPC 端點（RPC_URL：${primary.label}）無法使用：${primary.error}。它是送交易的唯一節點，必須可用`);
  }
  for (const r of ids.unreachable) {
    console.error(JSON.stringify({ level: "warn", type: "rpc_fallback_unreachable_at_startup", endpoint: r.label, error: r.error }));
  }
  const rpcChainId = config.chain.chainId;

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
  // 這兩個角色不得被授權。跨鏈入金（規格 §12）不使用 ROLE_CROSS_CHAIN，入帳只經 Vault.depositFor
  if (rolePg !== ethers.ZeroAddress) problems.push(`ROLE_PAYMENT_GATEWAY 已被授予 ${rolePg}（本階段應停用 Gas 代付）`);
  if (roleXc !== ethers.ZeroAddress) problems.push(`ROLE_CROSS_CHAIN 已被授予 ${roleXc}（此角色可直接改動 Vault 餘額；跨鏈入金不需要它，必須維持未授予）`);

  if (signers.attestationSigner && !(await vault.isValidAttestationSigner(signers.attestationSigner))) {
    problems.push(`本服務的附署金鑰 ${signers.attestationSigner} 不在 Vault 的有效附署者集合`);
  }
  if (signers.withdrawSigner && !eq(await vault.getWithdrawSigner(), signers.withdrawSigner)) {
    problems.push(`本服務的出金簽署金鑰 ${signers.withdrawSigner} 不是 Vault 的 withdrawSigner`);
  }

  // 後端的 ABI 必須是部署時的版本：否則新事件會被當成無法解碼而進死信、新函式呼叫失敗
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
  pickScanEndpoint,
  markScanFailure,
  getEndpoints,
  checkEndpointChainIds,
  endpointLabel,
  resetProvider,
  getVault,
  getRegistry,
  getDispute,
  getExitManager,
  getUsdc,
  getVaultBalance,
  getAvailableBalance,
  isProviderRegistered,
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
