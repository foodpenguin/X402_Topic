// src/workers/exitChallenger.js
// Exit 挑戰服務（規格 v3 §3；F19；TASK-BE-11）
//
// 帳戶發起 Exit 後，在可領取前把它尚未上鏈的債務反映到鏈上：
//   1. 已回報金額的憑證：優先直接送鏈結算（扣的是實際金額 X）。
//   2. 尚未回報的有效圈存：以使用者簽名的 LockAuthorization 挑戰（扣減 maxCap）。
//   3. 已回報但結算一直無法上鏈、且接近可領取時間：同樣以挑戰保護。
//
// 資料來源是 Indexer 鏡像的 ExitRequest（由 ExitRequested／Challenged／Finalized／Cancelled 事件維護），
// 不逐一查詢所有使用者。每個帳戶的憑證分頁處理；送出前逐筆 eth_call 模擬，
// 一筆無效的授權不會讓整批挑戰 revert。挑戰在合約內以 (exitId, macaroonId) 冪等。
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

const CHUNK = 20;
const PAGE = 200;
// 距可領取時間少於此秒數時，已回報但仍未上鏈的憑證也改以挑戰保護
const LATE_MARGIN_SECONDS = 3600;

function evidenceOf(t) {
  return credential.buildEvidence({ chainId: config.chain.chainId, vault: config.chain.contracts.vault, ticket: t });
}

async function challengeAccount(prisma, exit, nowSec) {
  const provider = chain.getProvider();
  const sender = signer.getSender(provider);
  const exitManager = chain.getExitManager(sender);
  const out = { account: exit.account, challenged: 0, invalid: 0 };

  const late = Math.floor(exit.claimableAt.getTime() / 1000) - nowSec < LATE_MARGIN_SECONDS;
  const statuses = late
    ? [{ status: "LOCKED" }, { status: "SETTLED", onChainStatus: { in: ["QUEUED", "SENDING"] } }]
    : [{ status: "LOCKED" }];

  let cursor = null;
  for (;;) {
    const tickets = await prisma.macaroonTicket.findMany({
      where: {
        userAddress: exit.account,
        chainId: config.chain.chainId,
        expiresAt: { gt: exit.requestedAt }, // 發起 Exit 時已到期的圈存不能用於挑戰（合約規則）
        settleDeadline: { gt: new Date(nowSec * 1000) },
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
      if (await exitManager.isChallenged(exit.exitId, t.macaroonIdHash)) continue;
      const ev = evidenceOf(t);
      const auth = eip712.normalizeLockAuth(ev.authorization);
      try {
        await exitManager.challenge.staticCall(exit.account, [auth], [ev.userSignature], [ev.lockAttestation]);
        valid.push({ auth, userSig: ev.userSignature, gatewaySig: ev.lockAttestation, id: t.macaroonId });
      } catch (e) {
        out.invalid++;
        log("info", "exit-challenger", "authorization not challengeable", {
          macaroonId: t.macaroonId,
          reason: e.revert?.name || e.shortMessage || e.message,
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

async function runOnce() {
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
        data: { lastCheckedAt: new Date(), lastError: String(e.shortMessage || e.message).slice(0, 500) },
      });
      log("alert", "exit-challenger", "challenge failed; will retry next round", { account: exit.account, error: e.message });
    }
  }
  return out;
}

const loop = makeLoop("exitChallenger", () => config.workers.exitChallengerMs, runOnce);

module.exports = { ...loop, runOnce, challengeAccount };
