// sdk/provider/store.js
// 會話與結算證據的保存。供應商的收款依據全部在這裡：收到的憑證、最後一張 Voucher、已簽的用量回報與結算證據包。
// Gateway 停機時，供應商靠這些資料自行送鏈結算，所以正式使用必須是持久的 store；記憶體版本只適合測試。
//
// store 同時負責兩個與資金安全有關的保證（多個行程共用同一個 store 時也成立）：
//   1. put 是「比較後寫入」：紀錄帶有版本號，寫入時版本必須與讀到的相同。行程 A 讀到舊的紀錄、行程 B 已關閉會話後，
//      A 的寫入會失敗，不會把已關閉的會話改回開啟。
//   2. signOnce：同一張憑證的用量回報只會被保存一份。兩個行程同時簽名時，只有先寫入的那份會被採用，另一份直接丟棄。
//      對同一張憑證簽出兩個不同金額是可被罰沒的雙簽（D14）。
//
// 這些保證只在「所有處理同一個供應商地址的行程共用同一個 store」時成立。store 遺失（例如磁碟損毀）或各行程
// 各用各的 store 時，同一張憑證可能被當成新的會話，供應商必須自行避免（見 Provider_Guide）。

"use strict";

const fs = require("fs");
const path = require("path");

class StoreConflict extends Error {
  constructor(id) {
    super(`session ${id} was modified by another writer`);
    this.code = "STORE_CONFLICT";
  }
}

const clone = (v) => JSON.parse(JSON.stringify(v));

class MemoryStore {
  constructor() {
    this._m = new Map();
    this._reports = new Map();
  }
  async get(id) {
    const v = this._m.get(id);
    return v ? JSON.parse(v) : null;
  }
  async put(id, record) {
    const cur = this._m.get(id);
    const curV = cur ? JSON.parse(cur)._v || 0 : 0;
    if ((record._v || 0) !== curV) throw new StoreConflict(id);
    record._v = curV + 1;
    this._m.set(id, JSON.stringify(record));
  }
  async list() {
    return [...this._m.values()].map((v) => JSON.parse(v));
  }
  async signOnce(id, make) {
    if (this._reports.has(id)) return clone(this._reports.get(id));
    const made = await make();
    if (!this._reports.has(id)) this._reports.set(id, clone(made));
    return clone(this._reports.get(id));
  }
}

/** 一個會話一個 JSON 檔；先寫暫存檔再改名，行程中途結束不會留下寫到一半的檔案 */
class FileStore {
  constructor(dir, { lockTimeoutMs = 5000, staleLockMs = 30000 } = {}) {
    this.dir = path.resolve(dir);
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
    fs.mkdirSync(this.dir, { recursive: true });
  }
  _file(id, suffix = ".json") {
    if (!/^0x[0-9a-f]{64}$/.test(id)) throw new Error("invalid session id");
    return path.join(this.dir, `${id}${suffix}`);
  }
  async _read(file) {
    try {
      return JSON.parse(await fs.promises.readFile(file, "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }
  async _writeAtomic(file, record, flag = "w") {
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    const fh = await fs.promises.open(tmp, "w");
    try {
      await fh.writeFile(JSON.stringify(record, null, 2));
      await fh.sync(); // 回應送出前，資料已落到磁碟
    } finally {
      await fh.close();
    }
    if (flag === "wx") {
      // 只在目標不存在時建立（硬連結是原子的；已存在即失敗）
      try {
        await fs.promises.link(tmp, file);
      } finally {
        await fs.promises.unlink(tmp).catch(() => {});
      }
    } else {
      await fs.promises.rename(tmp, file);
    }
  }
  /** 跨行程的互斥：以獨占建立的鎖檔保護「讀版本 → 寫入」 */
  async _withLock(id, fn) {
    const lock = this._file(id, ".lock");
    const end = Date.now() + this.lockTimeoutMs;
    for (;;) {
      try {
        const fh = await fs.promises.open(lock, "wx");
        await fh.close();
        break;
      } catch (e) {
        // Windows：持有者正在刪除鎖檔的瞬間，獨占建立得到的是 EPERM／EBUSY（檔案處於待刪除狀態）而不是 EEXIST。
        // 同樣代表鎖還在別人手上：等待後重試。真正的權限問題會在逾時後連同錯誤碼一起回報
        const held = e.code === "EEXIST" || (process.platform === "win32" && (e.code === "EPERM" || e.code === "EBUSY"));
        if (!held) throw e;
        const st = await fs.promises.stat(lock).catch(() => null);
        if (st && Date.now() - st.mtimeMs > this.staleLockMs) {
          await fs.promises.unlink(lock).catch(() => {}); // 持有者已不在
          continue;
        }
        if (Date.now() > end) throw new Error(`timed out waiting for the session lock of ${id} (${e.code})`);
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    try {
      return await fn();
    } finally {
      await fs.promises.unlink(lock).catch(() => {});
    }
  }
  async get(id) {
    return this._read(this._file(id));
  }
  async put(id, record) {
    return this._withLock(id, async () => {
      const cur = await this._read(this._file(id));
      const curV = cur ? cur._v || 0 : 0;
      if ((record._v || 0) !== curV) throw new StoreConflict(id);
      record._v = curV + 1;
      await this._writeAtomic(this._file(id), record);
    });
  }
  async list() {
    const out = [];
    for (const name of await fs.promises.readdir(this.dir)) {
      if (!/^0x[0-9a-f]{64}\.json$/.test(name)) continue;
      const rec = await this._read(path.join(this.dir, name));
      if (rec) out.push(rec);
    }
    return out;
  }
  /**
   * 取得這張憑證唯一的一份已簽回報；還沒有時以 make() 產生並保存。
   * 兩個行程同時呼叫時，只有先寫入的那份被採用；兩邊拿到的是同一份。
   */
  async signOnce(id, make) {
    const file = this._file(id, ".report.json");
    const existing = await this._read(file);
    if (existing) return existing;
    const made = await make();
    try {
      await this._writeAtomic(file, made, "wx");
      return made;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      return this._read(file); // 別的行程先簽了：採用它的，丟棄自己的
    }
  }
}

module.exports = { MemoryStore, FileStore, StoreConflict };
