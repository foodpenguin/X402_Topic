// src/payments/mandates.js
// 支出委託的管理與「能不能自主付款」的判斷。
//
//   prepare   產生新的委派金鑰（每份委託一把、永不重用）、算 mandateHash、以委派金鑰簽 DelegateAcceptance、金鑰信封加密存放。
//             擁有者在主控台簽 SpendingMandate、登記（Gateway 代送或自己送）之後，服務才看得到它已登記（ACTIVE）。
//   list／retire／runMaintenance   狀態：PREPARED → ACTIVE → RETIRED。退役同一個更新清掉密文；撤銷、到期、沒登記時自己退役。
//   evaluate  自主付款的資格檢查（paidCall 用）：全部通過才發出「資格憑據」（eligibility.js），agentFactory.forMandate 憑它才解密金鑰。
//   reuseGate 沿用已開的委託會話之前的檢查（緊急停用要立即生效）。
//
// 資料來源：委託狀態與額度來自 Gateway（GET /mandates、/mandates/{hash}，Indexer 的鏡像；短快取）；政策來自 Gateway（GET /policies/{hash}），
// 服務自己驗擁有者簽名與 policyHash（不信 Gateway 回傳的文件），不保存另一份。
// 不處理 exact：agent.exactHosts 不用於自主付款（委派金鑰簽不出擁有者的 EIP-3009）；pay_x402 一律要擁有者逐張簽名。

"use strict";

const { ethers } = require("ethers");
const t = require("../../../sdk/common/types");
const agentPolicy = require("../../../sdk/common/agentPolicy");
const { ServiceError } = require("./service");
const { markEligible } = require("./eligibility");

const MIN_REGISTER_LEAD_SECONDS = 120; // registerBy 至少在現在之後這麼久（讓擁有者來得及簽名與登記）
const MAX_PREPARED = 3; // 每個擁有者同時最多幾份「尚未登記、也還沒過 registerBy」的委託
const KEY_PURPOSE = "delegatekey"; // 信封加密的 purpose（只有 agentFactory.forMandate 解密；測試以掃描原始碼確認）

const lower = (s) => String(s).toLowerCase();
const iso = (d) => (d ? new Date(d).toISOString() : null);
const shortHash = (h) => `${String(h).slice(0, 8)}…${String(h).slice(-4)}`;
const utcDay = (d) => d.toISOString().slice(0, 10);

/** 400 invalid_mandate：error_description 一開頭就是出錯的欄位名稱 */
const bad = (field, message) => new ServiceError(400, "invalid_mandate", `${field}: ${message}`, { field });

/** 十進位金額字串（USDC 最小單位）：不含前導 0、符號、小數；≥ 1、≤ uint96 */
function parseAmountField(v, field) {
  if (typeof v !== "string" || !/^[1-9][0-9]{0,28}$/.test(v)) throw bad(field, "必須是正整數的十進位字串（USDC 最小單位，例如 \"1000000\" 是 1 USDC）");
  const n = BigInt(v);
  if (n > t.UINT96_MAX) throw bad(field, "超過 uint96 的最大值");
  return n;
}

/** Unix 秒：安全整數、不為負 */
function parseSecondsField(v, field) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw bad(field, "必須是 Unix 秒（非負整數）");
  return v;
}

/**
 * @param {{
 *   config: object, payRepo: object, keyring: object,
 *   gatewayReader: { getMandates: Function, getMandate: Function, getPolicy: Function },
 *   now?: () => Date, log?: Function,
 *   retireSessions: (mandateHash: string, reason: string) => Promise<number>,  停用這份委託綁定的會話（銷毀會話金鑰、證據保留）
 * }} deps
 */
function createMandateManager(deps) {
  const { config, payRepo, keyring, gatewayReader: gw, retireSessions } = deps;
  const now = deps.now || (() => new Date());
  const log = deps.log || (() => {});
  const pc = config.payments;
  const nowSec = () => Math.floor(now().getTime() / 1000);
  const domainA = () => {
    if (!config.vaultAddress) throw new ServiceError(503, "mandates_unavailable", "服務沒有設定 VAULT_ADDRESS，無法建立委託");
    return t.domain(config.chainId, config.vaultAddress);
  };
  const policyDomain = () => ({ chainId: config.chainId, vault: config.vaultAddress });

  // ---------------------------------------------------------------------------
  // 建立（prepare）、列表、丟棄
  // ---------------------------------------------------------------------------

  /** 驗證 prepare 的輸入。第一個不符的欄位就是 error_description 的開頭 */
  function validatePrepare(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("body", "必須是 JSON 物件");
    const maxPerLock = parseAmountField(body.maxPerLock, "maxPerLock");
    const totalCap = parseAmountField(body.totalCap, "totalCap");
    if (maxPerLock > totalCap) throw bad("maxPerLock", "不可超過 totalCap");
    const validAfter = parseSecondsField(body.validAfter, "validAfter");
    const expiresAt = parseSecondsField(body.expiresAt, "expiresAt");
    const registerBy = parseSecondsField(body.registerBy, "registerBy");
    const n = nowSec();
    if (validAfter >= expiresAt) throw bad("validAfter", "必須早於 expiresAt");
    if (expiresAt <= n) throw bad("expiresAt", "必須在現在之後");
    if (expiresAt > n + t.MAX_MANDATE_DURATION) throw bad("expiresAt", "最長是現在起 30 天");
    if (registerBy < n + MIN_REGISTER_LEAD_SECONDS) throw bad("registerBy", `至少要在現在之後 ${MIN_REGISTER_LEAD_SECONDS} 秒`);
    if (registerBy > expiresAt) throw bad("registerBy", "不可晚於 expiresAt");
    return { maxPerLock, totalCap, validAfter, expiresAt, registerBy };
  }

  /**
   * 產生新的委派金鑰、算 mandateHash、簽 DelegateAcceptance、金鑰信封加密存放。擁有者來自主控台工作階段，不來自 body。
   * 回傳（201）{ mandate, mandateHash, delegateSignature }；前端必須自己重算 mandateHash、核對 owner 與委派簽名，才請錢包簽名。
   */
  async function prepare(ownerAddress, body) {
    const v = validatePrepare(body);
    const domain = domainA();
    const owner = ethers.getAddress(ownerAddress);
    const wallet = ethers.Wallet.createRandom(); // 每次都是新的金鑰，不重用
    const mandate = {
      owner,
      delegate: wallet.address,
      maxPerLock: v.maxPerLock.toString(),
      totalCap: v.totalCap.toString(),
      validAfter: v.validAfter,
      expiresAt: v.expiresAt,
      registerBy: v.registerBy,
      salt: ethers.hexlify(ethers.randomBytes(32)),
    };
    const mandateHash = lower(t.mandateHash(domain, mandate));
    const delegateSignature = t.normalizeSignature(await wallet.signTypedData(domain, t.DELEGATE_ACCEPTANCE_TYPES, { mandateHash }));
    const keyCipher = await keyring.seal(owner, KEY_PURPOSE, mandateHash, wallet.privateKey);
    const res = await payRepo.insertDelegateKey(
      {
        mandateHash,
        ownerAddress: lower(owner),
        delegateAddress: lower(wallet.address),
        mandate,
        delegateSignature,
        registerBy: new Date(v.registerBy * 1000),
        expiresAt: new Date(v.expiresAt * 1000),
        keyCipher,
        createdAt: now(),
      },
      { now: now(), maxPrepared: MAX_PREPARED },
    );
    if (!res.ok) throw new ServiceError(409, "too_many_prepared", `已有 ${MAX_PREPARED} 份尚未登記的委託；請先登記、丟棄，或等它們過了登記截止時間`);
    return { mandate, mandateHash, delegateSignature };
  }

  /** 一列 DelegateKey → 列表回傳的項目 */
  async function viewOf(row, day) {
    return {
      mandateHash: row.mandateHash,
      delegateAddress: ethers.getAddress(row.delegateAddress),
      mandate: row.mandate,
      status: row.status,
      retiredReason: row.retiredReason || null,
      todayCalls: await payRepo.getMandateCalls(row.mandateHash, day),
      createdAt: iso(row.createdAt),
      activatedAt: iso(row.activatedAt),
      retiredAt: iso(row.retiredAt),
    };
  }

  /** 列表：新的在前，最多 50 筆。先與 Gateway 同步狀態（讀失敗不影響列表，只是狀態可能慢一輪） */
  async function list(ownerAddress) {
    const owner = lower(ownerAddress);
    try {
      await syncOwner(owner);
    } catch (e) {
      log("error", "列表前的委託狀態同步失敗（不影響列表）", { error: (e && e.message) || String(e) });
    }
    const rows = await payRepo.listDelegateKeys({ ownerAddress: owner, limit: 50 });
    const day = utcDay(now());
    const out = [];
    for (const r of rows) out.push(await viewOf(r, day));
    return out;
  }

  /**
   * 永久丟棄委派金鑰（RETIRED、清除密文），並停用它綁定的會話。冪等。
   * 不在鏈上撤銷（那是擁有者的錢包交易）。別人的或不存在的一律 404。
   */
  async function retire(ownerAddress, hash, reason = "owner_retired") {
    const h = typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash) ? lower(hash) : null;
    const row = h ? await payRepo.getDelegateKey(h) : null;
    if (!row || row.ownerAddress !== lower(ownerAddress)) throw new ServiceError(404, "not_found", "找不到這份委託");
    await retireRow(row, reason);
    return { ok: true, status: "RETIRED" };
  }

  /** 退役一列：先停用會話（更緊急；失敗就拋出、金鑰留著，下一輪重試），再清掉金鑰。兩步都冪等 */
  async function retireRow(row, reason) {
    await retireSessions(row.mandateHash, reason);
    await payRepo.retireDelegateKey(row.mandateHash, reason, now());
  }

  // ---------------------------------------------------------------------------
  // 與 Gateway 同步狀態、維護
  // ---------------------------------------------------------------------------

  /**
   * 依 Gateway 的委託檢視（可能是 undefined：Gateway 還沒有這份）推進一列的狀態。
   *   PREPARED：已被撤銷 → 退役 revoked；已到期 → 退役（登記過是 expired，沒登記是 not_registered）；已登記 → ACTIVE；
   *             沒登記且過了 registerBy 加寬限（Indexer 看到鏈上登記要時間，太早退役會讓剛登記的委託失去金鑰）→ 退役 not_registered。
   *   ACTIVE：已被撤銷 → 退役 revoked；到期 → 退役 expired。
   * 回傳這一列最新的狀態字串。
   */
  async function applyView(row, view, nowS) {
    const expiresAt = Number(row.mandate.expiresAt);
    const registerBy = Number(row.mandate.registerBy);
    const sameDelegate = !view || !view.delegate || lower(view.delegate) === row.delegateAddress;
    if (view && !sameDelegate) return row.status; // 不是這把金鑰的委託（雜湊相同時不可能發生）：不動
    const revoked = view && view.revokedAt !== null && view.revokedAt !== undefined;
    const retired = async (reason) => {
      await retireRow(row, reason);
      return "RETIRED";
    };
    if (row.status === "PREPARED") {
      if (revoked) return retired("revoked");
      if (nowS >= expiresAt) return retired(view && view.registered ? "expired" : "not_registered");
      if (view && view.registered) {
        await payRepo.activateDelegateKey(row.mandateHash, now());
        return "ACTIVE";
      }
      if (nowS > registerBy + pc.mandateRegisterGraceSeconds) return retired("not_registered");
      return "PREPARED";
    }
    if (row.status === "ACTIVE") {
      if (revoked) return retired("revoked");
      if (nowS >= expiresAt) return retired("expired");
    }
    return row.status;
  }

  /** 一個擁有者的 PREPARED 與 ACTIVE 委託：讀一次 Gateway 的清單，逐列推進。Gateway 讀不到就拋出 */
  async function syncOwner(owner, { fresh = false } = {}) {
    const rows = await payRepo.listDelegateKeys({ ownerAddress: owner, statuses: ["PREPARED", "ACTIVE"], limit: 200 });
    if (!rows.length) return 0;
    const views = new Map((await gw.getMandates(ethers.getAddress(owner), { fresh })).map((v) => [lower(v.mandateHash), v]));
    const nowS = nowSec();
    let changed = 0;
    for (const r of rows) {
      const before = r.status;
      const after = await applyView(r, views.get(r.mandateHash), nowS);
      if (after !== before) changed++;
    }
    return changed;
  }

  /** 定期工作（併入 service.runMaintenance，每分鐘）：全部擁有者的 PREPARED／ACTIVE 委託。單一擁有者失敗不影響其他人 */
  async function runMaintenance() {
    const rows = await payRepo.listDelegateKeys({ statuses: ["PREPARED", "ACTIVE"], limit: 500 });
    const owners = [...new Set(rows.map((r) => r.ownerAddress))];
    const out = { activated: 0, retired: 0, errors: 0 };
    for (const owner of owners) {
      try {
        const before = rows.filter((r) => r.ownerAddress === owner);
        await syncOwner(owner, { fresh: true });
        for (const r of before) {
          const now_ = await payRepo.getDelegateKey(r.mandateHash);
          if (now_ && now_.status !== r.status) out[now_.status === "ACTIVE" ? "activated" : "retired"]++;
        }
      } catch (e) {
        out.errors++;
        log("error", "委託狀態同步失敗，下一輪再試", { owner, error: (e && e.message) || String(e) });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 自主付款
  // ---------------------------------------------------------------------------

  /** 這個擁有者的這個 OAuth 客戶端是否可以自主付款（預設否） */
  function isAutonomousClient(ownerAddress, clientId) {
    return payRepo.getClientAutonomous(lower(ownerAddress), clientId);
  }

  /**
   * 讀 Gateway 的政策並自己驗證：擁有者簽名（AgentPolicy typed data，domain "Settle402 Agent"）、重算的 policyHash 等於 Gateway 回報的、
   * 文件綁定的是這份委託與這個擁有者。不信任何一項 Gateway 的說法，所以「Gateway 被入侵也不能偽造擁有者的政策」。
   * @returns {Promise<{ ok: true, policy: object } | { ok: false, reason: string, transient?: boolean }>}
   *   transient：Gateway 讀不到（不能確定；呼叫端不應因此銷毀會話）
   */
  async function loadPolicy(hash, owner) {
    let view;
    try {
      view = await gw.getPolicy(hash);
    } catch (e) {
      log("error", "讀取 Gateway 政策失敗", { hash, error: (e && e.message) || String(e) });
      return { ok: false, reason: "gateway_unavailable", transient: true };
    }
    if (!view || !view.policy) return { ok: false, reason: "policy_missing" };
    let doc;
    let recovered;
    try {
      doc = agentPolicy.normalizePolicy(view.policy);
      recovered = agentPolicy.verifyPolicySignature(policyDomain(), doc, view.signature);
    } catch {
      return { ok: false, reason: "policy_signature_invalid" };
    }
    if (lower(recovered) !== lower(owner) || lower(doc.owner) !== lower(owner) || lower(doc.mandateHash) !== lower(hash)) return { ok: false, reason: "policy_signature_invalid" };
    if (lower(agentPolicy.policyHash(doc)) !== lower(view.policyHash || "")) return { ok: false, reason: "policy_hash_mismatch" };
    return { ok: true, policy: doc };
  }

  /** 委託本身的狀態檢查（兩條路徑共用）。回傳不符的原因，通過回 null */
  function mandateStateReason(view, nowS) {
    if (!view) return "mandate_not_visible";
    if (!view.registered) return "mandate_not_registered";
    if (view.revokedAt !== null && view.revokedAt !== undefined) return "mandate_revoked";
    if (view.pausedReason) return "mandate_paused";
    if (view.validAfter !== null && nowS < Number(view.validAfter)) return "mandate_not_yet_valid";
    if (view.expiresAt !== null && nowS >= Number(view.expiresAt)) return "mandate_expired";
    return null;
  }

  /** 一份委託能不能開這張憑證。回傳 { ok: true, … } 或 { ok: false, reason } */
  async function evaluateOne(key, view, { provider, price, callsPerSession }) {
    const hash = key.mandateHash;
    const nowS = nowSec();
    const stateReason = mandateStateReason(view, nowS);
    if (stateReason) return { ok: false, reason: stateReason };
    if (view.delegate && lower(view.delegate) !== key.delegateAddress) return { ok: false, reason: "mandate_mismatch" };

    const p = await loadPolicy(hash, key.ownerAddress);
    if (!p.ok) return { ok: false, reason: p.reason };
    const doc = p.policy;
    if (!doc.allowedProviders.some((a) => lower(a) === lower(provider))) return { ok: false, reason: "provider_not_allowed" };

    // agent.exactHosts 刻意不使用：exact 一律要擁有者的逐張簽名（見檔頭）
    if (price > BigInt(doc.agent.maxPricePerCall)) return { ok: false, reason: "price_above_policy_limit" };
    const threshold = BigInt(doc.agent.threshold.maxCapPerCredential);
    const perLock = BigInt(view.maxPerLock);
    const capLimit = [pc.maxCapPerSession, threshold, perLock].reduce((a, b) => (a < b ? a : b));
    if (price > capLimit) return { ok: false, reason: price > threshold ? "cap_above_threshold" : price > perLock ? "cap_above_max_per_lock" : "cap_above_service_limit" };
    let cap = price * BigInt(callsPerSession);
    if (cap > capLimit) cap = capLimit; // SDK 的算法：price × callsPerSession，不超過 maxCapPerSession（這裡設成 capLimit）
    const remaining = view.remaining === null || view.remaining === undefined ? null : BigInt(view.remaining);
    if (remaining === null || remaining < cap) return { ok: false, reason: "insufficient_quota" };
    const calls = await payRepo.getMandateCalls(hash, utcDay(now()));
    if (calls >= doc.agent.maxCallsPerDay) return { ok: false, reason: "daily_calls_exhausted" };
    return { ok: true, key, view, policy: doc, cap, capLimit, remaining, todayCalls: calls };
  }

  /**
   * 自主付款的資格檢查（呼叫端已確認客戶端是自主的、供應商宣告了 delegatedSigners）。
   * 這個擁有者所有 ACTIVE 的委託逐一檢查，通過的挑剩餘額度最多的；都不行就回傳原因（最多剩餘額度那份的原因）。
   * dryRun：只回報結果、不發資格憑據（token 為 null），給 quote_call 預覽用；不寫入任何狀態。
   * @returns {Promise<{ ok: true, key: object, token: object|null, cap: bigint, remaining: bigint, view: object, policy: object } | { ok: false, reason: string }>}
   */
  async function evaluate(ctx, { provider, price, callsPerSession, dryRun = false }) {
    const owner = lower(ctx.ownerAddress);
    const keys = await payRepo.listDelegateKeys({ ownerAddress: owner, statuses: ["ACTIVE"], limit: 50 });
    if (!keys.length) return { ok: false, reason: "no_active_mandate" };
    let views;
    try {
      views = new Map((await gw.getMandates(ethers.getAddress(owner))).map((v) => [lower(v.mandateHash), v]));
    } catch (e) {
      log("error", "讀取 Gateway 委託失敗，自主付款不進行", { error: (e && e.message) || String(e) });
      return { ok: false, reason: "gateway_unavailable" };
    }
    const results = [];
    for (const key of keys) results.push(await evaluateOne(key, views.get(key.mandateHash), { provider, price, callsPerSession }));
    const good = results.filter((r) => r.ok).sort((a, b) => (a.remaining === b.remaining ? 0 : a.remaining > b.remaining ? -1 : 1));
    if (good.length) {
      const best = good[0];
      // 只預覽：不發資格憑據，預覽的結果不能拿去解密委派金鑰
      if (dryRun) return { ok: true, key: best.key, token: null, cap: best.cap, remaining: best.remaining, view: best.view, policy: best.policy };
      const maxPrice = BigInt(best.policy.agent.maxPricePerCall);
      const token = markEligible({
        mandateHash: best.key.mandateHash,
        capLimit: best.capLimit,
        maxPricePerCall: pc.maxPricePerCall < maxPrice ? pc.maxPricePerCall : maxPrice,
        callsPerSession,
        ttlSeconds: pc.delegatedTtlSeconds,
      });
      return { ok: true, key: best.key, token, cap: best.cap, remaining: best.remaining, view: best.view, policy: best.policy };
    }
    // 沒有可用的：回報剩餘額度最多（沒有檢視的最後）那份的原因
    const rem = (i) => {
      const v = views.get(keys[i].mandateHash);
      try {
        return v && v.remaining !== null && v.remaining !== undefined ? BigInt(v.remaining) : -(1n << 200n);
      } catch {
        return -(1n << 200n);
      }
    };
    let bestIdx = 0;
    for (let i = 1; i < keys.length; i++) if (rem(i) > rem(bestIdx)) bestIdx = i;
    return { ok: false, reason: results[bestIdx].reason };
  }

  /**
   * 沿用已開的委託會話之前的檢查（每次呼叫，快取最多 mandateCacheTtlMs；緊急停用要在下一次呼叫就生效）：
   * 客戶端仍是自主的、委託沒被撤銷／暫停／到期、政策仍有效而且供應商仍在允許清單、單價沒有超過政策上限、委託的金鑰還是 ACTIVE。
   * @returns {Promise<{ ok: true, maxCallsPerDay: number, remaining: string|null } | { ok: false, reason: string, retire: boolean }>}
   *   retire：確定不能再用（停用會話）；false 表示只是現在無法確認（Gateway 讀不到），保留會話但這次不付款
   */
  async function reuseGate(ctx, sessionRow) {
    const hash = sessionRow.mandateHash;
    const stop = (reason, retire = true) => ({ ok: false, reason, retire });
    if (!(await isAutonomousClient(ctx.ownerAddress, ctx.clientId))) return stop("client_not_autonomous");
    const key = await payRepo.getDelegateKey(hash);
    if (!key || key.status !== "ACTIVE") return stop("mandate_retired");
    let view;
    try {
      view = await gw.getMandate(hash);
    } catch (e) {
      log("error", "讀取 Gateway 委託失敗，這次不沿用委託會話", { hash, error: (e && e.message) || String(e) });
      return stop("gateway_unavailable", false);
    }
    if (!view) return stop("mandate_not_visible", false); // Gateway 一時沒有它（不是撤銷）：不能確認，不付款也不銷毀
    const stateReason = mandateStateReason(view, nowSec());
    if (stateReason) return stop(stateReason);
    const p = await loadPolicy(hash, key.ownerAddress);
    if (!p.ok) return stop(p.reason, !p.transient);
    if (!p.policy.allowedProviders.some((a) => lower(a) === lower(sessionRow.providerAddress))) return stop("provider_not_allowed");
    if (sessionRow.price > BigInt(p.policy.agent.maxPricePerCall)) return stop("price_above_policy_limit");
    return { ok: true, maxCallsPerDay: p.policy.agent.maxCallsPerDay, remaining: view.remaining === null || view.remaining === undefined ? null : String(view.remaining) };
  }

  /**
   * 付費呼叫送出前保留一個今日名額（持久化、原子、受政策的 maxCallsPerDay 限制；並行不會一起越過上限）。
   * 呼叫端在「確定沒有把 Voucher／付款送給供應商」的每一條路徑（含例外）呼叫 release() 退還；
   * 已經送出（或可能已送出、結果不明）的不退。同一個保留只會退一次；退還失敗只記錄（多計是安全的一邊）。
   * 日界線在保留當下決定，退還時用同一天（跨過 UTC 午夜也不會退錯天）。
   * @returns {Promise<{ ok: true, calls: number, release: () => Promise<void> } | { ok: false, calls: number }>}
   */
  async function reserveCall(mandateHash, maxCallsPerDay) {
    const day = utcDay(now());
    const bump = await payRepo.bumpMandateCalls(mandateHash, day, maxCallsPerDay);
    if (!bump.ok) return { ok: false, calls: bump.calls };
    let released = false;
    return {
      ok: true,
      calls: bump.calls,
      async release() {
        if (released) return;
        released = true;
        try {
          const r = await payRepo.releaseMandateCalls(mandateHash, day);
          if (!r.ok) log("error", "退還每日呼叫名額時計數已是 0（保留與退還不一致）", { mandate: mandateHash, day });
        } catch (e) {
          log("error", "退還每日呼叫名額失敗（計數偏多，不影響上限）", { mandate: mandateHash, day, error: (e && e.message) || String(e) });
        }
      },
    };
  }

  /** wallet_status 用：這個擁有者 ACTIVE 委託的簡短摘要（剩餘額度等；Gateway 讀不到就拋出） */
  async function summaryFor(ownerAddress) {
    const owner = lower(ownerAddress);
    const keys = await payRepo.listDelegateKeys({ ownerAddress: owner, statuses: ["ACTIVE"], limit: 20 });
    if (!keys.length) return [];
    const views = new Map((await gw.getMandates(ethers.getAddress(owner))).map((v) => [lower(v.mandateHash), v]));
    const day = utcDay(now());
    const out = [];
    for (const k of keys) {
      const v = views.get(k.mandateHash);
      out.push({
        mandate: shortHash(k.mandateHash),
        remaining: v && v.remaining !== null && v.remaining !== undefined ? String(v.remaining) : null,
        expires_at: new Date(Number(k.mandate.expiresAt) * 1000).toISOString(),
        today_calls: await payRepo.getMandateCalls(k.mandateHash, day),
        ...(v && v.revokedAt ? { revoked: true } : {}),
        ...(v && v.pausedReason ? { paused: v.pausedReason } : {}),
      });
    }
    return out;
  }

  /**
   * payment_settings 用：這個擁有者 ACTIVE 委託的限額、已用與剩餘、到期，加上現行的代理政策摘要（唯讀）。
   * 委託的數字來自 Gateway 的 Indexer 鏡像（短快取）；政策照自主付款的做法由本服務驗擁有者簽名與 policyHash，
   * 驗不過的只回原因，不回內容。Gateway 讀不到委託就拋出；單一政策讀不到只影響那一份的 policy 欄位。
   */
  async function settingsFor(ownerAddress) {
    const owner = lower(ownerAddress);
    const keys = await payRepo.listDelegateKeys({ ownerAddress: owner, statuses: ["ACTIVE"], limit: 20 });
    if (!keys.length) return [];
    const views = new Map((await gw.getMandates(ethers.getAddress(owner))).map((v) => [lower(v.mandateHash), v]));
    const day = utcDay(now());
    const nowS = nowSec();
    const amount = (x) => (x === null || x === undefined ? null : String(x));
    const out = [];
    for (const k of keys) {
      const v = views.get(k.mandateHash);
      const m = k.mandate;
      const p = await loadPolicy(k.mandateHash, k.ownerAddress);
      out.push({
        mandate: shortHash(k.mandateHash),
        state: mandateStateReason(v, nowS) || "usable", // usable 或 mandate_revoked、mandate_paused、mandate_expired…
        max_per_credential: amount(v && v.maxPerLock !== null && v.maxPerLock !== undefined ? v.maxPerLock : m.maxPerLock),
        total_cap: amount(v && v.totalCap !== null && v.totalCap !== undefined ? v.totalCap : m.totalCap),
        used: amount(v && v.used),
        open: amount(v && v.open),
        remaining: amount(v && v.remaining),
        valid_after: new Date(Number(m.validAfter) * 1000).toISOString(),
        expires_at: new Date(Number(m.expiresAt) * 1000).toISOString(),
        today_calls: await payRepo.getMandateCalls(k.mandateHash, day),
        policy: p.ok
          ? {
              verified: true,
              version: p.policy.version,
              allowed_providers: p.policy.allowedProviders.slice(0, 50),
              allowed_providers_count: p.policy.allowedProviders.length,
              max_price_per_call: p.policy.agent.maxPricePerCall,
              max_cap_per_credential: p.policy.agent.threshold.maxCapPerCredential,
              max_calls_per_day: p.policy.agent.maxCallsPerDay,
              max_issued_per_hour: p.policy.maxIssuedPerHour,
              max_issued_per_provider_per_hour: p.policy.maxIssuedPerProviderPerHour,
            }
          : { verified: false, unavailable_reason: p.reason },
      });
    }
    return out;
  }

  return {
    prepare,
    list,
    retire,
    syncOwner,
    runMaintenance,
    isAutonomousClient,
    setClientAutonomous: (owner, clientId, enabled) => payRepo.setClientAutonomous(lower(owner), clientId, !!enabled, now()),
    evaluate,
    reuseGate,
    reserveCall,
    summaryFor,
    settingsFor,
    /** 測試與內部：沒有狀態的輔助 */
    _validatePrepare: validatePrepare,
    _utcDay: utcDay,
    KEY_PURPOSE,
    MAX_PREPARED,
    shortHash,
  };
}

module.exports = { createMandateManager, KEY_PURPOSE, shortHash };
