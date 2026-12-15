#!/usr/bin/env node
// examples/provider-server.js
// 示範用的供應商服務：模擬一個「AI 圖像生成」API，以 sdk/provider 的中介層收款。
//
// 這支程式不使用 Gateway 的任何程式或秘密。請求由使用者（或代理）直接送到這裡；Gateway 只在使用者取得憑證、
// 以及這裡回報用量時出現。Gateway 停機時仍可繼續服務已取得憑證的使用者，之後以保存的證據自行結算。
//
// 用法（環境變數）：
//   PROVIDER_KEY   供應商金鑰（簽票根與用量回報）
//   RPC_URL        目標鏈的 RPC（讀 Vault）
//   GATEWAY_URL    例如 http://localhost:3001/v1（用量回報的對象）
//   VAULT          供應商信任的 Vault 位址（必填；USDC 的位址由這裡自己讀鏈上的 Vault 取得，不採信 Gateway）
//   PORT           預設 4021
//   PRICE          每次呼叫的價格（USDC 最小單位），預設 50000（0.05 USDC）
//   STORE_DIR      會話與結算證據的保存位置，預設 ./.provider-store
//   RPC_BATCH_MAX_COUNT  單一請求內合併的 JSON-RPC 呼叫數；有流量限制的公開 RPC 請設為 1
//   AUTO_SETTLE    預設開啟：Gateway 在結算寬限期內沒有把結算送上鏈時，在自行結算窗口內自己送（需要付 gas）。設為 0 關閉
//   SETTLE_KEY     自行結算時付 gas 的金鑰；省略時用 PROVIDER_KEY（該帳戶要有少量原生代幣）
//   E2EE_PRIVATE_KEY  X25519 私鑰（32 bytes hex）；對應的公鑰須登記在鏈上的 Registry
//   EXACT_FACILITATOR_URL  設定時另外接受 x402 標準的 exact scheme，驗證與結算交給這個 facilitator，
//                  例如本專案 Gateway 的 http://localhost:3001/v1/x402（需 X402_EXACT_ENABLED=true），或其他 x402 facilitator。
//                  exact 的款項直接轉到供應商地址，不經過 Vault（沒有 Exit 與爭議保障）
//
// 「圖像」是由 prompt 決定的 SVG，沒有真的模型；重點是付款流程。

"use strict";

const crypto = require("crypto");
const express = require("express");
const { ethers } = require("ethers");
const { createProvider, FileStore, PAYMENT_INFO_PATH } = require("../sdk/provider");

/** 由 prompt 產生固定的圖樣（同一個 prompt 得到同一張圖） */
function renderImage(prompt, size = 256) {
  const h = crypto.createHash("sha256").update(String(prompt)).digest();
  const color = (i) => `#${h.subarray(i, i + 3).toString("hex")}`;
  const shapes = [];
  for (let i = 0; i < 6; i++) {
    const x = (h[i * 4 + 3] / 255) * size;
    const y = (h[i * 4 + 4] / 255) * size;
    const r = 12 + (h[i * 4 + 5] / 255) * (size / 4);
    shapes.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="${color(i * 3)}" fill-opacity="0.7"/>`);
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="100%" height="100%" fill="${color(27)}"/>${shapes.join("")}</svg>`;
  return { mimeType: "image/svg+xml", data: Buffer.from(svg).toString("base64"), sha256: crypto.createHash("sha256").update(svg).digest("hex") };
}

/**
 * @param {object} o  createProvider 的選項（wallet、chainId、vault、usdc、rpc、price…）
 * @returns {{app: import('express').Express, provider: ReturnType<typeof createProvider>}}
 */
function createApp(o) {
  const provider = createProvider({ description: "Image generation (demo)", ...o });
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", (req, res) => res.json({ status: "ok", provider: provider.address }));
  // 公開的付款設定（是否接受支出委託等）：Gateway 定期讀取，供應商目錄據此標示
  app.get(PAYMENT_INFO_PATH, provider.paymentInfo);

  // 付款中介層必須在 body parser 之前：它要對線上傳送的原始內容驗證 Voucher（並在需要時解密）
  app.post("/v1/images/generate", provider.middleware, (req, res) => {
    const prompt = req.body && typeof req.body.prompt === "string" ? req.body.prompt : "";
    if (!prompt) return res.status(400).json({ error: "prompt is required" }); // 4xx 不計費
    const size = Math.min(1024, Math.max(64, Number(req.body.size) || 256));
    res.json({
      id: crypto.randomUUID(),
      model: "demo-svg-1",
      prompt,
      image: renderImage(prompt, size),
      // exact：每次呼叫各自轉帳，沒有會話的序號與累計金額
      billed:
        req.x402.scheme === "exact"
          ? { payer: req.x402.payer, scheme: "exact", amount: req.x402.price.toString() }
          : { payer: req.x402.payer, seq: req.x402.seq, cumulativeAmount: req.x402.cumulativeAmount.toString() },
    });
  });

  // 示範用：會失敗的端點（5xx 不計費，也不會有票根）
  app.post("/v1/images/fail", provider.middleware, (req, res) => res.status(500).json({ error: "model unavailable" }));

  return { app, provider };
}

async function main() {
  for (const k of ["PROVIDER_KEY", "RPC_URL", "GATEWAY_URL", "VAULT"]) {
    if (!process.env[k]) throw new Error(`${k} is required`);
  }
  const gatewayUrl = process.env.GATEWAY_URL.replace(/\/$/, "");
  // RPC_BATCH_MAX_COUNT=1：有流量限制的公開 RPC 在節流時會讓合併的請求整批失敗
  const rpc = new ethers.JsonRpcProvider(process.env.RPC_URL, undefined, { batchMaxCount: Number(process.env.RPC_BATCH_MAX_COUNT || 100) });
  const chainId = Number((await rpc.getNetwork()).chainId);
  const vault = ethers.getAddress(process.env.VAULT);
  // 收款依據的合約位址以自己的設定與鏈上資料為準
  const usdc = await new ethers.Contract(vault, ["function getUSDCAddress() view returns (address)"], rpc).getUSDCAddress();
  const wallet = new ethers.Wallet(process.env.PROVIDER_KEY);
  const { app, provider } = createApp({
    wallet,
    chainId,
    vault,
    usdc,
    rpc,
    gatewayUrl,
    price: BigInt(process.env.PRICE || "50000"),
    store: new FileStore(process.env.STORE_DIR || ".provider-store"),
    e2eePrivateKey: process.env.E2EE_PRIVATE_KEY || undefined,
    exact: process.env.EXACT_FACILITATOR_URL ? { facilitatorUrl: process.env.EXACT_FACILITATOR_URL } : undefined,
    // DELEGATED_SIGNERS=1：接受支出委託的委託憑證（402 宣告 delegatedSigners，鏈上驗證走委派分支）；預設不接受
    delegatedSigners: process.env.DELEGATED_SIGNERS === "1",
    // 自行結算窗口只有固定的長度（結算寬限期後 2 小時），錯過就收不到款項：由巡檢自動處理，不依賴人工
    autoSettle: process.env.AUTO_SETTLE === "0" ? undefined : { wallet: new ethers.Wallet(process.env.SETTLE_KEY || process.env.PROVIDER_KEY, rpc) },
    logger: (level, msg, extra) => console.error(JSON.stringify({ level, msg, ...extra })),
  });
  provider.reporter.start(15000);
  const port = Number(process.env.PORT || 4021);
  const server = app.listen(port, () => {
    console.log(JSON.stringify({ msg: "demo provider started", port, provider: provider.address, e2eePublicKey: provider.e2eePublicKey, gateway: gatewayUrl }));
  });
  const shutdown = async () => {
    provider.reporter.stop();
    await provider.reporter.tick().catch(() => {});
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(JSON.stringify({ level: "fatal", msg: e.message }));
    process.exit(1);
  });
}

module.exports = { createApp, renderImage };
