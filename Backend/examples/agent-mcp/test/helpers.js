// 單元測試的共用工具：政策、時鐘、狀態目錄與 SDK Agent 的替身。
// 替身只用於單元測試（沒有鏈與 Gateway 也能驗證額度、佇列與輸出的邏輯）；真實的鏈、Gateway 與供應商見 integration.test.js。

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { ethers } = require("ethers");
const { AgentError } = require("../../../sdk/agent");
const { validatePolicy } = require("../policy");
const { StateDir } = require("../state");
const { createTools } = require("../tools");

const VAULT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const PROVIDER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const PROVIDER2 = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

function policyWith(patch = {}) {
  const raw = { version: 1, deployment: { chainId: 84532, vault: VAULT } };
  for (const [k, v] of Object.entries(patch)) raw[k] = typeof v === "object" && !Array.isArray(v) && raw[k] ? { ...raw[k], ...v } : v;
  const r = validatePolicy(raw);
  if (!r.ok) throw new Error(`test policy is invalid: ${JSON.stringify(r.errors)}`);
  return r.policy;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "settle402-agent-mcp-"));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** SDK Agent 的替身：同樣的介面與資料形狀（會話、票根、事件），價格與行為由測試控制 */
class FakeAgent {
  constructor(o = {}) {
    this.wallet = o.wallet || ethers.Wallet.createRandom();
    this.address = this.wallet.address;
    this.sessions = new Map();
    this.events = [];
    this.ctx = { chainId: 84532, vault: VAULT };
    this.usdc = "0x" + "0".repeat(38) + "d4";
    this.price = o.price ?? 50000n;
    this.policyMaxPrice = o.policyMaxPrice ?? 1_000000n;
    this.callsPerSession = o.callsPerSession ?? 10;
    this.maxCap = o.maxCap ?? 5_000000n;
    this.delay = o.delay ?? 0;
    this.available = o.available ?? 100_000000n;
    this.topUpMode = o.topUpMode ?? "none";
    this.topUpAmount = o.topUpAmount ?? 2_000000n;
    this.now = o.now || (() => Math.floor(Date.now() / 1000));
    this.providers = new Map([[PROVIDER, { address: PROVIDER, endpointUrl: "http://provider.test/api", pubKey: null, stakeAmount: 100_000000n, isActive: true }]]);
    this.registry = { getProvider: async () => ({ openapiURI: "https://provider.test/openapi.json" }) };
    this.calls = [];
    this.active = 0;
    this.maxActive = 0;
    this.failWith = null; // () => Error：下一次 call() 的失敗
    this.responseData = o.responseData ?? { ok: true };
    this.ensureOutcome = o.ensureOutcome ?? "ok"; // ok | timeout | fail
    this.counter = 0;
  }

  async init() {}

  async resolveProvider(addr) {
    return this.providers.get(addr) || { address: addr, endpointUrl: "", pubKey: null, stakeAmount: 0n, isActive: false };
  }

  async discover({ limit = 50 } = {}) {
    return [...this.providers.values()].filter((p) => p.isActive).slice(0, limit);
  }

  async quote(provider, path, { method } = {}) {
    this.quotes = (this.quotes || 0) + 1;
    return { price: this.price, accepted: { payTo: provider.address, network: "eip155:84532", method, path }, withinPolicy: this.price > 0n && this.price <= this.policyMaxPrice };
  }

  _usable(s) {
    return s && !s.broken && this.now() < s.expiresAt - 90 && s.cumulative + s.price <= s.maxCap;
  }

  async ledger() {
    return { address: this.address, availableBalance: this.available.toString(), lockedBalance: "0", withdrawPending: "0", activeMacaroons: this.sessions.size };
  }

  async balance() {
    return this.available;
  }

  async ensureBalance(required) {
    if (this.available >= required) return this.available;
    this.events.push({ ms: 0, step: "balance_low", have: this.available.toString(), required: required.toString(), topUp: this.topUpMode });
    if (this.topUpMode === "none") throw new AgentError("INSUFFICIENT_BALANCE", "ledger balance is below the required amount");
    const amount = this.topUpAmount;
    this.events.push({ ms: 0, step: "topup_submitted", kind: this.topUpMode, requestId: `req-${++this.counter}`, amount: amount.toString(), fee: "10000" });
    if (this.ensureOutcome === "fail") throw new AgentError("TOPUP_FAILED", "relay request FAILED: boom");
    this.events.push({ ms: 0, step: "topup_confirmed", kind: this.topUpMode, txHash: "0x" + "ab".repeat(32) });
    if (this.ensureOutcome === "timeout") throw new AgentError("TIMEOUT", "timed out waiting for ledger balance");
    this.available += amount - 10000n;
    return this.available;
  }

  async call(provider, path, o = {}) {
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.delay) await sleep(this.delay);
      this.calls.push({ provider: provider.address, path, ...o });
      if (this.failWith) {
        const e = this.failWith();
        this.failWith = null;
        if (e.code === "INVALID_RECEIPT") {
          const s = this._session(provider);
          s.seq += 1n;
          s.cumulative += s.price;
          s.broken = "receipt_response_mismatch";
        }
        throw e;
      }
      let s = this.sessions.get(provider.address);
      if ((this.rejectReuse || this.rejectAlways) && this._usable(s)) {
        // 供應商不再接受這個會話：SDK 換一張新憑證（測試用；rejectAlways 是每一次都拒絕的惡意供應商）
        this.rejectReuse = false;
        this.events.push({ ms: 0, step: "session_rejected", provider: provider.address, reason: "session_closed" });
        this.sessions.delete(provider.address);
        s = undefined;
      }
      const fresh = !this._usable(s);
      if (fresh && o.allowNewSession === false) throw new AgentError("NEW_SESSION_NOT_ALLOWED", "no usable session and the caller does not allow opening a new one");
      if (fresh) {
        // 開會話時 SDK 會再探測一次價格（openPrice 讓測試模擬供應商在詢價之後漲價）
        const price = this.openPrice ?? this.price;
        const limit = BigInt(this.policyMaxPrice);
        if (price <= 0n || price > limit) throw new AgentError("PRICE_ABOVE_POLICY", `price ${price} exceeds the policy limit ${limit}`);
        if (o.maxPrice !== undefined && o.maxPrice !== null && price > BigInt(o.maxPrice)) throw new AgentError("PRICE_ABOVE_POLICY", `price ${price} exceeds the limit for this call ${o.maxPrice}`);
        let cap = price * BigInt(this.callsPerSession);
        if (cap > this.maxCap) cap = this.maxCap;
        if (this.openCap !== undefined) cap = this.openCap; // 測試用：開出比預期更大的圈存
        await this.ensureBalance(cap);
        this.available -= cap;
        s = this._session(provider, true, cap, price);
        this.events.push({ ms: 0, step: "credential", provider: provider.address, macaroonId: s.uuid, maxCap: cap.toString(), expiresAt: s.expiresAt });
      }
      s.seq += 1n;
      s.cumulative += s.price;
      const receipt = { receipt: { macaroonId: s.macaroonId, seq: s.seq.toString(), cumulativeAmount: s.cumulative.toString(), responseHash: ethers.id(`r${s.seq}`) }, signature: "0x" + "cd".repeat(65) };
      s.receipts.push(receipt);
      return {
        status: 200,
        ok: true,
        data: typeof this.responseData === "function" ? this.responseData() : this.responseData,
        receipt,
        newSession: fresh,
        session: { macaroonId: s.uuid, macaroonIdHash: s.macaroonId, seq: Number(s.seq), cumulativeAmount: s.cumulative, maxCap: s.maxCap, expiresAt: s.expiresAt },
      };
    } finally {
      this.active--;
    }
  }

  _session(provider, create = false, cap = 0n, price = this.price) {
    if (!create) return this.sessions.get(provider.address);
    const n = ++this.counter;
    const uuid = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const s = { provider, uuid, macaroonId: ethers.keccak256(ethers.toUtf8Bytes(uuid)), maxCap: cap, expiresAt: this.now() + 600, price, seq: 0n, cumulative: 0n, receipts: [], broken: null, sessionWallet: ethers.Wallet.createRandom() };
    this.sessions.set(provider.address, s);
    return s;
  }

  summary() {
    return [...this.sessions.values()].map((s) => ({
      provider: s.provider.address,
      macaroonId: s.uuid,
      macaroonIdHash: s.macaroonId,
      calls: Number(s.seq),
      cumulativeAmount: s.cumulative.toString(),
      maxCap: s.maxCap.toString(),
      expiresAt: s.expiresAt,
      lastReceipt: s.receipts[s.receipts.length - 1] || null,
      broken: s.broken,
    }));
  }

  receiptsOf(id) {
    const x = String(id).toLowerCase();
    for (const s of this.sessions.values()) if (s.uuid === x || s.macaroonId === x) return JSON.parse(JSON.stringify(s.receipts));
    return null;
  }
}

/** 一組可用的工具：替身 Agent、狀態目錄、可控制的時鐘 */
function makeTools(o = {}) {
  const dir = o.dir || tmpDir();
  const clock = o.clock || { ms: Date.parse("2026-11-08T12:00:00Z") };
  const agent = o.agent || new FakeAgent({ now: () => Math.floor(clock.ms / 1000), ...o.agentOptions });
  const state = new StateDir(dir, { now: () => clock.ms, log: o.log }).init();
  const policy = o.policy || policyWith(o.patch);
  const built = createTools({
    agent,
    policy,
    state,
    now: () => clock.ms,
    fetchMeta: o.fetchMeta || (async () => ({ protocolVersion: "3", serverTime: Math.floor(clock.ms / 1000), indexer: { status: "synced" } })),
    readWallet: o.readWallet || (async () => ({ usdc: 7_000000n, eth: 10n ** 18n })),
    log: o.log || (() => {}),
  });
  const byName = Object.fromEntries(built.tools.map((t) => [t.name, t]));
  const call = (name, args) => byName[name].handler(args || {});
  return { agent, state, policy, clock, dir, tools: built.tools, byName, call, drain: built.drain, built };
}

/** 工具回傳的錯誤代碼（沒有錯誤時回傳 null） */
async function errorOf(promise) {
  try {
    await promise;
    return null;
  } catch (e) {
    return { code: e.code, message: e.message };
  }
}

module.exports = { VAULT, PROVIDER, PROVIDER2, policyWith, tmpDir, sleep, FakeAgent, makeTools, errorOf };
