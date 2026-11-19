// sdk/common/eip3009.js
// USDC 的 EIP-3009 簽名（Circle FiatToken v2）。參考實作：只依賴 ethers。
//
// 兩種用途：
//   ReceiveWithAuthorization   Gasless 入金與跨鏈燒毀（規格 v3 §13）：收款人是 Router 合約，nonce 由 Router 依條件重算
//   TransferWithAuthorization  x402 標準 `exact` scheme（D23）：收款人是 payTo，nonce 是隨機的 32 bytes
// 兩者欄位相同、型別名稱不同，簽名不能互相冒用。只支援 EOA 簽名（D12）。

"use strict";

const { ethers } = require("ethers");

const FIELDS = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
];
const RECEIVE_TYPES = { ReceiveWithAuthorization: FIELDS };
const TRANSFER_TYPES = { TransferWithAuthorization: FIELDS };

const TOKEN_ABI = [
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function balanceOf(address) view returns (uint256)",
];

/**
 * 讀出代幣的 EIP-712 domain，並以鏈上的 DOMAIN_SEPARATOR 核對（name／version 不符時簽出的簽名會被代幣拒絕）。
 * @param {import('ethers').Provider} provider
 * @returns {Promise<{name:string, version:string, chainId:number, verifyingContract:string}>}
 */
async function usdcDomain(provider, token, chainId) {
  const c = new ethers.Contract(token, TOKEN_ABI, provider);
  const [name, version, separator] = await Promise.all([c.name(), c.version(), c.DOMAIN_SEPARATOR()]);
  const domain = { name, version, chainId: Number(chainId), verifyingContract: ethers.getAddress(token) };
  if (ethers.TypedDataEncoder.hashDomain(domain) !== separator) {
    throw new Error("the token's DOMAIN_SEPARATOR does not match its name/version/chainId (unsupported token)");
  }
  return domain;
}

/**
 * x402 exact：簽一份 TransferWithAuthorization。回傳 PaymentPayload 的 payload 部分
 * （{ signature, authorization }，數值欄位為十進位字串）。
 * @param {import('ethers').Signer} wallet  付款人（EOA）
 * @param {object} domain                   usdcDomain() 的結果
 * @param {{to:string, value:bigint|string, validAfter?:number|bigint, validBefore:number|bigint, nonce?:string}} a
 */
async function signTransfer(wallet, domain, a) {
  const authorization = {
    from: ethers.getAddress(await wallet.getAddress()),
    to: ethers.getAddress(a.to),
    value: BigInt(a.value).toString(),
    validAfter: BigInt(a.validAfter ?? 0).toString(),
    validBefore: BigInt(a.validBefore).toString(),
    nonce: (a.nonce || ethers.hexlify(ethers.randomBytes(32))).toLowerCase(),
  };
  const signature = await wallet.signTypedData(domain, TRANSFER_TYPES, authorization);
  return { signature, authorization };
}

module.exports = { RECEIVE_TYPES, TRANSFER_TYPES, usdcDomain, signTransfer };
