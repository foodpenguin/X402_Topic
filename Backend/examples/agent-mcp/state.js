// examples/agent-mcp/state.js
// 狀態目錄：花費紀錄（spend.jsonl）、各會話的票根（receipts/<macaroonId>.json）、會話摘要（sessions.json）。
// 當日額度一律由 spend.jsonl 重新計算，重啟後不歸零。不存任何金鑰（keystore 檔不在這裡）。
//
// spend.jsonl 只追加。每筆花費先寫一行 state: "pending"（以預留的金額計入），完成後再追加同一個 id 的 state: "done"（實際金額）；
// 同一個 id 以最後一行為準。行程在呼叫途中被強制結束時，pending 的那一行仍計入額度（寧可多算）。

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const SESSIONS_KEEP = 500;

function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 預設的狀態目錄：~/.settle402-agent/<chainId>-<vault 前 10 碼>-<地址前 10 碼>/ */
function defaultStateDir({ chainId, vault, address, home = os.homedir() }) {
  return path.join(home, ".settle402-agent", `${chainId}-${vault.slice(0, 10).toLowerCase()}-${address.slice(0, 10).toLowerCase()}`);
}

/** 路徑只保留查詢字串的欄位名稱，不保留值（值可能含提示詞或識別資料） */
function redactPath(p) {
  const q = p.indexOf("?");
  if (q < 0) return p;
  const keys = p
    .slice(q + 1)
    .split("&")
    .filter(Boolean)
    .map((kv) => `${kv.split("=")[0]}=`);
  return keys.length ? `${p.slice(0, q)}?${keys.join("&")}` : p.slice(0, q);
}

class StateDir {
  /**
   * @param {string} dir
   * @param {object} [o]
   * @param {()=>number} [o.now]  毫秒時間戳（測試用）
   * @param {(level:string,msg:string,extra?:object)=>void} [o.log]
   */
  constructor(dir, o = {}) {
    this.dir = dir;
    this.now = o.now || (() => Date.now());
    this.log = o.log || (() => {});
    this.spendFile = path.join(dir, "spend.jsonl");
    this.sessionsFile = path.join(dir, "sessions.json");
    this.receiptsDir = path.join(dir, "receipts");
    this.lockFile = path.join(dir, "server.lock");
    this._lockHeld = false;
  }

  /** 建立目錄（只有擁有者可讀寫；在不支援的平台上為盡力而為） */
  init() {
    fs.mkdirSync(this.receiptsDir, { recursive: true, mode: 0o700 });
    for (const d of [this.dir, this.receiptsDir]) {
      try {
        fs.chmodSync(d, 0o700);
      } catch {
        /* Windows 等平台不支援 */
      }
    }
    return this;
  }

  /** 同一個狀態目錄同時只有一個 server：額度檢查與序號的序列化只在單一行程內成立 */
  acquireLock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(this.lockFile, String(process.pid), { flag: "wx", mode: 0o600 });
        this._lockHeld = true;
        return;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        const pid = Number(fs.readFileSync(this.lockFile, "utf8").trim());
        let alive = false;
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          try {
            process.kill(pid, 0);
            alive = true;
          } catch (err) {
            alive = err.code === "EPERM";
          }
        }
        if (alive) throw new Error(`the state directory is in use by another server (pid ${pid})`);
        fs.rmSync(this.lockFile, { force: true }); // 前一個行程沒有正常結束留下的鎖
      }
    }
    throw new Error("cannot take the state directory lock");
  }

  releaseLock() {
    if (!this._lockHeld) return;
    this._lockHeld = false;
    try {
      if (Number(fs.readFileSync(this.lockFile, "utf8").trim()) === process.pid) fs.rmSync(this.lockFile, { force: true });
    } catch {
      /* ignore */
    }
  }

  _atomicWrite(file, text) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  // ── 花費紀錄 ──────────────────────────────

  _append(line) {
    fs.appendFileSync(this.spendFile, JSON.stringify(line) + "\n", { mode: 0o600 });
  }

  /**
   * 先預留：寫入 pending 的一行並回傳 id。amount 是預留的金額（字串）。
   * @param {{kind: "paid_call"|"top_up", provider?: string, path?: string, amount: string, method?: string}} e
   */
  begin(e) {
    const id = crypto.randomUUID();
    this._append({ v: 1, id, state: "pending", ts: new Date(this.now()).toISOString(), ok: null, macaroonId: null, seq: null, ...e, ...(e.path ? { path: redactPath(e.path) } : {}) });
    return id;
  }

  /** 完成：追加同一個 id 的 done 行，帶入實際金額與結果（patch 覆蓋預留時的欄位） */
  finish(id, patch) {
    const base = this.entries().find((x) => x.id === id);
    if (!base) throw new Error(`unknown spend entry ${id}`);
    const { ts, ...rest } = base;
    this._append({ ...rest, ts, ...patch, id, state: "done", doneAt: new Date(this.now()).toISOString() });
  }

  /** 讀出全部花費（同一個 id 以最後一行為準；壞掉的行略過並記一筆警告） */
  entries() {
    let text;
    try {
      text = fs.readFileSync(this.spendFile, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
    const byId = new Map();
    let corrupt = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const x = JSON.parse(line);
        if (x && typeof x.id === "string" && typeof x.ts === "string" && /^\d+$/.test(String(x.amount))) byId.set(x.id, x);
        else corrupt++;
      } catch {
        corrupt++;
      }
    }
    if (corrupt) this.log("warn", "spend.jsonl: lines skipped", { corrupt });
    return [...byId.values()];
  }

  /**
   * 當日（UTC）與最近一分鐘的合計。
   *   locked  今天開出的所有憑證的圈存額度總和（kind: "lock"）：daily.maxSpend 限制的是這個
   *   spent   今天實際付出的金額（kind: "paid_call"）：只記錄與顯示，不用來檢查 daily.maxSpend
   */
  totals(nowMs = this.now()) {
    const day = utcDay(nowMs);
    const out = { day, spent: 0n, locked: 0n, topUp: 0n, paidCalls: 0, lastMinuteCalls: 0 };
    for (const x of this.entries()) {
      const started = Date.parse(x.ts);
      if (x.kind === "paid_call") {
        if (utcDay(started) === day) {
          out.spent += BigInt(x.amount);
          out.paidCalls++;
        }
        if (started > nowMs - 60_000 && started <= nowMs) out.lastMinuteCalls++;
      } else if (x.kind === "lock" && utcDay(started) === day) out.locked += BigInt(x.amount);
      else if (x.kind === "top_up" && utcDay(started) === day) out.topUp += BigInt(x.amount);
    }
    return out;
  }

  /** 最新的在前 */
  history({ since, limit = 50 } = {}) {
    // 同一毫秒的紀錄以寫入順序為準（後寫的在前）
    return this.entries()
      .map((x, i) => ({ x, i }))
      .filter(({ x }) => since === undefined || Date.parse(x.ts) >= since)
      .sort((a, b) => Date.parse(b.x.ts) - Date.parse(a.x.ts) || b.i - a.i)
      .slice(0, limit)
      .map(({ x }) => x);
  }

  // ── 票根與會話 ────────────────────────────

  _receiptFile(hash) {
    if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new Error("invalid macaroon hash");
    return path.join(this.receiptsDir, `${hash}.json`);
  }

  saveReceipts(hash, data) {
    this._atomicWrite(this._receiptFile(hash), JSON.stringify(data, null, 2));
  }

  loadReceipts(hash) {
    try {
      return JSON.parse(fs.readFileSync(this._receiptFile(hash), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }

  loadSessions() {
    try {
      const v = JSON.parse(fs.readFileSync(this.sessionsFile, "utf8"));
      return Array.isArray(v) ? v : [];
    } catch (e) {
      if (e.code === "ENOENT") return [];
      this.log("warn", "sessions.json unreadable; starting from an empty list");
      return [];
    }
  }

  /** 把這次看到的會話併入歷史（以雜湊為鍵，新的覆蓋舊的）；只保留最近的 500 筆 */
  mergeSessions(list) {
    const byHash = new Map(this.loadSessions().map((s) => [s.macaroonIdHash, s]));
    for (const s of list) byHash.set(s.macaroonIdHash, s);
    const all = [...byHash.values()].sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0)).slice(0, SESSIONS_KEEP);
    this._atomicWrite(this.sessionsFile, JSON.stringify(all, null, 2));
    return all;
  }
}

module.exports = { StateDir, defaultStateDir, redactPath, utcDay };
