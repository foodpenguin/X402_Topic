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
// 交易的送出（FIX_PLAN B-4）：先簽名並保存原始交易（pendingTx），再廣播；同一個付 gas 的帳戶一次只有一筆在途的批次。
// 等待有逾時；逾時後保留在途紀錄，下一次呼叫先以保存的雜湊查收據，仍未上鏈且已等夠久時以同一個 nonce、提高手續費重簽
// （每次至少 +20%，有上限），新舊版本都保存，任何一個上鏈即結案。鏈上以 macaroonId 去重，重送不會重複扣款。
//
// 重新廣播（審查 R-1）：每一輪都重送最新一個沒有被節點拒絕的版本（從最新的往回找）。第一次廣播失敗、
// 或交易被移出交易池（手續費到上限後就不會再有新版本）時，靠這一步重新進入交易池；「already known」「nonce too low」是正常結果。
// 替換交易（審查 R-3）：新版本的 maxFee 與 tip 都必須至少比前一版高 10%（節點替換交易的最低要求），做不到（被上限截住）就不建立新版本，
// 改在結果的 alerts 發出 fee_cap_reached；節點以 REPLACEMENT_UNDERPRICED 拒絕的版本標為 underpriced，之後的重送改用較早被接受的版本。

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

// 預設的交易上限：低於 Base 的單筆交易 gas 上限 16,777,216 與交易池約 128 KiB，留出估算誤差與交易其他欄位的空間
const DEFAULTS = {
  maxTxGas: 14_000_000n, // 每批 estimateGas 的上限
  maxTxBytes: 100_000, // 每批 calldata 的位元組上限（實際的 ABI 編碼長度）
  gasLimitCap: 16_000_000n, // 送出時的 gasLimit 上限（estimate + 20%）
  waitTimeoutMs: 60_000, // 每次呼叫等待收據的時間
  bumpAfterSeconds: 180, // 在途交易等了這麼久仍未上鏈，才提高手續費
  feeBumpPercent: 20, // 每次至少提高的百分比（節點要求替換交易至少 +10%）
  maxFeeMultiplier: 5n, // 手續費上限：第一版的倍數
  pollMs: 1_000,
};

// 節點替換交易的最低漲幅（geth／op-geth 的 txpool price bump 為 10%）
const MIN_REPLACEMENT_PCT = 10n;

const isGasLimitError = (e) => /gas required exceeds|exceeds (block )?gas limit|exceeds allowance|out of gas|intrinsic gas too high|oversized data|tx size|too large/i.test(errText(e));
const errText = (e) => String((e && (e.shortMessage || e.message)) || e) + " " + String(e?.info?.error?.message || e?.error?.message || "");
const sleepDefault = (ms) => new Promise((r) => setTimeout(r, ms));

/** 記憶體版的在途紀錄（腳本用）；SDK 以持久的 store 實作同一個介面，行程重啟後能接續 */
function memoryPendingTx() {
  let rec = null;
  return {
    async load() {
      return rec ? JSON.parse(JSON.stringify(rec)) : null;
    },
    async save(r) {
      rec = JSON.parse(JSON.stringify(r));
    },
    async clear() {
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
 * @param {()=>number} [p.nowMs]                  毫秒；測試用
 * @param {(ms:number)=>Promise<void>} [p.sleep]  測試用
 * @returns {Promise<{vault, chainId, dryRun, items, posted, tx, txs, applied, rejected, pending}>}
 *   items：每張憑證一列 {macaroonId, action: "post"|"skip"|"pending", reason, tx?, applied?}
 *   txs：這次呼叫上鏈的每一批 {hash, items, applied, rejected, status}
 *   pending：呼叫結束時仍在途的交易 {hash, nonce, items}，沒有時為 null
 */
async function selfSettle({ wallet, evidences, dryRun = false, vaultAbi, pendingTx, limits = {}, nowMs = Date.now, sleep = sleepDefault }) {
  if (!evidences || evidences.length === 0) throw new Error("no evidence found");
  const L = { ...DEFAULTS, ...limits };
  const provider = wallet.provider;
  const { chainId } = await provider.getNetwork();
  const vaultAddr = evidences[0].vault;
  for (const e of evidences) {
    if (!e || typeof e !== "object" || !e.authorization) throw new Error(`evidence ${e?.macaroonId ?? "?"} has no authorization (not an x402-evidence-v3 bundle)`);
    if (Number(e.chainId) !== Number(chainId)) throw new Error(`evidence is for chain ${e.chainId}, RPC is chain ${chainId}`);
    if (ethers.getAddress(e.vault) !== ethers.getAddress(vaultAddr)) throw new Error("evidence bundles refer to different vaults");
  }

  const vault = new ethers.Contract(vaultAddr, vaultAbi || VAULT_ABI, wallet);
  const store = pendingTx || memoryPendingTx();
  const out = { vault: vaultAddr, chainId: Number(chainId), dryRun, items: [], posted: 0, tx: null, txs: [], applied: 0, rejected: [], pending: null, alerts: [] };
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
  const inflight = dryRun ? null : await store.load();
  if (inflight) {
    const done = await _resolveInflight({ provider, wallet, vault, store, rec: inflight, out, setItem, L, nowMs, sleep });
    if (!done) {
      // 仍在途：這一輪不送新的批次（同一個帳戶一次只有一筆在途）。在途的項目標為 pending，其餘留到下一輪
      for (const id of inflight.items) if (!byId.has(id.toLowerCase())) setItem(id, { action: "pending", reason: "transaction in flight", tx: out.pending?.hash ?? null });
      for (const e of evidences) if (!byId.has(e.macaroonId.toLowerCase())) setItem(e.macaroonId, { action: "skip", reason: "waiting for the previous batch to be mined" });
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
  } catch (e) {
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
      if (!e.report || BigInt(e.report.actualAmount) === 0n) skip = "zero or missing report (nothing to settle)";
      else if (await vault.isSettled(id)) skip = SKIP.ALREADY_SETTLED;
      else if (now > expiresAt + grace + selfWindow) skip = SKIP.DEADLINE_PASSED;
      else if (now <= expiresAt + grace && !e.settlementAttestation) {
        skip = `needs Gateway settlement attestation until ${expiresAt + grace} (now ${now}); retry after that`;
      } else {
        item = toSettlementItem(e);
        const [applied] = await vault.postSettlement.staticCall([item]);
        if (applied !== 1n) skip = "simulation: item would be rejected (check signatures and the user's on-chain balance)";
      }
    } catch (err) {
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
      let sent;
      try {
        sent = await _signAndSend({ provider, wallet, vault, store, batch, gas, L, nowMs, out });
      } catch (e) {
        for (const c of batch) setItem(c.id, { action: "skip", reason: `could not send; retry later (${_short(e)})` });
        // 送不出去多半是帳戶層面的問題（餘額、nonce、RPC）：後面的批次這一輪也不送
        _skipRest(byteBatches.slice(bi + 1), queue, setItem, "not sent this round (an earlier batch could not be sent)");
        return _finish(out);
      }
      for (const c of batch) setItem(c.id, { action: "pending", reason: "transaction in flight", tx: sent.hash });
      // 第一次廣播沒有送達節點時（broadcastError），_resolveInflight 會先重送保存的這一筆
      const done = await _resolveInflight({ provider, wallet, vault, store, rec: sent, out, setItem, L, nowMs, sleep, justBroadcast: !sent.broadcastError });
      if (!done) {
        // 等待逾時：保留在途紀錄，後面的批次留到下一次呼叫
        _skipRest(byteBatches.slice(bi + 1), queue, setItem, "waiting for the previous batch to be mined");
        return _finish(out);
      }
    }
  }
  return _finish(out);
}

function _finish(out) {
  out.posted = out.dryRun ? out.items.filter((i) => i.action === "post").length : out.txs.reduce((n, t) => n + t.items.length, 0);
  out.applied = out.txs.reduce((n, t) => n + t.applied, 0);
  out.tx = out.txs.length ? out.txs[out.txs.length - 1].hash : null;
  return out;
}

function _skipRest(batches, queue, setItem, reason) {
  for (const b of [...queue, ...batches]) for (const c of b) setItem(c.id, { action: "skip", reason });
}

function _short(e) {
  return errText(e).replace(/https?:\/\/\S+/g, "<url>").trim().slice(0, 160);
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
 * 簽名 → 保存 → 廣播。保存失敗就不廣播（廣播了卻沒有紀錄，之後無法以同一個 nonce 替換）。
 * 廣播失敗不拋錯：紀錄已保存，交易仍可能在別的節點上；回傳的 rec.broadcastError 讓呼叫端先重送（審查 R-1）。
 */
async function _signAndSend({ provider, wallet, vault, store, batch, gas, L, nowMs, out }) {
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
  const hash = ethers.keccak256(raw);
  const rec = {
    kind: "self-settle-tx",
    from,
    chainId: Number(chainId),
    nonce,
    to: tx.to,
    data,
    gasLimit: gasLimit.toString(),
    items: batch.map((c) => c.id),
    versions: [_version(hash, raw, fees, nowMs())],
    createdAt: nowMs(),
  };
  await store.save(rec);
  const v = rec.versions[0];
  try {
    v.status = await _broadcast(provider, raw);
    if (v.status === "underpriced") _alert(out, "replacement_underpriced", { hash, nonce });
  } catch (e) {
    v.status = "unsent";
    v.lastError = _short(e);
    rec.broadcastError = v.lastError;
  }
  await store.save(rec).catch(() => {}); // 只更新廣播結果；失敗時下一輪仍會重送
  rec.hash = hash;
  return rec;
}

function _version(hash, raw, fees, at) {
  return {
    hash,
    raw,
    status: null, // accepted（節點接受或已在池中）｜underpriced（替換被拒）｜nonce-used｜unsent（沒有送達節點）
    type: fees.type,
    maxFeePerGas: fees.maxFeePerGas != null ? fees.maxFeePerGas.toString() : null,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas != null ? fees.maxPriorityFeePerGas.toString() : null,
    gasPrice: fees.gasPrice != null ? fees.gasPrice.toString() : null,
    sentAt: at,
  };
}

const RE_UNDERPRICED = /replacement transaction underpriced|replacement fee too low|REPLACEMENT_UNDERPRICED/i;
const RE_KNOWN = /already known|known transaction|already imported|already in (the )?(mem)?pool/i;
const RE_NONCE_USED = /nonce too low|nonce has already been used|NONCE_EXPIRED/i;

/**
 * 廣播已簽交易。回傳 accepted（節點接受，或交易已在池中）、nonce-used（nonce 已被用掉：結果由收據判定）、
 * underpriced（替換交易的手續費不足，節點拒絕）；其他錯誤（連線、逾時、節點的其他拒絕）拋出。
 */
async function _broadcast(provider, raw) {
  try {
    await provider.broadcastTransaction(raw);
    return "accepted";
  } catch (e) {
    const t = errText(e) + " " + (e.code || "");
    if (RE_UNDERPRICED.test(t)) return "underpriced";
    if (RE_KNOWN.test(t)) return "accepted";
    if (RE_NONCE_USED.test(t)) return "nonce-used";
    throw e;
  }
}

/**
 * 重新廣播（審查 R-1）：從最新的版本往回，略過已被節點以 underpriced 拒絕者，送出第一個能送的版本。
 * 全部都被標為 underpriced 時仍送最新的一筆（節點的交易池可能已經改變）。
 * @returns {Promise<"accepted"|"nonce-used"|"error">}
 */
async function _rebroadcast({ provider, store, rec, out }) {
  let changed = false;
  let result = "error";
  const order = rec.versions.map((v, i) => i).reverse();
  let candidates = order.filter((i) => rec.versions[i].status !== "underpriced");
  if (candidates.length === 0) candidates = [order[0]];
  for (const i of candidates) {
    const v = rec.versions[i];
    let st;
    try {
      st = await _broadcast(provider, v.raw);
    } catch (e) {
      const msg = _short(e);
      if (v.lastError !== msg) {
        v.lastError = msg;
        changed = true;
      }
      continue; // 送不到節點：試較早的版本（同樣可能失敗；下一輪再重送）
    }
    if (st === "underpriced") {
      if (v.status !== "underpriced") _alert(out, "replacement_underpriced", { hash: v.hash, nonce: rec.nonce });
      v.status = "underpriced";
      changed = true;
      continue;
    }
    if (v.status !== st) {
      v.status = st;
      changed = true;
    }
    result = st;
    break;
  }
  if (changed) await store.save(rec).catch(() => {}); // 只是記錄廣播結果；另一個行程同時更新時以它的為準
  return result;
}

/**
 * 判定在途交易：任何一個版本有收據就結案；nonce 已被別的交易用掉而沒有收據時放棄這筆（項目下次重新預檢）；
 * 等夠久仍未上鏈時以同一個 nonce 提高手續費重簽。
 * @returns {Promise<boolean>} true = 已結案（紀錄已清除），false = 仍在途
 */
async function _resolveInflight({ provider, wallet, vault, store, rec, out, setItem, L, nowMs, sleep, justBroadcast = false }) {
  const deadline = nowMs() + Number(L.waitTimeoutMs);
  let bumpedThisCall = false;
  let rebroadcastDone = justBroadcast; // 剛送出的交易這一輪不必再重送
  for (;;) {
    let receipt = null;
    for (const v of rec.versions) {
      try {
        receipt = await provider.getTransactionReceipt(v.hash);
      } catch {
        receipt = null; // RPC 錯誤：當作還不知道
      }
      if (receipt) break;
    }
    if (receipt) {
      _applyReceipt(vault, rec, receipt, out, setItem);
      await store.clear();
      return true;
    }

    // nonce 已被用掉而這些版本都沒有收據：被別的交易取代了。放棄這筆，項目下次重新預檢（已結算的會被略過）
    let latest = null;
    try {
      latest = await provider.getTransactionCount(rec.from, "latest");
    } catch {
      latest = null;
    }
    if (latest !== null && latest > rec.nonce) {
      // 再查一次收據，避免節點之間的延遲把剛上鏈的交易誤判為被取代
      let again = null;
      for (const v of rec.versions) {
        again = await provider.getTransactionReceipt(v.hash).catch(() => null);
        if (again) break;
      }
      if (again) {
        _applyReceipt(vault, rec, again, out, setItem);
        await store.clear();
        return true;
      }
      for (const id of rec.items) setItem(id, { action: "skip", reason: "nonce was used by another transaction; will re-check next round" });
      await store.clear();
      return true;
    }

    // 每一輪重送一次最新的可用版本（審查 R-1）：第一次廣播沒送達、或交易被移出交易池時，靠這一步重新進入交易池
    if (!rebroadcastDone) {
      rebroadcastDone = true;
      const st = await _rebroadcast({ provider, store, rec, out });
      if (st === "accepted" || st === "nonce-used") continue; // 立刻再查一次收據
    }

    // 等夠久仍未上鏈：以同一個 nonce 提高手續費（每次呼叫最多一次）
    const lastV = rec.versions[rec.versions.length - 1];
    if (!bumpedThisCall && nowMs() - lastV.sentAt >= Number(L.bumpAfterSeconds) * 1000) {
      bumpedThisCall = true;
      // 另一個共用 store 的行程同時提高手續費時，保存會因版本衝突失敗：這一輪不提高，留給它
      const bumped = await _bump({ provider, wallet, store, rec, L, nowMs, out }).catch(() => "failed");
      if (bumped === "blocked") _alert(out, "fee_cap_reached", { hash: lastV.hash, nonce: rec.nonce, maxFeePerGas: lastV.maxFeePerGas, gasPrice: lastV.gasPrice });
      if (bumped === "bumped") continue; // 立刻再查一次（新版本可能很快上鏈）
    }

    if (nowMs() >= deadline) {
      const live = [...rec.versions].reverse().find((v) => v.status !== "underpriced") || lastV;
      out.pending = { hash: live.hash, nonce: rec.nonce, items: [...rec.items], versions: rec.versions.length, lastError: live.lastError || null };
      return false;
    }
    await sleep(Math.min(Number(L.pollMs), Math.max(0, deadline - nowMs())));
  }
}

/**
 * 以同一個 nonce 提高手續費重簽：至少 +feeBumpPercent，也不低於目前的行情；不超過第一版的 maxFeeMultiplier 倍。
 * 新版本的 maxFee 與 tip（legacy 為 gasPrice）都必須至少比前一版高 MIN_REPLACEMENT_PCT（審查 R-3）：
 * 被上限截住而做不到時不建立新版本（節點只會以 underpriced 拒絕它），回傳 "blocked"。
 * @returns {Promise<"bumped"|"blocked"|"failed">}
 */
async function _bump({ provider, wallet, store, rec, L, nowMs, out }) {
  const first = rec.versions[0];
  const last = rec.versions[rec.versions.length - 1]; // 前一版（即使被節點拒絕，新版本也以它為基準往上加）
  const pct = BigInt(100 + Number(L.feeBumpPercent));
  const up = (v) => (BigInt(v) * pct + 99n) / 100n;
  const minNext = (v) => (BigInt(v) * (100n + MIN_REPLACEMENT_PCT) + 99n) / 100n;
  let market;
  try {
    market = await _fees(provider);
  } catch {
    return "failed";
  }
  let fees;
  if (last.type === 2) {
    const cap = BigInt(first.maxFeePerGas) * BigInt(L.maxFeeMultiplier);
    let maxFee = up(last.maxFeePerGas);
    let tip = up(last.maxPriorityFeePerGas);
    if (market.type === 2 && market.maxFeePerGas > maxFee) maxFee = market.maxFeePerGas;
    if (market.type === 2 && market.maxPriorityFeePerGas > tip) tip = market.maxPriorityFeePerGas;
    if (maxFee > cap) maxFee = cap;
    if (tip > maxFee) tip = maxFee;
    if (maxFee < minNext(last.maxFeePerGas) || tip < minNext(last.maxPriorityFeePerGas)) return "blocked";
    fees = { type: 2, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip };
  } else {
    const cap = BigInt(first.gasPrice) * BigInt(L.maxFeeMultiplier);
    let price = up(last.gasPrice);
    if (market.type === 0 && market.gasPrice > price) price = market.gasPrice;
    if (price > cap) price = cap;
    if (price < minNext(last.gasPrice)) return "blocked";
    fees = { type: 0, gasPrice: price };
  }
  const tx = { to: rec.to, data: rec.data, nonce: rec.nonce, gasLimit: BigInt(rec.gasLimit), chainId: rec.chainId, ...fees };
  const raw = await wallet.signTransaction(tx);
  const hash = ethers.keccak256(raw);
  const v = _version(hash, raw, fees, nowMs());
  rec.versions.push(v);
  await store.save(rec); // 先保存再廣播
  try {
    v.status = await _broadcast(provider, raw);
    if (v.status === "underpriced") _alert(out, "replacement_underpriced", { hash, nonce: rec.nonce });
  } catch (e) {
    // 廣播失敗：新版本已保存，下一輪查收據時一併查它並重送；舊版本仍可能上鏈
    v.status = "unsent";
    v.lastError = _short(e);
  }
  await store.save(rec).catch(() => {});
  return "bumped";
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

module.exports = { selfSettle, memoryPendingTx, REJECT_REASONS, SKIP, DEFAULTS };
