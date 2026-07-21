// src/workers/exitChallenger.js
// Exit 挑戰服務 — 設計文件 §14.4
//
// ⚠️ 這是免信任逃生梯**賽局的另一半**。
//
//   ExitManager 讓使用者能在 Gateway 死亡時取回資金（無人挑戰 → 全額可領）。
//   但同一機制若無人挑戰，使用者也能帶著**未結算的圈存**全額取回 ——
//   損失轉嫁給供應商與平台。
//
//   本服務的存在使賽局完整：
//     誠實使用者 → 無未結算圈存 → 無可挑戰 → 全額取回 ✓
//     惡意使用者 → 有未結算圈存 → 被扣減至應得金額 ✓
//     Gateway 死亡 → 本服務同時死亡 → 無人挑戰 → 使用者全額取回 ✓（正確）
//
// 挑戰證據: 簽發當下保存的 LockAuthorization + 使用者簽名 + Gateway 附署。
//   Gateway 無法偽造 —— 挑戰必須附使用者本人的 ECDSA 簽名。
//
// SLA: 必須在 claimableAt 前完成挑戰（EXIT_WINDOW 48h，扣除 Macaroon TTL 後
//      實質有 47 小時）。本服務需高可用部署 + 監控（§14.4）。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const chain = require("../chain");
const signer = require("../signer");
const eip712 = require("../core/eip712");

const EXIT_MANAGER_ABI = [
  "function getExit(address) view returns (tuple(uint256 exitId, uint256 amount, uint256 claimable, uint256 requestedAt, uint256 claimableAt, uint8 status))",
  "function challenge(address account, tuple(address user,address provider,bytes32 macaroonId,uint256 maxCap,uint256 chainId,uint256 expiresAt,uint256 nonce)[] auths, bytes[] userSigs, bytes[] gatewaySigs)",
  "function isChallenged(uint256 exitId, bytes32 macaroonId) view returns (bool)",
  "event ExitRequested(address indexed account, uint256 indexed exitId, uint256 amount, uint256 claimableAt)",
];

const STATUS_ACTIVE = 1; // IExitManager.ExitStatus.ACTIVE
const POLL_MS = Number(process.env.EXIT_CHALLENGER_POLL_MS || 60000);
// 挑戰截止前的安全邊際：留時間給交易上鏈與失敗重試
const SAFETY_MARGIN_SECONDS = Number(process.env.EXIT_CHALLENGE_MARGIN || 3600);

let _running = false;
let _timer = null;

function getExitManager(runner) {
  const addr = config.chain.contracts.exitManager;
  if (!addr) return null;
  return new ethers.Contract(addr, EXIT_MANAGER_ABI, runner || chain.getProvider());
}

/**
 * 蒐集可用於挑戰的圈存承諾
 *
 * 條件（必須與 ExitManager.challenge 的鏈上驗證一致，否則交易會 revert）:
 *   1. auth.user == 被挑戰帳戶
 *   2. auth.expiresAt > exit.requestedAt   （發起時仍有效的圈存才算數）
 *   3. 具備完整雙簽（歷史憑證若無簽名則無法挑戰）
 *   4. 尚未結算 —— 已結算的圈存已透過 postSettlementBatch 反映於鏈上餘額，
 *      再挑戰等於重複扣減
 */
async function collectChallengeEvidence(account, requestedAt) {
  const rows = await getPrisma().macaroonTicket.findMany({
    where: {
      userAddress: account,
      // 只有仍圈存中的憑證代表「錢還沒真正付掉」
      status: "LOCKED",
      expiresAt: { gt: new Date(Number(requestedAt) * 1000) },
      userLockSignature: { not: null },
      gatewayAttestation: { not: null },
    },
    select: {
      macaroonId: true,
      providerAddress: true,
      maxCapAmount: true,
      chainId: true,
      expiresAt: true,
      lockNonce: true,
      userLockSignature: true,
      gatewayAttestation: true,
    },
    take: 100, // 單筆交易的 gas 上限考量
  });

  const auths = [];
  const userSigs = [];
  const gatewaySigs = [];

  for (const r of rows) {
    auths.push({
      user: ethers.getAddress(account),
      provider: ethers.getAddress(r.providerAddress),
      macaroonId: eip712.macaroonIdToBytes32(r.macaroonId),
      maxCap: r.maxCapAmount,
      chainId: BigInt(r.chainId),
      expiresAt: BigInt(Math.floor(r.expiresAt.getTime() / 1000)),
      nonce: r.lockNonce ?? 0n,
    });
    userSigs.push(r.userLockSignature);
    gatewaySigs.push(r.gatewayAttestation);
  }

  return { auths, userSigs, gatewaySigs, macaroonIds: rows.map((r) => r.macaroonId) };
}

/**
 * 對單一 exit 提交挑戰
 * @returns {Promise<{action:string, [k:string]:any}>}
 */
async function challengeExit(account) {
  const provider = chain.getProvider();
  if (!provider) return { action: "skipped", reason: "no_rpc" };

  const em = getExitManager();
  if (!em) return { action: "skipped", reason: "no_exit_manager" };

  const exitReq = await em.getExit(account);
  if (Number(exitReq.status) !== STATUS_ACTIVE) {
    return { action: "skipped", reason: "not_active" };
  }
  if (exitReq.claimable === 0n) {
    return { action: "skipped", reason: "nothing_left_to_challenge" };
  }

  const now = Math.floor(Date.now() / 1000);
  if (now >= Number(exitReq.claimableAt)) {
    // 已過挑戰期 —— 鏈上會 revert。此處記錄為**錯過 SLA**，屬營運事故
    console.error(
      JSON.stringify({
        level: "alert",
        type: "exit_challenge_window_missed",
        account,
        exitId: exitReq.exitId.toString(),
        claimableAt: Number(exitReq.claimableAt),
        hint: "挑戰期已過，未結算圈存將由使用者取回。檢查挑戰服務可用性（§14.4 SLA）",
      })
    );
    return { action: "missed", exitId: exitReq.exitId.toString() };
  }

  const evidence = await collectChallengeEvidence(account, exitReq.requestedAt);
  if (evidence.auths.length === 0) {
    return { action: "no_evidence", note: "使用者無未結算圈存，全額取回為正確結果" };
  }

  // 過濾已挑戰過的（鏈上冪等，但先過濾可省 gas）
  const fresh = { auths: [], userSigs: [], gatewaySigs: [], macaroonIds: [] };
  for (let i = 0; i < evidence.auths.length; i++) {
    const already = await em.isChallenged(exitReq.exitId, evidence.auths[i].macaroonId);
    if (!already) {
      fresh.auths.push(evidence.auths[i]);
      fresh.userSigs.push(evidence.userSigs[i]);
      fresh.gatewaySigs.push(evidence.gatewaySigs[i]);
      fresh.macaroonIds.push(evidence.macaroonIds[i]);
    }
  }
  if (fresh.auths.length === 0) {
    return { action: "already_challenged", count: evidence.auths.length };
  }

  // 以結算入帳金鑰送交易（挑戰不涉及資金移動，用最低權限的那把）
  const wallet = signer.getSettlementSigner(provider);
  const emWrite = getExitManager(wallet);

  const tx = await emWrite.challenge(
    account,
    fresh.auths.map((a) => [a.user, a.provider, a.macaroonId, a.maxCap, a.chainId, a.expiresAt, a.nonce]),
    fresh.userSigs,
    fresh.gatewaySigs
  );
  const receipt = await tx.wait();

  const total = fresh.auths.reduce((s, a) => s + a.maxCap, 0n);
  console.log(
    JSON.stringify({
      level: "info",
      type: "exit_challenged",
      account,
      exitId: exitReq.exitId.toString(),
      challengedAmount: total.toString(),
      macaroonCount: fresh.auths.length,
      txHash: receipt.hash,
    })
  );

  return { action: "challenged", txHash: receipt.hash, amount: total.toString(), count: fresh.auths.length };
}

/**
 * 掃描所有進行中的 exit
 *
 * 資料來源: 監聽 ExitRequested 事件會有遺漏風險（服務重啟期間的事件）。
 * 改為**主動查詢**近期有圈存活動的帳戶 —— 這些才是需要挑戰的對象。
 * 完全無圈存紀錄的帳戶即使 exit 也無可挑戰，不需檢查。
 */
async function runOnce() {
  const em = getExitManager();
  if (!em) return { skipped: true, reason: "no_exit_manager" };

  // 候選帳戶: 曾有 LOCKED 或近期結算過的使用者
  const candidates = await getPrisma().macaroonTicket.findMany({
    where: {
      OR: [
        { status: "LOCKED" },
        { settledAt: { gt: new Date(Date.now() - 72 * 3600 * 1000) } },
      ],
    },
    select: { userAddress: true },
    distinct: ["userAddress"],
    take: 500,
  });

  const results = [];
  for (const c of candidates) {
    try {
      const r = await challengeExit(ethers.getAddress(c.userAddress));
      if (r.action === "challenged" || r.action === "missed") {
        results.push({ account: c.userAddress, ...r });
      }
    } catch (e) {
      console.error(
        JSON.stringify({
          level: "error",
          type: "exit_challenge_failed",
          account: c.userAddress,
          error: e.message,
          hint: "挑戰交易失敗；下一輪會重試（鏈上冪等，重複挑戰安全）",
        })
      );
    }
  }

  return { checked: candidates.length, actions: results };
}

async function start() {
  if (!config.chain.contracts.exitManager) {
    console.warn(
      JSON.stringify({
        level: "warn",
        msg: "exitChallenger 未啟動：EXIT_MANAGER_ADDRESS 未設定",
        hint: "ExitManager 已部署但無挑戰服務時，使用者可帶未結算圈存 exit",
      })
    );
    return;
  }

  _running = true;
  const loop = async () => {
    if (!_running) return;
    try {
      await runOnce();
    } catch (e) {
      console.error(JSON.stringify({ level: "error", type: "exit_challenger_error", error: e.message }));
    }
    _timer = setTimeout(loop, POLL_MS);
  };
  loop();

  console.log(
    JSON.stringify({
      level: "info",
      msg: "exitChallenger started",
      pollMs: POLL_MS,
      safetyMarginSeconds: SAFETY_MARGIN_SECONDS,
    })
  );
}

function stop() {
  _running = false;
  if (_timer) clearTimeout(_timer);
}

module.exports = { start, stop, runOnce, challengeExit, collectChallengeEvidence, getExitManager };
