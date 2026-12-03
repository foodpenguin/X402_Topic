// src/api/services/mandateChain.js
// 支出委託的鏈上唯讀存取（Vault.getMandate／getMandateRevokedAt／getDelegateMandate）。
//
// 與 src/chain 相同的約定：任何錯誤或逾時都回傳 null（未知），呼叫端依 fail-closed 處理（簽發：mandate_status_unavailable；登記：chain_unavailable）。
//
// D20 的例外：Indexer 以 safe 區塊鏡像帳本，但「撤銷狀態」在簽發前以 **latest** 區塊讀取（AGENT_MANDATE_PLAN 第 5.2 節第 1 點）。
// 這是只會拒絕的讀取，不是帳本來源：讀到已撤銷就拒絕簽發；latest 讀到的撤銷若被重組掉，最壞只是多拒絕一次（可重試），
// 不會多簽發。交易期間撤銷才落地的情況，由合約的 REVOKE_GRACE 涵蓋（鏈上保證的界線不依賴 Gateway 是否即時看到撤銷）。

"use strict";

const { config } = require("../../core/config");
const chain = require("../../chain");
const { shortMessage } = require("../../../sdk/common/redact");

async function _read(fn, call, timeoutMs) {
  const ms = timeoutMs === undefined ? config.chain.readTimeoutMs : timeoutMs;
  let timer = null;
  try {
    if (!(ms > 0)) return await call();
    return await Promise.race([
      call(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`chain read timed out after ${ms}ms`)), ms);
      }),
    ]);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", type: "mandate_chain_read_failed", fn, error: shortMessage(e) }));
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 以 **latest** 區塊讀委託的撤銷時間（Unix 秒，BigInt；0n = 未撤銷）。讀取失敗或逾時為 null。
 * 與是否已登記無關（尚未登記就撤銷的委託也有值）。
 * @param {string} mandateHash
 * @param {{timeoutMs?: number}} [opts] 簽發路徑用 config.chain.statusReadTimeoutMs
 */
function getRevokedAtLatest(mandateHash, opts = {}) {
  const vault = chain.getVault();
  if (!vault) return Promise.resolve(null);
  return _read("getMandateRevokedAt", async () => BigInt(await vault.getMandateRevokedAt(mandateHash, { blockTag: "latest" })), opts.timeoutMs);
}

/** 委託是否已在鏈上登記（latest）：{ registered, owner }；未知為 null */
function getMandateLatest(mandateHash, opts = {}) {
  const vault = chain.getVault();
  if (!vault) return Promise.resolve(null);
  return _read(
    "getMandate",
    async () => {
      const m = await vault.getMandate(mandateHash, { blockTag: "latest" });
      return { registered: m.owner !== "0x0000000000000000000000000000000000000000", owner: m.owner };
    },
    opts.timeoutMs
  );
}

/** 委派金鑰登記的委託編號（latest）：bytes32 字串（全 0 = 未登記）；未知為 null */
function getDelegateMandateLatest(delegate, opts = {}) {
  const vault = chain.getVault();
  if (!vault) return Promise.resolve(null);
  return _read("getDelegateMandate", async () => String(await vault.getDelegateMandate(delegate, { blockTag: "latest" })).toLowerCase(), opts.timeoutMs);
}

module.exports = { getRevokedAtLatest, getMandateLatest, getDelegateMandateLatest };
