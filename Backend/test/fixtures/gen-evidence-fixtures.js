#!/usr/bin/env node
// 產生 evidence-page-v3.json：GET /provider/{address}/evidence 的一頁回應，內含以 anvil 公開測試金鑰簽出的真實簽名。
// 前端的匯出測試（frontend/libs/__tests__/evidence-export.test.mjs）由這一頁組出 evidence-export-v1.json，
// 後端的讀檔測試（test/unit/evidence-file.test.js）再讀那個檔案：兩邊用同一份檔案，格式就不會各說各話（FIX_PLAN FP-1）。
//
// 用法：node test/fixtures/gen-evidence-fixtures.js（輸出是固定的；金鑰沒有任何價值）
"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");

// anvil 預設助記詞的金鑰：0 = Gateway 附署者、1 = 使用者、2 = 供應商
const KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
];
const CHAIN_ID = 84532;
const VAULT = "0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5";
const SETTLEMENT_ATTESTATION_TYPES = {
  SettlementAttestation: [
    { name: "macaroonId", type: "bytes32" },
    { name: "actualAmount", type: "uint256" },
  ],
};

async function main() {
  const [gateway, user, provider] = KEYS.map((k) => new ethers.Wallet(k));
  const domain = t.domain(CHAIN_ID, VAULT);
  const rows = [];
  // 三種狀態：已回報且有結算附署（QUEUED）、交易在途（SENDING）、圈存中尚未回報（NONE）
  const cases = [
    { uuid: "5b0f6a52-0f1e-4c39-9d4d-7d0e2b7f0a01", status: "SETTLED", onChainStatus: "QUEUED", amount: 400000n, attest: true },
    { uuid: "5b0f6a52-0f1e-4c39-9d4d-7d0e2b7f0a02", status: "SETTLED", onChainStatus: "SENDING", amount: 250000n, attest: true },
    { uuid: "5b0f6a52-0f1e-4c39-9d4d-7d0e2b7f0a03", status: "LOCKED", onChainStatus: "NONE", amount: null, attest: false },
  ];
  for (const [i, c] of cases.entries()) {
    const macaroonId = t.macaroonIdToBytes32(c.uuid);
    const auth = {
      user: user.address,
      provider: provider.address,
      macaroonId,
      maxCap: 1000000n,
      chainId: BigInt(CHAIN_ID),
      expiresAt: 1793000000n + BigInt(i),
      nonce: BigInt(BigInt.asUintN(62, BigInt(macaroonId))),
    };
    const userSignature = await user.signTypedData(domain, t.LOCK_AUTHORIZATION_TYPES, auth);
    const lockAttestation = await gateway.signTypedData(domain, t.LOCK_AUTHORIZATION_TYPES, auth);
    let report = null;
    let providerSignature = null;
    let settlementAttestation = null;
    if (c.amount !== null) {
      const r = { macaroonId, actualAmount: c.amount, reportedAt: auth.expiresAt - 60n };
      providerSignature = await provider.signTypedData(domain, t.USAGE_REPORT_TYPES, r);
      report = { macaroonId, actualAmount: r.actualAmount.toString(), reportedAt: r.reportedAt.toString() };
      if (c.attest) {
        settlementAttestation = await gateway.signTypedData(domain, SETTLEMENT_ATTESTATION_TYPES, { macaroonId, actualAmount: c.amount });
      }
    }
    rows.push({
      macaroonId: c.uuid,
      status: c.status,
      onChainStatus: c.onChainStatus,
      evidence: {
        version: t.EVIDENCE_VERSION,
        chainId: CHAIN_ID,
        vault: ethers.getAddress(VAULT),
        macaroonId,
        authorization: {
          user: auth.user,
          provider: auth.provider,
          macaroonId,
          maxCap: auth.maxCap.toString(),
          chainId: String(CHAIN_ID),
          expiresAt: auth.expiresAt.toString(),
          nonce: auth.nonce.toString(),
        },
        userSignature,
        lockAttestation,
        report,
        providerSignature,
        settlementAttestation,
      },
    });
  }
  const page = {
    data: rows,
    pagination: { page: 1, pageSize: 200, totalItems: rows.length, totalPages: 1 },
    nextCursor: null,
  };
  const file = path.join(__dirname, "evidence-page-v3.json");
  fs.writeFileSync(file, JSON.stringify(page, null, 2) + "\n");
  console.log(`wrote ${path.relative(process.cwd(), file)}（provider ${provider.address}）`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
