// src/api/services/providerProfileService.js
// 供應商商家資料（ProviderProfile；規格 v3 §6.5）：提交、讀取，以及列表的搜尋與排序。
//
// 商家資料以 Gateway 的資料庫為準（鏈上 Registry 只存端點、E2EE 公鑰與質押），由供應商以 domain A 簽名。
// Gateway 只保存與回傳簽名者送來的原字串，不改寫內容；它可以選擇不提供，但不能偽造。內容是不可信的文字，只作顯示。
// 現行資料 = 同一 (chainId, address) 下 version 最大的一列；新版本必須恰為現行版本加 1（第一份為 1，與代理政策同一套規則），
// 所以被入侵的簽名金鑰簽了很大的版本號也卡不住之後的更正。
// 參考單價（refPrice）只供參考：實際收費以供應商的 402 回應為準，Gateway 與合約都不以它收費或限制。

"use strict";

const { config } = require("../../core/config");
const clock = require("../../core/clock");
const eip712 = require("../../core/eip712");
const chain = require("../../chain");
const { getPrisma, audit } = require("../../core/db");
const { rateLimiter } = require("../../redis");
const { ApiError } = require("../../core/errors");
const profile = require("../../../sdk/common/providerProfile");
const agentPolicy = require("../../../sdk/common/agentPolicy");

// issuedAt 容許的時鐘誤差（秒）：超過「伺服器時間 + 這個值」的資料一律拒絕（只作稽核與顯示，不參與排序）
const ISSUED_AT_SKEW = 300;
const Q_MAX_LENGTH = 60;

const domain = () => eip712.domain(config.chain.chainId, config.chain.contracts.vault);

/** 回應用的錯誤：沿用 ApiError，另帶 error（小寫蛇形原因）與出錯欄位 */
const apiError = (key, detail, meta) => new ApiError(key, detail, { error: key.toLowerCase(), ...meta });

/** 現行商家資料（version 最大的一列）；沒有為 null */
function currentProfile(client, address) {
  return client.providerProfile.findFirst({ where: { chainId: config.chain.chainId, address }, orderBy: { version: "desc" } });
}

/** 資料庫的一列 → 對外的物件（includeSignature：詳細頁附上供應商的簽名，讓第三方自行驗證） */
function serialize(row, { includeSignature = false } = {}) {
  if (!row) return null;
  const out = {
    name: row.name,
    description: row.description,
    refPrice: row.refPrice.toString(),
    priceNote: row.priceNote,
    website: row.website,
    version: Number(row.version),
    issuedAt: Number(row.issuedAt),
  };
  if (includeSignature) out.signature = row.signature;
  return out;
}

/**
 * 該位址是否為本鏈已註冊的供應商。先查 Indexer 鏡像（有列且仍有質押或啟用中）；
 * 鏡像沒有時才讀鏈上 Registry 一次：鏡像要等 safe 區塊，剛註冊的供應商可能落後 20 分鐘以上。
 * 讀不到鏈（null）不當成通過，回 CHAIN_UNAVAILABLE。
 */
async function assertRegisteredProvider(prisma, address) {
  const row = await prisma.provider.findUnique({ where: { address } });
  if (row && row.chainId === config.chain.chainId && (row.isActive || row.stakeAmount > 0n)) return;
  const registered = await chain.isProviderRegistered(address);
  if (registered === null) throw new ApiError("CHAIN_UNAVAILABLE");
  if (!registered) throw new ApiError("PROVIDER_NOT_FOUND", "The address is not a registered provider on this chain", { error: "provider_not_registered" });
}

/**
 * POST /providers/:address/profile：驗證並保存供應商簽名的商家資料。
 * 檢查順序：格式 → 簽名 → issuedAt → 限流（簽名者本人；來源 IP 已由路由的中介層限流）→ 已註冊 →
 * 在鎖住 (chainId, address) 的交易內檢查版本並寫入 → 稽核。
 * @param {{address: string, body: object, requestId?: string}} p address 為路徑上的位址（已正規化為 EIP-55）
 * @returns {Promise<{address: string, profile: object}>}
 */
async function submit({ address, body, requestId }) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : null;
  if (!b) throw apiError("BAD_REQUEST", "Request body must be a JSON object", { error: "invalid_profile" });
  const { signature, ...fields } = b;
  if (typeof signature !== "string" || signature === "") throw apiError("BAD_REQUEST", "signature is required", { error: "invalid_profile", path: "signature", reason: "missing_field" });

  const v = profile.validateProviderProfile(fields);
  if (!v.ok) throw apiError("BAD_REQUEST", `${v.path || "profile"}: ${v.message}`, { error: "invalid_profile", path: v.path, reason: v.reason });
  const doc = v.fields;
  if (doc.provider !== address) {
    throw apiError("BAD_REQUEST", "provider does not match the address in the path", { error: "invalid_profile", path: "provider", reason: "provider_mismatch" });
  }

  // 簽名必須出自供應商本人（EOA）
  let signer;
  try {
    signer = profile.recoverProviderProfileSigner(domain(), doc, signature);
  } catch {
    throw apiError("INVALID_SIGNATURE", undefined, { error: "bad_signature" });
  }
  if (signer !== doc.provider) throw apiError("INVALID_SIGNATURE", "Signature does not match the provider", { error: "bad_signature" });

  const at = agentPolicy.checkIssuedAt(doc.issuedAt, clock.nowSec(), ISSUED_AT_SKEW);
  if (!at.ok) throw apiError("ISSUED_IN_FUTURE", `issuedAt is more than ${ISSUED_AT_SKEW} seconds ahead of the server time`);

  await rateLimiter.assertVerified("provider_profile_write", signer);

  const prisma = getPrisma();
  await assertRegisteredProvider(prisma, doc.provider);

  const sig = eip712.normalizeSignature(signature);
  const chainId = config.chain.chainId;
  let row;
  try {
    row = await prisma.$transaction(
      async (tx) => {
        // 同一位址的提交序列化（沒有可鎖的供應商列：鏡像可能還沒有這一列）；這把鎖不與任何其他鎖同時持有
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `provider-profile:${chainId}:${doc.provider}`);
        const cur = await currentProfile(tx, doc.provider);
        const ok = agentPolicy.checkPolicyVersion(cur ? cur.version : null, doc.version);
        if (!ok.ok) throw apiError("VERSION_MISMATCH", "Profile version must be the current version plus one", { expected: ok.expected });
        const created = await tx.providerProfile.create({
          data: {
            chainId,
            address: doc.provider,
            version: BigInt(doc.version),
            name: doc.name,
            description: doc.description,
            refPrice: BigInt(doc.refPrice),
            priceNote: doc.priceNote,
            website: doc.website,
            issuedAt: BigInt(doc.issuedAt),
            signature: sig,
          },
        });
        await audit(tx, {
          action: "PROVIDER_PROFILE_UPDATED",
          actorAddress: doc.provider,
          actorRole: "provider",
          targetId: doc.provider,
          targetType: "Provider",
          details: { version: doc.version, issuedAt: doc.issuedAt, refPrice: doc.refPrice },
          requestId,
        });
        return created;
      },
      { timeout: 15000, maxWait: 5000 }
    );
  } catch (e) {
    // 唯一索引 (chainId, address, version) 擋下的競態（鎖之外的寫入者）：回報現行版本加 1
    if (e && e.code === "P2002") {
      const cur = await currentProfile(prisma, doc.provider);
      throw apiError("VERSION_MISMATCH", "Profile version must be the current version plus one", { expected: Number(cur ? cur.version : 0n) + 1 });
    }
    throw e;
  }
  return { address: doc.provider, profile: serialize(row, { includeSignature: true }) };
}

/** 單一供應商的現行商家資料（含簽名）；沒有為 null */
async function getCurrent(address) {
  return serialize(await currentProfile(getPrisma(), address), { includeSignature: true });
}

/**
 * 驗證 GET /providers 的 q（依商家名稱搜尋）。沒有或空白回 null；不合法拋 BAD_REQUEST。
 */
function parseQuery(q) {
  if (q === undefined) return null;
  if (typeof q !== "string") throw new ApiError("BAD_REQUEST", "q must be a single string");
  const s = q.trim();
  if (s === "") return null;
  if (!s.isWellFormed() || /[\u0000-\u001F\u007F-\u009F]/.test(s)) throw new ApiError("BAD_REQUEST", "q must not contain control characters");
  if (profile.codePointLength(s) > Q_MAX_LENGTH) throw new ApiError("BAD_REQUEST", `q must be at most ${Q_MAX_LENGTH} characters`);
  return s;
}

/**
 * GET /providers 的一頁：有效供應商（本鏈、啟用中），有商家資料者在前，其餘維持質押金額由大到小、位址。
 * q 依商家名稱做不分大小寫的子字串搜尋（沒有商家資料的供應商不會被搜到；大小寫折疊依資料庫的 lower()）。
 * @returns {Promise<{rows: object[], profiles: Map<string, object>, total: number}>} rows 為 Provider 列，profiles 為位址 → 現行商家資料
 */
async function listPage({ q, skip, take }) {
  const prisma = getPrisma();
  const chainId = config.chain.chainId;
  // 現行資料：每個位址 version 最大的一列
  const base = `
    FROM "Provider" p
    LEFT JOIN (
      SELECT DISTINCT ON ("address") "address", "name"
        FROM "ProviderProfile" WHERE "chainId" = $1
       ORDER BY "address", "version" DESC
    ) cur ON cur."address" = p."address"
    WHERE p."isActive" = true AND p."chainId" = $1
      AND ($2::text IS NULL OR strpos(lower(cur."name"), lower($2::text)) > 0)`;
  const [rows, counts] = await Promise.all([
    prisma.$queryRawUnsafe(
      `SELECT p."address" AS "address" ${base}
       ORDER BY (cur."address" IS NULL) ASC, p."stakeAmount" DESC, p."address" ASC
       LIMIT $3 OFFSET $4`,
      chainId,
      q,
      take,
      skip
    ),
    prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS "total" ${base}`, chainId, q),
  ]);
  const addresses = rows.map((r) => r.address);
  const [providers, profileRows] = await Promise.all([
    prisma.provider.findMany({ where: { address: { in: addresses } } }),
    prisma.$queryRawUnsafe(
      `SELECT DISTINCT ON ("address") * FROM "ProviderProfile" WHERE "chainId" = $1 AND "address" = ANY($2::text[]) ORDER BY "address", "version" DESC`,
      chainId,
      addresses
    ),
  ]);
  const byAddress = new Map(providers.map((p) => [p.address, p]));
  const profiles = new Map(profileRows.map((r) => [r.address, r]));
  return { rows: addresses.map((a) => byAddress.get(a)), profiles, total: counts[0].total };
}

module.exports = { submit, getCurrent, listPage, parseQuery, serialize, currentProfile, assertRegisteredProvider, ISSUED_AT_SKEW, Q_MAX_LENGTH };
