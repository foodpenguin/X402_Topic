// src/crosschain/cctp.js
// Circle CCTP V2 的資料格式與證明服務（Iris）用戶端。純函式與唯讀請求，不寫資料庫、不送交易。
//
// 訊息版面與 foundry/src/lib/CctpMessageV2.sol 相同；intentId 的算法與 Solver.computeIntentId 相同
// （跨語言一致性由整合測試以鏈上的 computeIntentId 驗證）。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");

const TOKEN_MESSENGER_ABI = [
  "event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)",
  "function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)",
];

// usedNonces：真實合約回傳 uint256（0 = 未使用），測試用的模擬合約回傳 bool；以 uint256 解碼兩者皆可。
const MESSAGE_TRANSMITTER_ABI = [
  "function usedNonces(bytes32) view returns (uint256)",
  "function localDomain() view returns (uint32)",
];

const tokenMessengerIface = new ethers.Interface(TOKEN_MESSENGER_ABI);
const DEPOSIT_FOR_BURN_TOPIC = tokenMessengerIface.getEvent("DepositForBurn").topicHash;

// SourceRouter（規格 v3 §14）的燒毀事件：經 Router 的燒毀，來源鏈的 depositor 是 Router，實際付款人在這個事件裡
const SOURCE_ROUTER_ABI = [
  "event Burned(address indexed payer, address indexed beneficiary, uint256 amount, uint256 maxFee, uint32 minFinalityThreshold, bytes32 hookSalt)",
];
const sourceRouterIface = new ethers.Interface(SOURCE_ROUTER_ABI);
const ROUTER_BURNED_TOPIC = sourceRouterIface.getEvent("Burned").topicHash;

const HEADER_LENGTH = 148;
const BURN_BODY_MIN_LENGTH = 228;
const ZERO32 = ethers.ZeroHash;

function toBytes32(address) {
  return ethers.zeroPadValue(ethers.getAddress(address), 32).toLowerCase();
}

/** bytes32 → EVM 地址；高 12 bytes 非零（不是 EVM 地址）時為 null */
function toAddress(b32) {
  const hex = ethers.hexlify(b32);
  if (ethers.dataLength(hex) !== 32) return null;
  if (BigInt(ethers.dataSlice(hex, 0, 12)) !== 0n) return null;
  return ethers.getAddress(ethers.dataSlice(hex, 12));
}

/**
 * hookData = abi.encode(address beneficiary, bytes32 salt)。
 * 格式不符時合約以來源鏈的呼叫者為受益人、salt 為 0（Solver._beneficiaryOf）；這裡必須與合約一致。
 * @returns {{beneficiary:string|null, salt:string, wellFormed:boolean}}
 */
function parseHook(hookData, messageSender) {
  const hex = ethers.hexlify(hookData || "0x");
  if (ethers.dataLength(hex) === 64) {
    const first = ethers.dataSlice(hex, 0, 32);
    const addr = toAddress(first);
    if (addr && addr !== ethers.ZeroAddress) {
      return { beneficiary: addr, salt: ethers.dataSlice(hex, 32, 64).toLowerCase(), wellFormed: true };
    }
  }
  const fallback = toAddress(messageSender);
  return { beneficiary: fallback && fallback !== ethers.ZeroAddress ? fallback : null, salt: ZERO32, wellFormed: false };
}

function encodeHook(beneficiary, salt) {
  return ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [beneficiary, salt]);
}

/** 與 Solver._intentId 相同 */
function computeIntentId({ chainId, solver, sourceDomain, messageSender, beneficiary, amount, maxFee, salt }) {
  return ethers
    .keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "address", "uint32", "bytes32", "address", "uint256", "uint256", "bytes32"],
        [chainId, solver, sourceDomain, messageSender, beneficiary, amount, maxFee, salt]
      )
    )
    .toLowerCase();
}

/** 解析燒毀訊息；長度不足時為 null */
function parseMessage(message) {
  const hex = ethers.hexlify(message);
  if (ethers.dataLength(hex) < HEADER_LENGTH + BURN_BODY_MIN_LENGTH) return null;
  const s = (a, b) => ethers.dataSlice(hex, a, b);
  const body = (a, b) => ethers.dataSlice(hex, HEADER_LENGTH + a, b === undefined ? undefined : HEADER_LENGTH + b);
  return {
    sourceDomain: Number(BigInt(s(4, 8))),
    destinationDomain: Number(BigInt(s(8, 12))),
    nonce: s(12, 44).toLowerCase(),
    sender: s(44, 76).toLowerCase(),
    recipient: s(76, 108).toLowerCase(),
    destinationCaller: s(108, 140).toLowerCase(),
    minFinalityThreshold: Number(BigInt(s(140, 144))),
    finalityThresholdExecuted: Number(BigInt(s(144, 148))),
    burnToken: body(4, 36).toLowerCase(),
    mintRecipient: body(36, 68).toLowerCase(),
    amount: BigInt(body(68, 100)),
    messageSender: body(100, 132).toLowerCase(),
    maxFee: BigInt(body(132, 164)),
    feeExecuted: BigInt(body(164, 196)),
    hookData: body(BURN_BODY_MIN_LENGTH),
  };
}

/**
 * 把來源鏈的 DepositForBurn log 解成入金資料。不是指向本部署的燒毀時回傳 null。
 * 資料只取自 RPC 回傳的 log，不採信任何由用戶端提供的欄位。
 * @param {object} log
 * @param {object} [src]  該 log 所在的來源鏈（config.crosschain.sources 的一項）；省略時為第一條
 */
function parseDepositLog(log, src = config.crosschain.sources[0]) {
  const x = config.crosschain;
  if (!src) return null;
  if (log.address.toLowerCase() !== src.tokenMessenger.toLowerCase()) return null;
  if (log.topics[0] !== DEPOSIT_FOR_BURN_TOPIC) return null;
  let ev;
  try {
    ev = tokenMessengerIface.parseLog({ topics: [...log.topics], data: log.data });
  } catch {
    return null;
  }
  const a = ev.args;
  const solver32 = toBytes32(x.solver);
  if (Number(a.destinationDomain) !== x.localDomain) return null;
  if (a.mintRecipient.toLowerCase() !== solver32) return null;

  const depositor = ethers.getAddress(a.depositor);
  const messageSender = toBytes32(depositor);
  const hook = parseHook(a.hookData, messageSender);
  const destinationCaller = a.destinationCaller.toLowerCase();

  // 可否墊付／可否經由本合約完成
  let eligible = true;
  let ineligibleReason = null;
  let unsupported = false;
  if (ethers.getAddress(a.burnToken) !== ethers.getAddress(src.usdc)) {
    eligible = false;
    unsupported = true;
    ineligibleReason = "BURN_TOKEN_NOT_USDC";
  } else if (destinationCaller !== solver32 && destinationCaller !== ZERO32) {
    eligible = false;
    unsupported = true;
    ineligibleReason = "DESTINATION_CALLER_NOT_SOLVER";
  } else if (destinationCaller === ZERO32) {
    // 任何人都能繞過 Solver 合約完成 CCTP 接收，墊付的 Solver 可能拿不到報銷
    eligible = false;
    ineligibleReason = "DESTINATION_CALLER_UNSET";
  } else if (!hook.wellFormed) {
    eligible = false;
    ineligibleReason = "HOOK_DATA_MALFORMED";
  }
  if (!hook.beneficiary) {
    eligible = false;
    unsupported = true;
    ineligibleReason = "NO_BENEFICIARY";
  }

  const amount = BigInt(a.amount);
  const maxFee = BigInt(a.maxFee);
  return {
    sourceChainId: src.chainId,
    sourceDomain: src.domain,
    sourceTxHash: log.transactionHash.toLowerCase(),
    sourceLogIndex: log.index ?? log.logIndex,
    sourceBlockNumber: BigInt(log.blockNumber),
    sourceBlockHash: log.blockHash.toLowerCase(),
    depositor,
    beneficiary: hook.beneficiary || depositor,
    salt: hook.salt,
    amount,
    maxFee,
    minFinalityThreshold: Number(a.minFinalityThreshold),
    destinationCaller,
    intentId: computeIntentId({
      chainId: config.chain.chainId,
      solver: x.solver,
      sourceDomain: src.domain,
      messageSender,
      beneficiary: hook.beneficiary || depositor,
      amount,
      maxFee,
      salt: hook.salt,
    }),
    eligible,
    ineligibleReason,
    status: unsupported ? "UNSUPPORTED" : "DETECTED",
  };
}

/** 墊付時各項金額（與 Solver._quote 相同）；金額不足以支付費用時回傳 null */
function quote(amount, maxFee, platformFeeBps, solverSpreadBps) {
  const a = BigInt(amount);
  const platformFee = (a * BigInt(platformFeeBps)) / 10000n;
  const solverSpread = (a * BigInt(solverSpreadBps)) / 10000n;
  const deductions = BigInt(maxFee) + platformFee + solverSpread;
  if (a <= deductions) return null;
  return { userAmount: a - deductions, platformFee, solverSpread };
}

// ── Circle 證明服務（Iris）────────────────────

async function _getJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), config.crosschain.attestationTimeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { accept: "application/json" } });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON 回應 */
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 查詢來源鏈交易的 CCTP 訊息與證明。
 * @returns {Promise<Array<{message:string, attestation:string|null, complete:boolean, status:string}>>}
 *   尚未被 Circle 收錄時為空陣列。服務不可用或回應無法辨識時**拋錯**（結果未知，呼叫端只重查、不改狀態）。
 */
async function fetchMessages(sourceDomain, txHash) {
  const base = config.crosschain.attestationApi.replace(/\/+$/, "");
  const { status, body } = await _getJson(`${base}/v2/messages/${sourceDomain}?transactionHash=${txHash}`);
  if (status === 404) return [];
  if (status !== 200 || !body || !Array.isArray(body.messages)) {
    throw new Error(`attestation service returned ${status}`);
  }
  return body.messages.map((m) => {
    const hasAttestation = typeof m.attestation === "string" && /^0x[0-9a-fA-F]+$/.test(m.attestation);
    const hasMessage = typeof m.message === "string" && /^0x[0-9a-fA-F]+$/.test(m.message) && m.message.length > 2;
    return {
      message: hasMessage ? m.message : null,
      attestation: hasAttestation ? m.attestation : null,
      complete: m.status === "complete" && hasAttestation && hasMessage,
      status: String(m.status || "unknown"),
    };
  });
}

/**
 * 請 Circle 重新出具證明（快速轉帳的證明過期後需要）。盡力而為：失敗時拋錯，由呼叫端忽略並稍後重查。
 */
async function requestReattest(nonce) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(nonce || ""))) return false;
  const base = config.crosschain.attestationApi.replace(/\/+$/, "");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), config.crosschain.attestationTimeoutMs);
  try {
    const res = await fetch(`${base}/v2/reattest/${nonce}`, { method: "POST", signal: ctl.signal, headers: { accept: "application/json" } });
    return res.ok;
  } finally {
    clearTimeout(timer);
  }
}

const _feeCache = new Map(); // 來源 domain → { at, value }
/**
 * 快速轉帳的最低費率（bps），依來源 domain 而不同。查詢失敗時使用設定的預設值並標示來源。
 * @param {number} [sourceDomain]  省略時為第一條來源鏈
 * @returns {Promise<{fastFeeBps:number, standardFeeBps:number, source:'circle'|'fallback'}>}
 */
async function getFeeRates(sourceDomain) {
  const x = config.crosschain;
  const domain = sourceDomain === undefined || sourceDomain === null ? x.sources[0].domain : Number(sourceDomain);
  const cached = _feeCache.get(domain);
  if (cached && Date.now() - cached.at < 60000) return cached.value;
  let value = { fastFeeBps: x.fastFeeBpsFallback, standardFeeBps: 0, source: "fallback" };
  try {
    const base = x.attestationApi.replace(/\/+$/, "");
    const { status, body } = await _getJson(`${base}/v2/burn/USDC/fees/${domain}/${x.localDomain}`);
    const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : null;
    if (status === 200 && rows) {
      const of = (threshold) => rows.find((r) => Number(r.finalityThreshold) === threshold);
      const fast = of(x.fastFinalityThreshold);
      const standard = of(x.standardFinalityThreshold);
      if (fast && Number.isFinite(Number(fast.minimumFee))) {
        value = {
          fastFeeBps: Number(fast.minimumFee),
          standardFeeBps: standard && Number.isFinite(Number(standard.minimumFee)) ? Number(standard.minimumFee) : 0,
          source: "circle",
        };
      }
    }
  } catch {
    /* 使用預設值 */
  }
  _feeCache.set(domain, { at: Date.now(), value });
  return value;
}

/** 依費率（可為小數的 bps）計算 maxFee：無條件進位，至少 1 個最小單位 */
function feeFor(amount, feeBps) {
  if (!(feeBps > 0)) return 0n;
  const scaled = BigInt(Math.ceil(feeBps * 1000)); // 支援到 0.001 bps
  const fee = (BigInt(amount) * scaled + 9_999_999n) / 10_000_000n;
  return fee > 0n ? fee : 1n;
}

function resetCaches() {
  _feeCache.clear();
}

const _payerKey = (txHash, beneficiary, amount, salt) =>
  `${txHash.toLowerCase()}:${ethers.getAddress(beneficiary)}:${BigInt(amount)}:${salt.toLowerCase()}`;

/**
 * 為經 SourceRouter 的燒毀補上付款人：以同一筆交易中 Router 自己的 Burned 事件對應（受益人、金額、hookSalt 都相同）。
 * 只採信本部署 Router 位址發出的事件；找不到對應事件時 payer 為 null。
 * @param {object[]} deposits  parseDepositLog 的結果（就地修改）
 * @param {object[]} logs      同一批交易的 log（含 Router 的事件）
 * @param {object} [src]       這些 log 所在的來源鏈；省略時為第一條
 */
function attachPayers(deposits, logs, src = config.crosschain.sources[0]) {
  const router = src ? src.router : null;
  if (!router) return deposits;
  const payers = new Map();
  for (const l of logs) {
    if (l.address.toLowerCase() !== router.address.toLowerCase() || l.topics[0] !== ROUTER_BURNED_TOPIC) continue;
    try {
      const a = sourceRouterIface.parseLog({ topics: [...l.topics], data: l.data }).args;
      payers.set(_payerKey(l.transactionHash, a.beneficiary, a.amount, a.hookSalt), ethers.getAddress(a.payer));
    } catch {
      /* 不是這個事件 */
    }
  }
  for (const d of deposits) {
    if (d.depositor.toLowerCase() !== router.address.toLowerCase()) continue;
    d.payer = payers.get(_payerKey(d.sourceTxHash, d.beneficiary, d.amount, d.salt)) || null;
  }
  return deposits;
}

module.exports = {
  ROUTER_BURNED_TOPIC,
  attachPayers,
  TOKEN_MESSENGER_ABI,
  MESSAGE_TRANSMITTER_ABI,
  DEPOSIT_FOR_BURN_TOPIC,
  ZERO32,
  toBytes32,
  toAddress,
  parseHook,
  encodeHook,
  computeIntentId,
  parseMessage,
  parseDepositLog,
  quote,
  fetchMessages,
  requestReattest,
  getFeeRates,
  feeFor,
  resetCaches,
};
