// src/api/services/mandateService.js
// 支出委託（AGENT_MANDATE_PLAN_2026-12）：公開查詢，以及登記與撤銷的代送受理。
//
// 鏈上狀態以 Vault 為準（D8）；SpendingMandate 是 Indexer 的鏡像（MandateRegistered、MandateRevoked、DelegatedSettlementApplied）。
// 本模組不寫鏡像：登記與撤銷的效果只來自鏈上事件。這裡只是替擁有者把「擁有者簽名（登記時另有委派金鑰簽名）的內容」送上鏈：
//   POST /mandates/register  受理 Vault.registerMandate；POST /mandates/revoke  受理 Vault.revokeMandateFor。
// 代送者只付 gas，沒有任何 Vault 角色（D10），也不能更改簽名涵蓋的欄位；手續費為 0，所以以每日全體預算、每個帳戶的排隊上限與驗簽後限流限制濫用（比照 D23 exact）。
// Gateway 停機時，擁有者仍可自己送 revokeMandate／revokeMandateFor（AGENT_MANDATE_PLAN 第 7.5 節）；代送不是撤銷的前提。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../../core/config");
const clock = require("../../core/clock");
const eip712 = require("../../core/eip712");
const { getPrisma, audit } = require("../../core/db");
const { rateLimiter } = require("../../redis");
const gasless = require("../../gasless");
const gaslessService = require("../../gasless/service");
const quota = require("./mandateQuota");
const mandateChain = require("./mandateChain");
const policyService = require("./policyService");
const { mandateError } = require("./mandateErrors");

const { KIND } = gasless;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const PENDING = ["QUEUED", "SENT"];
const REVOKE_VALID_BEFORE = 4102444800n; // 撤銷沒有期限（2100-01-01）：EXPIRED 不會發生，請求一直重送到鏈上生效或被拒
const LIST_LIMIT = 200;

const _unix = (v) => (v === null || v === undefined ? null : Number(v));
const _str = (v) => (v === null || v === undefined ? null : quota.toBig(v).toString());
const utcDay = (d) => d.toISOString().slice(0, 10);

// ── 查詢（公開；D18）────────────────────────

/** MandateView（見 docs/Gateway_interface.yaml）：row = SpendingMandate、q = { open, openZeroReport }、policy = 現行政策列 */
function view(row, q, policy) {
  const quotaView = quota.computeQuota({ totalCap: row.totalCap, used: row.used, open: q.open, openZeroReport: q.openZeroReport });
  return {
    mandateHash: row.mandateHash,
    chainId: row.chainId,
    owner: row.ownerAddress,
    delegate: row.delegateAddress ?? null,
    maxPerLock: _str(row.maxPerLock),
    totalCap: _str(row.totalCap),
    validAfter: _unix(row.validAfter),
    expiresAt: _unix(row.expiresAt),
    registerBy: _unix(row.registerBy),
    salt: row.salt ?? null,
    registered: row.registered,
    registerTxHash: row.registerTxHash ?? null,
    revokedAt: _unix(row.revokedAt),
    used: quotaView.used.toString(),
    open: quotaView.open.toString(),
    openZeroReport: quotaView.openZeroReport.toString(),
    // remaining = totalCap − used − open：可以是負值（鏈上讀值大於鏡像或尚未同步時），不截斷成 0；未登記的委託沒有 totalCap，為 null
    remaining: quotaView.remaining === null ? null : quotaView.remaining.toString(),
    pausedReason: row.pausedReason ?? null,
    policy: policy ? { version: Number(policy.version), policyHash: policy.policyHash, issuedAt: Number(policy.issuedAt) } : null,
  };
}

/** GET /mandates?owner=0x…：該擁有者的委託（含尚未登記就被撤銷的雜湊），新的在前，最多 200 筆 */
async function listByOwner(ownerRaw) {
  if (typeof ownerRaw !== "string" || !ethers.isAddress(ownerRaw)) throw mandateError("INVALID_ADDRESS", "owner must be a valid address");
  const owner = ethers.getAddress(ownerRaw);
  const prisma = getPrisma();
  const rows = await prisma.spendingMandate.findMany({
    where: { chainId: config.chain.chainId, ownerAddress: owner },
    orderBy: [{ createdAt: "desc" }, { mandateHash: "asc" }],
    take: LIST_LIMIT,
  });
  const hashes = rows.map((r) => r.mandateHash);
  const [open, policies] = await Promise.all([
    quota.loadOpenMany(prisma, hashes),
    hashes.length ? prisma.agentPolicy.findMany({ where: { mandateHash: { in: hashes } }, orderBy: { version: "desc" }, distinct: ["mandateHash"] }) : [],
  ]);
  const policyOf = new Map(policies.map((p) => [p.mandateHash, p]));
  return { mandates: rows.map((r) => view(r, open.get(r.mandateHash) || { open: 0n, openZeroReport: 0n }, policyOf.get(r.mandateHash))) };
}

/** GET /mandates/:mandateHash：MandateView 加兩份簽名與登記區塊（證據包 v2 的來源） */
async function getOne(hashRaw) {
  if (typeof hashRaw !== "string" || !HASH_RE.test(hashRaw)) throw mandateError("BAD_REQUEST", "mandateHash must be a 32-byte hex string");
  const hash = hashRaw.toLowerCase();
  const prisma = getPrisma();
  const row = await prisma.spendingMandate.findUnique({ where: { mandateHash: hash } });
  if (!row || row.chainId !== config.chain.chainId) throw mandateError("MANDATE_NOT_FOUND", undefined, { error: "not_found" });
  const [q, policy] = await Promise.all([quota.loadOpen(prisma, hash), policyService.currentPolicy(prisma, hash)]);
  return { ...view(row, q, policy), ownerSignature: row.ownerSignature ?? null, delegateSignature: row.delegateSignature ?? null, registerBlock: _unix(row.registerBlock) };
}

// ── 代送受理 ────────────────────────────────

const toStr = (m) => ({
  owner: m.owner,
  delegate: m.delegate,
  maxPerLock: m.maxPerLock.toString(),
  totalCap: m.totalCap.toString(),
  validAfter: m.validAfter.toString(),
  expiresAt: m.expiresAt.toString(),
  registerBy: m.registerBy.toString(),
  salt: m.salt,
});

function _signature(v, field) {
  try {
    return eip712.normalizeSignature(v);
  } catch {
    throw mandateError("INVALID_SIGNATURE", `${field} must be a 65-byte or 64-byte (EIP-2098) low-s hex string`, { error: "bad_signature" });
  }
}

function _enabled() {
  if (!gasless.enabled(KIND.MANDATE_REGISTER)) throw mandateError("FEATURE_DISABLED", "Mandate relay is not enabled on this deployment (MANDATE_RELAY_ENABLED)");
  if (!gasless.relayerAddress(KIND.MANDATE_REGISTER)) throw mandateError("FEATURE_DISABLED", "No relayer is configured on this deployment");
}

/** 一列 RelayRequest → 回應：{ mandateHash, relayId, status, txHash } */
function relayResponse(row, extra = {}) {
  return { mandateHash: row.authNonce, relayId: row.id, status: row.status, txHash: row.txHash ?? null, ...extra };
}

const relayKey = (kind, owner, hash) => ({ chainId_kind_account_authNonce: { chainId: config.chain.chainId, kind, account: owner, authNonce: hash } });

/**
 * 建立一列代送請求（在同一個 PG 交易內：帳戶串行化、排隊上限、每日預算、寫入、稽核）。
 * 已有同一份委託的列時：進行中或已確認 → 原樣回傳（冪等）；FAILED／EXPIRED／CANCELLED → 重新排入（同一份簽名，不需要使用者重簽）。
 * @returns {Promise<{row, replay: boolean}>}
 */
async function _enqueue({ kind, owner, hash, params, validBefore, fromBlock, requestId }) {
  const prisma = getPrisma();
  const chainId = config.chain.chainId;
  const key = relayKey(kind, owner, hash);
  const existing = await prisma.relayRequest.findUnique({ where: key });
  if (existing && !["FAILED", "EXPIRED", "CANCELLED"].includes(existing.status)) return { row: existing, replay: true };

  const day = utcDay(new Date());
  const budgetDay = new Date(`${day}T00:00:00Z`);
  const limit = config.mandate.relay.dailyTxBudget;
  try {
    return await prisma.$transaction(async (tx) => {
      // 同一帳戶的受理串行化：並行送出多份不同的委託也不能超過排隊上限（只算委託代送自己的請求）
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `relay:${owner}`);
      const pending = await tx.relayRequest.count({ where: { account: owner, kind: { in: gasless.MANDATE_KINDS }, status: { in: PENDING } } });
      if (pending >= config.gasless.maxPendingPerAccount) throw mandateError("RELAY_LIMIT_REACHED", "Too many mandate relay requests are still pending for this account");
      if (!(await gaslessService.takeBudget(tx, chainId, kind, day, limit))) {
        throw mandateError("RELAY_LIMIT_REACHED", "The mandate relay budget of this gateway is used up for today; send the transaction yourself or try again tomorrow");
      }
      if (existing) {
        // 重新排入：先佔名額再改狀態（前一次結案時已退回名額）。以狀態比較寫入，並行的重送只有一個會成功
        const r = await tx.relayRequest.updateMany({
          where: { id: existing.id, status: { in: ["FAILED", "EXPIRED", "CANCELLED"] } },
          data: {
            status: "QUEUED", attempts: 0, lastError: null, txHash: null, rawTx: null, txNonce: null, sentAt: null, lastBroadcastAt: null, lastCheckedAt: null,
            txState: {}, txRev: { increment: 1 }, blockNumber: null, confirmedAt: null, external: false, finalized: false,
            budgetDay, budgetRefunded: false, gasSpent: false, validBefore, params, fromBlock,
          },
        });
        if (r.count !== 1) throw mandateError("RELAY_LIMIT_REACHED", "The request was updated concurrently; check its status"); // 回滾：名額一併退回
        return { row: await tx.relayRequest.findUnique({ where: { id: existing.id } }), replay: true };
      }
      const row = await tx.relayRequest.create({
        data: { kind, chainId, account: owner, beneficiary: null, amount: 1n, fee: 0n, authNonce: hash, validAfter: 0n, validBefore, params, fromBlock, budgetDay },
      });
      await audit(tx, {
        action: "RELAY_REQUEST_ACCEPTED",
        actorAddress: owner,
        actorRole: "user",
        targetId: row.id,
        targetType: "RelayRequest",
        details: { kind, chainId, mandateHash: hash },
        requestId,
      });
      return { row, replay: false };
    });
  } catch (e) {
    if (e.code !== "P2002") throw e; // 並行的同一份委託：另一個請求已建立
    return { row: await prisma.relayRequest.findUnique({ where: key }), replay: true };
  }
}

/** 欄位檢查（與鏈上 registerMandate 第 4 步相同）；回傳正規化的委託。code 是 validateMandateFields 的原因 */
function _validateFields(mandate) {
  const v = eip712.validateMandateFields(mandate);
  if (!v.ok) throw mandateError("INVALID_MANDATE", v.message, { reason: v.code });
  return v.mandate;
}

/**
 * POST /mandates/register：驗證欄位、時間與兩份簽名（與合約相同），確認鏈上此刻可登記，受理代送。
 *   400 invalid_mandate（reason：validateMandateFields／checkMandateTime 的原因碼）、400 bad_signature、
 *   409 mandate_revoked（已撤銷，含尚未登記就撤銷）、409 delegate_used、429 relay_limit_reached、503 chain_unavailable。
 * 鏈上已登記（含自己送出的）時回傳 { relayId: null, status: "CONFIRMED", alreadyRegistered: true }，不再代送。
 * 冪等：同一份委託重送回傳同一列；先前 FAILED 的重新排入。
 */
async function register({ mandate, ownerSignature, delegateSignature, requestId }) {
  _enabled();
  const m = _validateFields(mandate);
  const hash = eip712.mandateHash(m);

  // 簽名：與合約相同，擁有者簽 SpendingMandate、委派金鑰對 mandateHash 簽 DelegateAcceptance（proof of possession）
  const ownerSig = _signature(ownerSignature, "ownerSignature");
  const delegateSig = _signature(delegateSignature, "delegateSignature");
  let ownerRecovered;
  let delegateRecovered;
  try {
    ownerRecovered = eip712.recoverMandateOwnerSigner(m, ownerSig);
    delegateRecovered = eip712.recoverDelegateAcceptanceSigner(hash, delegateSig);
  } catch {
    throw mandateError("INVALID_SIGNATURE", "Signature cannot be recovered", { error: "bad_signature" });
  }
  if (ownerRecovered !== m.owner) throw mandateError("INVALID_SIGNATURE", "ownerSignature does not match mandate.owner", { error: "bad_signature" });
  if (delegateRecovered !== m.delegate) throw mandateError("INVALID_SIGNATURE", "delegateSignature does not match mandate.delegate", { error: "bad_signature" });
  await rateLimiter.assertVerified("mandate_write", m.owner); // 以簽名者本人限流（BP-5）

  const prisma = getPrisma();
  // 已有同一份委託的請求：不再檢查時間（冪等；registerBy 之後的重送回傳既有的列）
  const prior = await prisma.relayRequest.findUnique({ where: relayKey(KIND.MANDATE_REGISTER, m.owner, hash) });
  if (prior && !["FAILED", "EXPIRED", "CANCELLED"].includes(prior.status)) return relayResponse(prior, { replay: true });

  // 時間以鏈上最新區塊為準（合約以 block.timestamp 判斷）；registerBy 要留給代送者送出的時間
  const head = await gasless.latestBlock(KIND.MANDATE_REGISTER);
  if (!head) throw mandateError("CHAIN_UNAVAILABLE");
  const t = eip712.checkMandateTime(m, head.timestamp);
  if (!t.ok) throw mandateError("INVALID_MANDATE", t.message, { reason: t.code });
  if (m.registerBy < BigInt(head.timestamp + config.mandate.relay.minValiditySeconds)) {
    throw mandateError("INVALID_MANDATE", `registerBy must be at least ${config.mandate.relay.minValiditySeconds} seconds after the current block time so the relayer can send it`, { reason: "register_by_too_soon" });
  }

  // 鏈上此刻的狀態（latest；與合約檢查順序相同：已登記 → 已撤銷 → 委派金鑰已使用）
  const [onChain, revokedAt, used] = await Promise.all([
    mandateChain.getMandateLatest(hash),
    mandateChain.getRevokedAtLatest(hash),
    mandateChain.getDelegateMandateLatest(m.delegate),
  ]);
  if (onChain === null || revokedAt === null || used === null) throw mandateError("CHAIN_UNAVAILABLE");
  if (onChain.registered) {
    return { mandateHash: hash, relayId: null, status: "CONFIRMED", txHash: null, alreadyRegistered: true };
  }
  if (revokedAt !== 0n) throw mandateError("MANDATE_REVOKED", "The mandate was revoked before it was registered and can no longer be registered");
  if (used !== ethers.ZeroHash) throw mandateError("DELEGATE_USED", undefined, { delegate: m.delegate });

  const { row, replay } = await _enqueue({
    kind: KIND.MANDATE_REGISTER,
    owner: m.owner,
    hash,
    params: { mandateHash: hash, mandate: toStr(m), ownerSignature: ownerSig, delegateSignature: delegateSig },
    validBefore: m.registerBy,
    fromBlock: BigInt(head.number),
    requestId,
  });
  return relayResponse(row, { replay });
}

/**
 * POST /mandates/revoke：擁有者對 RevokeMandate 的簽名；已登記或尚未登記的委託都可以撤銷（鏈上 revokedAt 與是否登記無關）。
 *   400 invalid_mandate、400 bad_signature、429 relay_limit_reached、503 chain_unavailable。
 * 鏈上已撤銷時回傳 { relayId: null, status: "CONFIRMED", alreadyRevoked: true }（合約的撤銷也是冪等的，只寫第一次）。
 * 撤銷不受 pause 影響（D16）；撤銷要「可靠」不依賴 Gateway：擁有者也能自己送，或用 scripts/revoke-mandate.js 交給任何人代送。
 */
async function revoke({ mandate, ownerSignature, requestId }) {
  _enabled();
  if (!mandate || typeof mandate !== "object") throw mandateError("INVALID_MANDATE", "mandate must be an object", { reason: "malformed" });
  // 撤銷只需要能算出同一個雜湊：欄位的語意檢查（上限、時間）不是前提（登記不了的委託也可以撤銷）；格式不合法的才拒絕
  const v = eip712.validateMandateFields(mandate);
  if (!v.ok && v.code === "malformed") throw mandateError("INVALID_MANDATE", v.message, { reason: v.code });
  let m;
  try {
    m = v.ok ? v.mandate : eip712.normalizeMandate(mandate);
    if (m.owner === ethers.ZeroAddress) throw new Error("owner is zero");
  } catch (e) {
    throw mandateError("INVALID_MANDATE", e.shortMessage || e.message, { reason: "malformed" });
  }
  let hash;
  let recovered;
  const sig = _signature(ownerSignature, "ownerSignature");
  try {
    hash = eip712.mandateHash(m);
    recovered = eip712.recoverRevokeMandateSigner(m, sig);
  } catch {
    throw mandateError("INVALID_SIGNATURE", "Signature cannot be recovered or the mandate cannot be encoded", { error: "bad_signature" });
  }
  if (recovered !== m.owner) throw mandateError("INVALID_SIGNATURE", "ownerSignature does not match mandate.owner", { error: "bad_signature" });
  await rateLimiter.assertVerified("mandate_write", m.owner);

  const prisma = getPrisma();
  const prior = await prisma.relayRequest.findUnique({ where: relayKey(KIND.MANDATE_REVOKE, m.owner, hash) });
  if (prior && !["FAILED", "EXPIRED", "CANCELLED"].includes(prior.status)) return relayResponse(prior, { replay: true });

  const head = await gasless.latestBlock(KIND.MANDATE_REVOKE);
  if (!head) throw mandateError("CHAIN_UNAVAILABLE");
  const revokedAt = await mandateChain.getRevokedAtLatest(hash);
  if (revokedAt === null) throw mandateError("CHAIN_UNAVAILABLE");
  if (revokedAt !== 0n) return { mandateHash: hash, relayId: null, status: "CONFIRMED", txHash: null, alreadyRevoked: true };

  const { row, replay } = await _enqueue({
    kind: KIND.MANDATE_REVOKE,
    owner: m.owner,
    hash,
    params: { mandateHash: hash, mandate: toStr(m), ownerSignature: sig },
    validBefore: REVOKE_VALID_BEFORE,
    fromBlock: BigInt(head.number),
    requestId,
  });
  return relayResponse(row, { replay });
}

module.exports = { listByOwner, getOne, register, revoke, view, _test: { toStr } };
