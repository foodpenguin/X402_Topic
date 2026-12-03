// src/workers/gaslessRelayer.js
// Gasless 代送（規格 v3 §13）：把已受理的請求送上鏈。
//
// 送出者只付 gas，沒有任何鏈上特權，也不能更改款項去向：
//   DEPOSIT   DepositRouter.depositWithAuthorization   USDC 依使用者的 EIP-3009 簽名轉給 Router，扣手續費後存入 Vault
//   BURN      SourceRouter.burnWithAuthorization       同上，扣手續費後在來源鏈燒毀（之後的流程同一般跨鏈入金）
//   WITHDRAW  Vault.userWithdrawFor／providerWithdrawFor  既有的 WithdrawProof 加上帳戶對出金請求的簽名；款項只付給帳戶本人
//   EXACT     USDC.transferWithAuthorization              x402 exact（D23）：付款人簽名的轉帳，款項直接轉給 payTo，不經過 Vault
//   MANDATE_REGISTER／MANDATE_REVOKE  Vault.registerMandate／revokeMandateFor   支出委託的登記與撤銷（AGENT_MANDATE_PLAN 第 5.5 節）：
//             擁有者（登記時另加委派金鑰）簽名的內容送上鏈，代送者只付 gas；沒有資金效果，也不能更改簽名涵蓋的欄位。
//             「是否已使用」= 委託已登記（登記）／已有撤銷時間（撤銷）；兩者在合約都是冪等的，多送的交易最多 revert，不會重複生效。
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
// 已廣播的交易怎麼重送、何時判定被取代或放棄，依與結算共用的規則（規格 v3 §17；sdk/common/txpool.js，由 txrunner 執行）：
//   - 被取代：nonce 已用、沒有收據時先等 GASLESS_REPLACED_GRACE_MS，之後再查一次收據仍沒有才判定。
//     出金 proof 已回收時的結案分支也用同一個判定（第三輪審查 T-5）：收據查不到時不提早退回免費名額。
//   - 放棄：nonce 未用、兩次相隔的檢查都不在交易池，而且從未被接受時一直被明確拒絕或授權快到期、曾被接受時授權已過期
//     → 依「沒有在鏈上生效」處理（第四輪審查 U-2）。
//   - 代送不加價（成本由使用者簽名的手續費支付；gas 價格過高時暫停送出）。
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
const clock = require("../core/clock");
const txpool = require("../../sdk/common/txpool");
const txrunner = require("../../sdk/common/txrunner");
const { versionFromRaw, legacyBroadcasts, stateOf } = require("../chain/txversion");
const { redactUrls, shortMessage } = require("../../sdk/common/redact");

const { KIND } = gasless;
const BATCH = 25;
const OPEN = ["QUEUED", "SENT"];
const CONSUMED_MARK = "AUTHORIZATION_CONSUMED_EVENT_NOT_FOUND";
// 清除已廣播的交易（重新建立前）：在途紀錄一併清空
const CLEAR_TX = { txHash: null, rawTx: null, txNonce: null, sentAt: null, lastBroadcastAt: null, txState: {} };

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
// 來源鏈各自一條佇列（各鏈的代送者 nonce 互不相干；規格 v3 §12.10）
const queueOf = (r) => (r.kind === KIND.BURN ? ownQueue(`source:${r.chainId}`) : gasless.hasDedicatedRelayer() ? ownQueue("destination") : withSender);

/** 請求所屬的處理批次：出金、入金各一批，代送燒毀每條來源鏈一批 */
const laneOf = (r) => (r.kind === KIND.BURN ? `${KIND.BURN}:${r.chainId}` : r.kind);

// 錯誤訊息會經 API 對外顯示：去掉可能含金鑰的網址
const errText = (e) => shortMessage(e).slice(0, 300);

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
  if (gasless.isMandateKind(r.kind)) return gasless.mandateConsumed(r, blockTag);
  if (r.kind === KIND.WITHDRAW) return chain.isNonceUsed(r.account, Number(r.authNonce), blockTag);
  return gasless.authorizationState(r, r.account, r.authNonce, blockTag);
}

/**
 * 交易沒有在鏈上生效（模擬或執行 revert）。可能是別人已經用掉這份授權：先再讀一次鏈上狀態。
 * 達到次數上限後標為 FAILED；之前退回 QUEUED 等待重試。
 */
async function rejected(prisma, r, reason, { mined = false } = {}) {
  const used = await consumed(r);
  if (used === null) return "unknown";
  if (used) return r.kind === KIND.WITHDRAW || gasless.isMandateKind(r.kind) ? resolveWithdrawUsed(prisma, r) : resolveConsumed(prisma, r);
  const attempts = r.attempts + 1;
  const data = { attempts, lastError: `not accepted on-chain: ${reason}`.slice(0, 400), ...CLEAR_TX, txRev: { increment: 1 } };
  // 交易已上鏈（執行失敗）：Gateway 付了 gas。記下來，之後結案時不退免費名額（審查 R-4）
  if (mined) data.gasSpent = true;
  if (attempts >= config.gasless.maxAttempts) await finish(prisma, r, "FAILED", data);
  else await touch(prisma, r, { status: "QUEUED", ...data });
  return "rejected";
}

// ── 已廣播的交易：與結算共用的規則（規格 v3 §17）────────────

/** 共用規則的參數：代送不加價；出金 proof 已回收時不重送、不放棄（只判定結果） */
function relayPolicy({ reclaim = false } = {}) {
  const g = config.gasless;
  return {
    bump: false,
    rebroadcast: !reclaim,
    abandon: !reclaim,
    rebroadcastMs: g.rebroadcastMs,
    replacedGraceMs: g.replacedGraceMs,
    absentRecheckMs: g.absentRecheckMs,
    maxRejections: g.maxRejections,
    abandonMarginSec: g.abandonMarginSeconds,
  };
}

/** RelayRequest → 在途紀錄（只有一個版本）。第三輪審查之前寫入的列沒有 txState：由 rawTx 組出。_rev 是 txRev */
function relayRecord(r) {
  const st = r.txState && typeof r.txState === "object" && !Array.isArray(r.txState) ? r.txState : {};
  const signedAt = (r.sentAt || r.createdAt).getTime();
  let versions = Array.isArray(st.versions) && st.versions.length ? st.versions : null;
  if (!versions) {
    // 舊列沒有逐次的廣播結果：已廣播（SENT），視為可能已被接受（期限之前不放棄；第四輪審查 U-2）
    const base = r.rawTx ? versionFromRaw(r.rawTx, signedAt) : { hash: r.txHash, raw: null, type: 2, maxFeePerGas: null, maxPriorityFeePerGas: null, gasPrice: null, signedAt };
    versions = [{ ...base, broadcasts: legacyBroadcasts(signedAt) }];
  }
  return { ...txpool.normalizeRecord({ ...st, nonce: r.txNonce, versions, settleBy: Number(r.validBefore) }), _rev: r.txRev };
}

/** txrunner 的 io：紀錄存在 RelayRequest（txState、txRev；同一筆交易才寫得進去） */
function relayIo(prisma, r, provider, relayerAddress, head) {
  return {
    async load() {
      const fresh = await prisma.relayRequest.findUnique({ where: { id: r.id } });
      return fresh && fresh.status === "SENT" && fresh.txHash === r.txHash ? relayRecord(fresh) : null;
    },
    async save(rec) {
      const all = rec.versions.flatMap((v) => v.broadcasts || []);
      const lastAt = all.reduce((m, b) => (m === null || b.last > m ? b.last : m), null);
      const lastB = txpool.latestBroadcast(rec.versions[rec.versions.length - 1]);
      const data = { txState: stateOf(rec), txRev: { increment: 1 } };
      if (lastAt !== null) data.lastBroadcastAt = new Date(lastAt);
      // 錯誤訊息會經 API 對外顯示：沒有得到節點判斷的寫「結果未知」，節點明確拒絕的寫出分類（§17.3）
      if (lastB && !txpool.ACCEPTED_LIKE.has(lastB.result)) {
        const what = lastB.result === txpool.CLASS.RETRYABLE ? "broadcast outcome unknown" : `broadcast ${lastB.result}`;
        data.lastError = redactUrls(`${what}: ${lastB.error}`).slice(0, 300);
      }
      const w = await prisma.relayRequest.updateMany({ where: { id: r.id, status: "SENT", txHash: r.txHash, txRev: rec._rev }, data });
      if (w.count !== 1) throw Object.assign(new Error("relay request was updated by another process"), { code: "STORE_CONFLICT" });
      return { ...rec, _rev: rec._rev + 1 };
    },
    // 沒有 nonce 的舊列：nonce 視為未知（不判定被取代或放棄，只重送）
    nonce: () => (r.txNonce === null || r.txNonce === undefined ? Promise.reject(new Error("no nonce recorded")) : provider.getTransactionCount(relayerAddress, "latest")),
    receipt: (hash) => provider.getTransactionReceipt(hash),
    inPool: async (hash) => (await provider.getTransaction(hash)) !== null,
    market: () => Promise.reject(new Error("relay transactions are not fee-bumped")),
    send: (raw) => provider.broadcastTransaction(raw),
    sign: () => Promise.reject(new Error("relay transactions are not fee-bumped")),
    now: () => clock.nowMs(),
    chainNow: async () => (head ? Number(head.timestamp) : (await provider.getBlock("latest")).timestamp),
  };
}

/** 對已廣播（SENT）的交易跑一輪共用規則；回傳 txrunner 的結果 */
async function judgeSent(prisma, r, provider, relayerAddress, { reclaim = false, head = null } = {}) {
  const res = await txrunner.runRound(relayIo(prisma, r, provider, relayerAddress, head), relayRecord(r), relayPolicy({ reclaim }));
  for (const a of res.alerts) {
    log("alert", "gasless-relayer", a.type === "insufficient_funds" ? "relayer cannot pay gas; keep it funded (the transaction is retried every round)" : a.type, { ...a, id: r.id, kind: r.kind, relayer: relayerAddress });
  }
  // 簽名或寫回 RelayRequest 失敗（例如 PostgreSQL 寫入錯誤）：txrunner 不拋出，交易留在途；這裡告警（alerts 依類別節流；第五輪審查 V-9）
  if (res.ioErrors > 0) {
    log("alert", "gasless-relayer", "could not sign or save the relay transaction record; keeping it in flight", { id: r.id, kind: r.kind, reason: res.reason, error: res.ioError, ioErrors: res.ioErrors });
  }
  return res;
}

/** 已確認被取代、沒有收據：清除交易欄位，回到 QUEUED（同一筆交易、同一個紀錄版本才清除） */
async function clearReplaced(prisma, r, rev) {
  const res = await prisma.relayRequest.updateMany({
    where: { id: r.id, status: "SENT", txHash: r.txHash, txRev: rev },
    data: { status: "QUEUED", ...CLEAR_TX, txRev: { increment: 1 }, lastCheckedAt: new Date(), lastError: "previous transaction was replaced or dropped" },
  });
  return res.count > 0;
}

/**
 * 已廣播（SENT）但尚未結案的交易。
 * @returns {Promise<string|null>} 這一輪的結果；null 表示沒有在途的交易，可以（重新）建立
 */
async function settleSent(prisma, r, provider, relayerAddress, head = null) {
  if (r.status !== "SENT" || !r.txHash) return null;
  let res;
  try {
    res = await judgeSent(prisma, r, provider, relayerAddress, { head });
  } catch {
    return "unknown";
  }
  if (res.outcome === "mined") {
    if (res.receipt.status !== 1) return rejected(prisma, r, `reverted on-chain: ${res.hash}`, { mined: true });
    return "unknown"; // 收據成功但「是否已使用」讀到 false：讀到落後的節點，下一輪再看
  }
  if (res.outcome === "replaced") {
    // 寬限期後再查一次收據仍沒有：被取代且沒有上鏈。呼叫端在同一輪繼續判斷（期限已過就結案並依規則退名額），不停在 pending（第二輪審查 S-2）
    return (await clearReplaced(prisma, r, res.record._rev)) ? "replaced" : "pending";
  }
  if (res.outcome === "abandoned") {
    // nonce 未用、兩次檢查都不在交易池、一直被拒或授權快到期：依「沒有在鏈上生效」處理（先以版本號確認紀錄沒有被別的行程改動）
    const claimed = await prisma.relayRequest.updateMany({ where: { id: r.id, status: "SENT", txHash: r.txHash, txRev: res.record._rev }, data: { txRev: { increment: 1 } } });
    if (claimed.count === 0) return "pending";
    log("alert", "gasless-relayer", "relay transaction abandoned (nonce unused, not in the pool)", { id: r.id, kind: r.kind, txHash: r.txHash, reason: res.reason });
    return rejected(prisma, r, `relay transaction abandoned: ${res.reason}`);
  }
  if (res.outcome === "gone") return "unknown"; // 另一個行程已處理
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
  // 先保存再廣播：之後不論回應是否遺失，都知道在途的是哪一筆交易（在途紀錄見規格 v3 §17.1）
  const txState = txpool.newRecord({ nonce: request.nonce, hash: txHash, raw: rawTx, fees: request, signedAt: clock.nowMs(), settleBy: Number(r.validBefore) });
  const saved = await touch(prisma, r, { status: "SENT", txHash, rawTx, txNonce: request.nonce, sentAt: new Date(), lastBroadcastAt: null, relayer: relayer.address, lastError: null, txState, txRev: { increment: 1 } });
  if (!saved) return "skipped"; // 期間已被結案

  // 第一次廣播也依共用的規則（§17 規則 2）。沒有被節點接受（回應遺失、被拒）：留在 SENT，下一輪由 settleSent 處理
  const fresh = await prisma.relayRequest.findUnique({ where: { id: r.id } });
  if (!fresh || fresh.status !== "SENT" || fresh.txHash !== txHash) return "skipped";
  const first = await judgeSent(prisma, fresh, provider, relayer.address, {});
  if (!first.broadcasts.some((b) => txpool.ACCEPTED_LIKE.has(b.result))) return "unknown";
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
  const t = gasless.target(r);
  if (r.txHash) {
    try {
      const receipt = await t.provider.getTransactionReceipt(r.txHash);
      if (receipt && receipt.status === 1) return confirm(prisma, r, { blockNumber: BigInt(receipt.blockNumber), external: false });
    } catch {
      return "unknown";
    }
  }
  const head = await gasless.latestBlock(r);
  if (!head) return "unknown";
  // EXACT 沒有 Router：以 USDC 的 AuthorizationUsed 事件找出使用這份授權的交易（任何人都能以同一份簽名送出）
  const ev = r.kind === KIND.EXACT ? await gasless.findAuthorizationUsed(r, head.number) : await gasless.findRelayEvent(r, r, head.number);
  if (ev === null) return "unknown";
  if (ev) {
    return confirm(prisma, r, {
      txHash: ev.txHash,
      blockNumber: BigInt(ev.blockNumber),
      relayer: ev.relayer,
      rawTx: null,
      external: ev.relayer !== gasless.relayerAddress(r), // 上一輪結果未知的交易也是本服務送出的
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
  const t = gasless.target(r);
  if (!t) return "skipped"; // 設定已移除該 Router
  // 該來源鏈未通過核對（RPC 讀不到）或已停用：不讀也不送，等核對通過
  if (r.kind === KIND.BURN && !(await gasless.ensureBurnRouter(r.chainId))) return "skipped";
  // 先取區塊，再以同一個區塊高度讀狀態：時間與狀態來自同一個視圖
  const head = await gasless.latestBlock(r);
  if (!head) return "unknown";
  const used = await consumed(r, head.number);
  if (used === null) return "unknown";
  if (used) return resolveConsumed(prisma, r);

  const relayer = gasless.getRelayer(r);
  let sent = await settleSent(prisma, r, t.provider, relayer.address, head);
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
  if (parked[laneOf(r)]) {
    await touch(prisma, r, { lastError: "gas price is above the configured limit; waiting" });
    return "skipped";
  }

  const p = r.params;
  if (r.kind === KIND.EXACT) {
    // 付款人簽名的轉帳：收款方（beneficiary = payTo）、金額、期限與 nonce 都在簽名內，代送者不能更改
    const usdc = new ethers.Contract(t.usdc, gasless.getUsdc(r).interface, relayer);
    return queueOf(r)(async () => {
      const fresh = await prisma.relayRequest.findUnique({ where: { id: r.id } });
      if (!fresh || fresh.status !== "QUEUED") return "skipped";
      if ((await consumed(r)) !== false) return "unknown";
      return send(prisma, fresh, relayer, () =>
        usdc.transferWithAuthorization.populateTransaction(r.account, r.beneficiary, r.amount, r.validAfter, r.validBefore, r.authNonce, p.v, p.r, p.s)
      );
    });
  }
  const router = gasless.getRouter(r, relayer);
  const auth = { from: r.account, amount: r.amount, validAfter: r.validAfter, validBefore: r.validBefore, v: p.v, r: p.r, s: p.s };
  return queueOf(r)(async () => {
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

// ── 支出委託的登記與撤銷 ────────────────────

/** 委託代送：以 RelayRequest.params 還原 Vault 的 SpendingMandate 參數 */
function mandateArg(p) {
  const m = p.mandate;
  return { owner: m.owner, delegate: m.delegate, maxPerLock: BigInt(m.maxPerLock), totalCap: BigInt(m.totalCap), validAfter: BigInt(m.validAfter), expiresAt: BigInt(m.expiresAt), registerBy: BigInt(m.registerBy), salt: m.salt };
}

async function processMandate(prisma, r, parked) {
  const t = gasless.target(r);
  const head = await gasless.latestBlock(r);
  if (!head) return "unknown";
  const used = await consumed(r, head.number);
  if (used === null) return "unknown";
  if (used) return resolveWithdrawUsed(prisma, r); // 與出金相同：已生效，依收據或標為外部送出

  const relayer = gasless.getRelayer(r);
  let sent = await settleSent(prisma, r, t.provider, relayer.address, head);
  if (sent === "replaced") {
    r = (await prisma.relayRequest.findUnique({ where: { id: r.id } })) || r;
    sent = null;
  }
  if (sent) return sent;
  if (BigInt(head.timestamp) >= r.validBefore) {
    await finish(prisma, r, "EXPIRED", { lastError: r.kind === KIND.MANDATE_REGISTER ? "registerBy passed before the mandate could be registered" : "request expired before it could be relayed" });
    return "expired";
  }
  if (shouldWait(r)) return "skipped";
  if (parked[laneOf(r)]) {
    await touch(prisma, r, { lastError: "gas price is above the configured limit; waiting" });
    return "skipped";
  }

  const vault = chain.getVault(relayer);
  const p = r.params;
  return queueOf(r)(async () => {
    const fresh = await prisma.relayRequest.findUnique({ where: { id: r.id } });
    if (!fresh || fresh.status !== "QUEUED") return "skipped";
    if ((await consumed(r)) !== false) return "unknown";
    return send(prisma, fresh, relayer, () =>
      r.kind === KIND.MANDATE_REGISTER
        ? vault.registerMandate.populateTransaction(mandateArg(p), p.ownerSignature, p.delegateSignature)
        : vault.revokeMandateFor.populateTransaction(mandateArg(p), p.ownerSignature)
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
    // 結案前先判定在途的交易（第二輪審查 S-2）。不重送：proof 已過期，上鏈也只會 revert。
    // 「被取代」與其他分支用同一個判定（規格 v3 §17 規則 5；第三輪審查 T-5）：nonce 已用而查不到收據時先等寬限期、再查一次收據，
    // 不在節點落後時把已上鏈（已付 gas）的交易當成沒上鏈而退回免費名額
    const data = { lastError: "proof expired unused and was reclaimed" };
    if (r.status === "SENT" && r.txHash) {
      let res;
      try {
        res = await judgeSent(prisma, r, chain.getProvider(), gasless.getRelayer(KIND.WITHDRAW).address, { reclaim: true });
      } catch {
        return "unknown";
      }
      if (res.outcome === "gone") return "unknown";
      if (res.outcome === "mined") {
        Object.assign(data, { gasSpent: true, lastError: `${data.lastError}; the relay transaction was mined and reverted` });
      } else if (res.outcome === "replaced") {
        // 被取代且沒有收據：什麼都沒上鏈
        Object.assign(data, { ...CLEAR_TX, txRev: { increment: 1 }, lastError: `${data.lastError}; the relay transaction was replaced or dropped` });
      } else if (res.nonce === null || res.reason === "replaced-grace" || res.reason === "receipt-unknown") {
        return "pending"; // nonce 讀不到，或寬限期內：結果還不能判定
      }
      // 其餘（nonce 未用，交易可能仍在交易池）：結果未判明，結案但不退名額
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
  let sent = await settleSent(prisma, r, chain.getProvider(), relayer.address, head);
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
  return queueOf({ kind: KIND.WITHDRAW })(async () => {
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
      // 由別人送出、沒有交易可核對的委託登記／撤銷：鏈上狀態仍成立就視為已 finalized（兩者都不會被撤回，重組之外沒有回復路徑）
      if (gasless.isMandateKind(r.kind) && (await consumed(r)) === true) {
        await prisma.relayRequest.updateMany({ where: { id: r.id, status: "CONFIRMED" }, data: { finalized: true } });
        out.finalized++;
        continue;
      }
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
    // 目標鏈（入金與出金）共用一個 finality 高度；來源鏈各自依該鏈的確認數
    const chainKey = r.kind === KIND.BURN ? `${KIND.BURN}:${r.chainId}` : KIND.DEPOSIT;
    if (r.kind === KIND.BURN && !gasless.target(r)) continue; // 設定已移除該來源鏈的 Router
    if (finals[chainKey] === undefined) finals[chainKey] = await gasless.finalBlock(r.kind === KIND.BURN ? r : KIND.DEPOSIT);
    if (finals[chainKey] === null || BigInt(finals[chainKey]) < r.blockNumber) continue;
    const provider = r.kind === KIND.WITHDRAW ? chain.getProvider() : gasless.target(r).provider;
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
        txState: {},
        txRev: { increment: 1 },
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
  if (!config.gasless.enabled && !config.x402.exact.enabled && !config.mandate.relay.enabled) return { disabled: true };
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
  // 各批各取一批：出金、入金、每條來源鏈的燒毀。某一條鏈的 RPC 出問題時，不會把另一條鏈的請求擋在後面
  const lanes = [
    { key: KIND.WITHDRAW, where: { kind: KIND.WITHDRAW }, ref: KIND.WITHDRAW },
    { key: KIND.DEPOSIT, where: { kind: KIND.DEPOSIT }, ref: KIND.DEPOSIT },
    // x402 exact（D23）：與入金同在目標鏈、共用代送者金鑰與佇列
    { key: KIND.EXACT, where: { kind: KIND.EXACT }, ref: KIND.EXACT },
    // 支出委託的登記與撤銷：同在目標鏈、共用代送者金鑰與佇列
    { key: KIND.MANDATE_REGISTER, where: { kind: KIND.MANDATE_REGISTER }, ref: KIND.MANDATE_REGISTER },
    { key: KIND.MANDATE_REVOKE, where: { kind: KIND.MANDATE_REVOKE }, ref: KIND.MANDATE_REVOKE },
  ];
  // 代送燒毀：每條來源鏈一批（含設定已移除 Router 的舊請求所在的鏈，那些請求會被略過、不會被送出）
  const burnChains = await prisma.relayRequest.findMany({ where: { kind: KIND.BURN, status: { in: OPEN } }, distinct: ["chainId"], select: { chainId: true } });
  for (const { chainId } of burnChains) lanes.push({ key: `${KIND.BURN}:${chainId}`, where: { kind: KIND.BURN, chainId }, ref: { kind: KIND.BURN, chainId } });

  for (const lane of lanes) {
    const rows = await prisma.relayRequest.findMany({
      where: { ...lane.where, status: { in: OPEN } },
      orderBy: [{ lastCheckedAt: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }],
      take: BATCH,
    });
    if (rows.length === 0) continue;
    parked[lane.key] = (await gasless.gasAboveLimit(lane.ref)) !== false; // 未知時也先不送
    for (const r of rows) {
      let result;
      try {
        result =
          r.kind === KIND.WITHDRAW
            ? await processWithdraw(prisma, r, parked)
            : gasless.isMandateKind(r.kind)
              ? await processMandate(prisma, r, parked)
              : await processTransfer(prisma, r, parked);
      } catch (e) {
        result = "errors";
        log("error", "gasless-relayer", "request processing failed", { id: r.id, kind: r.kind, chainId: r.chainId, error: e.message });
      }
      out[result]++;
      // 沒有結果的請求也要更新檢查時間，讓佇列輪轉（否則一直排在最前面）
      if (result === "unknown" || result === "errors") await touch(prisma, r).catch(() => {});
    }
  }
  return out;
}

const loop = makeLoop("gaslessRelayer", () => config.gasless.pollMs, runOnce);

module.exports = { ...loop, runOnce, verifyFinality, _test: { finish, judgeSent } };
