// src/gasless/service.js
// Gasless 代送的 API 服務（規格 v3 §13）：設定、受理請求與查詢。
//
// 受理只做三件事：驗證簽名與條件、確認鏈上此刻可執行、寫入一列 RelayRequest。交易由 gaslessRelayer 送出。
// 這些端點不經手資金，也不改帳本：
//   - 入金與跨鏈燒毀的款項由 USDC 合約依使用者的 EIP-3009 簽名直接轉給 Router，Router 在同一筆交易內
//     存入 Vault 或燒毀。Gateway 的金鑰只付 gas 並收取簽名中寫明的手續費。
//   - 出金沿用 WithdrawProof：帳本在簽出 proof 時已扣款（withdrawService），這裡只是替使用者送出交易。
// 代送失敗或 Gateway 停機時，使用者的資金沒有變動；出金的 proof 仍可由使用者自行送出。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { ApiError } = require("../core/errors");
const eip712 = require("../core/eip712");
const { getPrisma, audit } = require("../core/db");
const gasless = require("./index");
const { rateLimiter } = require("../redis");

const { KIND } = gasless;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT_RE = /^[0-9]{1,30}$/;
const MAX_TIME = 2n ** 62n; // 期限欄位在資料庫是 BIGINT
const PENDING = ["QUEUED", "SENT"];
const _unix = (d) => (d ? Math.floor(new Date(d).getTime() / 1000) : null);

function _addr(v, field) {
  if (typeof v !== "string" || !ethers.isAddress(v)) throw new ApiError("INVALID_ADDRESS", `${field} is not a valid address`);
  const a = ethers.getAddress(v);
  if (a === ethers.ZeroAddress) throw new ApiError("INVALID_ADDRESS", `${field} must not be the zero address`);
  return a;
}

function _uint(v, field, { optional = false, fallback = 0n } = {}) {
  if (v === undefined || v === null || v === "") {
    if (optional) return fallback;
    throw new ApiError("BAD_REQUEST", `${field} is required`);
  }
  if (!UINT_RE.test(String(v))) throw new ApiError("BAD_REQUEST", `${field} must be a non-negative integer string`);
  return BigInt(v);
}

/**
 * 與其他入口相同（規格 v3 §4）：接受 65-byte 或 64-byte（EIP-2098），一律正規化為 65-byte、low-s、v ∈ {27, 28}；
 * 其他長度、high-s 或無法解析者回 INVALID_SIGNATURE。Router 收到的是拆開後的 (v, r, s)。
 */
function _signature(v) {
  try {
    return eip712.normalizeSignature(v);
  } catch {
    throw new ApiError("INVALID_SIGNATURE", "signature must be a 65-byte or 64-byte (EIP-2098) low-s hex string");
  }
}

function _usdcDomainView(d) {
  return d ? { name: d.name, version: d.version, chainId: d.chainId, verifyingContract: d.verifyingContract } : null;
}

async function getConfig() {
  const g = config.gasless;
  const limits = { minAmount: g.minAmount.toString(), maxAmount: g.maxAmount.toString(), minValiditySeconds: g.minValiditySeconds };
  const out = {
    enabled: g.enabled,
    deposit: { enabled: g.deposit },
    burn: { enabled: g.burn },
    withdraw: { enabled: g.withdraw, fee: "0", dailyLimit: g.withdrawDailyLimit },
    // 使用者簽署的型別（USDC 的 EIP-3009）。to 固定為 Router；nonce 由 Router 依條件重算，不是隨機數
    authorization: { primaryType: "ReceiveWithAuthorization", types: gasless.RECEIVE_TYPES },
    maxPendingPerAccount: g.maxPendingPerAccount,
  };
  if (g.deposit) {
    const t = gasless.target(KIND.DEPOSIT);
    out.deposit = {
      enabled: true,
      chainId: t.chainId,
      router: ethers.getAddress(t.router),
      usdc: ethers.getAddress(t.usdc),
      vault: ethers.getAddress(config.chain.contracts.vault),
      minFee: g.depositMinFee.toString(),
      ...limits,
      usdcDomain: _usdcDomainView(await gasless.getUsdcDomain(KIND.DEPOSIT)),
      // 手續費的收款人：必須簽進 nonce。抄走交易搶先送出的人拿不到手續費
      feeRecipient: gasless.relayerAddress(KIND.DEPOSIT),
      relayer: gasless.relayerAddress(KIND.DEPOSIT),
      // nonce = keccak256(abi.encode(tag, chainId, router, beneficiary, fee, feeRecipient, salt))
      nonce: {
        tag: ethers.id("x402.DepositRouter.depositWithAuthorization"),
        fields: ["tag", "chainId", "router", "beneficiary", "fee", "feeRecipient", "salt"],
        types: ["bytes32", "uint256", "address", "address", "uint256", "address", "bytes32"],
      },
    };
  }
  // 代送燒毀：每條有 SourceRouter 的來源鏈一筆（規格 v3 §12.10）。burn 是 deprecated 的舊欄位（= burns[0]）
  out.burns = [];
  for (const src of g.burn ? gasless.burnSources() : []) {
    const ref = { kind: KIND.BURN, chainId: src.chainId };
    const t = gasless.target(ref);
    const x = config.crosschain;
    const st = gasless.burnRouterState(src.chainId);
    out.burns.push({
      enabled: true,
      chainId: t.chainId,
      available: st.status === "ok",
      status: st.status,
      reason: st.status === "ok" ? null : st.reason,
      router: ethers.getAddress(t.router),
      usdc: ethers.getAddress(t.usdc),
      destinationChainId: config.chain.chainId,
      destinationDomain: x.localDomain,
      solver: ethers.getAddress(x.solver),
      minFee: g.burnMinFee.toString(),
      ...limits,
      finality: { fast: x.fastFinalityThreshold, standard: x.standardFinalityThreshold },
      usdcDomain: _usdcDomainView(st.status === "ok" ? await gasless.getUsdcDomain(ref) : null),
      feeRecipient: gasless.relayerAddress(ref),
      relayer: gasless.relayerAddress(ref),
      // nonce = keccak256(abi.encode(tag, chainId, router, beneficiary, fee, feeRecipient, maxFee, minFinalityThreshold, salt))
      nonce: {
        tag: ethers.id("x402.SourceRouter.burnWithAuthorization"),
        fields: ["tag", "chainId", "router", "beneficiary", "fee", "feeRecipient", "maxFee", "minFinalityThreshold", "salt"],
        types: ["bytes32", "uint256", "address", "address", "uint256", "address", "uint256", "uint32", "bytes32"],
      },
    });
  }
  if (out.burns.length > 0) out.burn = out.burns[0];
  return out;
}

// ── 查詢 ────────────────────────────────────

async function _serializeMany(prisma, rows) {
  const depositTxs = rows.filter((r) => r.kind === KIND.DEPOSIT && r.txHash).map((r) => r.txHash);
  const burnTxs = rows.filter((r) => r.kind === KIND.BURN && r.txHash).map((r) => r.txHash);
  const withdrawalIds = rows.filter((r) => r.withdrawalId).map((r) => r.withdrawalId);
  const [applied, crossDeposits, withdrawals] = await Promise.all([
    depositTxs.length
      ? prisma.onChainTransaction.findMany({
          where: { chainId: config.chain.chainId, type: "DEPOSIT", status: "SUCCESS", txHash: { in: depositTxs } },
          select: { txHash: true, userAddress: true },
        })
      : [],
    burnTxs.length ? prisma.crossChainDeposit.findMany({ where: { sourceTxHash: { in: burnTxs } }, select: { id: true, sourceTxHash: true, sourceChainId: true } }) : [],
    withdrawalIds.length ? prisma.withdrawal.findMany({ where: { id: { in: withdrawalIds } }, select: { id: true, status: true, txHash: true } }) : [],
  ]);
  const appliedSet = new Set(applied.map((t) => `${t.txHash.toLowerCase()}:${t.userAddress}`));
  // 以（來源鏈, 交易雜湊）對應：代送燒毀的 chainId 就是來源鏈
  const crossByTx = new Map(crossDeposits.map((d) => [`${d.sourceChainId}:${d.sourceTxHash}`, d.id]));
  const withdrawalById = new Map(withdrawals.map((w) => [w.id, w]));

  return rows.map((r) => {
    const out = {
      id: r.id,
      kind: r.kind,
      // QUEUED｜SENT｜CONFIRMED｜FAILED｜EXPIRED｜CANCELLED。CONFIRMED 是「交易已在鏈上生效（1 個確認）」，不是「帳本已更新」
      status: r.status,
      // 已達 finality 並再次核對收據。之前仍可能因重組而退回 QUEUED 重送；用戶端不需要也不應該因此重新簽名
      finalized: r.finalized,
      chainId: r.chainId,
      account: r.account,
      beneficiary: r.beneficiary,
      amount: r.amount.toString(),
      fee: r.fee.toString(),
      netAmount: (r.amount - r.fee).toString(),
      authNonce: r.authNonce,
      validBefore: Number(r.validBefore),
      txHash: r.txHash,
      blockNumber: r.blockNumber === null ? null : Number(r.blockNumber),
      relayer: r.relayer,
      external: r.external, // 鏈上生效的交易不是本服務送出的（任何人都能以同一份簽名送出）
      attempts: r.attempts,
      lastError: r.lastError,
      createdAt: _unix(r.createdAt),
      sentAt: _unix(r.sentAt),
      confirmedAt: _unix(r.confirmedAt),
    };
    if (r.kind === KIND.DEPOSIT) {
      out.credit = {
        onChain: r.status === "CONFIRMED",
        // Gateway 帳本已反映（Indexer 依 finality 套用 Vault 的 Deposit 事件）；為 true 後才能用這筆餘額簽發憑證
        ledgerApplied: !!r.txHash && appliedSet.has(`${r.txHash}:${r.beneficiary}`),
      };
    } else if (r.kind === KIND.BURN) {
      out.burn = {
        maxFee: r.params.maxFee,
        minFinalityThreshold: r.params.minFinalityThreshold,
        hookSalt: gasless.hookSaltOf(r.account, r.params.salt),
        // 燒毀確認後由來源鏈監看建立的跨鏈入金；進度見 GET /crosschain/deposits/{id}
        crossChainDepositId: r.txHash ? crossByTx.get(`${r.chainId}:${r.txHash}`) || null : null,
      };
    } else if (r.kind === KIND.EXACT) {
      // x402 exact（D23）：款項從付款人直接轉給 payTo（beneficiary），不經過 Vault，與帳本無關
      out.exact = { payTo: r.beneficiary };
    } else if (gasless.isMandateKind(r.kind)) {
      // 支出委託的登記／撤銷代送：沒有資金效果（amount 只是資料表必填的佔位值 1，fee 恆為 0）；mandateHash 在 authNonce
      out.relayId = r.id;
      out.error = r.lastError;
      out.mandate = { mandateHash: r.authNonce, owner: r.account };
    } else {
      const w = withdrawalById.get(r.withdrawalId);
      out.withdrawal = { id: r.withdrawalId, status: w ? w.status : null, txHash: w ? w.txHash : null };
    }
    return out;
  });
}

async function getRequest(id) {
  if (!UUID_RE.test(String(id))) throw new ApiError("BAD_REQUEST");
  const prisma = getPrisma();
  const row = await prisma.relayRequest.findUnique({ where: { id } });
  if (!row) throw new ApiError("RELAY_NOT_FOUND");
  return (await _serializeMany(prisma, [row]))[0];
}

async function listRequests(address, { skip, take }) {
  const prisma = getPrisma();
  const where = { OR: [{ account: address }, { beneficiary: address }] };
  const [rows, total] = await Promise.all([
    prisma.relayRequest.findMany({ where, orderBy: { createdAt: "desc" }, skip, take }),
    prisma.relayRequest.count({ where }),
  ]);
  return { data: await _serializeMany(prisma, rows), total };
}

// ── 受理：入金與跨鏈燒毀 ────────────────────

/**
 * 代送燒毀的來源鏈（規格 v3 §12.10）：sourceChainId（chainId 為舊的同義欄位）。只有一條有 SourceRouter 的來源鏈時可省略。
 * @returns {{kind:string, chainId:number}}
 */
function _burnRef(b) {
  const has = (v) => v !== undefined && v !== null && v !== "";
  if (has(b.sourceChainId) && has(b.chainId) && Number(b.sourceChainId) !== Number(b.chainId)) {
    throw new ApiError("BAD_REQUEST", "sourceChainId and chainId must be the same chain when both are given");
  }
  const given = has(b.sourceChainId) ? b.sourceChainId : b.chainId;
  const list = gasless.burnSources();
  if (!has(given)) {
    if (list.length === 1) return { kind: KIND.BURN, chainId: list[0].chainId };
    throw new ApiError("SOURCE_CHAIN_REQUIRED", undefined, { sourceChainIds: list.map((s) => s.chainId) });
  }
  const id = /^[0-9]{1,15}$/.test(String(given)) ? Number(given) : NaN;
  if (!gasless.burnSource(id)) {
    // 已設定的來源鏈但沒有 SourceRouter：該鏈不提供代送燒毀
    if (Number.isFinite(id) && config.crosschain.sources.some((s) => s.chainId === id)) {
      throw new ApiError("FEATURE_DISABLED", "Gasless burns are not available on this source chain (no SourceRouter)");
    }
    throw new ApiError("UNKNOWN_SOURCE_CHAIN", undefined, { sourceChainIds: list.map((s) => s.chainId) });
  }
  return { kind: KIND.BURN, chainId: id };
}

async function _submitTransfer(kind, body, requestId) {
  if (!gasless.enabled(kind)) throw new ApiError("FEATURE_DISABLED", `Gasless ${kind.toLowerCase()} is not enabled on this deployment`);
  const g = config.gasless;
  const b = body || {};
  // 入金在目標鏈；燒毀在請求指定的來源鏈
  const ref = kind === KIND.BURN ? _burnRef(b) : kind;
  const t = gasless.target(ref);

  const from = _addr(b.from, "from");
  const beneficiary = b.beneficiary === undefined || b.beneficiary === null ? from : _addr(b.beneficiary, "beneficiary");
  const amount = _uint(b.amount, "amount");
  const fee = _uint(b.fee, "fee");
  const validAfter = _uint(b.validAfter, "validAfter", { optional: true });
  const validBefore = _uint(b.validBefore, "validBefore");
  if (validAfter >= MAX_TIME || validBefore >= MAX_TIME) throw new ApiError("BAD_REQUEST", "validAfter/validBefore out of range");
  // 手續費的收款人固定為本服務的代送者：它是簽名的一部分（綁在 nonce 裡），別人抄走交易也拿不到手續費
  const feeRecipient = gasless.relayerAddress(ref);
  if (!feeRecipient) throw new ApiError("FEATURE_DISABLED", "No relayer is configured on this deployment");
  if (b.feeRecipient !== undefined && b.feeRecipient !== null && (typeof b.feeRecipient !== "string" || !ethers.isAddress(b.feeRecipient) || ethers.getAddress(b.feeRecipient) !== feeRecipient)) {
    throw new ApiError("BAD_REQUEST", "feeRecipient must be this gateway's relayer address (see GET /gasless/config)", { feeRecipient });
  }
  if (typeof b.salt !== "string" || !BYTES32_RE.test(b.salt)) throw new ApiError("BAD_REQUEST", "salt must be a 32-byte hex string");
  const salt = b.salt.toLowerCase();
  const signature = _signature(b.signature);
  if (kind !== KIND.BURN && chainIdMismatch(b.chainId, t.chainId)) throw new ApiError("UNSUPPORTED_CHAIN");
  if (kind === KIND.BURN && !(await gasless.ensureBurnRouter(t.chainId))) {
    const st = gasless.burnRouterState(t.chainId);
    throw new ApiError("SOURCE_CHAIN_UNAVAILABLE", undefined, { sourceChainId: t.chainId, status: st.status, reason: st.reason });
  }

  const minFee = kind === KIND.BURN ? g.burnMinFee : g.depositMinFee;
  if (fee < minFee) throw new ApiError("FEE_TOO_LOW", undefined, { minFee: minFee.toString() });
  if (amount > g.maxAmount || amount <= fee) throw new ApiError("INVALID_AMOUNT");
  const net = amount - fee;
  if (net < g.minAmount) throw new ApiError("INVALID_AMOUNT", "Amount after the relay fee is below the minimum", { minAmount: g.minAmount.toString() });

  const params = { salt, feeRecipient };
  let nonce;
  if (kind === KIND.BURN) {
    const x = config.crosschain;
    const maxFee = _uint(b.maxFee, "maxFee", { optional: true });
    const threshold = Number(_uint(b.minFinalityThreshold, "minFinalityThreshold", { optional: true, fallback: BigInt(x.standardFinalityThreshold) }));
    if (threshold !== x.fastFinalityThreshold && threshold !== x.standardFinalityThreshold) {
      throw new ApiError("BAD_REQUEST", `minFinalityThreshold must be ${x.fastFinalityThreshold} or ${x.standardFinalityThreshold}`);
    }
    // 與 SourceRouter 相同的條件：Circle 的費用上限必須小於實際燒毀的金額
    if (maxFee >= net) throw new ApiError("INVALID_AMOUNT", "maxFee must be lower than the amount after the relay fee");
    params.maxFee = maxFee.toString();
    params.minFinalityThreshold = threshold;
    nonce = gasless.burnNonce({ beneficiary, fee, feeRecipient, maxFee, minFinalityThreshold: threshold, salt }, t.chainId);
  } else {
    nonce = gasless.depositNonce({ beneficiary, fee, feeRecipient, salt });
  }

  // 簽名必須出自 from（EOA；D12）。簽名涵蓋 Router 位址、金額、期限與上面算出的 nonce
  let sig;
  let recovered;
  try {
    sig = ethers.Signature.from(signature);
    recovered = await gasless.recoverAuthorizer(ref, { from, amount, validAfter, validBefore, nonce }, sig);
  } catch {
    throw new ApiError("INVALID_SIGNATURE");
  }
  if (recovered === null) throw new ApiError("CHAIN_UNAVAILABLE");
  if (recovered !== from) throw new ApiError("INVALID_SIGNATURE");
  await rateLimiter.assertVerified("gasless_submit", recovered); // 以簽名者本人限流（BP-5）
  Object.assign(params, { v: sig.v, r: sig.r, s: sig.s });

  const prisma = getPrisma();
  const key = { chainId_kind_account_authNonce: { chainId: t.chainId, kind, account: from, authNonce: nonce } };

  // 同一份簽名重送：回傳同一列。先前被鏈拒絕（FAILED）而授權仍未使用時，重新排入。
  const existing = await prisma.relayRequest.findUnique({ where: key });
  if (existing && existing.status !== "FAILED") return { ...(await _serializeMany(prisma, [existing]))[0], replay: true };

  // 時間以該鏈最新區塊為準（合約以 block.timestamp 判斷）
  const head = await gasless.latestBlock(ref);
  if (!head) throw new ApiError("CHAIN_UNAVAILABLE");
  if (validAfter >= BigInt(head.timestamp) || validBefore <= BigInt(head.timestamp + g.minValiditySeconds)) {
    throw new ApiError("AUTHORIZATION_WINDOW", undefined, { chainTime: head.timestamp, minValiditySeconds: g.minValiditySeconds });
  }

  const used = await gasless.authorizationState(ref, from, nonce);
  if (used === null) throw new ApiError("CHAIN_UNAVAILABLE");
  if (used) throw new ApiError("REPLAYED_REQUEST", "This authorization has already been used or cancelled");
  const balance = await gasless.walletBalance(ref, from);
  if (balance === null) throw new ApiError("CHAIN_UNAVAILABLE");
  if (balance < amount) throw new ApiError("INSUFFICIENT_WALLET_BALANCE", undefined, { balance: balance.toString() });

  if (existing) {
    // 重新排入與新的請求走同一條檢查（FIX_PLAN B-10）：同一帳戶串行化，且不得超過排隊上限
    const count = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `relay:${from}`);
      const pending = await tx.relayRequest.count({ where: { account: from, kind: { notIn: [KIND.EXACT, ...gasless.MANDATE_KINDS] }, status: { in: PENDING } } }); // x402 exact（src/x402/exact.js）與委託代送（src/api/services/mandateService.js）另計
      if (pending >= g.maxPendingPerAccount) throw new ApiError("RELAY_LIMIT_REACHED", "Too many relay requests are still pending for this account");
      const r = await tx.relayRequest.updateMany({
        where: { id: existing.id, status: "FAILED" },
        data: { status: "QUEUED", attempts: 0, lastError: null, txHash: null, sentAt: null, lastCheckedAt: null, fromBlock: BigInt(head.number) },
      });
      return r.count;
    });
    const row = await prisma.relayRequest.findUnique({ where: { id: existing.id } });
    return { ...(await _serializeMany(prisma, [row]))[0], replay: true, requeued: count > 0 };
  }

  let row;
  try {
    row = await prisma.$transaction(async (tx) => {
      // 同一帳戶的受理串行化：並行送出多份不同的請求也不能超過排隊上限
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `relay:${from}`);
      const pending = await tx.relayRequest.count({ where: { account: from, kind: { notIn: [KIND.EXACT, ...gasless.MANDATE_KINDS] }, status: { in: PENDING } } }); // x402 exact（src/x402/exact.js）與委託代送（src/api/services/mandateService.js）另計
      if (pending >= g.maxPendingPerAccount) throw new ApiError("RELAY_LIMIT_REACHED", "Too many relay requests are still pending for this account");
      const created = await tx.relayRequest.create({
        data: {
          kind,
          chainId: t.chainId,
          account: from,
          beneficiary,
          amount,
          fee,
          authNonce: nonce,
          validAfter,
          validBefore,
          params,
          fromBlock: BigInt(head.number),
        },
      });
      await audit(tx, {
        action: "RELAY_REQUEST_ACCEPTED",
        actorAddress: from,
        actorRole: "user",
        targetId: created.id,
        targetType: "RelayRequest",
        details: { kind, chainId: t.chainId, beneficiary, amount, fee, authNonce: nonce },
        requestId,
      });
      return created;
    });
  } catch (e) {
    if (e.code !== "P2002") throw e; // 並行的同一份請求：另一個已建立
    row = await prisma.relayRequest.findUnique({ where: key });
    return { ...(await _serializeMany(prisma, [row]))[0], replay: true };
  }
  return { ...(await _serializeMany(prisma, [row]))[0], replay: false };
}

function chainIdMismatch(given, expected) {
  return given !== undefined && given !== null && Number(given) !== expected;
}

const submitDeposit = (body, requestId) => _submitTransfer(KIND.DEPOSIT, body, requestId);
const submitBurn = (body, requestId) => _submitTransfer(KIND.BURN, body, requestId);

// ── 出金代送（由 withdrawService 在簽出 proof 的同一個 PG 交易內呼叫）──

/**
 * 為一張剛簽出（或仍有效）的 WithdrawProof 建立代送請求。超過每日免費次數時拋錯，連同 proof 的簽發一起回滾。
 * 呼叫端必須已鎖定該帳戶列（次數檢查因此不會被並行請求繞過）。
 */
async function enqueueWithdraw(tx, w, consent, requestId) {
  if (!config.gasless.withdraw) throw new ApiError("FEATURE_DISABLED", "Relayed withdrawals are not enabled on this deployment");
  const existing = await tx.relayRequest.findUnique({ where: { withdrawalId: w.id } });
  if (existing) return existing;
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const recent = await tx.relayRequest.count({ where: { kind: KIND.WITHDRAW, account: w.account, createdAt: { gt: since } } });
  if (recent >= config.gasless.withdrawDailyLimit) {
    throw new ApiError("RELAY_LIMIT_REACHED", "Free relayed withdrawals for this account are used up for today; request the proof without relay and send it yourself");
  }
  // 全部帳戶合計的上限：免費代送花的是 Gateway 的 gas，帳戶可以無限建立。
  // 以每日一列的計數原子遞增（FIX_PLAN B-9）：呼叫端只鎖了這個帳戶的列，不同帳戶並行時「先數再建」會一起通過
  const day = utcDay(new Date());
  if (!(await takeBudget(tx, w.chainId, KIND.WITHDRAW, day, config.gasless.withdrawGlobalDailyLimit))) {
    throw new ApiError("RELAY_LIMIT_REACHED", "The free relay budget of this gateway is used up for today; request the proof without relay and send it yourself");
  }
  const row = await tx.relayRequest.create({
    data: {
      kind: KIND.WITHDRAW,
      chainId: w.chainId,
      account: w.account,
      amount: w.amount,
      fee: 0n,
      authNonce: String(w.nonce),
      validBefore: BigInt(Math.floor(w.deadline.getTime() / 1000)),
      // 帳戶對 WithdrawRequest 的簽名：Vault 以它作為「帳戶同意這筆代送出金」的依據
      params: { role: w.role, requestTimestamp: String(consent.timestamp), requestSignature: consent.signature },
      withdrawalId: w.id,
      fromBlock: 0n,
      budgetDay: new Date(`${day}T00:00:00Z`),
    },
  });
  await audit(tx, {
    action: "RELAY_REQUEST_ACCEPTED",
    actorAddress: w.account,
    actorRole: w.role,
    targetId: row.id,
    targetType: "RelayRequest",
    details: { kind: KIND.WITHDRAW, withdrawalId: w.id, amount: w.amount, nonce: w.nonce },
    requestId,
  });
  return row;
}

/** UTC 日期（YYYY-MM-DD）：全體免費名額以 UTC 日計 */
function utcDay(d) {
  return d.toISOString().slice(0, 10);
}

/**
 * 原子地佔用一個名額：當天的列不存在時建立（used = 1），存在且未達上限時加一；已達上限時沒有回傳列。
 * @returns {Promise<boolean>}
 */
async function takeBudget(tx, chainId, kind, day, limit) {
  if (!(limit > 0)) return false;
  const rows = await tx.$queryRawUnsafe(
    `INSERT INTO "RelayBudget" ("chainId", "kind", "day", "used", "updatedAt") VALUES ($1, $2, $3::date, 1, now())
     ON CONFLICT ("chainId", "kind", "day") DO UPDATE SET "used" = "RelayBudget"."used" + 1, "updatedAt" = now()
     WHERE "RelayBudget"."used" < $4
     RETURNING "used"`,
    chainId,
    kind,
    day,
    limit
  );
  return rows.length === 1;
}

/**
 * 請求最後沒有上鏈（FAILED、EXPIRED、CANCELLED）時退回名額；以 budgetRefunded 保證只退一次。
 * 必須與把請求改成終態的更新在同一個 PG 交易內呼叫。是否「沒有上鏈」由呼叫端判斷（gaslessRelayer.finish：
 * 有交易被打包或結果未判明時不呼叫；審查 R-4）；這裡另外拒絕已標記 gasSpent 的請求，作為第二道保護。
 */
async function refundBudget(tx, r) {
  // 有每日名額的種類：免費代送出金、x402 exact（D23；Gateway 付 gas）、委託的登記與撤銷代送
  if (r.kind !== KIND.WITHDRAW && r.kind !== KIND.EXACT && !gasless.isMandateKind(r.kind)) return false;
  const flagged = await tx.relayRequest.updateMany({ where: { id: r.id, budgetRefunded: false, gasSpent: false, budgetDay: { not: null } }, data: { budgetRefunded: true } });
  if (flagged.count !== 1) return false;
  const row = await tx.relayRequest.findUnique({ where: { id: r.id }, select: { chainId: true, budgetDay: true } });
  await tx.$executeRawUnsafe(
    `UPDATE "RelayBudget" SET "used" = "used" - 1, "updatedAt" = now() WHERE "chainId" = $1 AND "kind" = $2 AND "day" = $3::date AND "used" > 0`,
    row.chainId,
    r.kind,
    utcDay(row.budgetDay)
  );
  return true;
}

function relayView(row) {
  return row ? { requestId: row.id, status: row.status, txHash: row.txHash } : null;
}

/** /meta 的精簡區塊 */
function metaSection() {
  const g = config.gasless;
  return { enabled: g.enabled, deposit: g.deposit, burn: g.burn, withdraw: g.withdraw, burnSourceChainIds: g.burn ? gasless.burnSources().map((s) => s.chainId) : [] };
}

module.exports = { getConfig, submitDeposit, submitBurn, getRequest, listRequests, enqueueWithdraw, relayView, metaSection, refundBudget, takeBudget, _test: { signature: _signature } };
