// src/api/services/policyService.js
// 代理政策（AgentPolicy；AGENT_MANDATE_PLAN_2026-12 第 5.3 節）：上傳、讀回，以及簽發時的執行。
//
// 政策以 Gateway 為準，由主控台直接把擁有者的簽名送來（不經代理服務）。以 (owner, mandateHash) 為鍵，沒有 agentId。
// 現行政策 = 同一份委託 version 最大的一列；新版本必須恰好等於現行版本加 1（第一份為 1）：
//   不用時間戳排序、不接受跳號，所以被入侵的主控台簽了很大的版本號也卡不住之後的政策，緊急停用永遠只需要「現行版本 + 1」。
// 簽發時（issuanceService）沒有政策一律拒絕、允許清單空白表示不允許（緊急停用）；清單與每小時簽發張數由 Gateway 執行，
// 單次價格上限、exact 主機、每日次數、門檻條件由代理服務執行（Gateway 不看）。

"use strict";

const { config } = require("../../core/config");
const clock = require("../../core/clock");
const eip712 = require("../../core/eip712");
const { getPrisma, audit } = require("../../core/db");
const { rateLimiter } = require("../../redis");
const agentPolicy = require("../../../sdk/common/agentPolicy");
const { mandateError } = require("./mandateErrors");

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
// issuedAt 容許的時鐘誤差（秒）：超過「伺服器時間 + 這個值」的政策一律拒絕（只作稽核與顯示，不參與排序）
const ISSUED_AT_SKEW = 300;
const ISSUED_STATUSES = "'LOCKED', 'SETTLED', 'EXPIRED', 'VOID', 'DISPUTED'";

const domainParams = () => ({ chainId: config.chain.chainId, vault: config.chain.contracts.vault });

/** 現行政策（version 最大的一列）；沒有為 null */
function currentPolicy(client, mandateHash) {
  return client.agentPolicy.findFirst({ where: { mandateHash }, orderBy: { version: "desc" } });
}

/**
 * POST /policies：驗證並保存擁有者簽名的政策。
 * 檢查順序：文件格式 → 委託存在且已登記、擁有者相符 → 簽名 → issuedAt → 限流 → 在鎖住委託列的交易內檢查版本並寫入。
 * @returns {Promise<{mandateHash:string, version:number, policyHash:string}>}
 */
async function upload({ policy, signature, requestId }) {
  let doc;
  try {
    doc = agentPolicy.normalizePolicy(policy);
  } catch (e) {
    if (e instanceof agentPolicy.PolicyError) throw mandateError("INVALID_POLICY", e.message, { path: e.path, reason: e.code });
    throw e;
  }
  const prisma = getPrisma();
  const mandate = await prisma.spendingMandate.findUnique({ where: { mandateHash: doc.mandateHash } });
  if (!mandate || !mandate.registered) throw mandateError("MANDATE_NOT_FOUND", "The mandate does not exist or is not registered yet; register it before uploading a policy", { error: "mandate_not_found" });
  if (mandate.ownerAddress !== doc.owner) {
    throw mandateError("INVALID_POLICY", "policy.owner does not match the mandate owner", { path: "owner", reason: "owner_mismatch" });
  }

  // 簽名必須出自擁有者（domain：Settle402 Agent；與 domain A 不同名，簽名不能互相冒用）
  let signer;
  try {
    signer = agentPolicy.verifyPolicySignature(domainParams(), doc, signature);
  } catch {
    throw mandateError("UNAUTHORIZED", "Invalid policy signature", { error: "bad_signature" });
  }
  if (signer !== doc.owner) throw mandateError("UNAUTHORIZED", "Policy signature does not match the mandate owner", { error: "bad_signature" });

  const at = agentPolicy.checkIssuedAt(doc.issuedAt, clock.nowSec(), ISSUED_AT_SKEW);
  if (!at.ok) throw mandateError("ISSUED_IN_FUTURE", `issuedAt is more than ${ISSUED_AT_SKEW} seconds ahead of the server time`);

  await rateLimiter.assertVerified("policy_write", signer); // 以簽名者本人限流（BP-5）

  const sig = eip712.normalizeSignature(signature);
  const hash = agentPolicy.policyHash(doc);
  try {
    await prisma.$transaction(
      async (tx) => {
        // 鎖住委託列：同一份委託的上傳序列化；簽發也鎖這一列（鎖順序：憑證 → 帳戶 → 委託 → 供應商），這裡只鎖委託列，不會成環
        await tx.$queryRawUnsafe(`SELECT "mandateHash" FROM "SpendingMandate" WHERE "mandateHash" = $1 FOR UPDATE`, doc.mandateHash);
        const cur = await currentPolicy(tx, doc.mandateHash);
        const v = agentPolicy.checkPolicyVersion(cur ? cur.version : null, doc.version);
        if (!v.ok) throw mandateError("VERSION_MISMATCH", undefined, { expected: v.expected });
        await tx.agentPolicy.create({
          data: {
            mandateHash: doc.mandateHash,
            ownerAddress: doc.owner,
            version: BigInt(doc.version),
            issuedAt: BigInt(doc.issuedAt),
            allowedProviders: doc.allowedProviders,
            maxIssuedPerHour: doc.maxIssuedPerHour,
            maxIssuedPerProviderPerHour: doc.maxIssuedPerProviderPerHour,
            policyHash: hash,
            document: doc,
            signature: sig,
          },
        });
        await audit(tx, {
          action: "AGENT_POLICY_UPLOADED",
          actorAddress: doc.owner,
          actorRole: "user",
          targetId: doc.mandateHash,
          targetType: "SpendingMandate",
          details: { version: doc.version, policyHash: hash, allowedProviders: doc.allowedProviders.length, maxIssuedPerHour: doc.maxIssuedPerHour, maxIssuedPerProviderPerHour: doc.maxIssuedPerProviderPerHour },
          requestId,
        });
      },
      { timeout: 15000, maxWait: 5000 }
    );
  } catch (e) {
    // 唯一索引 (mandateHash, version) 擋下的競態（鎖之外的寫入者）：回報現行版本加 1
    if (e && e.code === "P2002") {
      const cur = await currentPolicy(prisma, doc.mandateHash);
      throw mandateError("VERSION_MISMATCH", undefined, { expected: Number(cur ? cur.version : 0n) + 1 });
    }
    throw e;
  }
  return { mandateHash: doc.mandateHash, version: doc.version, policyHash: hash };
}

/**
 * GET /policies/:mandateHash[?version=n]：公開（D18；政策內容是擁有者簽名的設定，簽名可驗證）。
 */
async function get(mandateHash, version) {
  if (typeof mandateHash !== "string" || !HASH_RE.test(mandateHash)) throw mandateError("BAD_REQUEST", "mandateHash must be a 32-byte hex string");
  const hash = mandateHash.toLowerCase();
  const prisma = getPrisma();
  let row;
  if (version === undefined) {
    row = await currentPolicy(prisma, hash);
  } else {
    if (!/^[1-9][0-9]{0,15}$/.test(String(version))) throw mandateError("BAD_REQUEST", "version must be a positive integer");
    row = await prisma.agentPolicy.findUnique({ where: { mandateHash_version: { mandateHash: hash, version: BigInt(version) } } });
  }
  if (!row) throw mandateError("POLICY_NOT_FOUND", undefined, { error: "not_found" });
  return {
    mandateHash: row.mandateHash,
    version: Number(row.version),
    issuedAt: Number(row.issuedAt),
    policyHash: row.policyHash,
    policy: row.document,
    signature: row.signature,
    // 主控台與代理服務以這份 typed data 驗簽並重算 policyHash（allowedProviders 與兩個簽發上限在 typed data 內，錢包看得到）
    typedData: agentPolicy.buildPolicyTypedData(domainParams(), row.document),
  };
}

/**
 * 簽發時執行（呼叫端已在交易內鎖住委託列）：
 *   沒有政策 → policy_missing；供應商不在允許清單（空 = 全部不允許）→ provider_not_allowed；
 *   最近 60 分鐘這份委託已簽發的張數 ≥ maxIssuedPerHour，或對這個供應商的張數 ≥ maxIssuedPerProviderPerHour → policy_rate_limited。
 * 「已簽發」= 憑證狀態是 LOCKED／SETTLED／EXPIRED／VOID／DISPUTED（PREPARED、CANCELLED 沒有簽發）。以憑證的建立時間（prepare 時，約 120 秒內會簽發）
 * 與資料庫時鐘計算滑動窗口；因為鎖住委託列，並行的簽發不會同時通過同一個名額。
 */
async function enforceAtIssuance(tx, { mandateHash, provider }) {
  const cur = await currentPolicy(tx, mandateHash);
  if (!cur) throw mandateError("POLICY_MISSING");
  const allowed = Array.isArray(cur.allowedProviders) ? cur.allowedProviders : [];
  if (!allowed.includes(provider)) {
    throw mandateError("PROVIDER_NOT_ALLOWED", allowed.length === 0 ? "The mandate policy allows no providers (emergency stop)" : undefined, { policyVersion: Number(cur.version) });
  }
  const rows = await tx.$queryRawUnsafe(
    `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE "providerAddress" = $2)::int AS provider
       FROM "MacaroonTicket"
      WHERE "mandateHash" = $1 AND "status" IN (${ISSUED_STATUSES}) AND "createdAt" > now() - interval '60 minutes'`,
    mandateHash,
    provider
  );
  const { total, provider: byProvider } = rows[0];
  if (total >= cur.maxIssuedPerHour) {
    throw mandateError("POLICY_RATE_LIMITED", undefined, { scope: "mandate", limit: cur.maxIssuedPerHour, issued: total });
  }
  if (byProvider >= cur.maxIssuedPerProviderPerHour) {
    throw mandateError("POLICY_RATE_LIMITED", undefined, { scope: "provider", limit: cur.maxIssuedPerProviderPerHour, issued: byProvider });
  }
  return cur;
}

module.exports = { upload, get, enforceAtIssuance, currentPolicy, ISSUED_AT_SKEW };
