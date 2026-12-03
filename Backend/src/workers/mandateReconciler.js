// src/workers/mandateReconciler.js
// 支出委託的已用額度對帳（AGENT_MANDATE_PLAN_2026-12 第 5.1 節；AC-13、AC-14）
//
// SpendingMandate.used 是鏈上 mandateSpent 的鏡像，只由 Indexer 依 DelegatedSettlementApplied.spentAfter 更新。
// 這個 worker 用鏈上的值核對它，抓出鏡像與鏈不一致（漏事件、資料庫回溯、處理器缺陷）：
//
//   - 只在 Indexer 沒有缺口時比對（沒有死信、appliedBlock = scannedBlock）；有缺口時 scannedBlock 會誤判已同步，差異也是預期的。
//   - 讀鏈上 mandateSpent「在 appliedBlock 的值」，不讀 latest：鏡像只反映到 appliedBlock。
//     同一個 REPEATABLE READ 快照裡同時讀 scannedBlock、已套用事件的最高區塊與委託列；最高區塊大於 scannedBlock 代表 Indexer
//     正在一輪的中途（鏡像含 scannedBlock 之後的事件），這一輪不比對（不誤報；做法同 reconciliation.js）。
//   - 鏈上 > 鏡像：以較大者為準（used 改為鏈上值，只增不減）、暫停該委託的簽發（pausedReason）並告警；
//     同時為擁有者開 ReconciliationHold(MANDATE_LEDGER_BEHIND)（見下）。
//   - 鏡像 > 鏈上：同樣暫停並告警，但不自動調低（鏡像多算只會讓簽發更保守；原因要人查）。
//   - 相符：清除「由本 worker 設定」的 pausedReason（前綴 reconciler:；簽發端自己設的原因不碰）。
//   - 只動委託列，不鎖任何帳戶列（全域鎖順序：憑證列 → 帳戶列 → 委託列 → advisory lock；本 worker 只取委託列，所以不會形成環）。
//   - 讀不到鏈上值（RPC 錯誤）的委託這一輪略過：未知不等於相符，也不解除任何暫停。
//
// 帳本回溯的保護（R4-M-6，AC-13，低優先）：偵測到「鏈上 > 鏡像」，代表 Gateway 的帳本落後鏈（例如還原了舊的 PostgreSQL 備份）。
// 已簽發的憑證（供應商手上有，最長到 expiresAt + 4 小時還能結算）在表裡可能不存在，額度占用會低估。為該擁有者開
// ReconciliationHold(kind = MANDATE_LEDGER_BEHIND)：簽發端見到這個 hold 就不得簽發委託憑證。解除條件有兩個，都要成立：
// 該擁有者的所有委託這一輪都對帳相符，而且距離最近一次偵測已超過 MAX_MACAROON_TTL + 4 小時（讓未知憑證的結算期限過去）。

"use strict";

const { config } = require("../core/config");
const clock = require("../core/clock");
const { getPrisma, audit } = require("../core/db");
const chain = require("../chain");
const { stateId } = require("../indexer/status");
const mandates = require("../indexer/mandates");
const { MAX_MACAROON_TTL, REVOKE_GRACE } = require("../../sdk/common/mandate");
const { makeLoop, log } = require("./loop");

/** 由本 worker 設定的 pausedReason 前綴：只有它能清除這類原因 */
const PAUSE_PREFIX = "reconciler:";
const PAUSE = { CHAIN_AHEAD: `${PAUSE_PREFIX}chain_ahead`, MIRROR_AHEAD: `${PAUSE_PREFIX}mirror_ahead` };
/** 帳本落後鏈時開的 ReconciliationHold 種類（簽發端據此停止委託簽發） */
const HOLD_KIND = "MANDATE_LEDGER_BEHIND";
/** 結算總期間（GRACE + SELF_SETTLE_WINDOW）；協議參數尚未載入時的預設 */
const DEFAULT_SETTLE_SPAN = 4 * 3600;

function settleSpanSec() {
  try {
    return chain.getParams().settleSpan;
  } catch {
    return DEFAULT_SETTLE_SPAN;
  }
}

/** 解除 hold 之前要等的時間（秒）：MAX_MACAROON_TTL + 4 小時 */
function holdQuietSec() {
  return Number(MAX_MACAROON_TTL) + 4 * 3600;
}

/**
 * 這份委託還需不需要對帳：仍可能有結算進來（到期或撤銷界線之後再加上結算總期間之內），或有本 worker 設的暫停待清。
 * 已完全過期的委託鏈上額度不會再變，不必每輪都讀鏈。
 */
function isLive(m, nowSec, settleSpan) {
  if (m.pausedReason && m.pausedReason.startsWith(PAUSE_PREFIX)) return true;
  const tail = MAX_MACAROON_TTL + BigInt(settleSpan);
  const now = BigInt(nowSec);
  if (m.revokedAt !== null && m.revokedAt + tail + REVOKE_GRACE < now) return false; // 撤銷界線之後的憑證已不可能再結算
  return m.expiresAt !== null && m.expiresAt + tail >= now;
}

/** 同一個快照：進度、已套用事件的最高區塊、死信數量與已登記的委託 */
async function snapshot(prisma) {
  return prisma.$transaction(
    async (tx) => {
      const state = await tx.indexerState.findUnique({ where: { id: stateId() } });
      const applied = await tx.processedEvent.aggregate({ where: { chainId: config.chain.chainId, status: "APPLIED" }, _max: { blockNumber: true } });
      const dead = await tx.processedEvent.count({ where: { chainId: config.chain.chainId, status: "DEAD" } });
      const rows = await tx.spendingMandate.findMany({ where: { chainId: config.chain.chainId, registered: true } });
      return { state, maxApplied: applied._max.blockNumber, dead, rows };
    },
    { isolationLevel: "RepeatableRead" }
  );
}

/**
 * 一輪對帳
 * @param {object} [opts]
 * @param {object} [opts.vault] 唯讀 Vault（測試注入）；預設 chain.getVault()
 */
async function runOnce({ vault = chain.getVault() } = {}) {
  const prisma = getPrisma();
  const out = { block: null, checked: 0, matched: 0, chainAhead: [], mirrorAhead: [], unknown: 0, cleared: 0, skipped: null, holds: { opened: 0, refreshed: 0, cleared: 0 } };

  const snap = await snapshot(prisma);
  if (!snap.state) {
    out.skipped = "indexer has not reported any progress";
    return out;
  }
  if (snap.dead > 0) {
    // 有死信：appliedBlock 停在缺口之前，scannedBlock 不代表已套用；差異是預期的，不比對（缺口本身已讓相關帳戶停止簽發）
    out.skipped = `indexer has ${snap.dead} unprocessed event(s); mirror is not comparable`;
    return out;
  }
  if (snap.maxApplied !== null && snap.maxApplied > snap.state.scannedBlock) {
    out.skipped = "indexer is in the middle of a round; comparison skipped";
    return out;
  }
  if (!vault) {
    out.skipped = "chain is not configured";
    return out;
  }
  const block = Number(snap.state.scannedBlock); // 沒有死信：appliedBlock = scannedBlock
  out.block = block;

  const now = clock.nowSec();
  const span = settleSpanSec();
  const behindOwners = new Map(); // owner → [{ mandateHash, chain, mirror }]
  const unknownOwners = new Set();
  let anyBehind = false;

  for (const row of snap.rows) {
    const m = mandates.plainMandate(row);
    if (!isLive(m, now, span)) continue;
    out.checked++;

    // 讀不到時再試一次：一次的 RPC 失誤不該讓這份委託整輪沒對到
    let chainSpent = await mandates.readSpent(vault, m.mandateHash, block);
    if (chainSpent === null) chainSpent = await mandates.readSpent(vault, m.mandateHash, block);
    if (chainSpent === null) {
      out.unknown++;
      unknownOwners.add(m.ownerAddress);
      continue;
    }

    if (chainSpent > m.used) {
      out.chainAhead.push({ mandateHash: m.mandateHash, chain: chainSpent.toString(), mirror: m.used.toString() });
      anyBehind = true;
      if (!behindOwners.has(m.ownerAddress)) behindOwners.set(m.ownerAddress, []);
      behindOwners.get(m.ownerAddress).push({ mandateHash: m.mandateHash, chain: chainSpent.toString(), mirror: m.used.toString() });
      // GREATEST：期間 Indexer 套用了更新的事件時不會被這次的值蓋回去
      await prisma.$executeRawUnsafe(
        `UPDATE "SpendingMandate" SET "used" = GREATEST("used", $2::numeric), "pausedReason" = $3, "updatedAt" = now() WHERE "mandateHash" = $1`,
        m.mandateHash,
        chainSpent.toString(),
        PAUSE.CHAIN_AHEAD
      );
      if (m.pausedReason !== PAUSE.CHAIN_AHEAD) {
        log("alert", "mandate-reconciler", "on-chain mandate spent is ahead of the mirror; mirror raised to the chain value and issuance paused", {
          mandateHash: m.mandateHash,
          owner: m.ownerAddress,
          chain: chainSpent,
          mirror: m.used,
          block,
        });
        await audit(prisma, {
          action: "MANDATE_MIRROR_BEHIND_CHAIN",
          actorRole: "system",
          targetId: m.mandateHash,
          targetType: "SpendingMandate",
          details: { chain: chainSpent, mirror: m.used, block },
        });
      }
    } else if (chainSpent < m.used) {
      out.mirrorAhead.push({ mandateHash: m.mandateHash, chain: chainSpent.toString(), mirror: m.used.toString() });
      await prisma.$executeRawUnsafe(`UPDATE "SpendingMandate" SET "pausedReason" = $2, "updatedAt" = now() WHERE "mandateHash" = $1`, m.mandateHash, PAUSE.MIRROR_AHEAD);
      if (m.pausedReason !== PAUSE.MIRROR_AHEAD) {
        log("alert", "mandate-reconciler", "mirrored mandate spent is ahead of the chain; issuance paused (the mirror is not lowered automatically)", {
          mandateHash: m.mandateHash,
          owner: m.ownerAddress,
          chain: chainSpent,
          mirror: m.used,
          block,
        });
        await audit(prisma, {
          action: "MANDATE_MIRROR_AHEAD_OF_CHAIN",
          actorRole: "system",
          targetId: m.mandateHash,
          targetType: "SpendingMandate",
          details: { chain: chainSpent, mirror: m.used, block },
        });
      }
    } else {
      out.matched++;
      // 只清除本 worker 設定的暫停；簽發端或人工設的原因維持原樣
      const r = await prisma.$executeRawUnsafe(
        `UPDATE "SpendingMandate" SET "pausedReason" = NULL, "updatedAt" = now() WHERE "mandateHash" = $1 AND "pausedReason" LIKE $2`,
        m.mandateHash,
        `${PAUSE_PREFIX}%`
      );
      if (r > 0) {
        out.cleared += r;
        log("info", "mandate-reconciler", "mandate mirror matches the chain again; issuance pause cleared", { mandateHash: m.mandateHash, block });
      }
    }
  }

  await updateHolds(prisma, out, { behindOwners, unknownOwners, anyBehind, block, now });
  return out;
}

/**
 * 依這一輪的結果開啟、更新或解除 MANDATE_LEDGER_BEHIND（每個擁有者最多一個未解除的 hold；'*' 由人工開啟時同樣依下列條件解除）：
 *   - 擁有者有鏈上 > 鏡像的委託：開啟（已有就更新 lastBehindAt 與清單）。
 *   - 解除：這一輪該擁有者的委託全部讀得到而且沒有再落後，而且距 lastBehindAt 超過 MAX_MACAROON_TTL + 4 小時。
 *     '*' 的 hold 要求這一輪全部委託都讀得到、沒有任何落後。
 */
async function updateHolds(prisma, out, { behindOwners, unknownOwners, anyBehind, block, now }) {
  const chainId = config.chain.chainId;
  const nowDate = new Date(now * 1000);

  for (const [owner, list] of behindOwners) {
    const detail = { block, lastBehindAt: nowDate.toISOString(), mandates: list, clearAfterSeconds: holdQuietSec() };
    try {
      await prisma.reconciliationHold.create({ data: { chainId, account: owner, kind: HOLD_KIND, detail } });
      out.holds.opened++;
      log("alert", "mandate-reconciler", "mandate issuance paused for an owner: the ledger is behind the chain", { owner, kind: HOLD_KIND, mandates: list.length });
    } catch (e) {
      if (e.code !== "P2002") throw e;
      // 已有未解除的 hold：刷新最近一次偵測的時間（解除時間重新起算）
      await prisma.reconciliationHold.updateMany({ where: { chainId, account: owner, kind: HOLD_KIND, clearedAt: null }, data: { detail } });
      out.holds.refreshed++;
    }
  }

  const open = await prisma.reconciliationHold.findMany({ where: { chainId, kind: HOLD_KIND, clearedAt: null } });
  for (const h of open) {
    const behindNow = h.account === "*" ? anyBehind : behindOwners.has(h.account);
    const unknownNow = h.account === "*" ? unknownOwners.size > 0 : unknownOwners.has(h.account);
    if (behindNow || unknownNow) continue;
    const last = Date.parse(h.detail?.lastBehindAt || h.detectedAt.toISOString());
    const quiet = Number(h.detail?.clearAfterSeconds ?? holdQuietSec());
    if (now * 1000 - last < quiet * 1000) continue; // 未知憑證的結算期限還沒過
    const r = await prisma.reconciliationHold.updateMany({ where: { id: h.id, clearedAt: null }, data: { clearedAt: new Date() } });
    out.holds.cleared += r.count;
    if (r.count > 0) log("info", "mandate-reconciler", "mandate issuance resumed for an owner", { owner: h.account, kind: HOLD_KIND });
  }
}

const loop = makeLoop("mandateReconciler", () => config.workers.mandateReconcilerMs || config.workers.reconciliationMs, () => runOnce());

module.exports = { ...loop, runOnce, isLive, HOLD_KIND, PAUSE, PAUSE_PREFIX };
