// src/workers/gaslessRelayer.js
// Gasless 代送（規格 v3 §13）：把已受理的請求送上鏈。
//
// 送出者只付 gas，沒有任何鏈上特權，也不能更改款項去向：
//   DEPOSIT   DepositRouter.depositWithAuthorization   USDC 依使用者的 EIP-3009 簽名轉給 Router，扣手續費後存入 Vault
//   BURN      SourceRouter.burnWithAuthorization       同上，扣手續費後在來源鏈燒毀（之後的流程同一般跨鏈入金）
//   WITHDRAW  Vault.userWithdrawFor／providerWithdrawFor  既有的 WithdrawProof 加上帳戶對出金請求的簽名；款項只付給帳戶本人
//
// 每筆請求的處理一律先讀鏈上的「是否已使用」（與同一輪讀到的區塊高度一致地讀取）：
//   DEPOSIT／BURN：USDC.authorizationState(from, nonce)；WITHDRAW：Vault.isNonceUsed(account, nonce)
//   已使用 → 不再送。依交易收據或 Router 的事件結案（任何人都能以同一份簽名送出）。
//   未使用 → 先處理已廣播的交易（收據、重播），再判斷是否過期，最後才送出新的交易。
//   未知（RPC 錯誤等）→ 不改狀態，下一輪再看。
//
// 送出的方式：**先簽名並保存交易，再廣播**。廣播的回應遺失或等不到確認時，請求停在 SENT、帶著交易雜湊；
// 之後只會原樣重播同一筆已簽交易，不會另建新的交易。只有在代送者帳戶的 nonce 已被別的交易用掉、
// 而這筆交易沒有收據時（被取代或丟棄），才重新建立交易。
//
// 終態：
//   CONFIRMED  交易有 1 個確認。之後在 finality 再核對一次收據（finalized）；若被重組掉且授權仍未使用，退回 QUEUED 重送。
//   FAILED     模擬或執行 revert 且鏈上確認授權未被使用；使用者的資金沒有變動，同一份簽名可以重新送件。
//   EXPIRED    期限已過而未使用。出金 proof 的帳本回收仍由 reclaimCron 負責（在 finality 區塊確認 nonce 未使用後才回收）。
//   CANCELLED  授權已被使用但 Router 沒有對應的事件（使用者在代幣合約上取消）。
// 這些狀態都不影響帳本：入帳只來自 Vault 的 Deposit 事件，出金由 Withdrawn 事件銷帳。
//
// 同一份授權在鏈上只能使用一次（EIP-3009 nonce／Vault 的出金 nonce）；多送的交易只會 revert，不會重複扣款或出金。

"use strict";

const { ethers } = require("ethers");
const { config } = require("../core/config");
const { getPrisma } = require("../core/db");
const { makeLoop, withSender, log } = require("./loop");
const chain = require("../chain");
const gasless = require("../gasless");
const service = require("../gasless/service");

const { KIND } = gasless;
const BATCH = 25;
const OPEN = ["QUEUED", "SENT"];
const CONSUMED_MARK = "AUTHORIZATION_CONSUMED_EVENT_NOT_FOUND";
// 收據可能比狀態晚出現在某些節點：判定「交易被取代」前至少等這麼久
const REPLACED_GRACE_MS = 30000;

// 每條鏈（每把代送者金鑰）一條佇列：同一把金鑰的交易必須依序送出。
// 目標鏈沒有專用金鑰時與結算共用送出者金鑰，必須走同一條佇列（loop.withSender）。
const _queues = {};
function ownQueue(name) {
  return (fn) => {
    const next = (_queues[name] || Promise.resolve()).then(fn, fn);
    _queues[name] = next.catch(() => {});
    return next;
  };
}
const queueOf = (kind) => (kind === KIND.BURN ? ownQueue("source") : gasless.hasDedicatedRelayer() ? ownQueue("destination") : withSender);

// 錯誤訊息會經 API 對外顯示：去掉可能含金鑰的網址
const errText = (e) => String(e.shortMessage || e.message).replace(/https?:\/\/\S+/g, "<url>").slice(0, 300);

/** 只更新仍未結案的列（不會把終態改回去） */
async function touch(prisma, r, data = {}) {
  const res = await prisma.relayRequest.updateMany({ where: { id: r.id, status: { in: OPEN } }, data: { lastCheckedAt: new Date(), ...data } });
  return res.count > 0;
}

// 沒有在鏈上生效的終態（FIX_PLAN B-9）：只有在「沒有任何交易上鏈」時才退回免費代送出金的名額（審查 R-4；規劃 5.2）。
//   - 有交易被打包（gasSpent，即使執行失敗）：Gateway 已付 gas，不退（由 refundBudget 的條件把關）。
//   - 結案時仍有已廣播、結果未判明的交易（SENT 且有 txHash）：可能已上鏈，不退。
//   - 從未廣播（模擬即失敗、期限到了還沒送），或呼叫端已確認被取代而沒有收據（data 清掉 txHash）：退一次。
// 判斷依據是在同一個交易內以 SELECT … FOR UPDATE 鎖住的那一列（第二輪審查 S-3）：另一個行程不能在讀取與更新之間把請求改成 SENT 並廣播
//（它的更新會等到這邊結案，之後因為已是終態而更新不到，也就不會廣播）。
const NO_EFFECT = new Set(["FAILED", "EXPIRED", "CANCELLED"]);

async function finish(prisma, r, status, data = {}) {
  const changed = await prisma.$transaction(async (tx) => {
    const [cur] = await tx.$queryRawUnsafe(`SELECT "status"::text AS "status", "txHash" FROM "RelayRequest" WHERE "id" = $1::uuid FOR UPDATE`, r.id);
    if (!cur || !OPEN.includes(cur.status)) return false; // 已由別的行程結案
    await tx.relayRequest.update({ where: { id: r.id }, data: { status, lastCheckedAt: new Date(), ...data } });
    if (NO_EFFECT.has(status)) {
      const txAfter = "txHash" in data ? data.txHash : cur.txHash;
      const unresolved = cur.status === "SENT" && !!txAfter;
      if (!unresolved) await service.refundBudget(tx, r); // gasSpent 為 true 時 refundBudget 不退（S-10）
    }
    return true;
  });
  if (changed) log("info", "gasless-relayer", `request ${status.toLowerCase()}`, { id: r.id, kind: r.kind, txHash: data.txHash ?? r.txHash });
  return changed;
}

const confirm = (prisma, r, d) =>
  finish(prisma, r, "CONFIRMED", { lastError: null, confirmedAt: new Date(), finalized: false, ...d }).then(() => (d.external ? "external" : "confirmed"));

/** 這筆請求在鏈上的「是否已使用」：true／false／null（未知） */
function consumed(r, blockTag) {
  if (r.kind === KIND.WITHDRAW) return chain.isNonceUsed(r.account, Number(r.authNonce), blockTag);
  return gasless.authorizationState(r.kind, r.account, r.authNonce, blockTag);
}

/**
 * 交易沒有在鏈上生效（模擬或執行 revert）。可能是別人已經用掉這份授權：先再讀一次鏈上狀態。
 * 達到次數上限後標為 FAILED；之前退回 QUEUED 等待重試。
 */
async function rejected(prisma, r, reason, { mined = false } = {}) {
  const used = await consumed(r);
  if (used === null) return "unknown";
  if (used) return r.kind === KIND.WITHDRAW ? resolveWithdrawUsed(prisma, r) : resolveConsumed(prisma, r);
  const attempts = r.attempts + 1;
  const data = { attempts, lastError: `not accepted on-chain: ${reason}`.slice(0, 400), txHash: null, rawTx: null, txNonce: null, sentAt: null, lastBroadcastAt: null };
  // 交易已上鏈（執行失敗）：Gateway 付了 gas。記下來，之後結案時不退免費名額（審查 R-4）
  if (mined) data.gasSpent = true;
  if (attempts >= config.gasless.maxAttempts) await finish(prisma, r, "FAILED", data);
  else await touch(prisma, r, { status: "QUEUED", ...data });
  return "rejected";
}

/**
 * 已廣播（SENT）但尚未結案的交易。
 * @returns {Promise<string|null>} 這一輪的結果；null 表示沒有在途的交易，可以（重新）建立
 */
async function settleSent(prisma, r, provider, relayerAddress) {
  if (r.status !== "SENT" || !r.txHash) return null;
  let receipt;
  try {
    receipt = await provider.getTransactionReceipt(r.txHash);
  } catch {
    return "unknown";
  }
  if (receipt) {
    if (receipt.status !== 1) return rejected(prisma, r, `reverted on-chain: ${r.txHash}`, { mined: true });
    return "unknown"; // 收據成功但「是否已使用」讀到 false：讀到落後的節點，下一輪再看
  }
  // 沒有收據。代送者帳戶的 nonce 已超過這筆交易 → 它被別的交易取代或丟棄，不會再上鏈
  if (r.txNonce !== null && r.txNonce !== undefined) {
    let count;
    try {
      count = await provider.getTransactionCount(relayerAddress, "latest");
    } catch {
      return "unknown";
    }
    if (count > r.txNonce) {
      if (r.sentAt && Date.now() - r.sentAt.getTime() < REPLACED_GRACE_MS) return "pending";
      await touch(prisma, r, { status: "QUEUED", txHash: null, rawTx: null, txNonce: null, sentAt: null, lastBroadcastAt: null, lastError: "previous transaction was replaced or dropped" });
      // 已判定「被取代且沒有收據」：呼叫端在同一輪繼續判斷（期限已過就結案並依規則退名額），不停在 pending（第二輪審查 S-2）
      return "replaced";
    }
  }
  // 仍在途（或從未送達節點）：原樣重播同一筆已簽交易。節點回「已知」之類的錯誤可以忽略
  if (r.rawTx && (!r.lastBroadcastAt || Date.now() - r.lastBroadcastAt.getTime() >= config.gasless.rebroadcastMs)) {
    try {
      await provider.broadcastTransaction(r.rawTx);
    } catch {
      /* already known／nonce too low／暫時連不上：下一輪由收據與 nonce 判斷 */
    }
    await touch(prisma, r, { lastBroadcastAt: new Date() });
  }
  return "pending";
}

/**
 * 建立、簽名、保存，然後才廣播。
 * @param {() => Promise<import('ethers').ContractTransaction>} build
 */
async function send(prisma, r, relayer, build) {
  const provider = relayer.provider;
  let request;
  try {
    const call = await build();
    const [gas, nonce, fee] = await Promise.all([relayer.estimateGas(call), provider.getTransactionCount(relayer.address, "pending"), provider.getFeeData()]);
    request = { ...call, chainId: r.chainId, nonce, gasLimit: (gas * 12n) / 10n };
    if (fee.maxFeePerGas !== null && fee.maxPriorityFeePerGas !== null) {
      Object.assign(request, { type: 2, maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas });
    } else {
      request.gasPrice = fee.gasPrice;
    }
  } catch (e) {
    // 模擬時即 revert：交易沒有建立
    if (e.code === "CALL_EXCEPTION") return rejected(prisma, r, errText(e));
    if (e.code === "INSUFFICIENT_FUNDS") log("alert", "gasless-relayer", "relayer cannot pay gas", { kind: r.kind, chainId: r.chainId, relayer: relayer.address });
    await touch(prisma, r, { lastError: `could not prepare transaction: ${errText(e)}` });
    return "unknown";
  }

  const rawTx = await relayer.signTransaction(request);
  const txHash = ethers.keccak256(rawTx).toLowerCase();
  // 先保存再廣播：之後不論回應是否遺失，都知道在途的是哪一筆交易
  const saved = await touch(prisma, r, { status: "SENT", txHash, rawTx, txNonce: request.nonce, sentAt: new Date(), lastBroadcastAt: new Date(), relayer: relayer.address, lastError: null });
  if (!saved) return "skipped"; // 期間已被結案

  try {
    await provider.broadcastTransaction(rawTx);
  } catch (e) {
    await touch(prisma, r, { lastError: `broadcast outcome unknown: ${errText(e)}` });
    return "unknown";
  }
  let receipt;
  try {
    receipt = await provider.waitForTransaction(txHash, 1, config.gasless.txTimeoutMs);
  } catch {
    return "pending"; // 等待逾時或連線中斷：留在 SENT，下一輪由 settleSent 處理
  }
  if (!receipt) return "pending";
  if (receipt.status !== 1) return rejected(prisma, { ...r, status: "SENT", txHash }, `reverted on-chain: ${txHash}`, { mined: true });
  return confirm(prisma, r, { txHash, blockNumber: BigInt(receipt.blockNumber), relayer: relayer.address, external: false });
}

/** 失敗過的請求逐次拉長重試間隔 */
const shouldWait = (r) => r.attempts > 0 && r.lastCheckedAt && Date.now() - r.lastCheckedAt.getTime() < config.gasless.retryBaseMs * r.attempts;

// ── 入金與跨鏈燒毀 ──────────────────────────

/** 授權已被使用：確認是哪一筆交易 */
async function resolveConsumed(prisma, r) {
  const t = gasless.target(r.kind);
  if (r.txHash) {
    try {
      const receipt = await t.provider.getTransactionReceipt(r.txHash);
      if (receipt && receipt.status === 1) return confirm(prisma, r, { blockNumber: BigInt(receipt.blockNumber), external: false });
    } catch {
      return "unknown";
    }
  }
  const head = await gasless.latestBlock(r.kind);
  if (!head) return "unknown";
  const ev = await gasless.findRelayEvent(r.kind, r, head.number);
  if (ev === null) return "unknown";
  if (ev) {
    return confirm(prisma, r, {
      txHash: ev.txHash,
      blockNumber: BigInt(ev.blockNumber),
      relayer: ev.relayer,
      rawTx: null,
      external: ev.relayer !== gasless.relayerAddress(r.kind), // 上一輪結果未知的交易也是本服務送出的
    });
  }
  // 授權已被使用，但 Router 沒有對應的事件：使用者在代幣合約上取消了授權（cancelAuthorization）。
  // 公開 RPC 的節點可能落後（狀態已更新、事件還查不到），所以隔一段時間再確認一次才結案。
  if (r.lastError !== CONSUMED_MARK) {
    await touch(prisma, r, { lastError: CONSUMED_MARK });
    return "pending";
  }
  if (Date.now() - r.lastCheckedAt.getTime() < config.gasless.cancelConfirmMs) return "pending";
  await finish(prisma, r, "CANCELLED", { lastError: "authorization was cancelled on the token contract" });
  return "cancelled";
}

async function processTransfer(prisma, r, parked) {
  const t = gasless.target(r.kind);
  if (!t) return "skipped"; // 設定已移除該 Router
  // 先取區塊，再以同一個區塊高度讀狀態：時間與狀態來自同一個視圖
  const head = await gasless.latestBlock(r.kind);
  if (!head) return "unknown";
  const used = await consumed(r, head.number);
  if (used === null) return "unknown";
  if (used) return resolveConsumed(prisma, r);

  const relayer = gasless.getRelayer(r.kind);
  let sent = await settleSent(prisma, r, t.provider, relayer.address);
  if (sent === "replaced") {
    r = (await prisma.relayRequest.findUnique({ where: { id: r.id } })) || r;
    sent = null;
  }
  if (sent) return sent;
  if (BigInt(head.timestamp) >= r.validBefore) {
    await finish(prisma, r, "EXPIRED", { lastError: "authorization expired before it could be relayed" });
    return "expired";
  }
  if (shouldWait(r)) return "skipped";
  if (parked[r.kind]) {
    await touch(prisma, r, { lastError: "gas price is above the configured limit; waiting" });
    return "skipped";
  }

  const router = gasless.getRouter(r.kind, relayer);
  const p = r.params;
  const auth = { from: r.account, amount: r.amount, validAfter: r.validAfter, validBefore: r.validBefore, v: p.v, r: p.r, s: p.s };
  return queueOf(r.kind)(async () => {
    // 排隊期間可能已被別人送出，或另一個行程已經送出
    const fresh = await prisma.relayRequest.findUnique({ where: { id: r.id } });
    if (!fresh || fresh.status !== "QUEUED") return "skipped";
    if ((await consumed(r)) !== false) return "unknown";
    return send(prisma, fresh, relayer, () =>
      r.kind === KIND.BURN
        ? router.burnWithAuthorization.populateTransaction(auth, { beneficiary: r.beneficiary, salt: p.salt, maxFee: p.maxFee, minFinalityThreshold: p.minFinalityThreshold }, r.fee, p.feeRecipient)
        : router.depositWithAuthorization.populateTransaction(auth, r.beneficiary, r.fee, p.feeRecipient, p.salt)
    );
  });
}

// ── 出金 ────────────────────────────────────

/** 出金 nonce 已在鏈上使用：帳本由 Indexer 依事件銷帳；這裡只記錄代送的結果 */
async function resolveWithdrawUsed(prisma, r) {
  if (r.txHash) {
    try {
      const receipt = await chain.getProvider().getTransactionReceipt(r.txHash);
      if (receipt && receipt.status === 1) return confirm(prisma, r, { blockNumber: BigInt(receipt.blockNumber), external: false });
    } catch {
      return "unknown";
    }
  }
  return confirm(prisma, r, { external: true, txHash: null, rawTx: null, blockNumber: null });
}

async function processWithdraw(prisma, r, parked) {
  const w = await prisma.withdrawal.findUnique({ where: { id: r.withdrawalId } });
  if (!w) {
    await finish(prisma, r, "FAILED", { lastError: "withdrawal record not found" });
    return "rejected";
  }
  // Indexer 已依 Withdrawn 事件銷帳（依 finality），或 reclaimCron 已在 finality 確認未使用後回收
  if (w.status === "USED") return confirm(prisma, r, { txHash: w.txHash, rawTx: null, finalized: true, external: !!w.txHash && w.txHash !== r.txHash });
  if (w.status === "RECLAIMED") {
    // 結案前先判定在途的交易（第二輪審查 S-2）。不重送：proof 已過期，上鏈也只會 revert
    const data = { lastError: "proof expired unused and was reclaimed" };
    if (r.status === "SENT" && r.txHash) {
      const provider = chain.getProvider();
      let receipt;
      let count = null;
      try {
        receipt = await provider.getTransactionReceipt(r.txHash);
        if (!receipt && r.txNonce !== null && r.txNonce !== undefined) count = await provider.getTransactionCount(gasless.getRelayer(KIND.WITHDRAW).address, "latest");
      } catch {
        return "unknown";
      }
      if (receipt) {
        Object.assign(data, { gasSpent: true, lastError: `${data.lastError}; the relay transaction was mined and reverted` });
      } else if (count !== null && count > r.txNonce) {
        // 被取代且沒有收據：什麼都沒上鏈
        Object.assign(data, { txHash: null, rawTx: null, txNonce: null, sentAt: null, lastBroadcastAt: null, lastError: `${data.lastError}; the relay transaction was replaced or dropped` });
      }
      // 其餘（交易可能仍在交易池）：結果未判明，不退名額
    }
    await finish(prisma, r, "EXPIRED", data);
    return "expired";
  }

  const head = await gasless.latestBlock(KIND.WITHDRAW);
  if (!head) return "unknown";
  const used = await consumed(r, head.number);
  if (used === null) return "unknown";
  if (used) return resolveWithdrawUsed(prisma, r);

  const relayer = gasless.getRelayer(KIND.WITHDRAW);
  let sent = await settleSent(prisma, r, chain.getProvider(), relayer.address);
  if (sent === "replaced") {
    r = (await prisma.relayRequest.findUnique({ where: { id: r.id } })) || r;
    sent = null;
  }
  if (sent) return sent;
  if (BigInt(head.timestamp) >= r.validBefore) {
    await finish(prisma, r, "EXPIRED", { lastError: "proof expired before it could be relayed" });
    return "expired";
  }
  if (shouldWait(r)) return "skipped";
  if (parked[KIND.WITHDRAW]) {
    await touch(prisma, r, { lastError: "gas price is above the configured limit; waiting" });
    return "skipped";
  }

  const vault = chain.getVault(relayer);
  const method = w.role === "provider" ? "providerWithdrawFor" : "userWithdrawFor";
  const deadline = Math.floor(w.deadline.getTime() / 1000);
  const p = r.params;
  return queueOf(KIND.WITHDRAW)(async () => {
    const fresh = await prisma.relayRequest.findUnique({ where: { id: r.id } });
    if (!fresh || fresh.status !== "QUEUED") return "skipped";
    if ((await consumed(r)) !== false) return "unknown";
    return send(prisma, fresh, relayer, () => vault[method].populateTransaction(w.account, w.amount, deadline, Number(r.authNonce), w.signature, p.requestTimestamp, p.requestSignature));
  });
}

// ── finality 核對 ───────────────────────────

/**
 * CONFIRMED 是 1 個確認。等該區塊達到 finality 後再核對一次收據：
 *   收據仍在 → finalized。
 *   收據不見且鏈上確認未使用 → 那筆交易被重組掉了：退回 QUEUED，由代送者重送同一份授權（使用者不需要重新簽名）。
 *   其餘（未知、或已被另一筆交易使用）→ 下一輪再看。
 */
async function verifyFinality(prisma) {
  const out = { finalized: 0, reopened: 0 };
  const rows = await prisma.relayRequest.findMany({ where: { status: "CONFIRMED", finalized: false }, orderBy: { confirmedAt: "asc" }, take: BATCH });
  const finals = {};
  for (const r of rows) {
    if (r.blockNumber === null || !r.txHash) {
      // 由別人送出、沒有交易可核對的出金：以 Indexer 的銷帳為準
      if (r.kind === KIND.WITHDRAW) {
        const w = await prisma.withdrawal.findUnique({ where: { id: r.withdrawalId } });
        if (w && w.status === "USED") {
          await prisma.relayRequest.updateMany({ where: { id: r.id, status: "CONFIRMED" }, data: { finalized: true, txHash: w.txHash } });
          out.finalized++;
        }
      }
      continue;
    }
    const chainKey = r.kind === KIND.BURN ? KIND.BURN : KIND.DEPOSIT;
    if (finals[chainKey] === undefined) finals[chainKey] = await gasless.finalBlock(chainKey);
    if (finals[chainKey] === null || BigInt(finals[chainKey]) < r.blockNumber) continue;
    const provider = r.kind === KIND.WITHDRAW ? chain.getProvider() : gasless.target(r.kind).provider;
    let receipt;
    try {
      receipt = await provider.getTransactionReceipt(r.txHash);
    } catch {
      continue;
    }
    if (receipt && receipt.status === 1) {
      await prisma.relayRequest.updateMany({ where: { id: r.id, status: "CONFIRMED" }, data: { finalized: true, blockNumber: BigInt(receipt.blockNumber), rawTx: null } });
      out.finalized++;
      continue;
    }
    const used = await consumed(r);
    if (used !== false) continue;
    const res = await prisma.relayRequest.updateMany({
      where: { id: r.id, status: "CONFIRMED", finalized: false },
      data: {
        status: "QUEUED",
        txHash: null,
        rawTx: null,
        txNonce: null,
        blockNumber: null,
        confirmedAt: null,
        sentAt: null,
        external: false,
        attempts: 0,
        lastError: "confirmed transaction was reorged out; relaying again",
        lastCheckedAt: new Date(),
      },
    });
    if (res.count > 0) {
      out.reopened++;
      log("alert", "gasless-relayer", "confirmed relay transaction was reorged out; request reopened", { id: r.id, kind: r.kind, txHash: r.txHash });
    }
  }
  return out;
}

async function runOnce() {
  if (!config.gasless.enabled) return { disabled: true };
  const prisma = getPrisma();
  const out = { confirmed: 0, external: 0, pending: 0, unknown: 0, skipped: 0, rejected: 0, expired: 0, cancelled: 0, errors: 0, finalized: 0, reopened: 0 };
  try {
    Object.assign(out, await verifyFinality(prisma));
  } catch (e) {
    out.errors++;
    log("error", "gasless-relayer", "finality verification failed", { error: e.message });
  }

  // gas 價格高於上限的鏈：這一輪不送新的交易（仍會結案已上鏈或過期的請求）
  const parked = {};
  // 各種請求各取一批：某一條鏈的 RPC 出問題時，不會把另一條鏈的請求擋在後面
  for (const kind of [KIND.WITHDRAW, KIND.DEPOSIT, KIND.BURN]) {
    const rows = await prisma.relayRequest.findMany({
      where: { kind, status: { in: OPEN } },
      orderBy: [{ lastCheckedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
      take: BATCH,
    });
    if (rows.length === 0) continue;
    parked[kind] = (await gasless.gasAboveLimit(kind)) !== false; // 未知時也先不送
    for (const r of rows) {
      let result;
      try {
        result = kind === KIND.WITHDRAW ? await processWithdraw(prisma, r, parked) : await processTransfer(prisma, r, parked);
      } catch (e) {
        result = "errors";
        log("error", "gasless-relayer", "request processing failed", { id: r.id, kind: r.kind, error: e.message });
      }
      out[result]++;
      // 沒有結果的請求也要更新檢查時間，讓佇列輪轉（否則一直排在最前面）
      if (result === "unknown" || result === "errors") await touch(prisma, r).catch(() => {});
    }
  }
  return out;
}

const loop = makeLoop("gaslessRelayer", () => config.gasless.pollMs, runOnce);

module.exports = { ...loop, runOnce, verifyFinality, _test: { finish } };
