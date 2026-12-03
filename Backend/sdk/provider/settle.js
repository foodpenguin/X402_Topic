// sdk/provider/settle.js
// 供應商自行送鏈結算（規格 v3 §3 階段二；D14）。只需要一個 RPC、保存的證據包與付 gas 的金鑰；不需要 Gateway 在線。
//
// 時間規則由合約強制，這裡只是事先檢查並說明原因：
//   now ≤ expiresAt + SETTLEMENT_GRACE              需要 Gateway 的結算附署
//   之後到 expiresAt + GRACE + SELF_SETTLE_WINDOW    不需要結算附署
//   更晚                                             不能再結算
//
// 交易的限制（FIX_PLAN B-1）：Gateway 長時間停機後，待結算的項目可能有上百筆。單筆交易有 gas 上限
// （Base 為 16,777,216）與交易池的大小上限（約 128 KiB），每筆項目約 1 KB、87k～137k gas，約 120～145 筆就送不出去。
// 所以這裡依兩個上限切批、期限早的先送，逐批送出、逐批等待；某一批失敗不影響下一批。
//
// 交易的送出（FIX_PLAN B-4；規格 v3 §17）：先簽名並保存原始交易（pendingTx），再廣播；同一個付 gas 的帳戶一次只有一筆在途的批次。
// 在途交易的重送、加價、放棄與「被取代」的判定全部交給共用的規則（sdk/common/txpool.js 的狀態機、sdk/common/txrunner.js 執行），
// 與 Gateway 的結算代送、Gasless 代送相同（第三輪審查 T-1～T-10）：
//   - 每一輪重送手續費最高的版本；被節點接受卻等夠久仍未上鏈時，以同一個 nonce、以簽過的最高版本為基準提高手續費（有上限）。
//   - 節點回應依 §17.3 分類：替換價格不足是正常的；低於節點最低價格立即加價；餘額不足告警但不放棄、不加價；其他明確拒絕計入放棄。
//   - 放棄只在 nonce 未用、兩次相隔的檢查所有版本都不在交易池，而且從未被接受時拒絕次數或期限已近、曾被接受時期限已過；
//     項目下一輪重新預檢（第四輪審查 U-2、U-5）。
//   - 簽名或 store 讀寫失敗不拋錯：在途交易留到下一次呼叫，次數記在 out.ioErrors（U-7）。
//   - nonce 被別的交易用掉、所有版本都沒有收據時，寬限期後再查一次收據才判定被取代；項目下一輪重新預檢。
//   - 在途紀錄以版本號比較後寫入；共用 store 的另一個行程已更新時重新讀取、重新判定。
// 鏈上以 macaroonId 去重，重送或另一個版本上鏈都不會重複扣款。

"use strict";

const { ethers } = require("ethers");
const { toSettlementItem } = require("../common/credential");
const t = require("../common/types");
const mandateRules = require("../common/mandate");
const txpool = require("../common/txpool");
const txrunner = require("../common/txrunner");
const { redactUrls } = require("../common/redact");

const VAULT_ABI = [
  "function SETTLEMENT_GRACE() view returns (uint256)",
  "function SELF_SETTLE_WINDOW() view returns (uint256)",
  "function isSettled(bytes32) view returns (bool)",
  // 支出委託：模擬被拒時，用它們把原因歸類到 11～16（classifyMandateRejection）
  "function MAX_MACAROON_TTL() view returns (uint256)",
  "function REVOKE_GRACE() view returns (uint256)",
  "function getDelegateMandate(address delegate) view returns (bytes32)",
  "function getMandate(bytes32 mandateHash) view returns (tuple(address owner, uint64 validAfter, uint64 expiresAt, uint96 maxPerLock, uint96 totalCap))",
  "function getMandateSpent(bytes32 mandateHash) view returns (uint256)",
  "function getMandateRevokedAt(bytes32 mandateHash) view returns (uint64)",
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
  // 委派簽名（支出委託）的原因，與合約 Vault.sol、協議規格 v3 §5 同步；13 是暫時性，其餘永久
  ...mandateRules.MANDATE_REASON_NAMES,
};

// 永久的委託原因（11、12、14、15、16）：重送也不會成功。13（MANDATE_NOT_YET_VALID）不在內：區塊時間追上 validAfter 就會成立，
// 可以在結算期限前重送
const PERMANENT_MANDATE_REASONS = new Set(
  Object.entries(mandateRules.MANDATE_REASON_NAMES)
    .filter(([code]) => mandateRules.isPermanentMandateReason(Number(code)))
    .map(([, name]) => name)
);

// 略過的原因中，會改變會話最終狀態的兩種（供應商的 store 依此標記「已在鏈上結算」或「已逾期」）
const SKIP = {
  ALREADY_SETTLED: "already settled on-chain",
  DEADLINE_PASSED: "settlement deadline has passed",
  NOTHING_TO_SETTLE: "zero or missing report (nothing to settle)",
};
// 最終狀態（第三輪審查 T-2）：已在鏈上結算、沒有可結算的金額、或期限已過。其他（在途、被放棄、被取代、RPC 錯誤、模擬被拒、等待附署期限）都不是。
// 例外：永久的委託原因（AGENT_MANDATE_PLAN §5.6）也是最終狀態，重試沒有意義；13 不是
const FINAL_REASONS = new Set([...Object.values(SKIP), ...PERMANENT_MANDATE_REASONS]);

// 預設的交易上限：低於 Base 的單筆交易 gas 上限 16,777,216 與交易池約 128 KiB，留出估算誤差與交易其他欄位的空間
const DEFAULTS = {
  maxTxGas: 14_000_000n, // 每批 estimateGas 的上限
  maxTxBytes: 100_000, // 每批 calldata 的位元組上限（實際的 ABI 編碼長度）
  gasLimitCap: 16_000_000n, // 送出時的 gasLimit 上限（estimate + 20%）
  waitTimeoutMs: 60_000, // 每次呼叫等待收據的時間
  bumpAfterSeconds: 180, // 最後一個版本建立後等了這麼久仍未上鏈，才提高手續費（§17 規則 1、7）
  feeBumpPercent: 20, // 每次至少提高的百分比（節點要求替換交易至少 +10%）
  maxFeeMultiplier: 5n, // 手續費上限：第一版的倍數
  maxRejections: 5, // 放棄的條件之一（只對從未被接受的交易）：節點連續明確拒絕這麼多次（連線錯誤、餘額不足不計；§17 規則 4）
  abandonMarginSeconds: 900, // 放棄的條件之一（只對從未被接受的交易）：批次中最早的結算期限只剩這麼多秒
  absentRecheckMs: 30_000, // 放棄前「所有版本都不在交易池」的兩次檢查至少相隔這麼久
  replacedGraceMs: 30_000, // nonce 已被用掉、沒有收據時，等這麼久再查一次收據才判定被取代（§17 規則 5）
  rebroadcastMs: 15_000, // 同一個版本兩次廣播之間至少相隔這麼久
  pollMs: 1_000,
};

const errText = txpool.errText;
const isGasLimitError = (e) => /gas required exceeds|exceeds (block )?gas limit|exceeds allowance|out of gas|intrinsic gas too high|oversized data|tx size|too large/i.test(errText(e));
const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

/** 記憶體版的在途紀錄（腳本用）；SDK 以持久的 store 實作同一個介面，行程重啟後能接續。
 *  與 SDK 的 store 一樣以版本號比較後寫入（§17 規則 6）：讀取之後紀錄被改動過，寫入就失敗（code STORE_CONFLICT）。 */
function memoryPendingTx() {
  let rec = null;
  let v = 0;
  let seen = 0;
  const conflict = () => Object.assign(new Error("the in-flight record was modified by another writer"), { code: "STORE_CONFLICT" });
  return {
    async load() {
      seen = v;
      return rec ? JSON.parse(JSON.stringify(rec)) : null;
    },
    async save(r) {
      if (seen !== v) throw conflict();
      v++;
      seen = v;
      r._v = v;
      rec = JSON.parse(JSON.stringify(r));
    },
    async clear() {
      if (seen !== v) throw conflict();
      v++;
      seen = v;
      rec = null;
    },
  };
}

/**
 * @param {object} p
 * @param {import('ethers').Signer} p.wallet     付 gas 的帳戶（已連上 RPC）。不必是供應商本人：任何人都能代送已簽好的證據
 * @param {object[]} p.evidences                  證據包（x402-evidence-v3）；必須屬於同一個 Vault
 * @param {boolean} [p.dryRun]
 * @param {object} [p.vaultAbi]                   完整的 Vault ABI（用來解析事件）；省略時使用上面的最小 ABI
 * @param {{load:()=>Promise<object|null>, save:(r:object)=>Promise<void>, clear:()=>Promise<void>}} [p.pendingTx]
 *        在途交易的保存處。省略時只存在這次呼叫的記憶體中（呼叫結束仍未上鏈時，結果的 pending 會帶著雜湊）
 * @param {object} [p.limits]                     覆寫 DEFAULTS（maxTxGas、maxTxBytes、waitTimeoutMs、bumpAfterSeconds…）
 * @param {(macaroonId:string)=>Promise<bigint|number|string|null>} [p.expiresAtOf]
 *        憑證的 expiresAt（Unix 秒）；用來為沒有結算期限的舊格式在途紀錄補上期限（紀錄中的憑證不一定在這次的 evidences 裡）。
 *        省略時只用 evidences
 * @param {()=>number} [p.nowMs]                  毫秒；測試用
 * @param {(ms:number)=>Promise<void>} [p.sleep]  測試用
 * @returns {Promise<{vault, chainId, dryRun, items, posted, tx, txs, applied, rejected, pending}>}
 *   items：每張憑證一列 {macaroonId, action: "post"|"skip"|"pending", reason, tx?, applied?}
 *   txs：這次呼叫上鏈的每一批 {hash, items, applied, rejected, status}
 *   pending：呼叫結束時仍在途的交易 {hash, nonce, items}，沒有時為 null
 */
/** 證據或設定本身的錯誤：重試不會改變結果（第二輪審查 S-6），code 為 INVALID_EVIDENCE */
function evidenceError(message) {
  return Object.assign(new Error(message), { code: "INVALID_EVIDENCE" });
}

async function selfSettle({ wallet, evidences, dryRun = false, vaultAbi, pendingTx, limits = {}, expiresAtOf, nowMs = Date.now, sleep = sleepDefault }) {
  if (!evidences || evidences.length === 0) throw evidenceError("no evidence found");
  const L = { ...DEFAULTS, ...limits };
  const provider = wallet.provider;
  const { chainId } = await provider.getNetwork();
  const vaultAddr = evidences[0].vault;
  for (const e of evidences) {
    if (!e || typeof e !== "object" || !e.authorization) throw evidenceError(`evidence ${e?.macaroonId ?? "?"} has no authorization (not an x402-evidence-v3 bundle)`);
    if (Number(e.chainId) !== Number(chainId)) throw evidenceError(`evidence is for chain ${e.chainId}, RPC is chain ${chainId}`);
    if (ethers.getAddress(e.vault) !== ethers.getAddress(vaultAddr)) throw evidenceError("evidence bundles refer to different vaults");
  }

  const vault = new ethers.Contract(vaultAddr, vaultAbi || VAULT_ABI, wallet);
  const store = pendingTx || memoryPendingTx();
  // rpcErrors：這一輪遇到的 RPC 錯誤次數（連線、逾時、限流；含在途交易的查詢與重送），呼叫端可據以判斷是否該停止（第二輪審查 S-7）
  // ioErrors：在途交易的簽名或 pendingTx store 讀寫失敗的次數（不拋出；在途交易留到下一輪，第四輪審查 U-7）；ioError 是最後一次的訊息
  // chainNow：這一輪讀到的鏈上時間（秒）；讀不到時為 null
  const out = { vault: vaultAddr, chainId: Number(chainId), dryRun, items: [], posted: 0, tx: null, txs: [], applied: 0, rejected: [], pending: null, alerts: [], rpcErrors: 0, ioErrors: 0, chainNow: null };
  const byId = new Map(); // macaroonId（小寫）→ out.items 的列

  const setItem = (id, row) => {
    const key = id.toLowerCase();
    const cur = byId.get(key);
    if (cur) Object.assign(cur, row);
    else {
      const r = { macaroonId: id, ...row };
      byId.set(key, r);
      out.items.push(r);
    }
  };

  // ── 1. 先處理上次留下的在途交易（dryRun 不動它）─────────────────────────
  // 沒有結算期限的紀錄（舊格式）一律先補期限：第一次讀取與 txrunner 在寫入衝突後的重新讀取都經過這裡
  const legacy = (r) => (r && r.settleBy == null && !r.legacyChecked ? _withLegacyDeadline({ rec: r, vault, evidences, expiresAtOf, out }) : r);
  let inflight = dryRun ? null : await legacy(_normalize(await store.load()));
  if (inflight) {
    const state = await _drive({ provider, wallet, vault, store, rec: inflight, out, setItem, L, nowMs, sleep, legacy });
    if (state === "pending") {
      // 仍在途：這一輪不送新的批次（同一個帳戶一次只有一筆在途）。在途的項目標為 pending，其餘留到下一輪
      for (const id of inflight.items) if (!byId.has(id.toLowerCase())) setItem(id, { action: "pending", reason: "transaction in flight", tx: out.pending?.hash ?? null });
      for (const e of evidences) if (!byId.has(e.macaroonId.toLowerCase())) setItem(e.macaroonId, { action: "skip", reason: "waiting for the previous batch to be mined" });
      return _finish(out);
    }
    if (state === "abandoned") {
      // 放棄的原因（例如節點一直拒絕）多半也會讓新的批次被拒：這一輪不送，下一輪重新預檢
      for (const e of evidences) if (!byId.has(e.macaroonId.toLowerCase())) setItem(e.macaroonId, { action: "skip", reason: "not sent this round (the previous in-flight transaction was abandoned)" });
      return _finish(out);
    }
  }

  // ── 2. 預檢：任何一筆的 RPC 錯誤只讓該筆標為「未知、下輪再試」 ─────────────
  let grace;
  let selfWindow;
  let now;
  try {
    const [g, w, head] = await Promise.all([vault.SETTLEMENT_GRACE(), vault.SELF_SETTLE_WINDOW(), provider.getBlock("latest")]);
    grace = g;
    selfWindow = w;
    now = BigInt(head.timestamp);
    out.chainNow = now;
  } catch (e) {
    out.rpcErrors++;
    for (const ev of evidences) if (!byId.has(ev.macaroonId.toLowerCase())) setItem(ev.macaroonId, { action: "skip", reason: `rpc unavailable; retry later (${_short(e)})` });
    return _finish(out);
  }

  const candidates = [];
  for (const e of evidences) {
    const id = e.macaroonId;
    if (byId.has(id.toLowerCase())) continue; // 已由在途交易處理
    const expiresAt = BigInt(e.authorization.expiresAt);
    let skip = null;
    let item = null;
    try {
      if (!e.report || BigInt(e.report.actualAmount) === 0n) skip = SKIP.NOTHING_TO_SETTLE;
      else if (await vault.isSettled(id)) skip = SKIP.ALREADY_SETTLED;
      else if (now > expiresAt + grace + selfWindow) skip = SKIP.DEADLINE_PASSED;
      else if (now <= expiresAt + grace && !e.settlementAttestation) {
        skip = `needs Gateway settlement attestation until ${expiresAt + grace} (now ${now}); retry after that`;
      } else {
        item = toSettlementItem(e);
        const [applied] = await vault.postSettlement.staticCall([item]);
        if (applied !== 1n) {
          // 委派簽名的憑證被拒時，歸類出委託的原因（11～16），讓呼叫端知道是永久還是暫時的；歸類不出來才用泛用的訊息
          const mandateReason = await classifyMandateRejection(vault, item, now, { chainId: Number(chainId), vault: vaultAddr });
          // 競態：staticCall 回傳的只有筆數，看不到每筆的原因。若這張憑證在上面的 isSettled 之後、模擬之前被別人代送，模擬的拒絕其實是
          // ALREADY_SETTLED，而且它的結算已經把委託的 spent 拉高，歸類器會誤報成永久的 MANDATE_TOTAL_EXCEEDED（供應商會把會話標為已失效）。
          // 所以歸類「之後」再查一次：已結算是單向的（false→true），此時仍未結算代表歸類讀到的 spent 不含這張憑證
          if (await vault.isSettled(id)) skip = SKIP.ALREADY_SETTLED;
          else skip = mandateReason || "simulation: item would be rejected (check signatures and the user's on-chain balance)";
        }
      }
    } catch (err) {
      out.rpcErrors++;
      skip = `rpc error during precheck; retry later (${_short(err)})`;
    }
    if (skip) setItem(id, { action: "skip", reason: skip });
    else {
      setItem(id, { action: dryRun ? "post" : "queued", reason: null });
      candidates.push({ id, expiresAt, item });
    }
  }
  if (dryRun || candidates.length === 0) return _finish(out);

  // 期限近的先送
  candidates.sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : a.expiresAt > b.expiresAt ? 1 : 0));

  // ── 3. 依位元組上限切批，再以 estimateGas 對半切到不超過 gas 上限 ─────────
  // ABI 編碼的長度可以逐筆累加（每筆是一個 offset 字加上自己的內容），每筆只編碼一次（審查 R-10：原本每加一筆就重編整批）
  const byteBatches = [];
  let cur = [];
  let size = CALLDATA_OVERHEAD;
  for (const c of candidates) {
    const b = _calldataBytes(vault, [c]) - CALLDATA_OVERHEAD;
    if (cur.length > 0 && size + b > L.maxTxBytes) {
      byteBatches.push(cur);
      cur = [c];
      size = CALLDATA_OVERHEAD + b;
    } else {
      cur.push(c);
      size += b;
    }
  }
  if (cur.length) byteBatches.push(cur);

  // ── 4. 逐批送出、逐批等待；同一個帳戶一次只有一筆在途 ────────────────────
  for (const [bi, first] of byteBatches.entries()) {
    const queue = [first];
    while (queue.length) {
      const batch = queue.shift();
      let gas;
      try {
        gas = await vault.postSettlement.estimateGas(batch.map((c) => c.item));
      } catch (e) {
        // 每一筆都已單獨模擬通過，所以多筆的批次估算失敗（節點回報超過 gas 上限，或像 anvil 一樣以沒有資料的 revert 表示
        // 超過區塊上限）代表是整批太大：對半切。RPC 層的錯誤（連線、逾時）切了也沒用：這一輪停止，下一輪再試
        if ((isGasLimitError(e) || e?.code === "CALL_EXCEPTION") && batch.length > 1) {
          const mid = Math.ceil(batch.length / 2);
          queue.unshift(batch.slice(0, mid), batch.slice(mid));
          continue;
        }
        for (const c of batch) setItem(c.id, { action: "skip", reason: `gas estimation failed; retry later (${_short(e)})` });
        if (!(isGasLimitError(e) || e?.code === "CALL_EXCEPTION")) {
          out.rpcErrors++;
          _skipRest(byteBatches.slice(bi + 1), queue, setItem, "not sent this round (rpc error during gas estimation)");
          return _finish(out);
        }
        continue;
      }
      if (gas > BigInt(L.maxTxGas) && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        queue.unshift(batch.slice(0, mid), batch.slice(mid));
        continue;
      }
      let rec;
      try {
        // 批次中最早的結算期限：放棄的條件之一（§17 規則 4）
        const settleBy = batch.reduce((m, c) => (c.expiresAt < m ? c.expiresAt : m), batch[0].expiresAt) + grace + selfWindow;
        rec = await _signAndSave({ provider, wallet, vault, store, batch, gas, L, nowMs, settleBy });
      } catch (e) {
        if (txrunner.isConflict(e)) {
          // 共用 store 的另一個行程剛送出它的批次（同一個付 gas 的帳戶一次只有一筆在途）：這一輪不送，下一輪再預檢
          _skipRest([batch, ...byteBatches.slice(bi + 1)], queue, setItem, "waiting for another process's in-flight transaction");
          return _finish(out);
        }
        out.rpcErrors++;
        for (const c of batch) setItem(c.id, { action: "skip", reason: `could not send; retry later (${_short(e)})` });
        // 簽不出來或存不了多半是帳戶層面的問題（nonce、RPC、store）：後面的批次這一輪也不送
        _skipRest(byteBatches.slice(bi + 1), queue, setItem, "not sent this round (an earlier batch could not be sent)");
        return _finish(out);
      }
      for (const c of batch) setItem(c.id, { action: "pending", reason: "transaction in flight", tx: rec.versions[0].hash });
      // 第一次廣播也由共用的規則執行（§17 規則 2：還沒廣播過的最高版本立即送出）
      const state = await _drive({ provider, wallet, vault, store, rec, out, setItem, L, nowMs, sleep, legacy });
      if (state === "abandoned") {
        // 節點一直明確拒絕：後面的批次這一輪多半也會被拒，留到下一輪重新預檢
        _skipRest(byteBatches.slice(bi + 1), queue, setItem, "not sent this round (the previous in-flight transaction was abandoned)");
        return _finish(out);
      }
      if (state === "pending") {
        // 等待逾時：保留在途紀錄，後面的批次留到下一次呼叫
        _skipRest(byteBatches.slice(bi + 1), queue, setItem, "waiting for the previous batch to be mined");
        return _finish(out);
      }
      if (state === "replaced" || state === "gone") {
        // nonce 被別的交易用掉，或另一個行程已處理這筆紀錄：其餘的批次下一輪重新預檢
        _skipRest(byteBatches.slice(bi + 1), queue, setItem, "not sent this round (the previous batch was replaced; will re-check)");
        return _finish(out);
      }
    }
  }
  return _finish(out);
}

/**
 * 一筆 SettlementItem 若由「已登記的委派金鑰」簽名，模擬被拒時依合約相同的順序歸類原因（mandate.js 的 classifyDelegated）。
 * 回傳原因名稱（MANDATE_OWNER_MISMATCH 等，11～16），不是委派簽名、查不到委託或讀鏈失敗時回傳 null（呼叫端改用泛用的訊息）。
 * 失敗一律回傳 null，不拋出：這只影響訊息與是否視為最終狀態，不影響是否上鏈。
 * @param {{getDelegateMandate:Function, getMandate:Function, getMandateSpent:Function, getMandateRevokedAt:Function, MAX_MACAROON_TTL:Function, REVOKE_GRACE:Function}} vault
 * @param {object} item toSettlementItem 的結果
 * @param {bigint} blockTimestamp 判斷用的區塊時間
 * @param {{chainId:number, vault:string}} ctx
 * @returns {Promise<string|null>}
 */
async function classifyMandateRejection(vault, item, blockTimestamp, ctx) {
  try {
    if (typeof vault.getDelegateMandate !== "function") return null;
    const auth = item.auth;
    const normalized = t.normalizeLockAuth({ ...auth, maxCap: auth.maxCap.toString(), chainId: auth.chainId.toString(), expiresAt: auth.expiresAt.toString(), nonce: auth.nonce.toString() });
    const digest = ethers.TypedDataEncoder.hash(t.domain(ctx.chainId, ctx.vault), t.LOCK_AUTHORIZATION_TYPES, normalized);
    const signer = ethers.recoverAddress(digest, item.userSig);
    if (signer === normalized.user) return null; // 擁有者本人簽的：不是委託的問題
    const h = await vault.getDelegateMandate(signer);
    if (h === ethers.ZeroHash) return null;
    const [m, spent, revokedAt, ttl, grace] = await Promise.all([vault.getMandate(h), vault.getMandateSpent(h), vault.getMandateRevokedAt(h), vault.MAX_MACAROON_TTL(), vault.REVOKE_GRACE()]);
    const { reason } = mandateRules.classifyDelegated({
      auth: normalized,
      amount: item.report.actualAmount,
      mandate: { owner: m.owner, validAfter: m.validAfter, expiresAt: m.expiresAt, maxPerLock: m.maxPerLock, totalCap: m.totalCap },
      spent,
      revokedAt,
      blockTimestamp,
      maxMacaroonTtl: ttl,
      revokeGrace: grace,
    });
    return mandateRules.isMandateReason(reason) ? mandateRules.MANDATE_REASON_NAMES[reason] : null;
  } catch {
    return null;
  }
}

function _finish(out) {
  // final：這張憑證已有最終結果（已在鏈上結算、沒有可結算的金額、期限已過）；其餘下一輪重新處理（T-2）
  for (const i of out.items) i.final = i.applied === true || FINAL_REASONS.has(i.reason);
  out.posted = out.dryRun ? out.items.filter((i) => i.action === "post").length : out.txs.reduce((n, t) => n + t.items.length, 0);
  out.applied = out.txs.reduce((n, t) => n + t.applied, 0);
  out.tx = out.txs.length ? out.txs[out.txs.length - 1].hash : null;
  return out;
}

function _skipRest(batches, queue, setItem, reason) {
  for (const b of [...queue, ...batches]) for (const c of b) setItem(c.id, { action: "skip", reason });
}

function _short(e) {
  return redactUrls(errText(e)).trim().slice(0, 160);
}

// postSettlement(items[]) 的固定部分：selector、陣列的 offset、陣列長度
const CALLDATA_OVERHEAD = 4 + 32 + 32;

function _calldataBytes(vault, batch) {
  return (vault.interface.encodeFunctionData("postSettlement", [batch.map((c) => c.item)]).length - 2) / 2;
}

function _alert(out, type, detail) {
  if (out && Array.isArray(out.alerts)) out.alerts.push({ type, ...detail });
}

/** 付 gas 帳戶目前的手續費（EIP-1559；不支援時用 gasPrice） */
async function _fees(provider) {
  const f = await provider.getFeeData();
  if (f.maxFeePerGas != null) return { type: 2, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas ?? 0n };
  return { type: 0, gasPrice: f.gasPrice };
}

/**
 * 簽名 → 保存（不廣播）。保存失敗就不會廣播：廣播了卻沒有紀錄，之後無法以同一個 nonce 替換。
 * 第一次廣播由 _drive 依共用的規則執行。共用 store 的另一個行程先存了它的在途紀錄時，保存以 STORE_CONFLICT 失敗。
 * @param {bigint|null} settleBy  批次中最早的結算期限（Unix 秒）；放棄的條件之一（§17 規則 4）
 */
async function _signAndSave({ provider, wallet, vault, store, batch, gas, L, nowMs, settleBy }) {
  const from = await wallet.getAddress();
  const nonce = await provider.getTransactionCount(from, "pending");
  const { chainId } = await provider.getNetwork();
  const fees = await _fees(provider);
  // estimate + 20%，不超過設定的上限與區塊的 gas 上限（測試鏈或區塊上限較小的鏈）
  const head = await provider.getBlock("latest");
  let cap = BigInt(L.gasLimitCap);
  if (head && head.gasLimit != null && BigInt(head.gasLimit) < cap) cap = BigInt(head.gasLimit);
  let gasLimit = (gas * 120n) / 100n;
  if (gasLimit > cap) gasLimit = cap > gas ? cap : gas;
  const data = vault.interface.encodeFunctionData("postSettlement", [batch.map((c) => c.item)]);
  const tx = { to: await vault.getAddress(), data, nonce, gasLimit, chainId, ...fees };
  const raw = await wallet.signTransaction(tx);
  const rec = {
    kind: "self-settle-tx",
    from,
    chainId: Number(chainId),
    to: tx.to,
    data,
    gasLimit: gasLimit.toString(),
    items: batch.map((c) => c.id),
    createdAt: nowMs(),
    ...txpool.newRecord({ nonce, hash: ethers.keccak256(raw), raw, fees, signedAt: nowMs(), settleBy }),
  };
  await store.save(rec);
  return rec;
}

// 第三輪審查之前的版本以 status 記下最後一次廣播的結果：accepted（節點接受或已在池中）｜underpriced｜nonce-used｜unsent（沒有得到節點的接受）｜null
const LEGACY_STATUS = { accepted: txpool.CLASS.ACCEPTED, underpriced: txpool.CLASS.REPLACEMENT_UNDERPRICED, "nonce-used": txpool.CLASS.NONCE_USED };

/** 舊版本的 status 轉成一筆廣播紀錄（「是否曾被接受」決定放棄與加價的條件；第四輪審查 U-2、U-5）。legacy：由舊資料推得 */
function _legacyBroadcasts(v) {
  const result = LEGACY_STATUS[v.status];
  const at = Number(v.sentAt ?? v.signedAt);
  return result && Number.isFinite(at) ? [{ result, count: 1, first: at, last: at, error: null, legacy: true }] : [];
}

/**
 * 沒有 settleBy 的在途紀錄只會是舊格式（新紀錄建立時一定帶 settleBy）：第三輪審查之前寫入的，或被第四輪的 SDK 存回過的
 *（後者的廣播紀錄已沒有 legacy 標記，不能靠標記辨認）。沒有期限時，曾被接受的紀錄永遠不放棄，這個帳戶不再送任何批次（第五輪審查 V-4）。
 *
 * 期限 = 紀錄所含**每一張**憑證的 expiresAt + 寬限期 + 自行結算時段，取最早的。expiresAt 先看這次的 evidences，找不到再問 expiresAtOf。
 * 只要有一張找不到，就不能確定最早的期限（用找得到的算出來可能偏晚，而且一經保存就不再重算，帳戶會被擋得更久）：
 * 這時不補期限，改為把所有「被接受」的廣播紀錄移除、視為從未被接受，讓「連續被拒」的規則可以生效，並告警。
 * 放棄仍要先確認沒有任何版本在池中（§17 規則 4）；就算判斷錯誤，新批次中已結算的項目也只會被合約以 ALREADY_SETTLED 拒絕，不會重複付款。
 * 讀不到寬限期（RPC 錯誤）時這一輪不改，下一次呼叫再算。
 */
async function _withLegacyDeadline({ rec, vault, evidences, expiresAtOf, out }) {
  const fromEvidence = new Map();
  for (const e of evidences) if (e && e.authorization) fromEvidence.set(String(e.macaroonId).toLowerCase(), BigInt(e.authorization.expiresAt));
  const expiries = [];
  let missing = 0;
  for (const id of rec.items || []) {
    let x = fromEvidence.get(String(id).toLowerCase());
    if (x === undefined && expiresAtOf) {
      try {
        const v = await expiresAtOf(id);
        if (v !== null && v !== undefined) x = BigInt(v);
      } catch {
        x = undefined;
      }
    }
    if (x === undefined) missing++;
    else expiries.push(x);
  }
  if (expiries.length === 0 || missing > 0) {
    _alert(out, "legacy_inflight_without_deadline", {
      hash: rec.versions[0] && rec.versions[0].hash,
      nonce: rec.nonce,
      items: (rec.items || []).length,
      missing,
      reason: "an in-flight transaction saved by an older SDK has no settlement deadline and the expiry of some of its items is unknown; treated as never accepted so repeated rejections can abandon it",
    });
    // 只處理一次（legacyChecked 隨下一次寫入保存）：之後記錄的「被接受」照常採用
    return { ...rec, legacyChecked: true, versions: rec.versions.map((v) => ({ ...v, broadcasts: (v.broadcasts || []).filter((b) => !txpool.ACCEPTED_LIKE.has(b.result)) })) };
  }
  let grace;
  let selfWindow;
  try {
    [grace, selfWindow] = await Promise.all([vault.SETTLEMENT_GRACE(), vault.SELF_SETTLE_WINDOW()]);
  } catch {
    out.rpcErrors++;
    return rec;
  }
  const earliest = expiries.reduce((m, x) => (x < m ? x : m));
  return { ...rec, legacyChecked: true, settleBy: Number(earliest + BigInt(grace) + BigInt(selfWindow)) };
}

/**
 * 舊格式的在途紀錄（第三輪審查之前：版本有 status／sentAt、沒有 broadcasts）轉成共用的格式；版本與原始交易照舊保留。
 * 舊的 status 只轉成廣播紀錄，不再用來排除版本：依規則 2，任何版本都不會被永久排除。
 */
function _normalize(rec) {
  if (!rec) return null;
  const versions = rec.versions.map((v) => ({
    hash: v.hash,
    raw: v.raw,
    type: Number(v.type),
    maxFeePerGas: v.maxFeePerGas ?? null,
    maxPriorityFeePerGas: v.maxPriorityFeePerGas ?? null,
    gasPrice: v.gasPrice ?? null,
    signedAt: Number(v.signedAt ?? v.sentAt),
    broadcasts: Array.isArray(v.broadcasts) ? v.broadcasts : _legacyBroadcasts(v),
  }));
  return { ...rec, ...txpool.normalizeRecord({ ...rec, versions }) };
}

/** 共用規則的參數（§17.5） */
function _policy(L) {
  return {
    bumpAfterMs: Number(L.bumpAfterSeconds) * 1000,
    bumpPercent: Number(L.feeBumpPercent),
    maxFeeMultiplier: BigInt(L.maxFeeMultiplier),
    maxRejections: Number(L.maxRejections),
    abandonMarginSec: Number(L.abandonMarginSeconds),
    absentRecheckMs: Number(L.absentRecheckMs),
    replacedGraceMs: Number(L.replacedGraceMs),
    rebroadcastMs: Number(L.rebroadcastMs),
  };
}

/** txrunner 的 io：RPC 經付 gas 帳戶的 provider；紀錄存在 pendingTx store（以版本號比較後寫入） */
function _io({ provider, wallet, store, rec, out, nowMs, legacy = (r) => r }) {
  return {
    load: async () => legacy(_normalize(await store.load())),
    save: async (r) => {
      await store.save(r);
      return r;
    },
    nonce: () => provider.getTransactionCount(rec.from, "latest"),
    receipt: (hash) => provider.getTransactionReceipt(hash),
    inPool: async (hash) => (await provider.getTransaction(hash)) !== null,
    market: () => _fees(provider),
    send: (raw) => provider.broadcastTransaction(raw),
    sign: async (fees, r) => {
      const raw = await wallet.signTransaction({ to: r.to, data: r.data, nonce: r.nonce, gasLimit: BigInt(r.gasLimit), chainId: r.chainId, ...fees });
      return { raw, hash: ethers.keccak256(raw) };
    },
    now: nowMs,
    chainNow: async () => {
      const head = await provider.getBlock("latest");
      out.chainNow = BigInt(head.timestamp);
      return Number(head.timestamp);
    },
  };
}

/**
 * 在途交易一輪一輪交給共用的規則處理，直到結案或等待逾時（每輪間隔 pollMs）。
 * @returns {Promise<"mined"|"replaced"|"abandoned"|"gone"|"pending">}
 *   mined：有版本上鏈（各項目依事件標記）；replaced：nonce 被別的交易用掉；abandoned：放棄（項目下一輪重新預檢）；
 *   gone：紀錄已被共用 store 的另一個行程結案；pending：仍在途（out.pending 帶著最高版本）
 */
async function _drive({ provider, wallet, vault, store, rec, out, setItem, L, nowMs, sleep, legacy }) {
  const deadline = nowMs() + Number(L.waitTimeoutMs);
  const policy = _policy(L);
  let current = rec;
  for (;;) {
    const io = _io({ provider, wallet, store, rec: current || rec, out, nowMs, legacy });
    const r = await txrunner.runRound(io, current, policy);
    out.rpcErrors += r.rpcErrors;
    out.ioErrors += r.ioErrors;
    if (r.ioError) out.ioError = r.ioError;
    for (const a of r.alerts) _alert(out, a.type, { from: rec.from, ...a, reason: a.type === "insufficient_funds" ? `gas account ${rec.from}: ${a.reason}` : a.reason });
    if (r.outcome !== "pending") out.pending = null; // 這筆已結案（或已由另一個行程處理）：不再是在途的交易
    if (r.outcome === "gone") return "gone";
    if (r.outcome === "mined" || r.outcome === "replaced" || r.outcome === "abandoned") {
      const final = r.record;
      // 結案以比較後寫入清除紀錄。衝突（另一個行程剛改動紀錄）時：上鏈是事實，紀錄若仍是同一筆交易就再清一次；
      // 被取代或放棄則重新讀取、重新判定（另一個行程可能剛建立了新版本）
      let cleared;
      try {
        cleared = await _clear(store, final, r.outcome === "mined" ? r.hash : null);
      } catch {
        // store 寫不進去（例如磁碟 I/O）：結論仍然成立，照常回報；紀錄留在 store，下一次呼叫讀到後重新判定
        //（上鏈的交易會再回報一次，以 macaroonId 標記的結果相同；第四輪審查 U-7）
        out.ioErrors++;
        cleared = "cleared";
      }
      if (cleared === "retry") {
        current = null;
        continue;
      }
      if (r.outcome === "mined") {
        _applyReceipt(vault, final, r.receipt, out, setItem);
        return "mined";
      }
      if (r.outcome === "replaced") {
        for (const id of final.items) setItem(id, { action: "skip", reason: "nonce was used by another transaction; will re-check next round" });
        return "replaced";
      }
      const top = txpool.highestVersion(final.versions);
      const lastError = [...(top.broadcasts || [])].reverse().find((b) => b.error)?.error || null;
      for (const id of final.items) setItem(id, { action: "skip", reason: `in-flight transaction abandoned (${r.reason}); will re-check next round` });
      _alert(out, "inflight_abandoned", { hash: top.hash, nonce: final.nonce, items: final.items.length, reason: r.reason, lastError });
      return "abandoned";
    }
    current = r.record; // null：寫入衝突的重試用完，下一輪重新讀取
    const shown = r.record || rec;
    const top = txpool.highestVersion(shown.versions);
    const lastB = (top.broadcasts || [])[(top.broadcasts || []).length - 1];
    out.pending = {
      hash: top.hash,
      nonce: shown.nonce,
      items: [...shown.items],
      versions: shown.versions.length,
      lastError: lastB && lastB.error ? lastB.error : null,
      rejections: shown.rejections || 0,
      waiting: r.reason,
    };
    if (nowMs() >= deadline) return "pending";
    await sleep(Math.min(Number(L.pollMs), Math.max(0, deadline - nowMs())));
  }
}

/**
 * 結案時清除在途紀錄（比較後寫入）。
 * @returns {Promise<"cleared"|"retry">} retry：紀錄被別的行程改動，需要重新判定
 */
async function _clear(store, rec, minedHash) {
  for (let i = 0; i < 3; i++) {
    try {
      await store.clear();
      return "cleared";
    } catch (e) {
      if (!txrunner.isConflict(e)) throw e;
      const cur = await store.load();
      if (!cur) return "cleared"; // 另一個行程已結案
      const same = Number(cur.nonce) === Number(rec.nonce) && cur.versions.some((v) => v.hash === rec.versions[0].hash);
      if (!same) return "cleared"; // 已是另一筆交易的紀錄：不動它
      if (!minedHash) return "retry";
      // 上鏈是事實：同一筆交易的紀錄（另一個行程剛更新）以讀到的版本號再清一次
    }
  }
  return "retry";
}

function _applyReceipt(vault, rec, receipt, out, setItem) {
  const hash = receipt.hash;
  const appliedIds = new Set();
  const rejected = [];
  if (receipt.status === 1) {
    for (const l of receipt.logs) {
      let p;
      try {
        p = vault.interface.parseLog(l);
      } catch {
        continue;
      }
      if (p?.name === "SettlementItemApplied") appliedIds.add(p.args.macaroonId.toLowerCase());
      if (p?.name === "SettlementItemRejected") {
        rejected.push({ macaroonId: p.args.macaroonId, reason: REJECT_REASONS[Number(p.args.reason)] || String(p.args.reason) });
      }
    }
  }
  const rejectedIds = new Map(rejected.map((r) => [r.macaroonId.toLowerCase(), r.reason]));
  for (const id of rec.items) {
    const key = id.toLowerCase();
    if (receipt.status !== 1) setItem(id, { action: "skip", reason: "batch transaction reverted; will retry", tx: hash, applied: false });
    else if (appliedIds.has(key)) setItem(id, { action: "post", reason: null, tx: hash, applied: true });
    else if (rejectedIds.get(key) === "ALREADY_SETTLED") setItem(id, { action: "skip", reason: SKIP.ALREADY_SETTLED, tx: hash, applied: false });
    else if (rejectedIds.get(key) === "DEADLINE_PASSED") setItem(id, { action: "skip", reason: SKIP.DEADLINE_PASSED, tx: hash, applied: false });
    else setItem(id, { action: "post", reason: rejectedIds.get(key) || "no event for this item", tx: hash, applied: false });
  }
  out.rejected.push(...rejected);
  if (receipt.status === 1) out.txs.push({ hash, items: [...rec.items], applied: appliedIds.size, rejected, status: receipt.status });
}

module.exports = { selfSettle, memoryPendingTx, classifyMandateRejection, REJECT_REASONS, FINAL_REASONS, PERMANENT_MANDATE_REASONS, SKIP, DEFAULTS };
