// src/x402/exact.js
// x402 標準 `exact` scheme 的 facilitator（D23；對照 coinbase/x402 specs/schemes/exact/scheme_exact_evm.md，
// assetTransferMethod = eip3009，2026-11-19 查閱）。
//
// 流程：資源伺服器把客戶端的 PaymentPayload 與自己的 PaymentRequirements 交給 /x402/verify、/x402/settle。
//   verify  只讀：簽名、收款方、金額、時間窗、授權是否已使用（鏈上，以及本服務是否已受理）、餘額、
//           付款人的排隊上限與每日預算，最後模擬 transferWithAuthorization。
//   settle  通過 verify 後寫入一列 RelayRequest（kind = EXACT），由 gaslessRelayer 以代送者金鑰送出
//           USDC.transferWithAuthorization 並付 gas；這裡等待結果到 X402_EXACT_SETTLE_WAIT_MS。
//
// 安全性：
//   - 款項由 USDC 合約依付款人的簽名直接轉給 `to`（= payTo）。代送者不能改金額或收款方，也沒有任何 Vault 角色
//     （不使用 PaymentGateway，ROLE_PAYMENT_GATEWAY 仍不授予；D10）。
//   - 一份授權只換一次交付（x402 的語意）：同一份授權在鏈上只能使用一次（EIP-3009 nonce），本服務也只讓
//     「建立那一列」的那次 settle 回報結果（唯一鍵 (chainId, kind, account, authNonce)）；之後以同一份授權
//     呼叫 settle 一律回 duplicate_settlement，verify 也回 authorization_used。並行送出同一份授權的多個請求，
//     最多只有一個能拿到 success。結算逾時（settlement_pending／settlement_queued）時客戶端拿不到內容，
//     要取得內容必須簽一份新的授權（與官方 x402 相同；交易稍後確認時這筆款項已付出，這是 authorization flow 的取捨）。
//   - Gateway 不收手續費，所以以單筆金額上下限、付款人與 IP 的限流、每日筆數預算與 gas 價格上限限制濫用。
//   - 只支援 EOA 簽名（D12）；只收部署鏈的 USDC（D9）。
//   - 鏈上讀取失敗一律回「無法驗證」，不當成通過（fail-closed）。
//
// 帳本原則不變：exact 的款項不經過 Vault，本模組不寫 Account／LedgerOp。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { ApiError } = require("../core/errors");
const eip712 = require("../core/eip712");
const { getPrisma, audit } = require("../core/db");
const gasless = require("../gasless");
const service = require("../gasless/service");
const { rateLimiter } = require("../redis");

const SCHEME = "exact";
const { KIND } = gasless;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT_RE = /^[0-9]{1,78}$/;
const MAX_TIME = 2n ** 62n; // 期限欄位在資料庫是 BIGINT
const PENDING = ["QUEUED", "SENT"];
const POLL_MS = 500;

function enabled() {
  return config.x402.exact.enabled;
}

/** /x402/supported 的 kinds 項目 */
function supportedKind() {
  return { x402Version: 2, scheme: SCHEME, network: config.chain.caip2 };
}

function _uint(v) {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v !== "string" || !UINT_RE.test(v)) return null;
  return BigInt(v);
}

/**
 * 驗證（只讀，不改任何狀態）。回傳 x402 v2 的 VerifyResponse，另附 _auth（通過時，供 settle 使用）。
 * invalidReason 用 snake_case；鏈上讀取失敗時為 chain_unavailable（呼叫端可稍後重試）。
 */
async function verify(paymentPayload, requirements) {
  const invalid = (invalidReason, payer) => ({ isValid: false, invalidReason, ...(payer ? { payer } : {}) });
  const x = config.x402.exact;
  if (!enabled()) return invalid("unsupported_scheme");
  if (!paymentPayload || paymentPayload.x402Version !== 2) return invalid("unsupported_version");
  if (!requirements || typeof requirements !== "object") return invalid("missing_payment_requirements");
  if (requirements.scheme !== SCHEME) return invalid("unsupported_scheme");
  if (requirements.network !== config.chain.caip2) return invalid("unsupported_network");
  if (!requirements.asset || !ethers.isAddress(requirements.asset) || !eip712.addressEquals(requirements.asset, config.chain.contracts.usdc)) return invalid("unsupported_asset");
  if (!requirements.payTo || !ethers.isAddress(requirements.payTo)) return invalid("invalid_payment_requirements");
  const required = _uint(requirements.amount);
  if (required === null || required <= 0n) return invalid("invalid_payment_requirements");
  // 只支援 eip3009（官方 exact EVM 的預設方法）；permit2、erc7710 不支援
  const method = requirements.extra?.assetTransferMethod;
  if (method !== undefined && method !== "eip3009") return invalid("unsupported_asset_transfer_method");

  // 客戶端選中的條件（accepted）不得與資源伺服器的條件矛盾
  const accepted = paymentPayload.accepted;
  if (accepted && (accepted.scheme !== SCHEME || accepted.network !== requirements.network)) return invalid("accepted_mismatch");

  const p = paymentPayload.payload;
  const a = p && p.authorization;
  if (!a || typeof p.signature !== "string") return invalid("malformed_payload");
  if (!ethers.isAddress(a.from) || !ethers.isAddress(a.to) || typeof a.nonce !== "string" || !BYTES32_RE.test(a.nonce)) return invalid("malformed_payload");
  const value = _uint(a.value);
  const validAfter = _uint(a.validAfter);
  const validBefore = _uint(a.validBefore);
  if (value === null || validAfter === null || validBefore === null || validAfter >= MAX_TIME || validBefore >= MAX_TIME) return invalid("malformed_payload");
  const from = ethers.getAddress(a.from);
  const to = ethers.getAddress(a.to);
  const nonce = a.nonce.toLowerCase();

  let signature;
  let payer;
  try {
    signature = eip712.normalizeSignature(p.signature);
    payer = await gasless.recoverTransferAuthorizer({ from, to, value, validAfter, validBefore, nonce }, signature);
  } catch {
    return invalid("invalid_signature");
  }
  if (payer === null) return invalid("chain_unavailable");
  if (payer !== from) return invalid("invalid_signature");

  // 簽名中的 domain 必須是這個 USDC（requirements.extra 的 name／version 是給客戶端簽名用的；若有提供就核對）
  const domain = await gasless.getUsdcDomain(KIND.EXACT);
  if (requirements.extra?.name !== undefined && requirements.extra.name !== domain.name) return invalid("asset_domain_mismatch", from);
  if (requirements.extra?.version !== undefined && requirements.extra.version !== domain.version) return invalid("asset_domain_mismatch", from);

  if (to !== ethers.getAddress(requirements.payTo)) return invalid("recipient_mismatch", from);
  if (value < required) return invalid("insufficient_amount", from);
  if (value < x.minAmount || value > x.maxAmount) return invalid("amount_out_of_range", from);

  // 時間以鏈上最新區塊為準（合約以 block.timestamp 判斷）；validBefore 要留給代送者送出的時間
  const head = await gasless.latestBlock(KIND.EXACT);
  if (!head) return invalid("chain_unavailable", from);
  if (validAfter > BigInt(head.timestamp)) return invalid("authorization_not_yet_valid", from);
  if (validBefore <= BigInt(head.timestamp + x.minValiditySeconds)) return invalid("authorization_expired", from);

  const used = await gasless.authorizationState(KIND.EXACT, from, nonce, head.number);
  if (used === null) return invalid("chain_unavailable", from);
  if (used) return invalid("authorization_used", from);
  const balance = await gasless.walletBalance(KIND.EXACT, from);
  if (balance === null) return invalid("chain_unavailable", from);
  if (balance < value) return invalid("insufficient_funds", from);

  // 模擬：以代送者的身分 eth_call，確認這筆授權此刻可以執行
  const sig = ethers.Signature.from(signature);
  const relayer = gasless.relayerAddress(KIND.EXACT);
  if (!relayer) return invalid("facilitator_unavailable", from);
  try {
    await gasless.getUsdc(KIND.EXACT).transferWithAuthorization.staticCall(from, to, value, validAfter, validBefore, nonce, sig.v, sig.r, sig.s, { from: relayer });
  } catch (e) {
    if (e && e.code === "CALL_EXCEPTION") return invalid("simulation_failed", from);
    return invalid("chain_unavailable", from);
  }

  return {
    isValid: true,
    payer: from,
    _auth: { from, to, value, validAfter, validBefore, nonce, v: sig.v, r: sig.r, s: sig.s, headNumber: head.number },
  };
}

/**
 * 本服務的狀態（只讀）：這份授權是否已受理過、付款人排隊中的 exact 請求是否已達上限、今天的預算是否用完。
 * 在 verify 就擋下，資源伺服器才不會為一筆之後 settle 必定失敗的付款先執行服務。
 * settle 仍在同一個 PG 交易內原子地重新檢查（這裡只是預檢）。
 */
async function _stateCheck(auth) {
  const prisma = getPrisma();
  const chainId = config.chain.chainId;
  const prior = await prisma.relayRequest.findUnique({
    where: { chainId_kind_account_authNonce: { chainId, kind: KIND.EXACT, account: auth.from, authNonce: auth.nonce } },
    select: { id: true },
  });
  if (prior) return "authorization_used";
  const pending = await prisma.relayRequest.count({ where: { kind: KIND.EXACT, account: auth.from, status: { in: PENDING } } });
  if (pending >= config.gasless.maxPendingPerAccount) return "payer_pending_limit";
  const budget = await prisma.relayBudget.findUnique({
    where: { chainId_kind_day: { chainId, kind: KIND.EXACT, day: new Date(`${utcDay(new Date())}T00:00:00Z`) } },
    select: { used: true },
  });
  if (budget && budget.used >= config.x402.exact.dailyTxBudget) return "facilitator_budget_exhausted";
  return null;
}

/** verify 加上本服務狀態的預檢（POST /x402/verify 與 settle 都用這個） */
async function verifyWithState(paymentPayload, requirements) {
  const v = await verify(paymentPayload, requirements);
  if (!v.isValid) return v;
  const reason = await _stateCheck(v._auth);
  return reason ? { isValid: false, invalidReason: reason, payer: v.payer } : v;
}

/** UTC 日期（YYYY-MM-DD）：每日預算以 UTC 日計 */
const utcDay = (d) => d.toISOString().slice(0, 10);

/**
 * 受理：同一份授權（付款人 + EIP-3009 nonce）只會有一列。回傳 { row, created }；created 為 false 表示
 * 這份授權已由別的 settle 受理（含並行的同一份授權），呼叫端不得回報成功。
 * 新的一列會佔用一個每日預算名額（交易最後沒有上鏈時由 gaslessRelayer.finish 退回）。
 */
async function _enqueue(auth, requirements, requestId) {
  const prisma = getPrisma();
  const chainId = config.chain.chainId;
  const key = { chainId_kind_account_authNonce: { chainId, kind: KIND.EXACT, account: auth.from, authNonce: auth.nonce } };
  const existing = await prisma.relayRequest.findUnique({ where: key });
  if (existing) return { row: existing, created: false };
  const day = utcDay(new Date());
  try {
    return await prisma.$transaction(async (tx) => {
      // 同一付款人的受理串行化：並行送出多份不同的授權也不能超過排隊上限。
      // 上限只算 exact 自己的請求（Gasless 的入金、燒毀、出金另計；兩者互不阻擋）
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `relay:${auth.from}`);
      const pending = await tx.relayRequest.count({ where: { kind: KIND.EXACT, account: auth.from, status: { in: PENDING } } });
      if (pending >= config.gasless.maxPendingPerAccount) throw new ApiError("RELAY_LIMIT_REACHED", "Too many relay requests are still pending for this payer");
      if (!(await service.takeBudget(tx, chainId, KIND.EXACT, day, config.x402.exact.dailyTxBudget))) {
        throw new ApiError("RELAY_LIMIT_REACHED", "The x402 exact settlement budget of this facilitator is used up for today");
      }
      const row = await tx.relayRequest.create({
        data: {
          kind: KIND.EXACT,
          chainId,
          account: auth.from,
          beneficiary: auth.to,
          amount: auth.value,
          fee: 0n,
          authNonce: auth.nonce,
          validAfter: auth.validAfter,
          validBefore: auth.validBefore,
          params: { v: auth.v, r: auth.r, s: auth.s, requiredAmount: String(requirements.amount) },
          fromBlock: BigInt(auth.headNumber),
          budgetDay: new Date(`${day}T00:00:00Z`),
        },
      });
      await audit(tx, {
        action: "RELAY_REQUEST_ACCEPTED",
        actorAddress: auth.from,
        actorRole: "user",
        targetId: row.id,
        targetType: "RelayRequest",
        details: { kind: KIND.EXACT, chainId, payTo: auth.to, amount: auth.value, authNonce: auth.nonce },
        requestId,
      });
      return { row, created: true };
    });
  } catch (e) {
    if (e.code !== "P2002") throw e; // 並行的同一份授權：另一個請求已建立
    return { row: await prisma.relayRequest.findUnique({ where: key }), created: false };
  }
}

/** 一列 RelayRequest → x402 v2 SettleResponse */
function _settleView(row) {
  const base = { network: config.chain.caip2, payer: row.account };
  if (row.status === "CONFIRMED") return { success: true, transaction: row.txHash || "", amount: row.amount.toString(), ...base };
  if (row.status === "SENT" && row.txHash) return { success: false, errorReason: "settlement_pending", transaction: row.txHash, ...base };
  if (row.status === "QUEUED") {
    // 尚未廣播（或上一筆被取代、正在重送）：沒有可回報的交易雜湊
    return { success: false, errorReason: "settlement_queued", transaction: row.txHash || "", ...base };
  }
  const reason = { FAILED: "settlement_failed", EXPIRED: "authorization_expired", CANCELLED: "authorization_cancelled" }[row.status] || "settlement_failed";
  return { success: false, errorReason: reason, transaction: "", ...base };
}

/** 這份授權已由別的 settle 受理：不回報成功（一份授權只換一次交付），附上該筆的交易雜湊供查證 */
function _duplicate(row) {
  return { success: false, errorReason: "duplicate_settlement", transaction: row.txHash || "", network: config.chain.caip2, payer: row.account };
}

/**
 * settle：驗證（含本服務狀態）→ 付款人限流 → 受理 → 等待結果。
 * 只有建立那一列的這次呼叫會回報結果；同一份授權的其他 settle（重送或並行）回 duplicate_settlement。
 */
async function settle(paymentPayload, requirements, requestId) {
  const prisma = getPrisma();
  const a = paymentPayload?.payload?.authorization;
  if (a && ethers.isAddress(a.from) && typeof a.nonce === "string" && BYTES32_RE.test(a.nonce)) {
    const prior = await prisma.relayRequest.findUnique({
      where: { chainId_kind_account_authNonce: { chainId: config.chain.chainId, kind: KIND.EXACT, account: ethers.getAddress(a.from), authNonce: a.nonce.toLowerCase() } },
    });
    if (prior) return _duplicate(prior);
  }

  const v = await verifyWithState(paymentPayload, requirements);
  if (!v.isValid) {
    // 與上面的檢查之間，並行的同一份授權剛被受理：回報方式與其他重複的 settle 一致
    if (v.invalidReason === "authorization_used" && v.payer) {
      const raced = await prisma.relayRequest.findUnique({
        where: { chainId_kind_account_authNonce: { chainId: config.chain.chainId, kind: KIND.EXACT, account: v.payer, authNonce: a.nonce.toLowerCase() } },
      });
      if (raced) return _duplicate(raced);
    }
    return { success: false, errorReason: v.invalidReason, transaction: "", network: config.chain.caip2, ...(v.payer ? { payer: v.payer } : {}) };
  }
  await rateLimiter.assertVerified("x402_exact_settle", v.payer);
  const { row, created } = await _enqueue(v._auth, requirements, requestId);
  if (!created) return _duplicate(row);
  return _settleView(await _wait(prisma, row));
}

/** 輪詢該列直到結案或逾時 */
async function _wait(prisma, row) {
  const deadline = Date.now() + config.x402.exact.settleWaitMs;
  let cur = row;
  while (PENDING.includes(cur.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    cur = (await prisma.relayRequest.findUnique({ where: { id: row.id } })) || cur;
  }
  return cur;
}

module.exports = { SCHEME, enabled, supportedKind, verify, verifyWithState, settle, _test: { settleView: _settleView } };
