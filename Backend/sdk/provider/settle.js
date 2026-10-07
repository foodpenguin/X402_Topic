// sdk/provider/settle.js
// 供應商自行送鏈結算（規格 v3 §3 階段二；D14）。只需要一個 RPC、保存的證據包與付 gas 的金鑰；不需要 Gateway 在線。
//
// 時間規則由合約強制，這裡只是事先檢查並說明原因：
//   now ≤ expiresAt + SETTLEMENT_GRACE              需要 Gateway 的結算附署
//   之後到 expiresAt + GRACE + SELF_SETTLE_WINDOW    不需要結算附署
//   更晚                                             不能再結算

"use strict";

const { ethers } = require("ethers");
const { toSettlementItem } = require("../common/credential");

const VAULT_ABI = [
  "function SETTLEMENT_GRACE() view returns (uint256)",
  "function SELF_SETTLE_WINDOW() view returns (uint256)",
  "function isSettled(bytes32) view returns (bool)",
  "function postSettlement(tuple(tuple(address user, address provider, bytes32 macaroonId, uint256 maxCap, uint256 chainId, uint256 expiresAt, uint256 nonce) auth, bytes userSig, bytes lockAttestation, tuple(bytes32 macaroonId, uint256 actualAmount, uint256 reportedAt) report, bytes providerSig, bytes settlementAttestation)[] items) returns (uint256 applied, uint256 rejected)",
  "event SettlementItemApplied(bytes32 indexed macaroonId, address indexed user, address indexed provider, uint256 amount, uint256 fee)",
  "event SettlementItemRejected(bytes32 indexed macaroonId, address indexed user, uint8 reason)",
];

const REJECT_REASONS = {
  1: "ALREADY_SETTLED",
  2: "MACAROON_MISMATCH",
  3: "INVALID_AMOUNT",
  4: "WRONG_CHAIN",
  5: "INVALID_USER_SIG",
  6: "INVALID_LOCK_ATTESTATION",
  7: "INVALID_PROVIDER_SIG",
  8: "DEADLINE_PASSED",
  9: "INVALID_SETTLEMENT_ATTESTATION",
  10: "INSUFFICIENT_BALANCE",
};

// 略過的原因中，會改變會話最終狀態的兩種（供應商的 store 依此標記「已在鏈上結算」或「已逾期」）
const SKIP = {
  ALREADY_SETTLED: "already settled on-chain",
  DEADLINE_PASSED: "settlement deadline has passed",
};

/**
 * @param {object} p
 * @param {import('ethers').Signer} p.wallet     付 gas 的帳戶（已連上 RPC）。不必是供應商本人：任何人都能代送已簽好的證據
 * @param {object[]} p.evidences                  證據包（x402-evidence-v3）；必須屬於同一個 Vault
 * @param {boolean} [p.dryRun]
 * @param {object} [p.vaultAbi]                   完整的 Vault ABI（用來解析事件）；省略時使用上面的最小 ABI
 * @returns {Promise<{vault, chainId, dryRun, items, posted, tx, applied, rejected}>}
 */
async function selfSettle({ wallet, evidences, dryRun = false, vaultAbi }) {
  if (!evidences || evidences.length === 0) throw new Error("no evidence found");
  const provider = wallet.provider;
  const { chainId } = await provider.getNetwork();
  const vaultAddr = evidences[0].vault;
  for (const e of evidences) {
    if (Number(e.chainId) !== Number(chainId)) throw new Error(`evidence is for chain ${e.chainId}, RPC is chain ${chainId}`);
    if (ethers.getAddress(e.vault) !== ethers.getAddress(vaultAddr)) throw new Error("evidence bundles refer to different vaults");
  }

  const vault = new ethers.Contract(vaultAddr, vaultAbi || VAULT_ABI, wallet);
  const [grace, selfWindow, head] = await Promise.all([vault.SETTLEMENT_GRACE(), vault.SELF_SETTLE_WINDOW(), provider.getBlock("latest")]);
  const now = BigInt(head.timestamp);

  const items = [];
  const report = [];
  for (const e of evidences) {
    const id = e.macaroonId;
    const expiresAt = BigInt(e.authorization.expiresAt);
    let skip = null;
    if (!e.report || BigInt(e.report.actualAmount) === 0n) skip = "zero or missing report (nothing to settle)";
    else if (await vault.isSettled(id)) skip = SKIP.ALREADY_SETTLED;
    else if (now > expiresAt + grace + selfWindow) skip = SKIP.DEADLINE_PASSED;
    else if (now <= expiresAt + grace && !e.settlementAttestation) {
      skip = `needs Gateway settlement attestation until ${expiresAt + grace} (now ${now}); retry after that`;
    } else {
      const item = toSettlementItem(e);
      const [applied] = await vault.postSettlement.staticCall([item]);
      if (applied !== 1n) skip = "simulation: item would be rejected (check signatures and the user's on-chain balance)";
      else items.push(item);
    }
    report.push({ macaroonId: id, action: skip ? "skip" : "post", reason: skip });
  }

  let tx = null;
  let applied = 0;
  const rejected = [];
  if (items.length > 0 && !dryRun) {
    const sent = await vault.postSettlement(items);
    const receipt = await sent.wait();
    tx = receipt.hash;
    for (const l of receipt.logs) {
      let p;
      try {
        p = vault.interface.parseLog(l);
      } catch {
        continue;
      }
      if (p?.name === "SettlementItemApplied") applied++;
      if (p?.name === "SettlementItemRejected") {
        rejected.push({ macaroonId: p.args.macaroonId, reason: REJECT_REASONS[Number(p.args.reason)] || String(p.args.reason) });
      }
    }
  }
  return { vault: vaultAddr, chainId: Number(chainId), dryRun, items: report, posted: items.length, tx, applied, rejected };
}

module.exports = { selfSettle, REJECT_REASONS, SKIP };
