// sdk/provider/evidence.js
// 讀取供應商保存的結算證據檔（FIX_PLAN FP-1）。腳本 scripts/provider-settle.js 與自己的程式都用這裡，
// 格式只在一個地方解析：前端整批匯出的檔案、Gateway 回應、單張下載與單一證據包都能直接交給自行結算。
//
// 接受的形狀：
//   - 單一證據包 { version: "x402-evidence-v3", ... }
//   - 證據包陣列，或元素為 { evidence } 的陣列
//   - { data: [{ evidence }] }        GET /provider/{address}/evidence 的回應
//   - { items: [{ evidence }] }       前端整批匯出（format: "settle402-evidence-export-v1"）
//   - { ticket, evidence }            前端單張下載、GET /macaroons/{id}/evidence 的回應
// 認得整批匯出的檔頭時，核對檔頭的 chainId、vault 與每一筆證據一致。

"use strict";

const fs = require("fs");
const { ethers } = require("ethers");
const t = require("../common/types");

const EXPORT_FORMAT = "settle402-evidence-export-v1";

function _invalid(msg) {
  return new Error(`invalid evidence file: ${msg}`);
}

/**
 * @param {unknown} raw  已解析的 JSON
 * @returns {object[]}   證據包（x402-evidence-v3）
 */
function parseEvidenceFile(raw) {
  if (raw === null || typeof raw !== "object") throw _invalid("expected a JSON object or array");
  let list;
  let header = null;
  if (Array.isArray(raw)) list = raw;
  else if (Array.isArray(raw.items)) {
    list = raw.items;
    if (raw.format !== undefined && raw.format !== EXPORT_FORMAT) throw _invalid(`unknown export format ${JSON.stringify(raw.format)}`);
    header = raw;
  } else if (Array.isArray(raw.data)) list = raw.data;
  else if (raw.evidence && typeof raw.evidence === "object" && !Array.isArray(raw.evidence)) list = [raw.evidence];
  else if (raw.version !== undefined) list = [raw];
  else throw _invalid("no evidence found (expected a bundle, an array, { data }, { items } or { evidence })");

  const out = list.map((x, i) => {
    const e = x && typeof x === "object" && x.evidence && typeof x.evidence === "object" ? x.evidence : x;
    const where = `item ${i}${e && e.macaroonId ? ` (${e.macaroonId})` : ""}`;
    if (!e || typeof e !== "object") throw _invalid(`${where} is not an object`);
    if (e.version !== t.EVIDENCE_VERSION) throw _invalid(`${where} has version ${JSON.stringify(e.version)}, expected ${t.EVIDENCE_VERSION}`);
    if (!e.authorization || typeof e.authorization !== "object") throw _invalid(`${where} has no authorization`);
    if (typeof e.macaroonId !== "string" || !t.isBytes32(e.macaroonId)) throw _invalid(`${where} has no bytes32 macaroonId`);
    if (typeof e.vault !== "string" || !ethers.isAddress(e.vault)) throw _invalid(`${where} has no vault address`);
    return e;
  });

  if (header) {
    if (header.chainId !== undefined && out.some((e) => Number(e.chainId) !== Number(header.chainId))) {
      throw _invalid(`an item is for a different chain than the file header (chainId ${header.chainId})`);
    }
    if (header.vault !== undefined) {
      if (!ethers.isAddress(header.vault)) throw _invalid("the file header has an invalid vault address");
      const v = ethers.getAddress(header.vault);
      if (out.some((e) => ethers.getAddress(e.vault) !== v)) throw _invalid(`an item refers to a different vault than the file header (${v})`);
    }
  }
  return out;
}

/** 讀檔並解析（見 parseEvidenceFile） */
function loadEvidenceFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw _invalid(`cannot read ${file}: ${e.message}`);
  }
  return parseEvidenceFile(raw);
}

module.exports = { parseEvidenceFile, loadEvidenceFile, EXPORT_FORMAT };
