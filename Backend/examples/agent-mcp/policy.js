// examples/agent-mcp/policy.js
// 政策檔（agent-policy.json）的驗證與轉換。純函式：不讀檔、不連網。
//
// 前端（frontend/libs/agents.ts）依同一份規則實作，並以 fixtures/policy/ 的同一組範例測試；
// 錯誤的 path 與順序也要一致：
//   1. 頂層的未知欄位（依檔案中的順序）
//   2. version → deployment（chainId、vault）→ perCall → session → daily → providers → topUp → response → rate；
//      每一區先列出未知欄位（依檔案中的順序），再依下表的欄位順序檢查
//   3. 欄位之間的一致性只在前面都沒有錯誤時才檢查
// 缺少的區或欄位使用預設值（與 sdk/agent 的 DEFAULT_POLICY 相同）；只有 version 與 deployment 必填。

"use strict";

const { ethers } = require("ethers");

const MODES = ["none", "gasless-deposit", "zap-deposit", "gasless-burn"];
const MAX_AMOUNT_DIGITS = 30;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const AMOUNT_RE = /^(0|[1-9][0-9]*)$/;
const MAX_ALLOW = 100;

// 欄位表：[名稱, 型別, 預設值, 限制]。amount 為字串表示的整數（USDC 最小單位或 wei）；int 為 JSON 整數
const SECTIONS = {
  perCall: [["maxPrice", "amount", "1000000", { min: 1n }]],
  session: [
    ["callsPerSession", "int", 10, { min: 1, max: 10000 }],
    ["maxCap", "amount", "5000000", { min: 1n }],
    ["ttlSeconds", "int", 600, { min: 60, max: 3600 }],
  ],
  daily: [
    ["maxSpend", "amount", "20000000", {}],
    ["maxTopUp", "amount", "10000000", {}],
    ["maxPaidCalls", "int", 500, { min: 0, max: 1000000 }],
  ],
  providers: [
    ["minStake", "amount", "0", {}],
    ["allow", "addresses", [], {}],
  ],
  topUp: [
    ["mode", "enum", "none", { values: MODES }],
    ["amount", "amount", "0", {}],
    ["maxAmount", "amount", "10000000", {}],
    ["maxFee", "amount", "100000", {}],
    ["ethAmount", "amount", "0", {}],
    ["minUsdcOut", "amount", "0", {}],
    ["slippageBps", "int", 100, { min: 0, max: 10000 }],
  ],
  response: [["maxBytes", "int", 65536, { min: 1, max: 1048576 }]],
  rate: [["maxPaidCallsPerMinute", "int", 30, { min: 0, max: 10000 }]],
};
const TOP_LEVEL = ["version", "deployment", ...Object.keys(SECTIONS)];

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function checkAmount(v, o) {
  if (typeof v !== "string") return "wrong_type";
  if (!AMOUNT_RE.test(v)) return "invalid_amount";
  if (v.length > MAX_AMOUNT_DIGITS) return "out_of_range";
  if (o.min !== undefined && BigInt(v) < o.min) return "out_of_range";
  return null;
}

function checkInt(v, o) {
  if (typeof v !== "number") return "wrong_type";
  if (!Number.isInteger(v)) return "invalid_integer";
  if ((o.min !== undefined && v < o.min) || (o.max !== undefined && v > o.max)) return "out_of_range";
  return null;
}

/** 通過時回傳 checksum 位址，否則回傳 null */
function checksum(v) {
  if (typeof v !== "string" || !ADDRESS_RE.test(v) || !ethers.isAddress(v)) return null;
  const a = ethers.getAddress(v);
  return a === ethers.ZeroAddress ? null : a;
}

/**
 * @param {unknown} value  JSON.parse 後的政策檔
 * @returns {{ok: true, policy: object} | {ok: false, errors: {path: string, code: string}[]}}
 *   policy：缺少的欄位已補上預設值，位址為 checksum；金額維持字串
 */
function validatePolicy(value) {
  const errors = [];
  const err = (path, code) => errors.push({ path, code });
  if (!isObject(value)) return { ok: false, errors: [{ path: "", code: "wrong_type" }] };

  for (const k of Object.keys(value)) if (!TOP_LEVEL.includes(k)) err(k, "unknown_field");

  const out = {};
  if (!("version" in value)) err("version", "missing");
  else if (typeof value.version !== "number") err("version", "wrong_type");
  else if (value.version !== 1) err("version", "unsupported_version");
  else out.version = 1;

  if (!("deployment" in value)) err("deployment", "missing");
  else if (!isObject(value.deployment)) err("deployment", "wrong_type");
  else {
    const d = value.deployment;
    for (const k of Object.keys(d)) if (!["chainId", "vault"].includes(k)) err(`deployment.${k}`, "unknown_field");
    const dep = {};
    if (!("chainId" in d)) err("deployment.chainId", "missing");
    else {
      const c = checkInt(d.chainId, { min: 1, max: Number.MAX_SAFE_INTEGER });
      if (c) err("deployment.chainId", c);
      else dep.chainId = d.chainId;
    }
    if (!("vault" in d)) err("deployment.vault", "missing");
    else {
      const a = checksum(d.vault);
      if (!a) err("deployment.vault", typeof d.vault === "string" ? "invalid_address" : "wrong_type");
      else dep.vault = a;
    }
    out.deployment = dep;
  }

  for (const [name, fields] of Object.entries(SECTIONS)) {
    const section = {};
    out[name] = section;
    const raw = name in value ? value[name] : {};
    if (!isObject(raw)) {
      err(name, "wrong_type");
      continue;
    }
    for (const k of Object.keys(raw)) if (!fields.some((f) => f[0] === k)) err(`${name}.${k}`, "unknown_field");
    for (const [key, type, def, o] of fields) {
      const path = `${name}.${key}`;
      if (!(key in raw)) {
        section[key] = Array.isArray(def) ? [...def] : def;
        continue;
      }
      const v = raw[key];
      let code = null;
      if (type === "amount") code = checkAmount(v, o);
      else if (type === "int") code = checkInt(v, o);
      else if (type === "enum") code = typeof v !== "string" ? "wrong_type" : o.values.includes(v) ? null : "invalid_value";
      else if (type === "addresses") {
        if (!Array.isArray(v)) code = "wrong_type";
        else if (v.length > MAX_ALLOW) code = "out_of_range";
        else {
          const list = [];
          v.forEach((item, i) => {
            const a = checksum(item);
            if (!a) err(`${path}[${i}]`, typeof item === "string" ? "invalid_address" : "wrong_type");
            else if (!list.includes(a)) list.push(a);
          });
          section[key] = list;
          continue;
        }
      }
      if (code) err(path, code);
      else section[key] = v;
    }
  }

  if (errors.length === 0) {
    const big = (s) => BigInt(s);
    if (big(out.session.maxCap) < big(out.perCall.maxPrice)) err("session.maxCap", "inconsistent");
    const t = out.topUp;
    if (t.mode === "zap-deposit") {
      if (big(t.ethAmount) === 0n) err("topUp.ethAmount", "required_for_mode");
      if (big(t.minUsdcOut) === 0n) err("topUp.minUsdcOut", "required_for_mode");
    }
    if (t.mode === "gasless-deposit" || t.mode === "gasless-burn") {
      if (big(t.amount) > big(t.maxAmount)) err("topUp.amount", "inconsistent");
    }
    if (t.mode !== "none" && big(t.maxAmount) > big(out.daily.maxTopUp)) err("topUp.maxAmount", "inconsistent");
  }

  return errors.length ? { ok: false, errors } : { ok: true, policy: out };
}

/** 文字形式的政策檔（JSON 解析失敗時回傳 invalid_json） */
function parsePolicyText(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, errors: [{ path: "", code: "invalid_json" }] };
  }
  return validatePolicy(value);
}

/** 對應到 sdk/agent 的 policy（BigInt）。daily、rate、response 是 MCP server 自己的上限，SDK 沒有 */
function toSdkPolicy(p) {
  return {
    maxPricePerCall: BigInt(p.perCall.maxPrice),
    callsPerSession: p.session.callsPerSession,
    maxCapPerSession: BigInt(p.session.maxCap),
    ttlSeconds: p.session.ttlSeconds,
    minProviderStake: BigInt(p.providers.minStake),
    topUp: {
      mode: p.topUp.mode,
      amount: BigInt(p.topUp.amount),
      maxAmount: BigInt(p.topUp.maxAmount),
      maxFee: BigInt(p.topUp.maxFee),
      ethAmount: BigInt(p.topUp.ethAmount),
      minUsdcOut: BigInt(p.topUp.minUsdcOut),
      slippageBps: p.topUp.slippageBps,
    },
  };
}

/** 錯誤清單的簡短文字（啟動失敗的訊息用） */
function describeErrors(errors) {
  return errors.map((e) => `${e.path || "(file)"}: ${e.code}`).join("; ");
}

module.exports = { validatePolicy, parsePolicyText, toSdkPolicy, describeErrors, MODES };
