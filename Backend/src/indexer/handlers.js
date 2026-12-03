// src/indexer/handlers.js
// 鏈上事件 → PostgreSQL（規格 v3 §7、§10；TASK-IX-01～IX-04）
//
// 原則：
//   - 資金效果只來自 Vault 事件。Registry／Dispute／ExitManager／Solver 事件只更新鏡像資料，不動帳本
//     （質押補償與跨鏈入金都經 Vault.depositFor 進使用者餘額，會以 Vault 的 Deposit 事件入帳，不重複記）。
//   - 每個事件的全部效果（帳本分錄、業務狀態、ProcessedEvent 紀錄）在同一個 PG 交易提交。
//   - 帳本 opKey 含 blockHash：重組後同一筆交易落在新區塊是另一個事件，舊事件先被撤銷。
//   - 每個處理器記錄 undo（修改前的欄位值、建立的列），重組時原樣還原；帳本以反向分錄撤銷。
//   - 鏈上事實與鏈下帳不符時（未知的結算、雙簽、已回收的出金被使用），**以鏈上為準入帳並告警**，
//     不丟棄、不截斷；可用餘額因此可能為負，帳戶會被 guards 停止簽發與出金。
//   - 無法處理的事件拋出 PermanentEventError → 記為死信（DEAD），Indexer 繼續前進但 appliedBlock 停在缺口前。

"use strict";

const { ethers } = require("ethers");
const alerts = require("../core/alerts");
const { config } = require("../core/config");
const { audit, serializeBigInt } = require("../core/db");
const ledger = require("../core/ledger");
const abis = require("../chain/abis");
const chain = require("../chain");
const mandates = require("./mandates");

class PermanentEventError extends Error {
  constructor(message) {
    super(message);
    this.name = "PermanentEventError";
    this.permanent = true;
  }
}

const B = ledger.BUCKET;

// ── 解碼 ────────────────────────────────────

let _ifaces = null;
function _interfaces() {
  if (_ifaces) return _ifaces;
  const c = config.chain.contracts;
  const gov = abis.OZ_GOVERNANCE_EVENTS;
  const mk = (abi) => new ethers.Interface([...abi, ...gov.filter((g) => !_hasEvent(abi, g))]);
  _ifaces = new Map([
    [c.vault.toLowerCase(), { name: "vault", iface: mk(abis.VAULT_ABI) }],
    [c.registry.toLowerCase(), { name: "registry", iface: mk(abis.REGISTRY_ABI) }],
    [c.dispute.toLowerCase(), { name: "dispute", iface: mk(abis.DISPUTE_ABI) }],
    [c.exitManager.toLowerCase(), { name: "exitManager", iface: mk(abis.EXIT_MANAGER_ABI) }],
  ]);
  // 跨鏈入金啟用時才監看 Solver 合約（規格 v3 §12）
  if (config.crosschain.enabled) {
    _ifaces.set(config.crosschain.solver.toLowerCase(), { name: "solver", iface: mk(abis.SOLVER_ABI) });
  }
  return _ifaces;
}

function _hasEvent(abi, fragment) {
  const name = /event (\w+)/.exec(fragment)[1];
  return abi.some((x) => x.type === "event" && x.name === name);
}

function watchedAddresses() {
  const c = config.chain.contracts;
  const list = [c.vault, c.registry, c.dispute, c.exitManager];
  if (config.crosschain.enabled) list.push(config.crosschain.solver);
  return list;
}

/**
 * @returns {{contract:string, name:string, args:object, accounts:string[]} | null} 無法解碼時為 null
 */
function decode(log) {
  const entry = _interfaces().get(log.address.toLowerCase());
  if (!entry) return null;
  let parsed;
  try {
    parsed = entry.iface.parseLog({ topics: [...log.topics], data: log.data });
  } catch {
    return null;
  }
  if (!parsed) return null;
  // 事件參數由任何人提交的交易產生（例如供應商自填的 endpointUrl）。
  // ethers 對無效 UTF-8 採延遲報錯：parseLog 成功，讀取該欄位時才拋出。
  // 這裡逐欄取值；字串無法解碼時改以容錯方式解碼，絕不讓單一事件的內容使 Indexer 停住。
  const args = {};
  const accounts = [];
  let lossy = null;
  try {
    parsed.fragment.inputs.forEach((input, i) => {
      let v;
      try {
        v = parsed.args[i];
      } catch {
        if (input.type !== "string" || input.indexed) throw new Error("cannot decode argument " + input.name);
        lossy = lossy || _decodeStringsLossy(parsed.fragment, log.data);
        v = lossy[input.name];
      }
      if (typeof v === "bigint") v = v.toString();
      else if (typeof v === "string" && input.type === "string") v = _cleanText(v);
      args[input.name] = v;
      if (input.type === "address" && v !== ethers.ZeroAddress) accounts.push(ethers.getAddress(v));
    });
  } catch {
    return null;
  }
  return { contract: entry.name, name: parsed.name, args, accounts: [...new Set(accounts)] };
}

/** PostgreSQL 的 text／jsonb 不能保存 NUL；同時限制長度，避免鏈上任意長字串撐大資料列 */
function _cleanText(s) {
  return s.split(String.fromCharCode(0)).join("").slice(0, 2048);
}

/** 以 bytes 重新解碼非 indexed 的字串欄位，無效的 UTF-8 位元組以替代字元表示 */
function _decodeStringsLossy(fragment, data) {
  const inputs = fragment.inputs.filter((i) => !i.indexed);
  const types = inputs.map((i) => (i.type === "string" ? "bytes" : i.type));
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(types, data);
  const out = {};
  inputs.forEach((input, i) => {
    if (input.type === "string") out[input.name] = ethers.toUtf8String(decoded[i], ethers.Utf8ErrorFuncs.replace);
  });
  return out;
}

/** 被監看合約的名稱（vault／registry／dispute／exitManager／solver）；不是被監看的合約時為 null */
function contractNameOf(address) {
  const entry = _interfaces().get(String(address).toLowerCase());
  return entry ? entry.name : null;
}

// ── undo 編碼 ───────────────────────────────

function enc(v) {
  if (typeof v === "bigint") return { $b: v.toString() };
  if (v instanceof Date) return { $d: v.toISOString() };
  // Prisma.Decimal（例如 SpendingMandate.used）：以十進位字串保存，還原時 Prisma 接受字串
  if (v && typeof v === "object" && v.constructor?.name === "Decimal" && typeof v.toFixed === "function") return v.toFixed();
  return v;
}
function dec(v) {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    if ("$b" in v) return BigInt(v.$b);
    if ("$d" in v) return new Date(v.$d);
  }
  return v;
}
function encObj(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k] = enc(v);
  return out;
}
function decObj(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k] = dec(v);
  return out;
}

// ── 處理器上下文 ────────────────────────────

class Ctx {
  /**
   * @param tx Prisma 交易 client
   * @param ev {chainId, contract, name, args, txHash, logIndex, blockNumber, blockHash, timestamp, gen}
   */
  constructor(tx, ev) {
    this.tx = tx;
    this.ev = ev;
    this.opKeys = [];
    this.undo = [];
  }

  opKey(kind) {
    const base = `${kind}:${this.ev.chainId}:${this.ev.blockHash}:${this.ev.logIndex}`;
    return this.ev.gen > 0 ? `${base}:g${this.ev.gen}` : base;
  }

  async ledger(kind, entries, { earned = [], refType = "ChainEvent", refId = null } = {}) {
    const opKey = this.opKey(kind);
    const applied = await ledger.applyOp(this.tx, {
      opKey,
      kind,
      refType,
      refId: refId ?? `${this.ev.txHash}:${this.ev.logIndex}`,
      entries,
      earned,
    });
    if (!applied) throw new PermanentEventError(`ledger op already applied: ${opKey}`);
    this.opKeys.push(opKey);
  }

  /** 更新一列並記錄修改前的值 */
  async patch(model, where, data) {
    const row = await this.tx[model].findUnique({ where });
    if (!row) throw new PermanentEventError(`${model} not found: ${JSON.stringify(where)}`);
    const prev = {};
    for (const k of Object.keys(data)) prev[k] = row[k];
    this.undo.push({ t: "patch", model, where, data: encObj(prev) });
    await this.tx[model].update({ where, data });
    return row;
  }

  /** 建立一列並記錄（撤銷時刪除） */
  async create(model, data, idField = "id") {
    const row = await this.tx[model].create({ data });
    this.undo.push({ t: "delete", model, where: { [idField]: enc(row[idField]) } });
    return row;
  }

  alert(type, extra = {}) {
    const event = serializeBigInt({
      level: "alert",
      type,
      event: this.ev.name,
      txHash: this.ev.txHash,
      logIndex: this.ev.logIndex,
      blockNumber: this.ev.blockNumber,
      ...extra,
    });
    console.error(JSON.stringify(event));
    alerts.notify(`handler:${type}`, event); // BP-6；不等待
  }

  async audit(action, details, targetId = null, targetType = null) {
    await audit(this.tx, {
      action,
      actorRole: "system",
      targetId,
      targetType,
      details: { ...details, txHash: this.ev.txHash, logIndex: this.ev.logIndex, blockNumber: this.ev.blockNumber },
    });
  }

  date() {
    return new Date(this.ev.timestamp * 1000);
  }
}

// ── 共用 ────────────────────────────────────

async function ensureUser(tx, address) {
  await tx.$executeRawUnsafe(
    `INSERT INTO "User" ("address", "primaryChainId", "updatedAt") VALUES ($1, $2, now()) ON CONFLICT ("address") DO NOTHING`,
    address,
    config.chain.chainId
  );
}

async function providerExists(tx, address) {
  const r = await tx.provider.findUnique({ where: { address }, select: { address: true } });
  return !!r;
}

/** 交易歷史列（讀取端點使用；不是帳本） */
async function recordTx(c, type, { account, provider = null, gross, net = gross, fee = 0n }) {
  await ensureUser(c.tx, account);
  const providerAddress = provider && (await providerExists(c.tx, provider)) ? provider : null;
  await c.create("onChainTransaction", {
    txHash: c.ev.txHash,
    chainId: c.ev.chainId,
    type,
    status: "SUCCESS",
    userAddress: account,
    providerAddress,
    grossAmount: gross,
    netAmount: net,
    feeAmount: fee,
    blockNumber: BigInt(c.ev.blockNumber),
    logIndex: c.ev.logIndex,
    tokenAddress: config.chain.contracts.usdc,
    requiredConfirms: 0,
  });
}

async function governance(c) {
  await c.create("governanceEvent", {
    chainId: c.ev.chainId,
    contract: c.ev.address,
    eventName: c.ev.name,
    args: c.ev.args,
    txHash: c.ev.txHash,
    logIndex: c.ev.logIndex,
    blockNumber: BigInt(c.ev.blockNumber),
  });
  // 測試網沒有 timelock（D17）：特權操作必須立即可見
  c.alert("governance_event", { contract: c.ev.contract, args: c.ev.args });
}

// ── Vault ───────────────────────────────────

/**
 * 登記交易的兩份簽名（證據包 v2 需要；事件裡沒有簽名）。
 *   - 抓不到交易（RPC 錯誤、節點落後回 null）：拋一般錯誤，由 Indexer 重試；不把「暫時讀不到」當成「沒有簽名」。
 *   - 交易不是直接呼叫 Vault.registerMandate（經由其他合約、multicall 或代送合約）：兩份簽名存 NULL 並記警告，不讓事件失敗。
 */
async function registerSignatures(c, a, hash) {
  const provider = chain.getProvider();
  if (!provider) throw new Error("RPC is not configured; cannot read the registration transaction");
  const tx = await provider.getTransaction(c.ev.txHash);
  if (!tx) throw new Error(`registration transaction ${c.ev.txHash} is not available from the node yet`);
  const sigs = mandates.decodeRegisterCalldata(tx, { vault: config.chain.contracts.vault, chainId: c.ev.chainId, hash });
  if (sigs) return sigs;
  console.error(
    JSON.stringify({
      level: "warn",
      type: "mandate_signatures_unavailable",
      mandateHash: hash,
      txHash: c.ev.txHash,
      to: tx.to,
      hint: "the registration was not a direct Vault.registerMandate call; the signatures are stored as NULL",
    })
  );
  return { ownerSignature: null, delegateSignature: null };
}

const vault = {
  async Deposit(c, a) {
    if (ethers.getAddress(a.token) !== ethers.getAddress(config.chain.contracts.usdc)) {
      throw new PermanentEventError(`Deposit of unsupported token ${a.token}`); // D9：只支援 USDC
    }
    const amount = BigInt(a.amount);
    const user = ethers.getAddress(a.user);
    await c.ledger("deposit", [{ address: user, bucket: B.AVAILABLE, delta: amount }]);
    await recordTx(c, "DEPOSIT", { account: user, gross: amount });
  },

  async SettlementItemApplied(c, a) {
    const amount = BigInt(a.amount);
    const fee = BigInt(a.fee);
    const net = amount - fee;
    const user = ethers.getAddress(a.user);
    const provider = ethers.getAddress(a.provider);
    const hash = a.macaroonId.toLowerCase();

    await c.tx.$queryRawUnsafe(`SELECT 1 FROM "MacaroonTicket" WHERE "macaroonIdHash" = $1 FOR UPDATE`, hash);
    const t = await c.tx.macaroonTicket.findUnique({ where: { macaroonIdHash: hash } });

    const posted = {
      onChainStatus: "POSTED",
      onChainAmount: amount,
      onChainFee: fee,
      onChainTxHash: c.ev.txHash,
      onChainPostedAt: c.date(),
      lastRejectReason: null,
    };
    // 鏈下沒有對應圈存：直接以鏈上事實入帳（使用者可用餘額可能為負）
    const chainOnly = [
      { address: user, bucket: B.AVAILABLE, delta: -amount },
      { address: provider, bucket: B.AVAILABLE, delta: net },
    ];
    const opts = { refType: "MacaroonTicket", refId: t ? t.macaroonId : hash };

    if (!t || t.status === "PREPARED" || t.status === "CANCELLED") {
      await c.ledger("posted", chainOnly, { ...opts, earned: [{ address: provider, delta: net }] });
      c.alert("settlement_without_ticket", { macaroonId: hash, user, provider, amount });
      await c.audit("UNKNOWN_SETTLEMENT_POSTED", { macaroonId: hash, user, provider, amount, fee });
      await recordTx(c, "SETTLEMENT_ITEM", { account: user, provider, gross: amount, net, fee });
      return;
    }
    if (t.userAddress !== user || t.providerAddress !== provider) {
      throw new PermanentEventError(`settlement parties differ from ticket ${t.macaroonId}`);
    }
    if (t.onChainStatus === "POSTED") throw new PermanentEventError(`ticket ${t.macaroonId} already POSTED`);

    const cap = t.maxCapAmount;
    if (t.status === "SETTLED" || t.status === "DISPUTED") {
      const x = t.actualAmount ?? 0n;
      const netX = x - t.feeAmount;
      if (x === amount) {
        // 與鏈下回報一致：未上鏈的消費與收益轉為已上鏈
        await c.ledger(
          "posted",
          [
            { address: user, bucket: B.SPENT_UNPOSTED, delta: -amount },
            { address: provider, bucket: B.EARNED_UNPOSTED, delta: -netX },
            { address: provider, bucket: B.AVAILABLE, delta: net },
          ],
          { ...opts, earned: [{ address: provider, delta: net - netX }] } // 鏈上實際費率與預估的差額
        );
        await c.patch("macaroonTicket", { macaroonId: t.macaroonId }, posted);
      } else {
        // 雙簽：鏈上金額 Y 與 Gateway 接受的 X 不同。以 Y 為準沖正 X。
        await c.ledger(
          "posted",
          [
            { address: user, bucket: B.SPENT_UNPOSTED, delta: -x },
            { address: user, bucket: B.AVAILABLE, delta: x - amount },
            { address: provider, bucket: B.EARNED_UNPOSTED, delta: -netX },
            { address: provider, bucket: B.AVAILABLE, delta: net },
          ],
          { ...opts, earned: [{ address: provider, delta: net - netX }] }
        );
        await c.patch("macaroonTicket", { macaroonId: t.macaroonId }, { ...posted, conflict: true });
        c.alert("equivocation_detected", {
          macaroonId: t.macaroonId,
          acceptedAmount: x,
          onChainAmount: amount,
          hint: "兩份供應商簽名皆在 UsageReportEvidence 或鏈上交易中；可呼叫 Dispute.slashEquivocation",
        });
        await c.audit("EQUIVOCATION_DETECTED", { accepted: x, onChain: amount }, t.macaroonId, "MacaroonTicket");
      }
    } else if (t.status === "LOCKED") {
      // 供應商未經 Gateway 回報、自行送鏈（階段二）：依鏈上金額消費，釋放其餘圈存
      await c.ledger(
        "posted",
        [
          { address: user, bucket: B.LOCKED, delta: -cap },
          { address: user, bucket: B.AVAILABLE, delta: cap - amount },
          { address: provider, bucket: B.AVAILABLE, delta: net },
        ],
        { ...opts, earned: [{ address: provider, delta: net }] }
      );
      await c.patch("macaroonTicket", { macaroonId: t.macaroonId }, {
        ...posted,
        status: "SETTLED",
        actualAmount: amount,
        refundedAmount: cap - amount,
        feeAmount: fee,
        settledAt: c.date(),
        settleSource: "CHAIN",
      });
    } else {
      // EXPIRED／VOID：鏈下已釋放或沖銷，但鏈上仍結算（理論上只在重組或時鐘異常時出現）
      await c.ledger("posted", chainOnly, { ...opts, earned: [{ address: provider, delta: net }] });
      await c.patch("macaroonTicket", { macaroonId: t.macaroonId }, {
        ...posted,
        status: "SETTLED",
        actualAmount: amount,
        refundedAmount: cap - amount,
        feeAmount: fee,
        settledAt: c.date(),
        settleSource: "CHAIN",
        conflict: true,
      });
      c.alert("settlement_after_release", { macaroonId: t.macaroonId, previousStatus: t.status, amount });
      await c.audit("SETTLEMENT_AFTER_RELEASE", { previousStatus: t.status, amount }, t.macaroonId, "MacaroonTicket");
    }

    await recordTx(c, "SETTLEMENT_ITEM", { account: user, provider, gross: amount, net, fee });
  },

  // 任何人都能送出會被拒絕的項目，因此未知的 macaroonId 直接略過（不可成為死信）
  async SettlementItemRejected(c, a) {
    const hash = a.macaroonId.toLowerCase();
    const t = await c.tx.macaroonTicket.findUnique({ where: { macaroonIdHash: hash }, select: { macaroonId: true } });
    if (!t) return;
    await c.patch("macaroonTicket", { macaroonId: t.macaroonId }, { lastRejectReason: Number(a.reason) });
  },

  // ── 支出委託（AGENT_MANDATE_PLAN_2026-12 第 5.1、5.2 節）──
  // 委託列只由這三個事件維護；DelegatedSettlementApplied 是「已用額度」的唯一來源，SettlementItemApplied 不碰 used。

  async MandateRegistered(c, a) {
    const hash = a.mandateHash.toLowerCase();
    const sigs = await registerSignatures(c, a, hash);
    const data = {
      chainId: c.ev.chainId,
      ownerAddress: ethers.getAddress(a.owner),
      delegateAddress: ethers.getAddress(a.delegate),
      maxPerLock: a.maxPerLock, // Decimal(30,0)：以十進位字串寫入（uint96 超出 BIGINT）
      totalCap: a.totalCap,
      validAfter: BigInt(a.validAfter),
      expiresAt: BigInt(a.expiresAt),
      registerBy: BigInt(a.registerBy),
      salt: a.salt.toLowerCase(),
      ownerSignature: sigs.ownerSignature,
      delegateSignature: sigs.delegateSignature,
      registered: true,
      registerTxHash: c.ev.txHash,
      registerBlock: BigInt(c.ev.blockNumber),
    };
    const existing = await c.tx.spendingMandate.findUnique({ where: { mandateHash: hash } });
    try {
      if (!existing) await c.create("spendingMandate", { mandateHash: hash, ...data }, "mandateHash");
      else if (existing.registered) throw new PermanentEventError(`mandate ${hash} is already mirrored as registered`); // 合約每份委託只發一次
      else await c.patch("spendingMandate", { mandateHash: hash }, data); // 理論上不會出現（已撤銷的委託不能登記）；重組後的順序差異時才會
    } catch (e) {
      // delegateAddress 唯一：合約保證一把金鑰只登記一次，鏡像卻衝突代表鏡像與鏈不一致，不重試
      if (e.code === "P2002") throw new PermanentEventError(`delegate ${a.delegate} is already mirrored for another mandate`);
      throw e;
    }
  },

  // 只寫第一次撤銷（合約的 revokedAt 也只寫第一次）。尚未登記就被撤銷的雜湊建立「未登記」列，讓 GET /mandates 能列出
  async MandateRevoked(c, a) {
    const hash = a.mandateHash.toLowerCase();
    const owner = ethers.getAddress(a.owner);
    const row = await c.tx.spendingMandate.findUnique({ where: { mandateHash: hash } });
    const revoke = { revokedAt: BigInt(a.revokedAt), revokeTxHash: c.ev.txHash, revokeBlock: BigInt(c.ev.blockNumber) };
    if (!row) {
      await c.create("spendingMandate", { mandateHash: hash, chainId: c.ev.chainId, ownerAddress: owner, registered: false, ...revoke }, "mandateHash");
    } else if (row.revokedAt === null) {
      await c.patch("spendingMandate", { mandateHash: hash }, revoke);
    }
    // 其餘：鏡像已有撤銷時間（合約只會發出第一次）。保留較早者，不覆寫
  },

  // 鎖順序（plan 5.2 第 3 點）：帳戶列 → 委託列。簽發端是 憑證列 → 帳戶列 → 委託列 → advisory lock，所以不會形成環。
  // 已用額度 used = max(used, spentAfter)：spentAfter 是鏈上單調值，重送與重放不會讓它變小；
  // 沒有對應憑證的結算（SettlementItemApplied 的 chainOnly 分支）也一併計入。
  async DelegatedSettlementApplied(c, a) {
    const hash = a.mandateHash.toLowerCase();
    const owner = ethers.getAddress(a.owner);
    await ledger.lockAccount(c.tx, owner);
    const rows = await c.tx.$queryRawUnsafe(
      `SELECT "ownerAddress", "used"::text AS "used" FROM "SpendingMandate" WHERE "mandateHash" = $1 FOR UPDATE`,
      hash
    );
    if (rows.length === 0) throw new PermanentEventError(`mandate ${hash} is not mirrored (its MandateRegistered event is missing)`);
    if (rows[0].ownerAddress !== owner) throw new PermanentEventError(`mandate ${hash} owner differs from the settlement owner ${owner}`);
    const spentAfter = BigInt(a.spentAfter);
    if (spentAfter > BigInt(rows[0].used)) await c.patch("spendingMandate", { mandateHash: hash }, { used: spentAfter.toString() });
  },

  UserWithdrawn: (c, a) => withdrawn(c, ethers.getAddress(a.user), a, "USER_WITHDRAW"),
  ProviderWithdrawn: (c, a) => withdrawn(c, ethers.getAddress(a.provider), a, "PROVIDER_WITHDRAW"),

  async ExitExecuted(c, a) {
    const account = ethers.getAddress(a.account);
    const amount = BigInt(a.amount);
    // Exit 繞過 Gateway：直接自可用餘額扣除；不足時保留為負值並由 guards 停止該帳戶
    await c.ledger("exit", [{ address: account, bucket: B.AVAILABLE, delta: -amount }]);
    await recordTx(c, "EXIT", { account, gross: amount });
    // 放款超過帳本的可用餘額：當下就告警（規格 §7；FIX_PLAN BP-4），不等 10 分鐘一次的對帳
    const acct = await c.tx.account.findUnique({ where: { address: account }, select: { available: true } });
    if (acct && acct.available < 0n) c.alert("exit_payout_exceeds_ledger", { account, amount, available: acct.available });
  },

  async DisputeRefundExecuted(c, a) {
    const paid = BigInt(a.paid);
    if (paid === 0n) return;
    const user = ethers.getAddress(a.user);
    const provider = ethers.getAddress(a.provider);
    await c.ledger(
      "dispute-refund",
      [
        { address: provider, bucket: B.AVAILABLE, delta: -paid },
        { address: user, bucket: B.AVAILABLE, delta: paid },
      ],
      { refType: "Dispute", refId: a.disputeId, earned: [{ address: provider, delta: -paid }] }
    );
  },

  async DisputeReserveChanged(c, a) {
    const provider = ethers.getAddress(a.provider);
    const acct = await ledger.lockAccount(c.tx, provider);
    c.undo.push({ t: "reserved", address: provider, value: BigInt(acct.disputeReserved).toString() });
    await ledger.setDisputeReserved(c.tx, provider, BigInt(a.reserved));
  },

  // 保證金由付款人的錢包轉入 Vault（不動用其 Vault 餘額）：只記 BOND_HELD，不影響可用餘額
  async DisputeBondReserved(c, a) {
    const payer = ethers.getAddress(a.payer);
    const amount = BigInt(a.amount);
    await c.ledger("bond-reserve", [{ address: payer, bucket: B.BOND_HELD, delta: amount }], {
      refType: "DisputeBond",
      refId: a.disputeId,
    });
  },

  async DisputeBondReleased(c, a) {
    const recipient = ethers.getAddress(a.recipient);
    const amount = BigInt(a.amount);
    // 付款人：取該爭議最近一筆未被撤銷的保留分錄
    const ops = await c.tx.ledgerOp.findMany({
      where: { kind: "bond-reserve", refType: "DisputeBond", refId: a.disputeId },
      include: { entries: true },
      orderBy: { createdAt: "desc" },
    });
    let payer = null;
    for (const op of ops) {
      const reverted = await c.tx.ledgerOp.findUnique({ where: { opKey: `revert:${op.opKey}` }, select: { opKey: true } });
      if (!reverted) {
        payer = op.entries.find((e) => e.bucket === B.BOND_HELD)?.address || null;
        break;
      }
    }
    if (!payer) throw new PermanentEventError(`bond reserve not found for dispute ${a.disputeId}`);
    await c.ledger(
      "bond-release",
      [
        { address: payer, bucket: B.BOND_HELD, delta: -amount },
        { address: recipient, bucket: B.AVAILABLE, delta: amount },
      ],
      { refType: "DisputeBond", refId: a.disputeId }
    );
  },

  // 凍結模組（D10／D11）本階段不授予角色，正常不會出現；出現即代表治理啟用了它們 —— 仍依鏈上事實入帳並告警
  async BalanceAdjusted(c, a) {
    const amount = BigInt(a.amount);
    const user = ethers.getAddress(a.user);
    c.alert("frozen_module_balance_adjusted", { user, amount, isCredit: a.isCredit, caller: a.caller });
    await c.audit("FROZEN_MODULE_BALANCE_ADJUSTED", { user, amount, isCredit: a.isCredit, caller: a.caller });
    if (user === ethers.getAddress(config.chain.contracts.vault)) return; // creditTreasury：國庫不在帳戶帳本內
    await c.ledger("adjust", [{ address: user, bucket: B.AVAILABLE, delta: a.isCredit ? amount : -amount }]);
  },

  async TreasuryDeposited() {},
  TreasuryWithdrawn: governance,
  DailyWithdrawLimitUpdated: governance,
  AuthorizedContractUpdated: governance,
  WithdrawSignerUpdated: governance,
  AttestationSignerUpdated: governance,
  AttestationSignerRevoked: governance,
  SettlementFeeUpdated: governance,
};

async function withdrawn(c, account, a, type) {
  const amount = BigInt(a.amount);
  const nonce = Number(a.nonce);
  const rows = await c.tx.$queryRawUnsafe(
    `SELECT "id" FROM "Withdrawal" WHERE "chainId" = $1 AND "account" = $2 AND "nonce" = $3 FOR UPDATE`,
    c.ev.chainId,
    account,
    nonce
  );
  const w = rows.length > 0 ? await c.tx.withdrawal.findUnique({ where: { id: rows[0].id } }) : null;
  const used = { status: "USED", txHash: c.ev.txHash, usedAt: c.date() };

  if (w && w.amount === amount && (w.status === "PENDING" || w.status === "NEEDS_REVIEW")) {
    await c.ledger("withdrawn", [{ address: account, bucket: B.WITHDRAW_PENDING, delta: -amount }], {
      refType: "Withdrawal",
      refId: w.id,
    });
    await c.patch("withdrawal", { id: w.id }, used);
  } else if (w && w.status === "USED") {
    throw new PermanentEventError(`withdrawal ${w.id} already USED`);
  } else {
    // 已回收的 proof 仍被使用，或鏈下沒有這張 proof：鏈上已付款，直接自可用餘額扣除
    await c.ledger("withdrawn", [{ address: account, bucket: B.AVAILABLE, delta: -amount }], {
      refType: "Withdrawal",
      refId: w ? w.id : null,
    });
    if (w) await c.patch("withdrawal", { id: w.id }, { ...used, note: `used after ${w.status}` });
    c.alert("withdrawal_without_pending_proof", { account, amount, nonce, withdrawalStatus: w ? w.status : null });
    await c.audit("WITHDRAWAL_WITHOUT_PENDING_PROOF", { account, amount, nonce, status: w ? w.status : null });
  }
  // 鏈上已使用的 nonce 高於鏈下配發紀錄時（例如資料庫由備份還原），把配發起點往前推；只會前進，重組時不需還原
  await c.tx.$executeRawUnsafe(
    `UPDATE "Account" SET "withdrawNonce" = GREATEST("withdrawNonce", $2) WHERE "address" = $1`,
    account,
    nonce
  );
  await recordTx(c, type, { account, provider: type === "PROVIDER_WITHDRAW" ? account : null, gross: amount });
}

// ── Registry（鏡像）─────────────────────────

function _pubKey(hex) {
  if (!hex || hex === "0x") return null;
  return Buffer.from(hex.slice(2), "hex").toString("base64");
}

const registry = {
  async ProviderRegistered(c, a) {
    const address = ethers.getAddress(a.provider);
    const data = {
      endpointUrl: a.endpointUrl,
      pubKey: _pubKey(a.pubKey),
      openapiURI: a.openapiURI || null,
      stakeToken: ethers.getAddress(a.stakeToken),
      stakeAmount: BigInt(a.stakeAmount),
      isActive: true,
      syncedFromChain: true,
      chainId: c.ev.chainId,
      registeredAt: c.date(),
      cooldownEnd: null,
    };
    const existing = await c.tx.provider.findUnique({ where: { address } });
    if (existing) {
      await c.patch("provider", { address }, data);
    } else {
      await c.tx.provider.create({ data: { address, ...data, supportedChains: [c.ev.chainId] } });
      // 撤銷時不刪除（可能已有憑證參照），改為停用
      c.undo.push({ t: "patch", model: "provider", where: { address }, data: { isActive: false, stakeAmount: enc(0n) } });
    }
  },

  async ProviderUpdated(c, a) {
    await c.patch("provider", { address: ethers.getAddress(a.provider) }, {
      endpointUrl: a.endpointUrl,
      isActive: a.isActive,
      openapiURI: a.openapiURI || null,
    });
  },

  async ProviderUnstakeInitiated(c, a) {
    await c.patch("provider", { address: ethers.getAddress(a.provider) }, {
      isActive: false,
      cooldownEnd: new Date(Number(a.cooldownEndTimestamp) * 1000),
    });
  },

  async ProviderUnstaked(c, a) {
    await c.patch("provider", { address: ethers.getAddress(a.provider) }, {
      isActive: false,
      stakeAmount: 0n,
      cooldownEnd: null,
    });
  },

  ProviderSlashed: (c, a) => reduceStake(c, a.provider, BigInt(a.slashedAmount)),
  ProviderCompensated: (c, a) => reduceStake(c, a.provider, BigInt(a.amount)),

  MaxSlashPercentageUpdated: governance,
  MinStakeUpdated: governance,
  DisputeContractUpdated: governance,
  VaultUpdated: governance,
};

async function reduceStake(c, provider, amount) {
  const address = ethers.getAddress(provider);
  const row = await c.tx.provider.findUnique({ where: { address } });
  if (!row) throw new PermanentEventError(`provider not found: ${address}`);
  if (row.stakeAmount < amount) throw new PermanentEventError(`stake mirror underflow for ${address}`);
  await c.patch("provider", { address }, { stakeAmount: row.stakeAmount - amount });
}

// ── Dispute（鏡像；資金效果由 Vault 事件記帳）──

const dispute = {
  async DisputeOpened(c, a) {
    const hash = a.macaroonId.toLowerCase();
    const t = await c.tx.macaroonTicket.findUnique({ where: { macaroonIdHash: hash }, select: { macaroonId: true } });
    if (!t) {
      c.alert("dispute_without_ticket", { macaroonId: hash, disputeId: a.disputeId });
      return;
    }
    await c.create("dispute", {
      macaroonId: t.macaroonId,
      userAddress: ethers.getAddress(a.user),
      providerAddress: ethers.getAddress(a.provider),
      reason: abis.DISPUTE_REASON[Number(a.reason)],
      status: "EVIDENCE_PERIOD",
      disputedAmount: BigInt(a.amount),
      bondAmount: BigInt(a.bond),
      evidenceDeadline: new Date(Number(a.evidenceDeadline) * 1000),
      onChainDisputeId: a.disputeId.toLowerCase(),
      openedTxHash: c.ev.txHash,
    });
  },

  async EvidenceSubmitted(c, a) {
    const d = await c.tx.dispute.findUnique({ where: { onChainDisputeId: a.disputeId.toLowerCase() } });
    if (!d) return;
    const submitter = ethers.getAddress(a.submitter);
    await c.create("disputeEvidence", {
      disputeId: d.id,
      submitterAddress: submitter,
      submitterRole: submitter === d.providerAddress ? "provider" : "user",
      evidenceHash: a.evidenceHash,
    });
  },

  async DisputeClosed(c, a) {
    const d = await c.tx.dispute.findUnique({ where: { onChainDisputeId: a.disputeId.toLowerCase() } });
    if (!d) return;
    await c.patch("dispute", { id: d.id }, {
      status: abis.DISPUTE_STATUS[Number(a.status)],
      resolution: abis.DISPUTE_RESOLUTION[Number(a.resolution)],
      refundAmount: BigInt(a.refundAmount),
      slashAmount: BigInt(a.slashAmount),
      paidFromBalance: BigInt(a.paidFromBalance),
      paidFromStake: BigInt(a.paidFromStake),
      unpaid: BigInt(a.unpaid),
      resolvedAt: c.date(),
      closedTxHash: c.ev.txHash,
    });
    if (BigInt(a.unpaid) > 0n) c.alert("dispute_refund_unpaid", { disputeId: a.disputeId, unpaid: a.unpaid });
  },

  // 合約接受任何簽名者的兩份回報（未註冊者只記錄較低金額、不罰沒；FIX_PLAN CP-5），所以事件的 provider 是「簽名者」，
  // 不一定是這張憑證的供應商。只有簽名者正是憑證的供應商時才標記衝突；否則任何人都能以自己的金鑰把誠實供應商的憑證標成雙簽（審查 R-2）
  async EquivocationSlashed(c, a) {
    const hash = a.macaroonId.toLowerCase();
    const signerAddr = ethers.getAddress(a.provider);
    const t = await c.tx.macaroonTicket.findUnique({ where: { macaroonIdHash: hash }, select: { macaroonId: true, providerAddress: true } });
    const own = !!t && ethers.getAddress(t.providerAddress) === signerAddr;
    if (own) await c.patch("macaroonTicket", { macaroonId: t.macaroonId }, { conflict: true });
    await c.audit("EQUIVOCATION_SLASHED", {
      macaroonId: hash,
      provider: a.provider,
      slashAmount: a.slashAmount,
      compensation: a.compensation,
      reporter: a.reporter,
      signerIsTicketProvider: t ? own : null, // null：Gateway 沒有這張憑證
    });
  },

  // 雙簽補償（FIX_PLAN C-3／C-4）：款項經 Vault.executeDisputeRefund（DisputeRefundExecuted，refId 為 macaroonId）
  // 與 Registry.compensate（ProviderCompensated）記帳；這裡只留稽核紀錄
  async EquivocationCompensated(c, a) {
    await c.audit("EQUIVOCATION_COMPENSATED", {
      macaroonId: a.macaroonId.toLowerCase(),
      provider: a.provider,
      user: a.user,
      amount: a.amount,
    });
  },

  // 雙簽補償的質押部分延後（審計 20261203 第 1 項）：條件成立後要有人呼叫 claimEquivocationCompensation，
  // 在那之前供應商不能解除質押。只留稽核紀錄並發警示，不動帳本
  async StakeCompensationDeferred(c, a) {
    await c.audit("STAKE_COMPENSATION_DEFERRED", { macaroonId: a.macaroonId.toLowerCase(), provider: a.provider });
    c.alert("stake_compensation_deferred", { macaroonId: a.macaroonId, provider: a.provider });
  },

  EvidencePeriodUpdated: governance,
};

// ── ExitManager（鏡像；放款由 Vault.ExitExecuted 記帳）──

const exitId = (c, a) => `${c.ev.chainId}:${a.exitId}`;

const exitManager = {
  async ExitRequested(c, a) {
    await c.create("exitRequest", {
      id: exitId(c, a),
      chainId: c.ev.chainId,
      exitId: BigInt(a.exitId),
      account: ethers.getAddress(a.account),
      amount: BigInt(a.amount),
      claimable: BigInt(a.amount),
      requestedAt: c.date(),
      claimableAt: new Date(Number(a.claimableAt) * 1000),
      status: "ACTIVE",
    });
  },
  // 挑戰不再直接扣減 claimable（FIX_PLAN C-1／C-2）：每筆被挑戰的圈存以 ExitChallengeRecorded 記錄上限，
  // 結算或過期後以 ChallengeReleased 釋放。remainingClaimable = amount − 仍有效的挑戰（下限 0），僅供顯示。
  // 同一筆 challenge 交易先發出各筆 ExitChallengeRecorded，最後才是 ExitChallenged。
  async ExitChallenged(c, a) {
    await c.patch("exitRequest", { id: exitId(c, a) }, { claimable: BigInt(a.remainingClaimable) });
  },
  async ExitChallengeRecorded(c, a) {
    const row = await c.tx.exitRequest.findUnique({ where: { id: exitId(c, a) }, select: { outstandingChallenged: true } });
    if (!row) throw new PermanentEventError(`exitRequest not found: ${exitId(c, a)}`);
    await c.patch("exitRequest", { id: exitId(c, a) }, { outstandingChallenged: row.outstandingChallenged + BigInt(a.cap) });
  },
  async ChallengeReleased(c, a) {
    const row = await c.tx.exitRequest.findUnique({ where: { id: exitId(c, a) }, select: { amount: true, outstandingChallenged: true } });
    if (!row) throw new PermanentEventError(`exitRequest not found: ${exitId(c, a)}`);
    const released = BigInt(a.amount);
    if (released > row.outstandingChallenged) {
      // 鏡像漏了某筆 ExitChallengeRecorded：不把差額截成 0 掩蓋，改為停止套用並留下死信
      throw new PermanentEventError(`release ${released} exceeds mirrored outstanding ${row.outstandingChallenged} for ${exitId(c, a)}`);
    }
    const outstanding = row.outstandingChallenged - released;
    await c.patch("exitRequest", { id: exitId(c, a) }, {
      outstandingChallenged: outstanding,
      claimable: outstanding >= row.amount ? 0n : row.amount - outstanding,
    });
  },
  async ExitFinalized(c, a) {
    await c.patch("exitRequest", { id: exitId(c, a) }, { status: "FINALIZED", payout: BigInt(a.payout) });
  },
  async ExitCancelled(c, a) {
    await c.patch("exitRequest", { id: exitId(c, a) }, { status: "CANCELLED" });
  },
  ChallengePeriodUpdated: governance,

  // 委派挑戰被略過（AGENT_MANDATE_PLAN 第 4.6 節）：合約不 revert、不保留，只發這個事件；被略過的憑證確定結算不了。
  // 記進稽核紀錄讓供應商與營運看得到。以 c.create 寫入：重組時一併刪除。
  // why：1 撤銷超出界線、3 額度用完；2（額度上限）已於審計 20261203 後停用，合約不再發出，保留對照以讀舊事件
  async MandateChallengeSkipped(c, a) {
    const why = Number(a.why);
    await c.create("auditLog", {
      action: "MANDATE_CHALLENGE_SKIPPED",
      actorRole: "system",
      targetId: a.macaroonId.toLowerCase(),
      targetType: "MacaroonTicket",
      details: {
        account: ethers.getAddress(a.account),
        exitId: a.exitId,
        mandateHash: a.mandateHash.toLowerCase(),
        why,
        reason: MANDATE_SKIP_REASON[why] || "UNKNOWN",
        txHash: c.ev.txHash,
        logIndex: c.ev.logIndex,
        blockNumber: c.ev.blockNumber,
      },
    });
    c.alert("mandate_challenge_skipped", { account: a.account, exitId: a.exitId, macaroonId: a.macaroonId, mandateHash: a.mandateHash, reason: MANDATE_SKIP_REASON[why] || "UNKNOWN" });
  },
};

// ExitManager.MandateChallengeSkipped.why
const MANDATE_SKIP_REASON = { 1: "REVOKED_BEYOND_BOUND", 2: "QUOTA_EXCEEDED", 3: "EXHAUSTED" };

// ── Solver（鏡像；入帳由 Vault 的 Deposit／TreasuryDeposited 記帳）──

const PG_BIGINT_MAX = 2n ** 63n - 1n;

async function solverEvent(c, kind, data) {
  // 事件中的金額由送出交易的人決定，可能超出 BIGINT。鏡像不是帳本：超出範圍的欄位留空並告警，
  // 不截斷成別的數字，也不讓整個事件變成死信。
  for (const k of ["amount", "userAmount", "platformFee", "solverSpread"]) {
    if (typeof data[k] === "bigint" && data[k] > PG_BIGINT_MAX) {
      c.alert("solver_event_amount_out_of_range", { kind, field: k, value: data[k].toString() });
      data[k] = null;
    }
  }
  await c.create("solverEvent", {
    chainId: c.ev.chainId,
    kind,
    txHash: c.ev.txHash,
    logIndex: c.ev.logIndex,
    blockNumber: BigInt(c.ev.blockNumber),
    blockTimestamp: c.date(),
    ...data,
  });
}

const solver = {
  IntentFulfilled: (c, a) =>
    solverEvent(c, "FULFILLED", {
      intentId: a.intentId.toLowerCase(),
      solver: ethers.getAddress(a.solver),
      beneficiary: ethers.getAddress(a.beneficiary),
      amount: BigInt(a.amount),
      userAmount: BigInt(a.userAmount),
      platformFee: BigInt(a.platformFee),
      solverSpread: BigInt(a.solverSpread),
    }),
  IntentSettled: (c, a) =>
    solverEvent(c, "SETTLED", {
      intentId: a.intentId.toLowerCase(),
      solver: ethers.getAddress(a.solver),
      amount: BigInt(a.reimbursed),
      cctpNonce: a.cctpNonce.toLowerCase(),
    }),
  DirectDeposited: (c, a) =>
    solverEvent(c, "DIRECT", {
      intentId: a.intentId.toLowerCase(),
      beneficiary: ethers.getAddress(a.beneficiary),
      amount: BigInt(a.received),
      userAmount: BigInt(a.userAmount),
      platformFee: BigInt(a.platformFee),
      cctpNonce: a.cctpNonce.toLowerCase(),
    }),
  LiquidityDeposited: (c, a) => solverEvent(c, "LIQUIDITY_IN", { solver: ethers.getAddress(a.solver), amount: BigInt(a.amount) }),
  LiquidityWithdrawn: (c, a) => solverEvent(c, "LIQUIDITY_OUT", { solver: ethers.getAddress(a.solver), amount: BigInt(a.amount) }),
  // 白名單、來源 domain、費率與帳外餘額的取回都是 owner 的特權操作
  SolverAdded: governance,
  SolverRemoved: governance,
  SourceDomainUpdated: governance,
  FeesUpdated: governance,
  UnaccountedSwept: governance,
};

const HANDLERS = { vault, registry, dispute, exitManager, solver };
// OpenZeppelin 基底事件：各合約都可能發出
const COMMON = { Paused: governance, Unpaused: governance, Upgraded: governance, OwnershipTransferred: governance };
// 已知且不需處理的事件
const IGNORED = new Set(["Initialized", "OwnershipTransferStarted", "EIP712DomainChanged"]);

/**
 * 套用一個已解碼的事件（必須在呼叫端的 PG 交易內）
 * @returns {Promise<{opKeys:string[], undo:object[]}>}
 */
async function apply(tx, ev) {
  const handler = HANDLERS[ev.contract]?.[ev.name] || COMMON[ev.name];
  if (!handler) {
    if (IGNORED.has(ev.name)) return { opKeys: [], undo: [] };
    throw new PermanentEventError(`no handler for ${ev.contract}.${ev.name}`);
  }
  const c = new Ctx(tx, ev);
  await handler(c, ev.args);
  return { opKeys: c.opKeys, undo: c.undo };
}

/**
 * 撤銷一個已套用的事件（重組）：帳本以反向分錄撤銷，業務狀態依 undo 紀錄逆序還原
 * @param tx
 * @param {{opKeys:string[], undo:object[]}} record
 */
async function revert(tx, record) {
  for (const opKey of [...(record.opKeys || [])].reverse()) {
    await ledger.revertOp(tx, opKey);
  }
  for (const u of [...(record.undo || [])].reverse()) {
    if (u.t === "patch") {
      await tx[u.model].update({ where: u.where, data: decObj(u.data) });
    } else if (u.t === "delete") {
      await tx[u.model].deleteMany({ where: decObj(u.where) });
    } else if (u.t === "reserved") {
      await ledger.setDisputeReserved(tx, u.address, BigInt(u.value));
    }
  }
}

// 測試用：確認每個合約事件都有處理方式（沒有的事件會被當成死信，並以 '*' 暫停全部帳戶）
const _handlerTable = { HANDLERS, COMMON, IGNORED };

module.exports = { PermanentEventError, decode, apply, revert, watchedAddresses, contractNameOf, _handlerTable };
