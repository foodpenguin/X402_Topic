// T1：官方 SDK 的 client（@x402/fetch＋@x402/evm）對本專案的示範供應商（examples/provider-server.js，sdk/provider middleware）。
//
// 不需要 Gateway、資料庫或鏈：402 協商階段不讀鏈；需要附署者有效性的那一步以 checkOnChain 替身略過（標示為替身）。
// 驗證：
//   1-1 402 回應能否被官方 SDK 解析（標頭解碼、zod schema 驗證）
//   1-2 官方 client 只註冊 exact 時的選擇與錯誤訊息；是否送出任何付款
//   1-3 官方 client 註冊官方 batch-settlement（EVM）時，遇到同名但不同綁定的 402 會怎樣；是否簽出任何東西
//   1-4 Gateway 組出的 PaymentPayload 能否通過官方 PaymentPayload schema
//   1-5 供應商回傳的 PAYMENT-RESPONSE 在官方 SDK 眼中的語意（success／transaction／amount）
//   1-6 格式錯誤的 PAYMENT-SIGNATURE 回應的 HTTP 狀態碼
"use strict";

process.env.X402_ENV_FILE = "none"; // 載入 Backend/src/core/credential 時不讀任何 .env

const path = require("path");
const { ethers } = require("ethers");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const { x402Client, x402HTTPClient } = require("@x402/core/client");
const { decodePaymentResponseHeader } = require("@x402/core/http");
const schemas = require("@x402/core/schemas");
const { wrapFetchWithPayment } = require("@x402/fetch");
const { toClientEvmSigner } = require("@x402/evm");
const { ExactEvmScheme } = require("@x402/evm/exact/client");
const { BatchSettlementEvmScheme } = require("@x402/evm/batch-settlement/client");

const L = require("./lib");
const { createApp } = require(path.join(L.BACKEND, "examples", "provider-server.js"));
const t = require(path.join(L.BACKEND, "sdk", "common", "types.js"));
const gwCredential = require(path.join(L.BACKEND, "src", "core", "credential.js"));

const CHAIN_ID = 84532;
const PRICE = 50000n;

async function main() {
  const providerWallet = ethers.Wallet.createRandom();
  const vault = ethers.Wallet.createRandom().address; // 只當 EIP-712 domain 用，不存在於任何鏈
  const { app } = createApp({
    wallet: providerWallet,
    chainId: CHAIN_ID,
    vault,
    usdc: L.BASE_SEPOLIA_USDC,
    rpc: null,
    price: PRICE,
    allowMemoryStore: true,
    requireSession: false, // 1-5 用單純的持有者憑證取得 PAYMENT-RESPONSE；402 的內容與此無關（只影響 extra.session）
    // 替身：不讀鏈確認附署者（1-5 才會用到；402 協商不經過這裡）
    checkOnChain: async () => ({ ok: true }),
  });
  const { server, url } = await L.listen(app);
  const endpoint = `${url}/v1/images/generate`;
  try {
    // ── 1-1 ──
    const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }) });
    const hdr = res.headers.get("payment-required");
    const pr = L.b64json(hdr);
    L.record("1-1a", "供應商回 402 並帶 PAYMENT-REQUIRED（base64 JSON）", res.status === 402 && !!pr ? "PASS" : "FAIL", { status: res.status, decoded: pr });
    const httpClient = new x402HTTPClient(new x402Client());
    let parsedBySdk = null;
    try {
      parsedBySdk = httpClient.getPaymentRequiredResponse((n) => res.headers.get(n), await res.clone().json().catch(() => undefined));
    } catch (e) {
      parsedBySdk = { error: e.message };
    }
    L.record("1-1b", "官方 x402HTTPClient.getPaymentRequiredResponse 解析", parsedBySdk && parsedBySdk.x402Version === 2 ? "PASS" : "FAIL", { x402Version: parsedBySdk?.x402Version, scheme: parsedBySdk?.accepts?.[0]?.scheme, error: parsedBySdk?.error });
    const z = schemas.parsePaymentRequired(pr);
    L.record("1-1c", "以官方 zod schema（@x402/core/schemas PaymentRequiredSchema）驗證 402 內容", z.success ? "PASS" : "FAIL", z.success ? "通過" : z.error.issues);
    const acc = pr.accepts[0];
    L.record("1-1d", "accepts[0].amount 的語意：本專案填「建議圈存額度」＝價格×suggestedCalls，不是每次呼叫的價格", "OBSERVE", {
      amount: acc.amount,
      "extra.pricePerCall": acc.extra.pricePerCall,
      ratio: (BigInt(acc.amount) / BigInt(acc.extra.pricePerCall)).toString(),
      "resource.url": pr.resource.url,
      "extra.paymentFlow": acc.extra.paymentFlow ?? "(未提供＝authorization)",
    });

    // ── 1-2 官方 client，只有 exact ──
    {
      const log = [];
      const account = privateKeyToAccount(generatePrivateKey());
      const client = new x402Client().register("eip155:*", new ExactEvmScheme(toClientEvmSigner(account)));
      const payFetch = wrapFetchWithPayment(L.recordingFetch(log), client);
      let err = null;
      let status = null;
      try {
        const r = await payFetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }) });
        status = r.status;
      } catch (e) {
        err = e.message;
      }
      const paid = log.some((l) => l.paymentSignature || l.xPayment);
      L.record("1-2", "官方 exact client：無法選到 accepts、拋錯、不送付款", err && !paid ? "PASS" : "FAIL", { requests: log, status, error: err && err.slice(0, 400) });
    }

    // ── 1-3 官方 client，註冊官方 batch-settlement（EVM）──
    {
      const log = [];
      const account = privateKeyToAccount(generatePrivateKey());
      let signCalls = 0;
      const signer = toClientEvmSigner({
        address: account.address,
        signTypedData: async (a) => {
          signCalls++;
          return account.signTypedData(a);
        },
      });
      const client = new x402Client().register(`eip155:${CHAIN_ID}`, new BatchSettlementEvmScheme(signer));
      const payFetch = wrapFetchWithPayment(L.recordingFetch(log), client);
      let err = null;
      let status = null;
      try {
        const r = await payFetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "x" }) });
        status = r.status;
      } catch (e) {
        err = e.message;
      }
      const paid = log.some((l) => l.paymentSignature || l.xPayment);
      L.record(
        "1-3",
        "官方 batch-settlement client 選中同名 scheme（scheme＋network 相同），在組 channel config 時拋錯；沒有簽名、沒有送付款",
        err && !paid && signCalls === 0 ? "PASS" : "FAIL",
        { requests: log, status, signTypedDataCalls: signCalls, error: err && err.slice(0, 400) }
      );

      // 1-3b 若 402 帶了 receiverAuthorizer（例如被轉送者改寫，或供應商照官方欄位補上），官方 client 會走到哪一步
      const forged = JSON.parse(JSON.stringify(pr));
      forged.accepts[0].extra.receiverAuthorizer = providerWallet.address;
      forged.accepts[0].extra.withdrawDelay = 900;
      forged.accepts[0].extra.name = "USDC";
      forged.accepts[0].extra.version = "2";
      let payload = null;
      let err2 = null;
      signCalls = 0;
      try {
        payload = await client.createPaymentPayload(forged);
      } catch (e) {
        err2 = e.message;
      }
      L.record(
        "1-3b",
        "（推論驗證）402 補上官方 batch 欄位時，官方 client 會簽出官方 channel 的 deposit／voucher；voucher 上限＝accepts.amount（本專案填的是 10 倍價格的建議額度）",
        "OBSERVE",
        payload
          ? {
              signTypedDataCalls: signCalls,
              type: payload.payload?.type,
              depositAmount: payload.payload?.deposit?.amount,
              voucherMaxClaimable: payload.payload?.voucher?.maxClaimableAmount,
              channelReceiver: payload.payload?.channelConfig?.receiver,
              note: "只在本機產生簽名，沒有送出、沒有上鏈",
            }
          : { error: err2 && err2.slice(0, 400), signTypedDataCalls: signCalls }
      );
    }

    // ── 1-4 Gateway 的 PaymentPayload 與官方 schema ──
    const user = ethers.Wallet.createRandom();
    const attester = ethers.Wallet.createRandom();
    const auth = {
      user: user.address,
      provider: providerWallet.address,
      macaroonId: ethers.hexlify(ethers.randomBytes(32)),
      maxCap: (PRICE * 10n).toString(),
      chainId: String(CHAIN_ID),
      expiresAt: String(Math.floor(Date.now() / 1000) + 600),
      nonce: "1",
    };
    const dom = t.domain(CHAIN_ID, vault);
    const userSig = await user.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, t.normalizeLockAuth(auth));
    const attSig = await attester.signTypedData(dom, t.LOCK_AUTHORIZATION_TYPES, t.normalizeLockAuth(auth));
    const payment = gwCredential.buildPaymentPayload({ authorization: auth, userSignature: userSig, gatewayAttestation: attSig, chainId: CHAIN_ID, vault, usdc: L.BASE_SEPOLIA_USDC });
    const zp = schemas.parsePaymentPayload(payment);
    L.record(
      "1-4",
      "Gateway（src/core/credential.js buildPaymentPayload）組出的 PaymentPayload 以官方 PaymentPayloadSchema 驗證",
      "OBSERVE",
      zp.success ? "通過" : { issues: zp.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })), accepted: payment.accepted }
    );
    L.record("1-4b", "PaymentPayload.accepted 與 402 的 accepts[0] 是否逐欄相同（官方 server 以此比對）", "OBSERVE", {
      equalAmount: payment.accepted.amount === acc.amount,
      payloadAccepted: payment.accepted,
      advertised: { amount: acc.amount, maxTimeoutSeconds: acc.maxTimeoutSeconds, extraKeys: Object.keys(acc.extra) },
    });

    // ── 1-5 PAYMENT-RESPONSE 的語意 ──
    const r5 = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": t.encodeHeader(payment) }, body: JSON.stringify({ prompt: "hello" }) });
    const body5 = await r5.json().catch(() => null);
    const prh = r5.headers.get("payment-response");
    let decoded = null;
    let viaClient = null;
    try {
      decoded = decodePaymentResponseHeader(prh);
      viaClient = httpClient.getPaymentSettleResponse((n) => r5.headers.get(n));
    } catch (e) {
      decoded = { error: e.message };
    }
    L.record(
      "1-5",
      "供應商 200 回應的 PAYMENT-RESPONSE 經官方 decodePaymentResponseHeader／getPaymentSettleResponse 解讀",
      r5.status === 200 && decoded && decoded.success === true ? "OBSERVE" : "FAIL",
      { status: r5.status, decoded: viaClient || decoded, billed: body5 && body5.billed, note: "success=true、transaction=\"\"、沒有 amount；此時鏈上沒有任何移轉，也還沒有用量回報" }
    );

    // ── 1-6 格式錯誤 ──
    const r6 = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": "%%%not-base64%%%" }, body: "{}" });
    L.record("1-6", "格式錯誤的 PAYMENT-SIGNATURE：HTTP transport 表格建議 400（Invalid Payment），本專案回", "OBSERVE", { status: r6.status, error: L.b64json(r6.headers.get("payment-required"))?.error });
  } finally {
    await L.close(server);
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
