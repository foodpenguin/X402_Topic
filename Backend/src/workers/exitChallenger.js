// src/workers/exitChallenger.js
// Exit 挑戰服務（規格 v3 §3；F19；TASK-BE-11）
//
// 帳戶發起 Exit 後，在可領取前把它尚未上鏈的債務反映到鏈上：
//   1. 已回報金額的憑證：立即送鏈結算（扣的是實際金額 X）。
//   2. 結算期限不早於可領取時間的憑證（領取當下債務仍可能未結算）：以使用者簽名的
//      LockAuthorization 挑戰，在 Vault 保留 maxCap。合約只接受這類憑證。
//
// 發起 Exit 前簽發的一般憑證（TTL ≤ 1 小時）結算期限必然早於可領取時間：到領取時不是已上鏈扣款
// 就是已消滅，不需要也不能挑戰。因此正常情況下本服務只做第 1 項；第 2 項只會在 Gateway 於
// Exit 發起很久之後仍簽發了憑證時出現（例如當時 Indexer 鏡像嚴重落後）。
//
// 資料來源是 Indexer 鏡像的 ExitRequest（由 ExitRequested／Challenged／Finalized／Cancelled 事件維護），
// 不逐一查詢所有使用者。每個帳戶的憑證分頁處理；送出前逐筆 eth_call 模擬，
// 一筆無效的授權不會讓整批挑戰 revert。挑戰在合約內以 (exitId, macaroonId) 冪等。
//
// 支出委託的憑證（委派金鑰簽名，AGENT_MANDATE_PLAN_2026-12 第 4.6 節；審計 20261203 第 2、3 項後的規則）：
// 合約接受它們走同一個 challenge()（ABI 不變），保留額與擁有者本人簽的憑證完全相同：每張保留全額 maxCap，
// 沒有委託層級的額度上限（不再有 getOutstandingByMandate，也沒有 quota 略過）。只有兩種情形會被略過
// （不 revert、不記帳，只發 MandateChallengeSkipped）：
//   - why = 1：委託已撤銷，而且這張憑證超出撤銷界線（之後必定結算不了）；
//   - why = 3：委託額度已用完（spent >= totalCap，之後結算不了任何委派憑證）。
// 靜態檢查不過（簽名者不是登記的委派金鑰、超過單張上限、期限超出委託範圍）合約會 revert，本服務視為無效。
// 所以本服務對委託憑證：送出前先以 Vault.delegatedChallengeView 預測，預期被略過的不送（不浪費 gas，也不重複發略過事件）。
// 預測與鏈上不符（競態）而被略過時，下一輪的 isChallenged 仍是 false，同樣會重試。
//
// 本服務不釋放挑戰：已結算或已過期的挑戰只是讓帳戶的可領取額度偏低（finalizeExit 以可用餘額扣掉仍有效的保留額），
// 與債務保護無關；任何人（含帳戶本人）都可以呼叫 ExitManager.releaseChallenges 釋放。額度用完的委託不會提早釋放
// （Vault.mandateReleasable 只在「已撤銷且超出界線」時為真）。
//
// 本服務未執行時，使用者可帶著未結算圈存全額 Exit —— 這是部署 ExitManager 的前提條件之一。

"use strict";

const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const eip712 = require("../core/eip712");
const credential = require("../core/credential");
const signer = require("../signer");
const chain = require("../chain");
const settlementPoster = require("./settlementPoster");
const { makeLoop, withSender, log } = require("./loop");
const { shortMessage } = require("../../sdk/common/redact");
const abis = require("../chain/abis");

const CHUNK = 20;
const PAGE = 200;

function evidenceOf(t) {
  return credential.buildEvidence({ chainId: config.chain.chainId, vault: config.chain.contracts.vault, ticket: t });
}

/**
 * 委託憑證的挑戰預測（與合約 _challengeOne 同一個順序）。
 * @returns {Promise<{kind: 'ok'|'invalid'|'skip', why?: number, reason?: string}>}
 *   ok：預期會被接受（保留全額 maxCap）；invalid：靜態檢查不過（合約會 revert）；
 *   skip：永久略過（why 1 撤銷超出界線、why 3 額度用完）
 */
async function predictDelegated(vault, auth, userSig) {
  const dv = await vault.delegatedChallengeView(auth, userSig);
  if (Number(dv.reason) !== 0) return { kind: "invalid", reason: abis.SETTLEMENT_REJECT_REASON[Number(dv.reason)] || String(dv.reason) };
  if (dv.revokedBeyondBound) return { kind: "skip", why: 1 };
  if (dv.exhausted) return { kind: "skip", why: 3 };
  return { kind: "ok" };
}

/**
 * 一輪挑戰：挑出尚未挑戰、可挑戰的憑證並送出。
 * @returns {Promise<{challenged: number, invalid: number, skipped: number}>}
 */
async function challengePass(prisma, exit, exitManager, vault) {
  const out = { challenged: 0, invalid: 0, skipped: 0 };
  const statuses = [{ status: "LOCKED" }, { status: "SETTLED", onChainStatus: { in: ["QUEUED", "SENDING"] } }];

  let cursor = null;
  for (;;) {
    const tickets = await prisma.macaroonTicket.findMany({
      where: {
        userAddress: exit.account,
        chainId: config.chain.chainId,
        // 合約規則：只有結算期限不早於可領取時間的圈存可用於挑戰
        settleDeadline: { gte: exit.claimableAt },
        OR: statuses,
      },
      orderBy: { macaroonId: "asc" },
      take: PAGE,
      ...(cursor ? { cursor: { macaroonId: cursor }, skip: 1 } : {}),
    });
    if (tickets.length === 0) break;
    cursor = tickets[tickets.length - 1].macaroonId;

    // 逐筆模擬，排除已挑戰、已結算或簽名無效者
    const valid = [];
    for (const t of tickets) {
      // 委託憑證已被鏈上或預檢以永久原因拒絕（11、12、14、15、16；與 settlementPoster 的 selectCandidates 同一份清單）：委託的內容不可變，
      // 已用額度與撤銷只增不減，它永遠結算不了。挑戰會白白保留全額 maxCap 到 settleDeadline，所以不挑戰。13（尚未生效）與餘額不足是暫時的，
      // 仍要挑戰。放在程式裡過濾而不是 Prisma 的 NOT：lastRejectReason 為 NULL 時 SQL 的 NOT (… AND NULL) 是 NULL，會把整列誤排除
      if (t.mandateHash && t.lastRejectReason != null && settlementPoster.PERMANENT_MANDATE_REASONS.includes(Number(t.lastRejectReason))) {
        out.skipped++;
        log("info", "exit-challenger", "delegated credential permanently unsettleable; not challenged", {
          macaroonId: t.macaroonId,
          mandateHash: t.mandateHash,
          reason: abis.SETTLEMENT_REJECT_REASON[Number(t.lastRejectReason)] || String(t.lastRejectReason),
        });
        continue;
      }
      if (await exitManager.isChallenged(exit.exitId, t.macaroonIdHash)) continue;
      const ev = evidenceOf(t);
      const auth = eip712.normalizeLockAuth(ev.authorization);
      try {
        if (t.mandateHash) {
          const p = await predictDelegated(vault, auth, ev.userSignature);
          if (p.kind === "invalid") {
            out.invalid++;
            log("info", "exit-challenger", "delegated authorization not challengeable", { macaroonId: t.macaroonId, mandateHash: t.mandateHash, reason: p.reason });
            continue;
          }
          if (p.kind === "skip") {
            out.skipped++;
            log("info", "exit-challenger", "delegated challenge would be skipped by the contract; not sent", { macaroonId: t.macaroonId, mandateHash: t.mandateHash, why: p.why });
            continue;
          }
        }
        await exitManager.challenge.staticCall(exit.account, [auth], [ev.userSignature], [ev.lockAttestation]);
        valid.push({ auth, userSig: ev.userSignature, gatewaySig: ev.lockAttestation, id: t.macaroonId });
      } catch (e) {
        out.invalid++;
        log("info", "exit-challenger", "authorization not challengeable", {
          macaroonId: t.macaroonId,
          reason: e.revert?.name || shortMessage(e),
        });
      }
    }

    for (let i = 0; i < valid.length; i += CHUNK) {
      const chunk = valid.slice(i, i + CHUNK);
      const tx = await exitManager.challenge(
        exit.account,
        chunk.map((c) => c.auth),
        chunk.map((c) => c.userSig),
        chunk.map((c) => c.gatewaySig)
      );
      const receipt = await tx.wait(1, config.settlement.txTimeoutMs);
      if (!receipt || receipt.status !== 1) throw new Error(`challenge tx failed: ${tx.hash}`);
      out.challenged += chunk.length;
      log("info", "exit-challenger", "challenge submitted", {
        account: exit.account,
        exitId: exit.exitId,
        count: chunk.length,
        txHash: tx.hash,
      });
    }
    if (tickets.length < PAGE) break;
  }
  return out;
}

async function challengeAccount(prisma, exit, nowSec) {
  const provider = chain.getProvider();
  const sender = signer.getSender(provider);
  const exitManager = chain.getExitManager(sender);
  const vault = chain.getVault(sender);

  if (Math.floor(exit.claimableAt.getTime() / 1000) <= nowSec) return { account: exit.account, challenged: 0, invalid: 0, skipped: 0 }; // 挑戰期已過

  const pass = await challengePass(prisma, exit, exitManager, vault);
  return { account: exit.account, ...pass };
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.urgentOnly] 只做第 1 步（已回報的債務立即結算上鏈）：不送挑戰。
 *   給需要「現在就把已回報的債務推上鏈」的呼叫端（例如 Exit 剛發起）；定時迴圈不帶參數，做全部。
 */
async function runOnce({ urgentOnly = false } = {}) {
  const prisma = getPrisma();
  const exits = await prisma.exitRequest.findMany({
    where: { chainId: config.chain.chainId, status: "ACTIVE" },
    orderBy: { claimableAt: "asc" },
  });
  const out = { exits: exits.length, challenged: 0, errors: 0, urgentSettled: 0 };
  if (exits.length === 0) return out;

  // 1. 已回報的債務優先以結算上鏈（金額精確）
  try {
    const r = await settlementPoster.runOnce({ urgentOnly: true });
    out.urgentSettled = r.sent;
  } catch (e) {
    out.errors++;
    log("error", "exit-challenger", "urgent settlement failed", { error: e.message });
  }
  if (urgentOnly) return out;

  // 2. 其餘以挑戰保護
  const head = await chain.getProvider().getBlock("latest");
  for (const exit of exits) {
    try {
      const r = await withSender(() => challengeAccount(prisma, exit, head.timestamp));
      out.challenged += r.challenged;
      await prisma.exitRequest.update({ where: { id: exit.id }, data: { lastCheckedAt: new Date(), lastError: null } });
    } catch (e) {
      out.errors++;
      await prisma.exitRequest.update({
        where: { id: exit.id },
        data: { lastCheckedAt: new Date(), lastError: shortMessage(e).slice(0, 500) },
      });
      log("alert", "exit-challenger", "challenge failed; will retry next round", { account: exit.account, error: e.message });
    }
  }
  return out;
}

const loop = makeLoop("exitChallenger", () => config.workers.exitChallengerMs, () => runOnce());

module.exports = { ...loop, runOnce, challengeAccount, predictDelegated };
