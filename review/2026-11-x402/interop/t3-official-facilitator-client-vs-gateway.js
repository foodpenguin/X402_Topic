// T3：官方 SDK 的 facilitator client（@x402/core/server HTTPFacilitatorClient）與官方 resource server（@x402/express）
// 對本專案 Gateway 的 facilitator 端點（/v1/x402/supported、/verify、/settle）。
//
// 環境：Backend/test/integration/harness.js（本機 anvil＋部署 v3 合約＋PostgreSQL＋Redis＋真實的 Gateway，沒有 mock）。
// 前提：在 Backend/ 執行 `npm run test:env:up`；anvil 與 forge 在 PATH。只對本機 anvil 送交易（harness 的入金與質押準備）；
// 金鑰是 anvil 公開的預設測試金鑰。
//
// 驗證：
//   3-1 官方 client 的 getSupported() 能否解析
//   3-2 verify／settle 的回應能否通過官方 client 的 zod 檢查；欄位（commitmentId 等）是否被丟掉
//   3-3 settle 的語意：success=true、transaction=""、amount＝圈存額度；鏈上與帳本實際發生了什麼
//   3-4 重複 settle（官方 server 每個請求都 settle 一次）
//   3-5 錯誤原因代碼與標準列舉的對照
//   3-6 官方 resource server（自訂一個 batch-settlement 的 SchemeNetworkServer 轉接器）以 Gateway 為 facilitator：
//       Gateway 回傳的 PaymentPayload 能否被官方 server 比對成功；改用 402 的 accepts 後，連續三次請求各自回報了什麼
"use strict";

const path = require("path");
const crypto = require("crypto");
const express = require("express");
const { ethers } = require("ethers");
const { HTTPFacilitatorClient } = require("@x402/core/server");
const schemas = require("@x402/core/schemas");
const { decodePaymentResponseHeader } = require("@x402/core/http");
const { paymentMiddleware, x402ResourceServer } = require("@x402/express");

const L = require("./lib");
const harness = require(path.join(L.BACKEND, "test", "integration", "harness.js"));

/** 最小的 batch-settlement 轉接器：讓官方 resource server 能以 Gateway 作為這個 scheme 的 facilitator（僅供本測試） */
class ProjectBatchSchemeServer {
  constructor(vault) {
    this.scheme = "batch-settlement";
    this.defaultAssetTransferMethod = "lock-authorization";
    this.paymentFlows = { "lock-authorization": { supported: ["authorization"], default: "authorization" } };
    this.vault = vault;
  }
  async parsePrice(price) {
    return { amount: String(price.amount), asset: price.asset, extra: price.extra || {} };
  }
  async enhancePaymentRequirements(req) {
    return { ...req, extra: { ...(req.extra || {}), vault: this.vault } };
  }
}

async function main() {
  const env = await harness.setup();
  const servers = [];
  try {
    await env.registerProvider("provider", 100_000000n);
    await env.mintAndDeposit("user", 10_000000n);
    await env.sync();
    const network = `eip155:${env.config.chain.chainId}`;
    const usdc = env.manifest.contracts.usdc;
    const vault = env.manifest.contracts.vault;
    const fc = new HTTPFacilitatorClient({ url: `${env.baseUrl}/x402` });

    // ── 3-1 ──
    const supported = await fc.getSupported();
    const raw = await (await fetch(`${env.baseUrl}/x402/supported`)).json();
    L.record("3-1", "官方 HTTPFacilitatorClient.getSupported() 解析 Gateway /v1/x402/supported", supported.kinds?.length ? "PASS" : "FAIL", { parsed: supported, rawExtraDropped: JSON.stringify(raw) !== JSON.stringify(supported) });

    async function payload(maxCap, over = {}) {
      const auth = {
        user: env.address("user"),
        provider: env.address("provider"),
        macaroonId: ethers.hexlify(crypto.randomBytes(32)),
        maxCap: String(maxCap),
        chainId: String(env.config.chain.chainId),
        expiresAt: String(env.clock.nowSec() + 600),
        nonce: "1",
        ...over,
      };
      const signature = await env.rawWallet("user").signTypedData(env.eip712.domain(), env.eip712.LOCK_AUTHORIZATION_TYPES, auth);
      const requirements = { scheme: "batch-settlement", network, amount: String(maxCap), asset: usdc, payTo: auth.provider, maxTimeoutSeconds: 600, extra: { vault } };
      return { auth, requirements, paymentPayload: { x402Version: 2, accepted: requirements, payload: { authorization: auth, signature } } };
    }

    // ── 3-2／3-3 ──
    const cap = 2_000000n;
    const x = await payload(cap);
    const before = { account: await env.account("user"), vaultUsdc: await env.read.usdc.balanceOf(vault), block: await env.provider.getBlockNumber() };
    const v1 = await fc.verify(x.paymentPayload, x.requirements);
    L.record("3-2a", "官方 client verify（尚未簽發的授權）", v1.isValid ? "PASS" : "FAIL", v1);
    const s1 = await fc.settle(x.paymentPayload, x.requirements);
    const after = { account: await env.account("user"), vaultUsdc: await env.read.usdc.balanceOf(vault), block: await env.provider.getBlockNumber() };
    const onchain = await env.read.vault.isSettled(x.auth.macaroonId);
    L.record("3-2b", "官方 client settle：通過 zod 檢查，extensions 保留", s1.success ? "PASS" : "FAIL", {
      success: s1.success,
      transaction: s1.transaction,
      network: s1.network,
      amount: s1.amount,
      extensionsKeys: Object.keys(s1.extensions || {}),
    });
    L.record("3-3", "settle 的實際效果：只在鏈下圈存，沒有任何鏈上交易；SettleResponse.amount 填的是圈存額度", "OBSERVE", {
      "SettleResponse.amount": s1.amount,
      lockedBefore: before.account.locked.toString(),
      lockedAfter: after.account.locked.toString(),
      vaultUsdcUnchanged: before.vaultUsdc === after.vaultUsdc,
      newBlocks: after.block - before.block,
      "Vault.isSettled(macaroonId)": onchain,
      settleDeadline: s1.extensions?.settleDeadline,
    });

    // verify 回應中的 commitmentId 在官方 client 的解析後消失
    const attested = s1.extensions.paymentPayload;
    const rawVerify = await (await fetch(`${env.baseUrl}/x402/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x402Version: 2, paymentPayload: attested, paymentRequirements: x.requirements }) })).json();
    const v2 = await fc.verify(attested, x.requirements);
    L.record("3-2c", "已附署憑證的 verify：Gateway 原始回應的 commitmentId（非標準頂層欄位）經官方 client 解析後被丟棄", "OBSERVE", { raw: rawVerify, parsedByOfficialClient: v2 });
    const zp = schemas.parsePaymentPayload(attested);
    L.record("3-2d", "settle 回傳的 extensions.paymentPayload（交給供應商的憑證）以官方 PaymentPayloadSchema 驗證", "OBSERVE", zp.success ? "通過" : zp.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));

    // ── 3-4 ──
    const s2 = await fc.settle(x.paymentPayload, x.requirements);
    const s3 = await fc.settle(attested, x.requirements);
    const after2 = await env.account("user");
    L.record("3-4", "同一授權重複 settle：原樣重送（未附署的 payload）與改送已附署的 payload 各得到什麼；帳本只圈存一次", "OBSERVE", {
      secondSamePayload: { success: s2.success, errorReason: s2.errorReason, amount: s2.amount, commitmentId: s2.extensions?.commitmentId },
      thirdWithAttested: { success: s3.success, amount: s3.amount, commitmentId: s3.extensions?.commitmentId },
      lockedAfter: after2.locked.toString(),
    });

    // ── 3-5 錯誤原因 ──
    const reasons = {};
    {
      const y = await payload(1_000000n);
      reasons.wrongNetwork = (await fc.verify(y.paymentPayload, { ...y.requirements, network: "eip155:1" })).invalidReason;
      reasons.v1Payload = (await fc.verify({ ...y.paymentPayload, x402Version: 1 }, y.requirements)).invalidReason;
      reasons.exactScheme = (await fc.verify(y.paymentPayload, { ...y.requirements, scheme: "exact" })).invalidReason;
      reasons.wrongPayTo = (await fc.verify(y.paymentPayload, { ...y.requirements, payTo: env.address("other") })).invalidReason;
      reasons.amountAboveCap = (await fc.verify(y.paymentPayload, { ...y.requirements, amount: "1000001" })).invalidReason;
      const z = await payload(100_000000n);
      reasons.insufficientFunds = (await fc.verify(z.paymentPayload, z.requirements)).invalidReason;
      const e = await payload(1_000000n, { expiresAt: String(env.clock.nowSec() - 1) });
      reasons.expired = (await fc.verify(e.paymentPayload, e.requirements)).invalidReason;
      const bad = await payload(1_000000n);
      bad.paymentPayload.payload.signature = "0x" + "11".repeat(65);
      reasons.badSignature = (await fc.verify(bad.paymentPayload, bad.requirements)).invalidReason;
      reasons.settleWrongNetwork = (await fc.settle(y.paymentPayload, { ...y.requirements, network: "eip155:1" })).errorReason;
    }
    L.record("3-5", "Gateway 回傳的 invalidReason／errorReason（對照標準 §9 列舉）", "OBSERVE", reasons);

    // ── 3-6 官方 resource server ＋ Gateway facilitator ──
    const price = 100000n;
    const rs = new x402ResourceServer(fc).register(network, new ProjectBatchSchemeServer(vault));
    const app = express();
    app.use(
      paymentMiddleware(
        { "POST /paid": { accepts: [{ scheme: "batch-settlement", network, payTo: env.address("provider"), price: { amount: String(price), asset: usdc } }], description: "official server + project gateway" } },
        rs
      )
    );
    let handlerCalls = 0;
    app.post("/paid", (req, res) => {
      handlerCalls++;
      res.json({ ok: true, n: handlerCalls });
    });
    const srv = await L.listen(app);
    servers.push(srv.server);
    const r0 = await fetch(`${srv.url}/paid`, { method: "POST" });
    const pr = L.b64json(r0.headers.get("payment-required"));
    L.record("3-6a", "官方 server（自訂 batch-settlement 轉接器、Gateway 當 facilitator）的 402", r0.status === 402 ? "OBSERVE" : "FAIL", { status: r0.status, accepts: pr && pr.accepts });

    // Gateway 簽發的憑證原樣送出：accepted 與 402 的 accepts 不同（amount、maxTimeoutSeconds、extra）
    const r1 = await fetch(`${srv.url}/paid`, { method: "POST", headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(attested)).toString("base64") } });
    L.record("3-6b", "Gateway 簽發的 PaymentPayload 原樣送給官方 server：accepted 比對失敗", r1.status === 402 ? "OBSERVE" : "FAIL", { status: r1.status, error: L.b64json(r1.headers.get("payment-required"))?.error, handlerCalls });

    // accepted 改成 402 的 accepts[0]（payload 不變；Gateway 不採信 accepted）
    const patched = { ...attested, accepted: pr.accepts[0] };
    const lockedStart = (await env.account("user")).locked;
    const calls = [];
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${srv.url}/paid`, { method: "POST", headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(patched)).toString("base64") } });
      const resp = r.headers.get("payment-response");
      const d = resp ? decodePaymentResponseHeader(resp) : null;
      calls.push({ status: r.status, success: d && d.success, transaction: d && d.transaction, amount: d && d.amount, commitmentId: d && d.extensions && d.extensions.commitmentId });
    }
    const lockedEnd = (await env.account("user")).locked;
    const ticket = await env.prisma.macaroonTicket.findUnique({ where: { macaroonIdHash: x.auth.macaroonId } });
    L.record(
      "3-6c",
      "改用 402 的 accepted 後連續三次請求：官方 server 每次 verify→handler→settle 都成功，PAYMENT-RESPONSE 每次 amount＝圈存額度；Gateway 帳本沒有任何用量",
      "OBSERVE",
      {
        perRequestPrice: price.toString(),
        calls,
        handlerCalls,
        lockedStart: lockedStart.toString(),
        lockedEnd: lockedEnd.toString(),
        ticket: ticket && { status: ticket.status, actualAmount: ticket.actualAmount === null ? null : String(ticket.actualAmount), reportedAt: ticket.reportedAt === null ? null : String(ticket.reportedAt) },
      }
    );
  } finally {
    for (const s of servers) await L.close(s);
    await harness.teardown(env);
  }
  return L.summary();
}

if (require.main === module) {
  main().then(
    (n) => process.exit(n ? 1 : 0),
    (e) => {
      console.error(e);
      process.exit(2);
    }
  );
}
module.exports = { main };
