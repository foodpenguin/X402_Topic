// src/indexer/mandates.js
// 支出委託鏡像的共用輔助（AGENT_MANDATE_PLAN_2026-12 第 5.1、5.6 節）
//
//   - getMandateRow：讀 SpendingMandate 鏡像並轉成純物件（金額為 BigInt）。簽發端自己計算額度（used + open），這裡只負責讀。
//   - decodeRegisterCalldata：從登記交易的 calldata 解出 ownerSig、delegateSig（事件裡沒有簽名）。
//   - 鏈上讀取（getDelegateMandate／getMandate／getMandateSpent／getMandateRevokedAt）與委託憑證被拒時的原因歸類。
//     讀取失敗一律回傳 null（未知），不回傳看起來像確定答案的值（同 src/chain/index.js 的約定）。
//
// 這個檔案不寫資料庫、不改任何狀態；寫入由 handlers.js（Indexer）與各 worker 負責。

"use strict";

const { ethers } = require("ethers");
const eip712 = require("../core/eip712");
const abis = require("../chain/abis");
const { classifyDelegated } = require("../../sdk/common/mandate");

/** Prisma Decimal(30,0)／字串／數字／BigInt → BigInt；NULL 與 undefined 維持 null */
function toBig(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v;
  if (typeof v === "object" && typeof v.toFixed === "function") return BigInt(v.toFixed(0)); // Prisma.Decimal
  return BigInt(v);
}

/**
 * 資料列 → 純物件：金額與時間都是 BigInt，位址維持資料庫的 EIP-55，雜湊維持小寫。
 * 尚未登記就被撤銷的列（registered = false），委託欄位為 null。
 */
function plainMandate(row) {
  if (!row) return null;
  return {
    mandateHash: row.mandateHash,
    chainId: row.chainId,
    ownerAddress: row.ownerAddress,
    delegateAddress: row.delegateAddress ?? null,
    maxPerLock: toBig(row.maxPerLock),
    totalCap: toBig(row.totalCap),
    used: toBig(row.used) ?? 0n,
    validAfter: toBig(row.validAfter),
    expiresAt: toBig(row.expiresAt),
    registerBy: toBig(row.registerBy),
    salt: row.salt ?? null,
    ownerSignature: row.ownerSignature ?? null,
    delegateSignature: row.delegateSignature ?? null,
    registered: !!row.registered,
    registerTxHash: row.registerTxHash ?? null,
    registerBlock: toBig(row.registerBlock),
    revokedAt: toBig(row.revokedAt),
    revokeTxHash: row.revokeTxHash ?? null,
    revokeBlock: toBig(row.revokeBlock),
    pausedReason: row.pausedReason ?? null,
  };
}

/**
 * 讀一份委託的鏡像。
 * @param {object} prisma Prisma client 或交易 client
 * @param {string} hash 委託編號（大小寫不拘）
 * @returns {Promise<object|null>} 見 plainMandate；沒有這份委託時為 null
 */
async function getMandateRow(prisma, hash) {
  const row = await prisma.spendingMandate.findUnique({ where: { mandateHash: String(hash).toLowerCase() } });
  return plainMandate(row);
}

// ── 登記交易的 calldata ─────────────────────

let _vaultIface = null;
const vaultIface = () => (_vaultIface ||= new ethers.Interface(abis.VAULT_ABI));

/**
 * 從登記交易解出兩份簽名。只接受「直接呼叫 Vault.registerMandate」的交易，而且委託欄位算出的雜湊必須等於事件的 mandateHash：
 * 經由其他合約、multicall 或代送合約送出時，calldata 不是直接的 registerMandate，回傳 null（呼叫端存 NULL 並記警告），
 * 不猜測簽名是哪一筆呼叫的。
 *
 * @param {{to: string|null, data: string}} tx 交易（至少有 to 與 data）
 * @param {{vault: string, chainId: number, hash: string}} ctx
 * @returns {{ownerSignature: string, delegateSignature: string}|null}
 */
function decodeRegisterCalldata(tx, { vault, chainId, hash }) {
  if (!tx || !tx.to || !tx.data) return null;
  if (tx.to.toLowerCase() !== vault.toLowerCase()) return null;
  let parsed;
  try {
    parsed = vaultIface().parseTransaction({ data: tx.data });
  } catch {
    return null;
  }
  if (!parsed || parsed.name !== "registerMandate") return null;
  const [m, ownerSig, delegateSig] = parsed.args;
  let computed;
  try {
    computed = eip712.mandateHash(
      {
        owner: m.owner,
        delegate: m.delegate,
        maxPerLock: m.maxPerLock,
        totalCap: m.totalCap,
        validAfter: m.validAfter,
        expiresAt: m.expiresAt,
        registerBy: m.registerBy,
        salt: m.salt,
      },
      { chainId, vault }
    );
  } catch {
    return null;
  }
  if (computed.toLowerCase() !== String(hash).toLowerCase()) return null;
  return { ownerSignature: ownerSig, delegateSignature: delegateSig };
}

// ── 鏈上讀取 ────────────────────────────────

/**
 * 某區塊的已用額度（鏈上 mandateSpent，毛額）。讀取失敗為 null（未知）。
 * @param {object} vault ethers Contract（唯讀即可）
 * @param {string} hash
 * @param {number|string} [blockTag]
 */
async function readSpent(vault, hash, blockTag) {
  try {
    return await vault.getMandateSpent(hash, blockTag === undefined ? {} : { blockTag });
  } catch {
    return null;
  }
}

/**
 * 讀出歸類原因所需的鏈上狀態（latest）：以簽名者查委託、再讀委託、已用額度與撤銷時間。
 * @returns {Promise<{mandate: object|null, spent: bigint, revokedAt: bigint}|null>} 任何一次讀取失敗為 null（未知）
 */
async function readClassificationState(vault, { signerAddress, mandateHash }) {
  try {
    let hash = mandateHash || null;
    // 合約以「簽名者」查委託（_delegateMandate[signer]），所以以票上的簽名者為準；沒有簽名者時才用票上的委託編號
    if (signerAddress) {
      const h = await vault.getDelegateMandate(signerAddress);
      hash = h === ethers.ZeroHash ? null : h;
    }
    if (!hash) return { mandate: null, spent: 0n, revokedAt: 0n };
    const m = await vault.getMandate(hash);
    if (m.owner === ethers.ZeroAddress) return { mandate: null, spent: 0n, revokedAt: 0n };
    const [spent, revokedAt] = await Promise.all([vault.getMandateSpent(hash), vault.getMandateRevokedAt(hash)]);
    return {
      mandate: { owner: m.owner, validAfter: m.validAfter, expiresAt: m.expiresAt, maxPerLock: m.maxPerLock, totalCap: m.totalCap },
      spent,
      revokedAt,
    };
  } catch {
    return null;
  }
}

/**
 * 委託憑證的模擬被拒時歸類原因（plan 5.6）：讀鏈上委託狀態，用共用的 classifyDelegated（與合約同一個順序）。
 * @param {object} vault
 * @param {object} ticket 需要 mandateHash、signerAddress
 * @param {{auth: object}} item toSettlementItem 的結果（auth：user、maxCap、expiresAt）
 * @param {bigint} amount 要結算的毛額
 * @param {number} blockTimestamp 判斷用的區塊時間（不是本機時間）
 * @returns {Promise<number|null>} 0（委託這一層沒有問題）、5、11～16；鏈上讀不到為 null
 */
async function classifyRejection(vault, ticket, item, amount, blockTimestamp) {
  const state = await readClassificationState(vault, ticket);
  if (!state) return null;
  const { reason } = classifyDelegated({
    auth: item.auth,
    amount,
    mandate: state.mandate,
    spent: state.spent,
    revokedAt: state.revokedAt,
    blockTimestamp,
  });
  return reason;
}

module.exports = { toBig, plainMandate, getMandateRow, decodeRegisterCalldata, readSpent, readClassificationState, classifyRejection };
