#!/usr/bin/env node
// scripts/revoke-mandate.js
// 撤銷支出委託（SpendingMandate）— 擁有者側的退路：**不需要 Gateway、代理服務，也不需要擁有者有 ETH**
// （AGENT_MANDATE_PLAN_2026-12 第 7.5 節、AC-11；協議規格 v3 §5）
//
// 擁有者用任何錢包對 RevokeMandate 的 typed data 簽名（見 --print-typed-data），任何人憑這份簽名呼叫
// Vault.revokeMandateFor(mandate, ownerSig)：由「代送者」付 gas。撤銷之後 Gateway 不再附署新的委託憑證，
// 鏈上的界線是 expiresAt ≤ revokedAt + MAX_MACAROON_TTL + REVOKE_GRACE 的憑證仍可結算（規格 v3 §5）。
// 尚未登記的委託也可以撤銷（作廢擁有者簽了卻不想用的委託）。重送不會改變 revokedAt。
// 本腳本只依賴 ethers 與一個 RPC；不呼叫 Gateway 與代理服務，也不引用 Backend/src。
//
// 用法一：產生要簽的 typed data（不需要 RPC 與金鑰）
//   node scripts/revoke-mandate.js --print-typed-data --vault <address> --chain-id <n> --mandate <mandate.json>
//   輸出 { mandateHash, owner, typedData, eth_signTypedData_v4 }：
//     typedData             ethers 的格式（signer.signTypedData(domain, types, message)）
//     eth_signTypedData_v4  錢包的格式（含 EIP712Domain，可貼到支援 eth_signTypedData_v4 的錢包／工具）
//
// 用法二：代送撤銷
//   RELAYER_KEY=<私鑰> node scripts/revoke-mandate.js --rpc <url> --vault <address> --mandate <mandate.json> --signature <0x...> [--dry-run]
//   --signature-file <path>    簽名放在檔案（65 或 64 位元組的十六進位字串）
//   --wait-seconds <n>         等待收據的時間（預設 120）；逾時以結束狀態 3 回報，交易可能仍會上鏈
//   --dry-run                  只模擬（staticCall），不送交易
//
// 委託欄位：--mandate <file.json>（委託物件本身，或 { mandate }、typed data 的 { message: { mandate } }），
//   或逐一給：--owner --delegate --max-per-lock --total-cap --valid-after --expires-at --register-by --salt
// 環境變數：
//   RELAYER_KEY  代送者的私鑰（只用來付 gas，與擁有者無關；不會被印出或寫進輸出）。任何有 gas 的帳戶都可以
//
// 本腳本送出交易之前會先本機驗證簽名確實是 owner 對這份委託簽的 RevokeMandate（簽名不符不花 gas），
// 並讀鏈確認尚未撤銷；已撤銷時不送交易，回報既有的 revokedAt。
//
// 輸出 JSON：{ ok, mandateHash, owner, alreadyRevoked, txHash?, revokedAt?, dryRun? }；失敗時 { ok:false, reason }
// 結束狀態：0 成功（含已撤銷）；1 失敗（簽名不符、合約拒絕、RPC 錯誤）；2 用法錯誤；3 等待逾時（交易已送出，結果未確認）

"use strict";

const fs = require("fs");
const { ethers } = require("ethers");
// 型別與簽名規則在 sdk/common（與 foundry/src/lib/X402Types.sol 一致；不依賴 Gateway 的程式）
const types = require("../sdk/common/types");
const { shortMessage } = require("../sdk/common/redact");

const VAULT_ABI = [
  "function getMandateRevokedAt(bytes32 mandateHash) view returns (uint64)",
  "function revokeMandateFor(tuple(address owner, address delegate, uint256 maxPerLock, uint256 totalCap, uint64 validAfter, uint64 expiresAt, uint64 registerBy, bytes32 salt) m, bytes ownerSig)",
  "event MandateRevoked(bytes32 indexed mandateHash, address indexed owner, uint64 revokedAt)",
];

const FIELDS = ["owner", "delegate", "maxPerLock", "totalCap", "validAfter", "expiresAt", "registerBy", "salt"];
const FLAG_OF = { maxPerLock: "--max-per-lock", totalCap: "--total-cap", validAfter: "--valid-after", expiresAt: "--expires-at", registerBy: "--register-by" };
const UINT64_MAX = (1n << 64n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

class UsageError extends Error {}

function arg(name, argv = process.argv) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * 解析委託欄位（嚴格：數字只接受十進位非負整數，不接受負數、十六進位與空白）。
 * 不檢查登記時的規則（金額範圍、期限）：撤銷與登記無關，欄位只要與擁有者簽的內容一致即可。
 * @param {object} raw 委託物件，或 { mandate } / typed data 的 { message: { mandate } }
 * @returns {object} 正規化的委託（BigInt 欄位）
 */
function parseMandate(raw) {
  let m = raw;
  if (m && m.message && m.message.mandate) m = m.message.mandate;
  else if (m && m.mandate && typeof m.mandate === "object") m = m.mandate;
  if (!m || typeof m !== "object") throw new UsageError("mandate must be an object");
  for (const k of FIELDS) if (m[k] === undefined || m[k] === null || m[k] === "") throw new UsageError(`mandate.${k} is required`);
  const nums = {};
  for (const k of ["maxPerLock", "totalCap", "validAfter", "expiresAt", "registerBy"]) {
    const v = m[k];
    let n = null;
    if (typeof v === "bigint") n = v >= 0n ? v : null;
    else if (typeof v === "number") n = Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
    else if (typeof v === "string" && /^(0|[1-9][0-9]*)$/.test(v)) n = BigInt(v);
    if (n === null) throw new UsageError(`mandate.${k} must be a non-negative decimal integer`);
    const max = k === "maxPerLock" || k === "totalCap" ? UINT256_MAX : UINT64_MAX;
    if (n > max) throw new UsageError(`mandate.${k} is out of range`);
    nums[k] = n;
  }
  let n;
  try {
    n = types.normalizeMandate({ ...m, ...nums });
  } catch (e) {
    throw new UsageError(e.shortMessage || e.message);
  }
  if (n.owner === ethers.ZeroAddress) throw new UsageError("mandate.owner must not be the zero address");
  return n;
}

/** 由命令列參數取得委託（--mandate <file> 或逐一欄位） */
function mandateFromArgs(argv = process.argv) {
  const file = arg("--mandate", argv);
  if (file) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      throw new UsageError(`cannot read --mandate ${file}: ${e.message}`);
    }
    return parseMandate(raw);
  }
  const raw = {};
  for (const k of FIELDS) raw[k] = arg(FLAG_OF[k] || `--${k}`, argv);
  return parseMandate(raw);
}

/** RevokeMandate 的 typed data（給任何錢包簽）。chainId 與 vault 決定 EIP-712 的 domain（綁定這個部署） */
function typedDataOutput({ chainId, vault, mandate }) {
  const domain = types.domain(chainId, vault);
  const td = types.buildRevokeMandateTypedData(domain, mandate);
  return {
    mandateHash: types.mandateHash(domain, mandate),
    owner: types.normalizeMandate(mandate).owner,
    typedData: td,
    // 錢包（eth_signTypedData_v4）需要在 types 內明列 EIP712Domain
    eth_signTypedData_v4: {
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        ...td.types,
      },
      primaryType: td.primaryType,
      domain: td.domain,
      message: td.message,
    },
  };
}

/**
 * 代送撤銷。
 * @param {object} p
 * @param {string} p.rpc
 * @param {string} p.vault
 * @param {object} p.mandate       parseMandate 的結果
 * @param {string} p.signature     擁有者對 RevokeMandate 的簽名
 * @param {string} p.relayerKey    代送者私鑰（付 gas）；dryRun 時可省略
 * @param {boolean} [p.dryRun]
 * @param {number} [p.waitSeconds=120]
 * @returns {Promise<object>} 輸出 JSON（見檔頭）；`code` 欄位是建議的結束狀態
 */
async function revoke({ rpc, vault, mandate, signature, relayerKey, dryRun = false, waitSeconds = 120 }) {
  const fail = (reason, extra = {}) => ({ ok: false, reason, code: 1, ...extra });
  const provider = new ethers.JsonRpcProvider(rpc);
  const { chainId } = await provider.getNetwork();
  const vaultAddr = ethers.getAddress(vault);
  const domain = types.domain(chainId, vaultAddr);
  const mandateHash = types.mandateHash(domain, mandate);

  // 簽名必須是 owner 對這份委託（這個 Vault、這條鏈）簽的 RevokeMandate：不符就不花 gas
  let sig;
  try {
    sig = types.normalizeSignature(signature);
  } catch (e) {
    return fail(`bad_signature: ${e.message}`, { mandateHash });
  }
  let recovered;
  try {
    const td = types.buildRevokeMandateTypedData(domain, mandate);
    recovered = ethers.verifyTypedData(td.domain, td.types, td.message, sig);
  } catch (e) {
    return fail(`bad_signature: ${shortMessage(e)}`, { mandateHash });
  }
  if (recovered !== mandate.owner) return fail("signature_not_from_owner", { mandateHash, owner: mandate.owner, recovered });

  const reader = new ethers.Contract(vaultAddr, VAULT_ABI, provider);
  let revokedAt;
  try {
    revokedAt = await reader.getMandateRevokedAt(mandateHash);
  } catch (e) {
    return fail(`not_a_vault_or_rpc_error: ${shortMessage(e)}`, { mandateHash });
  }
  if (revokedAt !== 0n) return { ok: true, mandateHash, owner: mandate.owner, alreadyRevoked: true, revokedAt: revokedAt.toString(), code: 0 };

  const args = [
    { owner: mandate.owner, delegate: mandate.delegate, maxPerLock: mandate.maxPerLock, totalCap: mandate.totalCap, validAfter: mandate.validAfter, expiresAt: mandate.expiresAt, registerBy: mandate.registerBy, salt: mandate.salt },
    sig,
  ];
  if (dryRun) {
    try {
      await reader.revokeMandateFor.staticCall(...args);
    } catch (e) {
      return fail(`simulation_failed: ${shortMessage(e)}`, { mandateHash });
    }
    return { ok: true, mandateHash, owner: mandate.owner, alreadyRevoked: false, dryRun: true, code: 0 };
  }

  if (!relayerKey) return fail("relayer_key_required", { mandateHash, code: 2 });
  const relayer = new ethers.Wallet(relayerKey, provider);
  const vaultW = new ethers.Contract(vaultAddr, VAULT_ABI, relayer);
  let tx;
  try {
    tx = await vaultW.revokeMandateFor(...args);
  } catch (e) {
    return fail(`send_failed: ${shortMessage(e)}`, { mandateHash });
  }
  let receipt;
  try {
    receipt = await tx.wait(1, Math.max(1, Number(waitSeconds)) * 1000);
  } catch (e) {
    // 逾時或 RPC 錯誤：交易可能仍會上鏈，不能當成失敗
    return { ok: false, reason: `not_confirmed: ${shortMessage(e)}`, mandateHash, owner: mandate.owner, txHash: tx.hash, code: 3 };
  }
  if (!receipt || receipt.status !== 1) return fail("transaction_reverted", { mandateHash, txHash: tx.hash });
  // 以鏈上狀態為準，不只看收據
  const after = await reader.getMandateRevokedAt(mandateHash);
  if (after === 0n) return fail("not_revoked_after_transaction", { mandateHash, txHash: tx.hash });
  return { ok: true, mandateHash, owner: mandate.owner, alreadyRevoked: false, txHash: tx.hash, revokedAt: after.toString(), code: 0 };
}

function usage() {
  console.error(
    [
      "usage:",
      "  revoke-mandate.js --print-typed-data --vault <address> --chain-id <n> --mandate <file.json>",
      "  RELAYER_KEY=<key> revoke-mandate.js --rpc <url> --vault <address> --mandate <file.json> --signature <0x...> [--dry-run] [--wait-seconds <n>]",
      "  mandate fields may also be given as --owner --delegate --max-per-lock --total-cap --valid-after --expires-at --register-by --salt",
    ].join("\n")
  );
}

async function main(argv = process.argv) {
  const vault = arg("--vault", argv);
  if (!vault || !ethers.isAddress(vault)) throw new UsageError("--vault <address> is required");
  const mandate = mandateFromArgs(argv);

  if (argv.includes("--print-typed-data")) {
    let chainId = arg("--chain-id", argv);
    const rpc = arg("--rpc", argv);
    if (rpc) {
      const net = await new ethers.JsonRpcProvider(rpc).getNetwork();
      if (chainId !== undefined && Number(chainId) !== Number(net.chainId)) throw new UsageError(`--chain-id ${chainId} does not match the RPC (chain ${net.chainId})`);
      chainId = net.chainId;
    }
    if (chainId === undefined || !/^[1-9][0-9]*$/.test(String(chainId))) throw new UsageError("--chain-id <n> (or --rpc) is required");
    console.log(JSON.stringify(typedDataOutput({ chainId: Number(chainId), vault, mandate }), null, 2));
    return 0;
  }

  const rpc = arg("--rpc", argv);
  if (!rpc) throw new UsageError("--rpc <url> is required");
  let signature = arg("--signature", argv);
  const sigFile = arg("--signature-file", argv);
  if (!signature && sigFile) signature = fs.readFileSync(sigFile, "utf8").trim();
  if (!signature) throw new UsageError("--signature <0x...> (or --signature-file) is required");
  const dryRun = argv.includes("--dry-run");
  const relayerKey = process.env.RELAYER_KEY;
  if (!dryRun && !relayerKey) throw new UsageError("set RELAYER_KEY to a funded account's private key (it only pays gas)");
  const out = await revoke({ rpc, vault, mandate, signature, relayerKey, dryRun, waitSeconds: arg("--wait-seconds", argv) ?? 120 });
  const { code, ...print } = out;
  console.log(JSON.stringify(print, null, 2));
  return code ?? (out.ok ? 0 : 1);
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      if (e instanceof UsageError) {
        console.error(JSON.stringify({ ok: false, reason: e.message }));
        usage();
        process.exit(2);
      }
      // 錯誤訊息不含私鑰（私鑰只存在於環境變數與 Wallet 物件）；RPC 網址遮掉
      console.error(JSON.stringify({ ok: false, reason: `error: ${shortMessage(e)}` }));
      process.exit(1);
    });
}

module.exports = { parseMandate, mandateFromArgs, typedDataOutput, revoke, UsageError, VAULT_ABI };
