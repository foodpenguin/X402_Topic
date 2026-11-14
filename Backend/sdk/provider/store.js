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

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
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

/**
 * 一個會話一個 JSON 檔；先寫暫存檔再改名，行程中途結束不會留下寫到一半的檔案。
 *
 * 跨行程的鎖（FIX_PLAN B-6、N-5）：
 *   - 鎖檔以獨占建立，內容是擁有者識別（主機、pid、隨機值）；釋放時只刪除內容仍是自己的鎖（同樣以改名並核對內容刪除，
 *     並刪掉自己被別人搬走核對、還沒放回的那一份，見 _unlinkIfMine）。
 *   - 持有期間每 staleLockMs／3 更新鎖檔的 mtime（鎖與破鎖鎖都是；間隔不設 1 秒的下限，第五輪 V-0）：
 *     活著的持有者不會被判為過期，只有崩潰（或停住超過 staleLockMs）的持有者的鎖會過期。
 *   - 清除過期的鎖要先取得「破鎖」鎖（同一時間只有一個行程在清除），再以 rename 把鎖檔搬走並核對擁有者，
 *     確認搬走的就是判定過期的那一把才刪除；否則原樣放回。兩個等待者不會各自刪除、把對方剛取得的鎖刪掉。
 *   - 等待上限 lockTimeoutMs 大於 staleLockMs：持有者崩潰時，等待者能等到鎖過期後取得，而不是先逾時。
 *   - 寫入前再確認鎖仍是自己的（第五輪 V-0）：停住超過 staleLockMs 的持有者，鎖可能已被清除並由別人取得；
 *     這時 put 以 StoreConflict 失敗、不寫入，而不是覆蓋別人剛寫入的版本。
 *     殘餘的時間假設：持有者在「確認」與「改名」這兩個連續的檔案操作之間停住超過 staleLockMs 時，仍可能兩邊都寫入；
 *     staleLockMs 要遠大於行程可能停住的時間（預設 30 秒）。
 */
class FileStore {
  constructor(dir, { lockTimeoutMs = 45000, staleLockMs = 30000, logger } = {}) {
    if (lockTimeoutMs <= staleLockMs) throw new Error("lockTimeoutMs must be longer than staleLockMs");
    this.dir = path.resolve(dir);
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
    this.log = logger || ((level, msg, extra) => console.warn(`[FileStore] ${level}: ${msg}`, extra || ""));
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
  /** beforeCommit：資料落到磁碟後、取代目標檔之前呼叫；拋錯時不取代、刪除暫存檔並拋出同一個錯誤 */
  async _writeAtomic(file, record, flag = "w", beforeCommit = null) {
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    const fh = await fs.promises.open(tmp, "w");
    try {
      await fh.writeFile(JSON.stringify(record, null, 2));
      await fh.sync(); // 回應送出前，資料已落到磁碟
    } finally {
      await fh.close();
    }
    if (beforeCommit) {
      try {
        await beforeCommit();
      } catch (e) {
        await fs.promises.unlink(tmp).catch(() => {});
        throw e;
      }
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
  /** 獨占建立並寫入擁有者識別；已被別人持有時回傳 null */
  async _tryCreate(file, token) {
    let fh;
    try {
      fh = await fs.promises.open(file, "wx");
    } catch (e) {
      // Windows：持有者正在刪除鎖檔的瞬間，獨占建立得到的是 EPERM／EBUSY（檔案處於待刪除狀態）而不是 EEXIST。
      // 同樣代表鎖還在別人手上：等待後重試。真正的權限問題會在逾時後連同錯誤碼一起回報
      if (e.code === "EEXIST" || (process.platform === "win32" && (e.code === "EPERM" || e.code === "EBUSY"))) return e.code;
      throw e;
    }
    try {
      await fh.writeFile(token);
    } finally {
      await fh.close();
    }
    return null;
  }
  /** 持有期間每 staleLockMs／3 更新 file 的 mtime，讓其他行程知道持有者還活著；回傳停止函式 */
  _heartbeat(file) {
    const beat = setInterval(() => {
      const t = new Date();
      fs.promises.utimes(file, t, t).catch(() => {});
    }, Math.max(5, Math.floor(this.staleLockMs / 3)));
    beat.unref?.();
    return () => clearInterval(beat);
  }
  /**
   * 讀鎖檔的內容；不存在時為 null。Windows 上檔案正被刪除或改名的瞬間會得到 EPERM／EBUSY：稍等重試，
   * 不立刻當成「沒有鎖」（否則「寫入前確認仍持有鎖」會誤判為不是自己的，產生假的 StoreConflict）。
   * 重試後仍是 EPERM／EBUSY 才回傳 null（與不存在相同的保守結論：不是自己的鎖）。
   */
  async _readText(file) {
    for (let i = 0; ; i++) {
      try {
        return await fs.promises.readFile(file, "utf8");
      } catch (e) {
        if (e.code === "ENOENT") return null;
        if (e.code === "EPERM" || e.code === "EBUSY") {
          if (i >= 5) return null;
          await new Promise((r) => setTimeout(r, 10 * (i + 1)));
          continue;
        }
        throw e;
      }
    }
  }
  /**
   * 移除檔案：先改名，再核對搬走的內容是不是 observed（判定過期的那一份，或釋放時自己的擁有者識別）。
   * 不是（在判定與改名之間被換成別人新建立的）時原樣放回，不刪除別人的檔案。
   * 不能假設只有一個改名成功：Windows 上同時對同一個檔案改名，常常每一個都成功（同一個檔案被依序改名，
   * 最後只剩一個名字；本機 4 個同時改名，2000 次中 1926 次 4 個都成功）。所以結論一律取決於改名之後讀到的內容：
   * 讀不到（已被下一個改名搬走）就不刪除也放不回；多個都讀到 observed 時都回報已移除，只有一個刪得到。
   * @returns {Promise<"removed"|"absent"|"busy"|"restored">} removed：已刪除；absent：原處沒有；
   *   busy：Windows 上檔案正被刪除或處理（EPERM／EBUSY）；restored：不是 observed（或讀不到），已嘗試放回
   */
  async _moveAndCheck(file, observed) {
    const moved = `${file}.stale-${crypto.randomBytes(6).toString("hex")}`;
    try {
      await fs.promises.rename(file, moved);
    } catch (e) {
      if (e.code === "ENOENT") return "absent";
      if (e.code === "EPERM" || e.code === "EBUSY") return "busy";
      throw e;
    }
    const movedText = await this._readText(moved);
    if (movedText === observed) {
      for (let i = 0; ; i++) {
        try {
          await fs.promises.unlink(moved);
        } catch (e) {
          if ((e.code === "EBUSY" || e.code === "EPERM") && i < 5) {
            await new Promise((r) => setTimeout(r, 20 * (i + 1)));
            continue;
          }
          // ENOENT：已被下一個改名搬走（Windows），由那一個處理
        }
        return "removed";
      }
    }
    // 讀不到（null：已被下一個改名搬走，或一直 EPERM）時也嘗試放回；已不在時 link 失敗，什麼都不做。
    // 搬走的是別人活著的檔案。持有者若在放回之前就釋放了，它在原處看不到自己的檔案（不存在或已是別人的），會刪掉這裡搬走的那一份
    // （_unlinkIfMine → _dropMovedCopies），下面的 link 因而失敗，不會放回一個沒有人持有的檔案；
    // 放回在它找之前就完成時，它再讀一次原處就看得到並刪除。
    // 殘餘的競態（都需要兩個以上的等待者各自持有過時的觀察，並在連續的檔案操作之間交錯）：
    //   1. 放回之前若又有人建立了 file，link 失敗（EEXIST），搬走的那一份的持有者與新的持有者會同時以為自己持有。
    //      主鎖的清除另有「內容必須是判定過期的那一份」的核對。
    //   2. 持有者釋放時讀原處讀不到（被第一個等待者搬走），去找搬走的檔案時第一個等待者已經放回、也刪掉了搬走的那一份，
    //      所以一份都沒找到；持有者再讀原處之前，第二個等待者又把放回的檔案搬走，
    //      持有者讀不到而返回之後才放回：放回的檔案沒有人釋放，留到過期（staleLockMs）後由下一個需要它的等待者清除。
    //      不影響互斥，只延後一次 staleLockMs。
    await fs.promises.link(moved, file).catch(() => {});
    await fs.promises.unlink(moved).catch(() => {});
    return "restored";
  }
  /** 移除判定過期的檔案（見 _moveAndCheck）；@returns {Promise<boolean>} 有沒有移除 */
  async _removeIfUnchanged(file, observed) {
    return (await this._moveAndCheck(file, observed)) === "removed";
  }
  /**
   * 判定為過期時清除：先取得破鎖鎖，在鎖內重新確認同一把鎖仍然過期，再搬走並核對內容。
   * @returns {Promise<boolean>} 有沒有清除（呼叫端都會立刻重試取得）
   */
  async _breakStale(lock, observed) {
    const breaker = `${lock}.break`;
    const me = `${os.hostname()}:${process.pid}:${crypto.randomBytes(8).toString("hex")}`;
    if ((await this._tryCreate(breaker, me)) !== null) {
      // 別人正在清除；破鎖鎖本身過期（清除者崩潰）時移除它，下一輪重試。
      // 以改名並核對內容移除，不直接刪除：兩個等待者同時判定過期時，直接刪除會讓後一個刪掉前一個剛重新建立的破鎖鎖，
      // 變成兩個清除者並行（審查第五輪後的第 8 項）
      const text = await this._readText(breaker);
      const st = await fs.promises.stat(breaker).catch(() => null);
      if (text !== null && st && Date.now() - st.mtimeMs > this.staleLockMs) await this._removeIfUnchanged(breaker, text);
      return false;
    }
    const stopBeat = this._heartbeat(breaker);
    try {
      const st = await fs.promises.stat(lock).catch(() => null);
      const text = await this._readText(lock);
      if (!st || text !== observed || Date.now() - st.mtimeMs <= this.staleLockMs) return false; // 已被釋放、換人或又在更新
      // 搬走的不是判定過期的那一把（在確認與搬走之間被換掉了）時原樣放回
      if (!(await this._removeIfUnchanged(lock, observed))) return false;
      this.log("warn", "removed a stale session lock (its holder stopped without releasing it)", { lock: path.basename(lock) });
      return true;
    } finally {
      stopBeat();
      await this._unlinkIfMine(breaker, me);
    }
  }
  /**
   * 刪除被 _moveAndCheck 搬走、還沒放回的自己的檔案（內容仍是 token 的 `<file>.stale-*`），讓放回失敗。
   * @returns {Promise<boolean>} 有沒有找到任何一份（刪不掉的也算：它剛被放回或又被搬走，呼叫端要再檢查一次）
   */
  async _dropMovedCopies(file, token) {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.stale-`;
    let found = false;
    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      if (!name.startsWith(prefix)) continue;
      const moved = path.join(dir, name);
      if ((await this._readText(moved)) !== token) continue;
      found = true;
      await fs.promises.unlink(moved).catch(() => {});
    }
    return found;
  }
  /**
   * 只刪除內容仍是自己的鎖。
   *   - 以改名並核對內容刪除（_moveAndCheck），不是讀到自己的就直接刪除：讀與刪之間，自己的鎖可能被以過期的判定搬走、
   *     原處換成別人新建立的鎖，直接刪除會刪掉別人的。
   *   - 原處不是自己的鎖（不存在，或已是別人的）時，自己的鎖可能正被別的等待者以過期的判定搬走核對，核對後會放回
   *     （原處的別人的鎖在放回之前釋放時，放回也會成功）；若就此返回，放回的鎖沒有人釋放，留到過期才被清除。
   *     所以先刪掉搬走的那一份（放回因而失敗），再讀一次原處（搬走、核對、放回都在刪除之前完成時，會在原處看到放回的鎖）。
   *   - Windows 上刪除中的檔案會暫時 EBUSY／EPERM：重試幾次，仍失敗就記錄。
   *   - 最多 20 輪（每一輪都代表又有人搬動了自己的鎖）；超過就記錄，鎖留到過期後被清除。
   */
  async _unlinkIfMine(file, token) {
    let movedChecked = false;
    let result = null;
    for (let round = 0, busy = 0; round < 20; round++) {
      const text = await this._readText(file);
      if (text !== token) {
        // 已不是自己的（被判定過期並清除後，別人取得了）：不動它；只處理自己被搬走的那一份
        if (movedChecked) return;
        movedChecked = !(await this._dropMovedCopies(file, token));
        continue;
      }
      result = await this._moveAndCheck(file, token);
      if (result === "removed") return;
      if (result === "busy") {
        if (++busy > 5) break;
        await new Promise((r) => setTimeout(r, 20 * busy));
      }
      movedChecked = false; // 讀到之後、改名之前被搬走或換掉：重新檢查
    }
    this.log("error", "could not release a session lock; it will be removed after it becomes stale", { lock: path.basename(file), result });
  }
  /** 跨行程的互斥：以獨占建立的鎖檔保護「讀版本 → 寫入」。fn(owns)：owns() 確認鎖仍是自己的 */
  async _withLock(id, fn) {
    const lock = this._file(id, ".lock");
    const token = `${os.hostname()}:${process.pid}:${crypto.randomBytes(8).toString("hex")}`;
    const end = Date.now() + this.lockTimeoutMs;
    for (;;) {
      const busy = await this._tryCreate(lock, token);
      if (busy === null) break;
      const st = await fs.promises.stat(lock).catch(() => null);
      if (st && Date.now() - st.mtimeMs > this.staleLockMs) {
        const observed = await this._readText(lock);
        if (observed !== null && (await this._breakStale(lock, observed))) continue; // 持有者已不在
      }
      if (Date.now() > end) throw new Error(`timed out waiting for the session lock of ${id} (${busy})`);
      await new Promise((r) => setTimeout(r, 15));
    }
    const stopBeat = this._heartbeat(lock);
    try {
      return await fn(async () => (await this._readText(lock)) === token);
    } finally {
      stopBeat();
      await this._unlinkIfMine(lock, token);
    }
  }
  async get(id) {
    return this._read(this._file(id));
  }
  async put(id, record) {
    return this._withLock(id, async (owns) => {
      const cur = await this._read(this._file(id));
      const curV = cur ? cur._v || 0 : 0;
      if ((record._v || 0) !== curV) throw new StoreConflict(id);
      await this._writeAtomic(this._file(id), { ...record, _v: curV + 1 }, "w", async () => {
        if (await owns()) return;
        // 停住超過 staleLockMs，鎖已被清除（可能已由別人取得並寫入）：不覆蓋
        this.log("warn", "lost the session lock before writing (held longer than staleLockMs); the write is discarded", { id });
        throw new StoreConflict(id);
      });
      record._v = curV + 1;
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
