// src/workers/settlementPoster.js
// 結算代送（規格 v3 §9；D19；TASK-BE-08／BE-09／BE-17）
//
// 把已鏈下結算（SETTLED、onChainStatus = QUEUED）的憑證以 Vault.postSettlement 送上鏈。
// 送出者金鑰沒有任何鏈上特權：合約逐筆驗證使用者簽名、圈存附署、供應商簽名與結算附署。
//
// 交易狀態機（SettlementTx）：
//   PENDING  已在 PG 保存簽名交易、hash、nonce 與項目（尚未廣播，或廣播結果未寫回）
//   SENDING  已廣播；結果未知
//   MINED    已取得收據
//   DROPPED  確認不會被納入（同一 nonce 已被其他交易使用且本交易沒有收據）
//
// 不可違反的規則：
//   - 廣播前先保存簽名交易。廣播後的任何錯誤（逾時、連線中斷、節點回錯）都保持 SENDING，
//     不解除項目、不改帳本；只以收據與 nonce 判定結果。**結果未知不等於未執行。**
//   - 有未判明的交易時不送新批次。
//   - 項目是否入帳只由鏈上事件（Indexer）決定；本 worker 不寫帳本。
//   - 重新排入的項目即使先前其實已上鏈也安全：合約以 macaroonId 去重（ALREADY_SETTLED）。
//   - 提高手續費的替換交易，maxFee 與 tip 都必須至少比前一版高 10%（節點替換交易的最低要求）；做不到就不建立新版本並發出 alert。
//     重送用最新的、沒有被節點以 REPLACEMENT_UNDERPRICED 拒絕的版本（審查 R-3）。
//   - nonce 已被用掉時，判為 DROPPED 之前再查一次所有版本的收據（審查 R-6）：替換版本可能剛好在兩次查詢之間上鏈。
//
// 每次觸發處理多個有界批次直到沒有積壓或達到上限（D19）；Exit 進行中帳戶的項目優先。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const eip712 = require("../core/eip712");
const credential = require("../core/credential");
const signer = require("../signer");
const chain = require("../chain");
const abis = require("../chain/abis");
const { makeLoop, withSender, log } = require("./loop");

const R = { ALREADY_SETTLED: 1, DEADLINE_PASSED: 8, INVALID_SETTLEMENT_ATTESTATION: 9, INSUFFICIENT_BALANCE: 10 };

// 節點替換交易的最低漲幅（geth／op-geth 的 txpool price bump 為 10%）
const MIN_REPLACEMENT_PCT = 10n;

const errText = (e) => `${e?.shortMessage || e?.message || e} ${e?.info?.error?.message || e?.error?.message || ""} ${e?.code || ""}`;

/**
 * 廣播並分類結果：accepted（節點接受，或已在池中）、nonce-used（結果由收據判定）、underpriced（替換交易手續費不足）；
 * 其他錯誤（連線、逾時、節點的其他拒絕）拋出。
 */
async function broadcast(provider, rawTx) {
  try {
    await provider.broadcastTransaction(rawTx);
    return "accepted";
  } catch (e) {
    const t = errText(e);
    if (/replacement transaction underpriced|replacement fee too low|REPLACEMENT_UNDERPRICED/i.test(t)) return "underpriced";
    if (/already known|known transaction|already imported|already in (the )?(mem)?pool/i.test(t)) return "accepted";
    if (/nonce too low|nonce has already been used|NONCE_EXPIRED/i.test(t)) return "nonce-used";
    throw e;
  }
}

/** 把某個重簽版本的廣播結果寫回 replacements（updatedAt 比較後寫入；衝突時略過，下一輪再判定） */
async function markReplacement(prisma, stx, txHash, status) {
  const reps = Array.isArray(stx.replacements) ? stx.replacements : [];
  if (!reps.some((r) => r.txHash === txHash && r.status !== status)) return stx;
  const next = reps.map((r) => (r.txHash === txHash ? { ...r, status } : r));
  const w = await prisma.settlementTx.updateMany({ where: { id: stx.id, updatedAt: stx.updatedAt }, data: { replacements: next } });
  if (w.count !== 1) return stx;
  return (await prisma.settlementTx.findUnique({ where: { id: stx.id } })) || stx;
}

function toItem(ticket) {
  return eip712.toSettlementItem(
    credential.buildEvidence({ chainId: config.chain.chainId, vault: config.chain.contracts.vault, ticket })
  );
}

// ── 判定既有交易 ────────────────────────────

/** 依收據結案；回傳各項目的拒絕原因（macaroonIdHash → reason） */
function parseReceipt(receipt) {
  const iface = new ethers.Interface(abis.VAULT_ABI);
  const vault = config.chain.contracts.vault.toLowerCase();
  const applied = new Set();
  const rejected = new Map();
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== vault) continue;
    let p;
    try {
      p = iface.parseLog({ topics: [...l.topics], data: l.data });
    } catch {
      continue;
    }
    if (p?.name === "SettlementItemApplied") applied.add(p.args.macaroonId.toLowerCase());
    if (p?.name === "SettlementItemRejected") rejected.set(p.args.macaroonId.toLowerCase(), Number(p.args.reason));
  }
  return { applied, rejected };
}

/** 交易的所有版本：原始交易與以同一個 nonce 提高手續費重簽的版本（N-13），依簽名時間排序 */
function versionsOf(stx) {
  return [{ txHash: stx.txHash, rawTx: stx.rawTx, signedAt: stx.createdAt.toISOString() }, ...(Array.isArray(stx.replacements) ? stx.replacements : [])];
}

/** 依序查各版本的收據；任何一個有收據即回傳 {receipt, version} */
async function findReceipt(provider, versions) {
  for (const v of versions) {
    const receipt = await provider.getTransactionReceipt(v.txHash);
    if (receipt) return { receipt, version: v };
  }
  return null;
}

/**
 * 以同一個 nonce、提高手續費重簽並廣播（N-13）。先保存再廣播；以 updatedAt 比較後寫入，
 * 另一個行程同時提高時只有一方成功（失敗的一方不廣播）。
 * @returns {Promise<boolean>} 是否送出新版本
 */
async function bumpFee(prisma, stx, versions) {
  const provider = chain.getProvider();
  const sender = signer.getSender(provider);
  // 前一版：最新簽出的版本（即使被節點拒絕，新版本也以它為基準往上加，手續費只增不減）
  const latest = ethers.Transaction.from(versions[versions.length - 1].rawTx);
  const first = ethers.Transaction.from(stx.rawTx);
  if (latest.maxFeePerGas === null) return false; // 非 EIP-1559 的交易（不會出現：送出時固定 type 2）
  const market = await provider.getFeeData();
  const pct = BigInt(100 + config.settlement.feeBumpPercent);
  const up = (v) => (BigInt(v) * pct + 99n) / 100n;
  const minNext = (v) => (BigInt(v) * (100n + MIN_REPLACEMENT_PCT) + 99n) / 100n;
  const cap = first.maxFeePerGas * BigInt(config.settlement.maxFeeMultiplier);
  const prevTip = latest.maxPriorityFeePerGas ?? 0n;
  let maxFee = up(latest.maxFeePerGas);
  let tip = up(prevTip);
  if (market.maxFeePerGas != null && market.maxFeePerGas > maxFee) maxFee = market.maxFeePerGas;
  if (market.maxPriorityFeePerGas != null && market.maxPriorityFeePerGas > tip) tip = market.maxPriorityFeePerGas;
  if (maxFee > cap) maxFee = cap;
  if (tip > maxFee) tip = maxFee;
  // 兩個手續費都要至少 +10%，否則節點只會以 REPLACEMENT_UNDERPRICED 拒絕（審查 R-3）：不建立這個版本
  if (maxFee < minNext(latest.maxFeePerGas) || tip < minNext(prevTip)) {
    log("alert", "settlement", "tx still pending at the fee cap; a replacement would be underpriced, not bumping further", {
      txHash: stx.txHash,
      nonce: latest.nonce,
      maxFeePerGas: latest.maxFeePerGas,
      maxPriorityFeePerGas: prevTip,
      cap,
    });
    return false;
  }
  const rawTx = await sender.signTransaction({
    type: 2,
    chainId: config.chain.chainId,
    nonce: latest.nonce,
    to: latest.to,
    data: latest.data,
    gasLimit: latest.gasLimit,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: tip,
  });
  const txHash = ethers.keccak256(rawTx);
  const next = [
    ...(Array.isArray(stx.replacements) ? stx.replacements : []),
    { txHash, rawTx, signedAt: new Date().toISOString(), maxFeePerGas: maxFee.toString(), maxPriorityFeePerGas: tip.toString() },
  ];
  const saved = await prisma.settlementTx.updateMany({ where: { id: stx.id, updatedAt: stx.updatedAt, status: { in: ["PENDING", "SENDING"] } }, data: { replacements: next } });
  if (saved.count !== 1) return false;
  let status;
  try {
    status = await broadcast(provider, rawTx);
  } catch (e) {
    log("error", "settlement", "broadcast of the fee-bumped version failed; will retry", { txHash, error: e.shortMessage || e.message });
  }
  if (status === "underpriced") {
    // 節點拒絕這個替換：記下來，之後的重送改用先前被接受的版本
    const fresh = await prisma.settlementTx.findUnique({ where: { id: stx.id } });
    if (fresh) await markReplacement(prisma, fresh, txHash, "underpriced");
    log("alert", "settlement", "fee-bumped replacement rejected as underpriced by the node; rebroadcasting the earlier version", { txHash, nonce: latest.nonce, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip });
    return true;
  }
  log("info", "settlement", "tx pending too long; re-signed with the same nonce and a higher fee", {
    originalTxHash: stx.txHash,
    txHash,
    nonce: latest.nonce,
    maxFeePerGas: maxFee,
  });
  return true;
}

/**
 * 判定一筆未結案的交易。任何一個版本有收據即結案。
 * @returns {Promise<'mined'|'dropped'|'pending'>}
 */
async function reconcileTx(prisma, stx) {
  const provider = chain.getProvider();
  const versions = versionsOf(stx);
  let receipt = null;
  let mined = null;
  let nextNonce;
  try {
    let found = await findReceipt(provider, versions);
    if (!found) {
      nextNonce = await provider.getTransactionCount(stx.fromAddress, "latest");
      // nonce 已被用掉：判為 DROPPED 之前再查一次所有版本的收據（審查 R-6）。
      // 替換版本可能在第一次查詢與查 nonce 之間上鏈，或節點之間有延遲；誤判會浪費 gas 並發出錯誤告警
      if (nextNonce > stx.txNonce) found = await findReceipt(provider, versions);
    }
    if (found) {
      receipt = found.receipt;
      mined = found.version;
    }
  } catch (e) {
    log("error", "settlement", "cannot determine tx outcome; keeping it in flight", { txHash: stx.txHash, error: e.message });
    return "pending";
  }

  if (receipt) {
    const { applied, rejected } = parseReceipt(receipt);
    await prisma.$transaction(async (tx) => {
      await tx.settlementTx.update({
        where: { id: stx.id },
        data: {
          status: "MINED",
          appliedCount: applied.size,
          skippedCount: rejected.size,
          blockNumber: BigInt(receipt.blockNumber),
          minedAt: new Date(),
          error: receipt.status === 1 ? null : "transaction reverted",
          // 上鏈的是重簽的版本時，以它為這筆交易的雜湊；其餘版本留作紀錄
          ...(mined.txHash !== stx.txHash ? { txHash: mined.txHash, rawTx: mined.rawTx, replacements: versions.filter((v) => v.txHash !== mined.txHash) } : {}),
        },
      });
      const items = await tx.settlementTxItem.findMany({ where: { settlementTxId: stx.id }, include: { ticket: true } });
      for (const it of items) {
        const t = it.ticket;
        if (t.onChainStatus !== "SENDING") continue; // 已由 Indexer 或到期流程處理
        if (applied.has(t.macaroonIdHash)) continue; // 已入帳：等 Indexer 依事件標為 POSTED
        const reason = rejected.get(t.macaroonIdHash) ?? null;
        if (reason === R.ALREADY_SETTLED) continue; // 他人已代送：同樣等 Indexer
        // 未入帳（整筆 revert 或逐筆被拒）：回到佇列，下一輪重新檢查
        await tx.macaroonTicket.updateMany({
          where: { macaroonId: t.macaroonId, onChainStatus: "SENDING" },
          data: { onChainStatus: "QUEUED", lastRejectReason: reason },
        });
      }
    });
    log("info", "settlement", "tx mined", {
      txHash: mined.txHash,
      status: receipt.status,
      applied: applied.size,
      rejected: rejected.size,
      gasUsed: receipt.gasUsed,
    });
    return "mined";
  }

  if (nextNonce > stx.txNonce) {
    // 沒有收據，且此 nonce 已被其他交易使用：本交易不可能再被納入
    await prisma.$transaction(async (tx) => {
      await tx.settlementTx.update({ where: { id: stx.id }, data: { status: "DROPPED", error: "nonce consumed by another transaction" } });
      const items = await tx.settlementTxItem.findMany({ where: { settlementTxId: stx.id } });
      await tx.macaroonTicket.updateMany({
        where: { macaroonId: { in: items.map((i) => i.macaroonId) }, onChainStatus: "SENDING" },
        data: { onChainStatus: "QUEUED" },
      });
    });
    log("alert", "settlement", "tx dropped (nonce consumed elsewhere); items requeued", { txHash: stx.txHash });
    return "dropped";
  }

  // 最新的版本等了 feeBumpAfterMs 仍未上鏈：以同一個 nonce 提高手續費重簽（只重送同一筆，手續費上漲時會一直卡到結算期限）
  const latest = versions[versions.length - 1];
  if (stx.status === "SENDING" && Date.now() - new Date(latest.signedAt).getTime() > config.settlement.feeBumpAfterMs) {
    try {
      if (await bumpFee(prisma, stx, versions)) return "pending";
    } catch (e) {
      log("error", "settlement", "fee bump failed; will retry", { txHash: stx.txHash, error: e.shortMessage || e.message });
    }
  }

  // 尚未被納入：原樣重送已簽名的版本（相同 hash，不會產生第二筆扣款）。從最新的往回，略過被節點以 underpriced 拒絕的版本
  const age = Date.now() - (stx.sentAt || stx.createdAt).getTime();
  if (stx.status === "PENDING" || age > config.settlement.txTimeoutMs) {
    let cur = stx;
    const candidates = versions.filter((v) => v.status !== "underpriced").reverse();
    for (const v of candidates) {
      let status;
      try {
        status = await broadcast(provider, v.rawTx);
      } catch (e) {
        log("error", "settlement", "rebroadcast failed; will retry", { txHash: v.txHash, error: e.shortMessage || e.message });
        continue;
      }
      if (status === "underpriced") {
        // 只有重簽的版本會被這樣拒絕（節點池中有手續費更高的同 nonce 交易）；記下來並改送較早的版本
        cur = await markReplacement(prisma, cur, v.txHash, "underpriced");
        log("alert", "settlement", "rebroadcast rejected as underpriced; falling back to the earlier version", { txHash: v.txHash });
        continue;
      }
      break;
    }
    await prisma.settlementTx.update({ where: { id: stx.id }, data: { status: "SENDING", sentAt: new Date() } });
  }
  return "pending";
}

async function reconcileOutstanding(prisma) {
  const outstanding = await prisma.settlementTx.findMany({
    where: { chainId: config.chain.chainId, status: { in: ["PENDING", "SENDING"] } },
    orderBy: { txNonce: "asc" },
  });
  let pending = 0;
  for (const stx of outstanding) {
    if ((await reconcileTx(prisma, stx)) === "pending") pending++;
  }
  return pending;
}

/**
 * 交易已結案（MINED／DROPPED）但項目仍停在 SENDING：通常是等待 Indexer 套用事件。
 * 若鏈上確認沒有結算紀錄（例如該區塊被重組），放回佇列。
 */
async function sweepStuck(prisma) {
  const cutoff = new Date(Date.now() - config.settlement.stuckSweepMs);
  const stuck = await prisma.$queryRawUnsafe(
    `SELECT t."macaroonId", t."macaroonIdHash" FROM "MacaroonTicket" t
     WHERE t."onChainStatus" = 'SENDING' AND t."chainId" = $1 AND t."updatedAt" < $2
       AND NOT EXISTS (
         SELECT 1 FROM "SettlementTxItem" i JOIN "SettlementTx" s ON s."id" = i."settlementTxId"
         WHERE i."macaroonId" = t."macaroonId" AND s."status" IN ('PENDING', 'SENDING')
       )
     LIMIT 200`,
    config.chain.chainId,
    cutoff
  );
  let requeued = 0;
  for (const t of stuck) {
    const rec = await chain.getSettlement(t.macaroonIdHash);
    if (rec === null || rec.settled) continue; // 未知或已結算：不動
    const r = await prisma.macaroonTicket.updateMany({
      where: { macaroonId: t.macaroonId, onChainStatus: "SENDING" },
      data: { onChainStatus: "QUEUED" },
    });
    requeued += r.count;
  }
  return requeued;
}

// ── 組批與送出 ──────────────────────────────

async function selectCandidates(prisma, { limit, exclude, urgentOnly }) {
  return prisma.$queryRawUnsafe(
    `SELECT t."macaroonId",
            EXISTS (SELECT 1 FROM "ExitRequest" e
                    WHERE e."account" = t."userAddress" AND e."chainId" = t."chainId" AND e."status" = 'ACTIVE') AS urgent
     FROM "MacaroonTicket" t
     WHERE t."status" = 'SETTLED' AND t."onChainStatus" = 'QUEUED' AND t."chainId" = $1
       AND COALESCE(t."actualAmount", 0) > 0
       AND NOT (t."macaroonId" = ANY($2::text[]))
       AND ($3::boolean = false OR EXISTS (
             SELECT 1 FROM "ExitRequest" e
             WHERE e."account" = t."userAddress" AND e."chainId" = t."chainId" AND e."status" = 'ACTIVE'))
     ORDER BY urgent DESC, t."settledAt" ASC
     LIMIT $4`,
    config.chain.chainId,
    exclude,
    urgentOnly,
    limit
  );
}

/** 逐筆預檢：回傳可送出的項目；會被拒的記錄原因並排除 */
async function precheck(prisma, tickets, vault, nowSec) {
  const ok = [];
  const skipped = [];
  for (const t of tickets) {
    let reason = null;
    const rec = await chain.getSettlement(t.macaroonIdHash);
    if (rec === null) {
      skipped.push({ t, reason: "CHAIN_UNKNOWN" });
      continue;
    }
    if (rec.settled) reason = R.ALREADY_SETTLED;
    else if (nowSec > Math.floor(t.settleDeadline.getTime() / 1000)) reason = R.DEADLINE_PASSED;
    else {
      try {
        const [applied] = await vault.postSettlement.staticCall([toItem(t)]);
        if (applied !== 1n) {
          const avail = await chain.getVaultBalance(t.userAddress);
          reason = avail !== null && BigInt(avail) < t.actualAmount ? R.INSUFFICIENT_BALANCE : 0; // 0 = 模擬被拒、原因未能判定
        }
      } catch (e) {
        skipped.push({ t, reason: "CHAIN_UNKNOWN", error: e.shortMessage || e.message });
        continue;
      }
    }
    if (reason === null) ok.push(t);
    else {
      skipped.push({ t, reason });
      if (reason !== R.ALREADY_SETTLED) {
        await prisma.macaroonTicket.updateMany({
          where: { macaroonId: t.macaroonId, onChainStatus: "QUEUED" },
          data: { lastRejectReason: reason },
        });
        log(reason === R.INSUFFICIENT_BALANCE ? "info" : "alert", "settlement", "item would be rejected; held back", {
          macaroonId: t.macaroonId,
          reason: abis.SETTLEMENT_REJECT_REASON[reason] || "UNKNOWN",
        });
      }
    }
  }
  return { ok, skipped };
}

/**
 * 送出一個批次
 * @returns {Promise<{sent:number, outcome?:string, txHash?:string, skipped:string[]}>}
 */
async function sendBatch(prisma, { exclude, urgentOnly, waitMs }) {
  const provider = chain.getProvider();
  const sender = signer.getSender(provider);
  const vault = chain.getVault(sender);

  const rows = await selectCandidates(prisma, { limit: config.settlement.batchSize, exclude, urgentOnly });
  if (rows.length === 0) return { sent: 0, skipped: [] };
  const tickets = await prisma.macaroonTicket.findMany({ where: { macaroonId: { in: rows.map((r) => r.macaroonId) } } });
  const order = new Map(rows.map((r, i) => [r.macaroonId, i]));
  tickets.sort((a, b) => order.get(a.macaroonId) - order.get(b.macaroonId));

  const head = await provider.getBlock("latest");
  const { ok, skipped } = await precheck(prisma, tickets, vault, head.timestamp);
  const skippedIds = skipped.map((s) => s.t.macaroonId);
  if (ok.length === 0) return { sent: 0, skipped: skippedIds };

  // 簽名交易（純計算與唯讀 RPC）
  const items = ok.map(toItem);
  const nonce = await provider.getTransactionCount(sender.address, "pending");
  const populated = await vault.postSettlement.populateTransaction(items);
  const gas = await provider.estimateGas({ ...populated, from: sender.address });
  const fee = await provider.getFeeData();
  const txReq = {
    ...populated,
    chainId: config.chain.chainId,
    nonce,
    gasLimit: (gas * 130n) / 100n,
    type: 2,
    maxFeePerGas: fee.maxFeePerGas ?? fee.gasPrice,
    maxPriorityFeePerGas: fee.maxPriorityFeePerGas ?? 0n,
  };
  const rawTx = await sender.signTransaction(txReq);
  const txHash = ethers.keccak256(rawTx);

  // 先保存、再廣播：項目與交易在同一個 PG 交易內由 QUEUED 轉為 SENDING
  const stx = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRawUnsafe(
      `SELECT "macaroonId" FROM "MacaroonTicket"
       WHERE "macaroonId" = ANY($1::text[]) AND "status" = 'SETTLED' AND "onChainStatus" = 'QUEUED'
       FOR UPDATE`,
      ok.map((t) => t.macaroonId)
    );
    if (locked.length !== ok.length) return null; // 期間有項目狀態改變（其他行程或到期流程）：放棄本批，下一輪重組
    const created = await tx.settlementTx.create({
      data: {
        chainId: config.chain.chainId,
        status: "PENDING",
        fromAddress: sender.address,
        txNonce: nonce,
        txHash,
        rawTx,
        itemCount: ok.length,
        items: { create: ok.map((t) => ({ macaroonId: t.macaroonId })) },
      },
    });
    await tx.macaroonTicket.updateMany({
      where: { macaroonId: { in: ok.map((t) => t.macaroonId) } },
      data: { onChainStatus: "SENDING" },
    });
    return created;
  }).catch((e) => {
    if (e.code === "P2002") return null; // 另一個行程已用同一 nonce 建立交易
    throw e;
  });
  if (!stx) return { sent: 0, skipped: skippedIds, outcome: "contended" };

  try {
    await provider.broadcastTransaction(rawTx);
    await prisma.settlementTx.update({ where: { id: stx.id }, data: { status: "SENDING", sentAt: new Date() } });
  } catch (e) {
    // 結果未知：保持在途，交給 reconcile 以收據與 nonce 判定
    await prisma.settlementTx.update({
      where: { id: stx.id },
      data: { status: "SENDING", sentAt: new Date(), error: `broadcast: ${e.shortMessage || e.message}`.slice(0, 500) },
    });
    log("error", "settlement", "broadcast outcome unknown; tx kept in flight", { txHash, error: e.shortMessage || e.message });
    return { sent: ok.length, txHash, outcome: "pending", skipped: skippedIds };
  }

  // 等待收據（有上限）；逾時則保持在途
  const deadline = Date.now() + waitMs;
  let outcome = "pending";
  while (Date.now() < deadline) {
    const fresh = await prisma.settlementTx.findUnique({ where: { id: stx.id } });
    outcome = await reconcileTx(prisma, fresh);
    if (outcome !== "pending") break;
    await new Promise((r) => setTimeout(r, 500));
  }
  return { sent: ok.length, txHash, outcome, skipped: skippedIds };
}

/**
 * 執行一輪
 * @param {object} [opts]
 * @param {boolean} [opts.urgentOnly] 只處理 Exit 進行中帳戶的項目（由 exitChallenger 觸發）
 * @param {number} [opts.waitMs] 每批等待收據的上限
 */
function runOnce(opts = {}) {
  return withSender(() => _runOnce(opts));
}

async function _runOnce({ urgentOnly = false, waitMs = config.settlement.txTimeoutMs } = {}) {
  const prisma = getPrisma();
  const out = { batches: 0, sent: 0, inFlight: 0, requeued: 0, heldBack: 0 };

  out.inFlight = await reconcileOutstanding(prisma);
  out.requeued = await sweepStuck(prisma);
  if (out.inFlight > 0) {
    log("info", "settlement", "previous tx still in flight; not sending new batches", { inFlight: out.inFlight });
    return out;
  }

  const exclude = [];
  for (let i = 0; i < config.settlement.maxBatchesPerRun; i++) {
    const r = await sendBatch(prisma, { exclude, urgentOnly, waitMs });
    exclude.push(...r.skipped);
    out.heldBack += r.skipped.length;
    if (r.sent === 0 && r.skipped.length === 0) break;
    if (r.sent > 0) {
      out.batches++;
      out.sent += r.sent;
      if (r.outcome === "pending") {
        out.inFlight = 1;
        break; // 結果未判明前不送下一批
      }
    }
    if (r.outcome === "contended") break;
  }

  if (out.batches > 0 || out.requeued > 0) log("info", "settlement", "run complete", out);
  return out;
}

const loop = makeLoop("settlement", () => config.settlement.intervalMs, () => runOnce());

module.exports = { ...loop, runOnce, reconcileOutstanding, reconcileTx, sweepStuck, toItem };
