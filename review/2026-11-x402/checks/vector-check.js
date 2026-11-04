// 獨立重算：以 Solidity 原始碼中的 typehash 字串與 abi.encode 規則，手動計算 digest，對照 Backend eip712.js（TypedDataEncoder）
process.env.X402_ENV_FILE = "none";
process.env.DATABASE_URL = "postgresql://unused/x"; process.env.REDIS_URL = "redis://unused";
const root = require("path").join(__dirname, "../../..");
const { ethers } = require(root + "/Backend/node_modules/ethers");
const fs = require("fs");
const e = require(root + "/Backend/src/core/eip712");
const sdk = require(root + "/Backend/sdk/common/types");
const sol = fs.readFileSync(root + "/foundry/src/lib/X402Types.sol", "utf8");
const vaultSol = fs.readFileSync(root + "/foundry/src/Vault.sol", "utf8");
const c = ethers.AbiCoder.defaultAbiCoder();
const k = ethers.keccak256, id = ethers.id;
const grab = (src, name) => { const m = new RegExp(name + "\\s*=\\s*keccak256\\(\\s*\"([^\"]+)\"", "m").exec(src); return m && m[1]; };
const T = {
  LockAuthorization: grab(sol, "LOCK_AUTHORIZATION_TYPEHASH"),
  UsageReport: grab(sol, "USAGE_REPORT_TYPEHASH"),
  SettlementAttestation: grab(sol, "SETTLEMENT_ATTESTATION_TYPEHASH"),
  WithdrawRequest: grab(sol, "WITHDRAW_REQUEST_TYPEHASH"),
  WithdrawProof: grab(vaultSol, "WITHDRAW_TYPEHASH"),
};
const name = /__EIP712_init\("([^"]+)",\s*"([^"]+)"\)/.exec(vaultSol);
console.log("Solidity typehash strings:", T, "Vault EIP712 init:", name[1], name[2]);
// JS encodeType 字串
for (const [nm, types] of Object.entries({ LockAuthorization: e.LOCK_AUTHORIZATION_TYPES, UsageReport: e.USAGE_REPORT_TYPES, SettlementAttestation: e.SETTLEMENT_ATTESTATION_TYPES, WithdrawRequest: e.WITHDRAW_REQUEST_TYPES, WithdrawProof: e.WITHDRAW_TYPES })) {
  const js = ethers.TypedDataEncoder.from(types).encodeType(nm);
  console.log(nm.padEnd(22), js === T[nm] ? "encodeType 相同" : "不同!!", js);
}
console.log("SDK types deepEqual backend:", JSON.stringify(sdk.LOCK_AUTHORIZATION_TYPES) === JSON.stringify(e.LOCK_AUTHORIZATION_TYPES), JSON.stringify(sdk.USAGE_REPORT_TYPES) === JSON.stringify(e.USAGE_REPORT_TYPES));
const VAULT = ethers.getAddress("0x" + "0".repeat(38) + "a1"), USER = ethers.getAddress("0x" + "0".repeat(38) + "b2"), PROVIDER = ethers.getAddress("0x" + "0".repeat(38) + "c3");
const CHAIN = 11155111, MID = e.macaroonIdToBytes32("550e8400-e29b-41d4-a716-446655440000");
const DT = id("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
const domA = k(c.encode(["bytes32","bytes32","bytes32","uint256","address"], [DT, id("X402"), id("1"), CHAIN, VAULT]));
const domB = k(c.encode(["bytes32","bytes32","bytes32","uint256","address"], [DT, id(name[1]), id(name[2]), CHAIN, VAULT]));
const dig = (dom, sh) => k(ethers.concat(["0x1901", dom, sh]));
const r = {};
r.domainA = [domA, ethers.TypedDataEncoder.hashDomain(e.domain(CHAIN, VAULT))];
r.domainB = [domB, ethers.TypedDataEncoder.hashDomain(e.vaultDomain(CHAIN, VAULT))];
r.lock = [dig(domA, k(c.encode(["bytes32","address","address","bytes32","uint256","uint256","uint256","uint256"], [id(T.LockAuthorization), USER, PROVIDER, MID, 500000, CHAIN, 1716120000, 42]))),
  e.lockAuthorizationDigest({ user: USER, provider: PROVIDER, macaroonId: MID, maxCap: 500000, chainId: CHAIN, expiresAt: 1716120000, nonce: 42 }, { chainId: CHAIN, vault: VAULT })];
r.report = [dig(domA, k(c.encode(["bytes32","bytes32","uint256","uint256"], [id(T.UsageReport), MID, 450000, 1716120000]))), e.usageReportDigest({ macaroonId: MID, actualAmount: 450000, reportedAt: 1716120000 }, { chainId: CHAIN, vault: VAULT })];
r.sa = [dig(domA, k(c.encode(["bytes32","bytes32","uint256"], [id(T.SettlementAttestation), MID, 450000]))), e.settlementAttestationDigest(MID, 450000, { chainId: CHAIN, vault: VAULT })];
r.wreq = [dig(domA, k(c.encode(["bytes32","address","uint256","uint256"], [id(T.WithdrawRequest), USER, 1234567, 1760000000]))), e.withdrawRequestDigest({ account: USER, amount: 1234567, timestamp: 1760000000 }, { chainId: CHAIN, vault: VAULT })];
const USDC = ethers.getAddress("0x" + "0".repeat(38) + "d4");
r.wproof = [dig(domB, k(c.encode(["bytes32","address","uint256","address","uint256","uint256"], [id(T.WithdrawProof), USER, 1234567, USDC, 1760003600, 7]))),
  ethers.TypedDataEncoder.hash(e.vaultDomain(CHAIN, VAULT), e.WITHDRAW_TYPES, { account: USER, amount: 1234567n, token: USDC, deadline: 1760003600n, nonce: 7n })];
for (const [n, [a, b]] of Object.entries(r)) console.log(n.padEnd(8), a === b ? "一致" : "不一致!!", a);
console.log("EXPECTED vector (JS test) lock 0x1505ffec… report 0x70c97f79… sa 0xa056e157… domain 0x2a310cfb…");
// buildLockAuthTypedData：types 是否含 EIP712Domain
const td = e.buildLockAuthTypedData({ user: USER, provider: PROVIDER, macaroonId: MID, maxCap: 1n, chainId: BigInt(CHAIN), expiresAt: 1n, nonce: 0n }, { chainId: CHAIN, vault: VAULT });
console.log("prepare typedData.types keys:", Object.keys(td.types), "domain.chainId typeof:", typeof td.domain.chainId);
