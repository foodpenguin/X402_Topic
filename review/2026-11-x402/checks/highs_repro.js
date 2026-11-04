// 用法：cd Backend && DATABASE_URL=postgresql://u:u@127.0.0.1:1/u node ../review/2026-11-x402/checks/highs_repro.js
// 檢查 eip712.normalizeSignature 是否只接受 low-s（s <= n/2）
const path = require("path");
const B = process.cwd();
const { ethers } = require(path.join(B, "node_modules/ethers"));
const e = require(path.join(B, "src/core/eip712"));
const n = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141");
const w = ethers.Wallet.createRandom();
const sig = w.signingKey.sign(ethers.id("x"));
const flip = ethers.concat([sig.r, ethers.toBeHex(n - BigInt(sig.s), 32), ethers.toBeHex(sig.v === 27 ? 28 : 27, 1)]);
const edge = ethers.concat([sig.r, ethers.toBeHex(n / 2n + 1n, 32), "0x1b"]);
for (const [name, s] of [["n - s（一般 high-s）", flip], ["s = n/2 + 1（high-s 但 < 2^255）", edge]]) {
  try { e.normalizeSignature(s); console.log(name, "→ 接受"); } catch (x) { console.log(name, "→ 拒絕：", x.shortMessage || x.message); }
}
