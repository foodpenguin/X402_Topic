// T2：反向互通。官方 SDK 的 server middleware（@x402/express）＋官方 facilitator（@x402/core/facilitator，在本行程內，
// 簽名者連到本機 anvil、chainId 設成 84532；只用到 /supported，不送交易）提供：
//   POST /v1/images/generate   只收 exact（Base Sepolia USDC）
//   POST /batch/generate       只收官方 batch-settlement（EVM 綁定，x402BatchSettlement 合約）
//   POST /both/generate        exact ＋ 官方 batch-settlement
// 讓本專案的無頭代理（Backend/sdk/agent）去請求，記錄它的行為：錯誤是否清楚、會不會誤付（簽名、向 Gateway 申請圈存、帶付款標頭重送）。
//
// 代理的 init()（讀 Gateway /meta 與鏈上 Vault）以直接設定欄位略過：這一步與 402 協商無關，而且需要完整的 Gateway。
"use strict";

const path = require("path");
const { spawn } = require("child_process");
const express = require("express");
const { ethers } = require("ethers");
const { createWalletClient, http, publicActions, defineChain } = require("viem");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const { x402Facilitator } = require("@x402/core/facilitator");
const { HTTPFacilitatorClient } = require("@x402/core/server");
const { paymentMiddleware, x402ResourceServer } = require("@x402/express");
const { toFacilitatorEvmSigner } = require("@x402/evm");
const ExactFac = require("@x402/evm/exact/facilitator").ExactEvmScheme;
const ExactSrv = require("@x402/evm/exact/server").ExactEvmScheme;
const BatchFac = require("@x402/evm/batch-settlement/facilitator").BatchSettlementEvmScheme;
const BatchSrv = require("@x402/evm/batch-settlement/server").BatchSettlementEvmScheme;

const L = require("./lib");
const { Agent } = require(path.join(L.BACKEND, "sdk", "agent", "index.js"));

const CHAIN_ID = 84532;
const NETWORK = `eip155:${CHAIN_ID}`;
const ANVIL_KEY0 = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil 公開的預設測試金鑰

function startAnvil(port) {
  return new Promise((resolve, reject) => {
    const p = spawn("anvil", ["--chain-id", String(CHAIN_ID), "--port", String(port), "--host", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"] });
    let done = false;
    p.stdout.on("data", (d) => {
      if (!done && /Listening on/.test(String(d))) {
        done = true;
        resolve(p);
      }
    });
    p.once("exit", (c) => !done && reject(new Error(`anvil exited ${c}`)));
    setTimeout(() => !done && reject(new Error("anvil start timeout")), 20000);
  });
}

async function freePort() {
  const net = require("net");
  return new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => r(port));
    });
  });
}

async function main() {
  const anvilPort = await freePort();
  const anvil = await startAnvil(anvilPort);
  const rpcUrl = `http://127.0.0.1:${anvilPort}`;
  const servers = [];
  try {
    // ── 官方 facilitator（本機） ──
    const chain = defineChain({ id: CHAIN_ID, name: "anvil-84532", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
    const facAccount = privateKeyToAccount(ANVIL_KEY0);
    const viemClient = createWalletClient({ account: facAccount, chain, transport: http(rpcUrl) }).extend(publicActions);
    const facSigner = toFacilitatorEvmSigner({
      address: facAccount.address,
      getCode: (a) => viemClient.getCode(a),
      readContract: (a) => viemClient.readContract({ ...a, args: a.args || [] }),
      verifyTypedData: (a) => viemClient.verifyTypedData(a),
      writeContract: () => {
        throw new Error("interop test: writes are disabled");
      },
      sendTransaction: () => {
        throw new Error("interop test: writes are disabled");
      },
      waitForTransactionReceipt: (a) => viemClient.waitForTransactionReceipt(a),
    });
    const receiverAuthorizer = privateKeyToAccount(generatePrivateKey());
    const facilitator = new x402Facilitator().register(NETWORK, new ExactFac(facSigner, { eip6492AllowedFactories: [] })).register(NETWORK, new BatchFac(facSigner, receiverAuthorizer));
    const facLog = [];
    const facApp = express();
    facApp.use(express.json());
    facApp.get("/supported", (req, res) => {
      facLog.push("GET /supported");
      res.json(facilitator.getSupported());
    });
    facApp.post("/verify", async (req, res) => {
      facLog.push("POST /verify");
      res.json(await facilitator.verify(req.body.paymentPayload, req.body.paymentRequirements));
    });
    facApp.post("/settle", async (req, res) => {
      facLog.push("POST /settle");
      res.json(await facilitator.settle(req.body.paymentPayload, req.body.paymentRequirements));
    });
    const fac = await L.listen(facApp);
    servers.push(fac.server);
    const supported = await (await fetch(`${fac.url}/supported`)).json();
    L.record("2-0", "官方 facilitator（本機）/supported", "OBSERVE", supported);

    // ── 官方 resource server ──
    const payTo = ethers.Wallet.createRandom().address;
    const rs = new x402ResourceServer(new HTTPFacilitatorClient({ url: fac.url }))
      .register(NETWORK, new ExactSrv())
      .register(NETWORK, new BatchSrv(payTo, { withdrawDelay: 900 }));
    const exact = { scheme: "exact", price: "$0.05", network: NETWORK, payTo };
    const batch = { scheme: "batch-settlement", price: "$0.05", network: NETWORK, payTo };
    const app = express();
    app.use(
      paymentMiddleware(
        {
          "POST /v1/images/generate": { accepts: [exact], description: "exact only", mimeType: "application/json" },
          "POST /batch/generate": { accepts: [batch], description: "official batch-settlement only", mimeType: "application/json" },
          "POST /both/generate": { accepts: [exact, batch], description: "exact + official batch-settlement", mimeType: "application/json" },
        },
        rs
      )
    );
    app.post(["/v1/images/generate", "/batch/generate", "/both/generate"], (req, res) => res.json({ ok: true }));
    const srv = await L.listen(app);
    servers.push(srv.server);

    // 官方 server 的 402 長什麼樣
    for (const p of ["/v1/images/generate", "/batch/generate"]) {
      const r = await fetch(srv.url + p, { method: "POST" });
      L.record(`2-1${p === "/batch/generate" ? "b" : "a"}`, `官方 server ${p} 的 402（PAYMENT-REQUIRED 解碼）`, r.status === 402 ? "OBSERVE" : "FAIL", { status: r.status, decoded: L.b64json(r.headers.get("payment-required")), body: await r.text() });
    }

    // ── 本專案的無頭代理 ──
    const gatewayUrl = "http://127.0.0.1:9/v1"; // 不存在：代理若嘗試向 Gateway 申請圈存，會在記錄中出現
    const vault = ethers.Wallet.createRandom().address;
    for (const [id, route] of [
      ["2-2", "/v1/images/generate"],
      ["2-3", "/batch/generate"],
      ["2-4", "/both/generate"],
    ]) {
      const log = [];
      let signCalls = 0;
      const base = ethers.Wallet.createRandom().connect(new ethers.JsonRpcProvider(rpcUrl));
      const wallet = new Proxy(base, {
        get(target, prop) {
          if (prop === "signTypedData" || prop === "signMessage" || prop === "sendTransaction") {
            return (...a) => {
              signCalls++;
              return target[prop](...a);
            };
          }
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const agent = new Agent({ wallet, gatewayUrl, deployment: { vault, registry: ethers.Wallet.createRandom().address }, fetch: L.recordingFetch(log) });
      // 略過 init()（見檔頭）：直接給定部署資訊
      agent.meta = { chainId: CHAIN_ID };
      agent.ctx = { chainId: CHAIN_ID, vault };
      agent.usdc = L.BASE_SEPOLIA_USDC;
      const provider = { address: payTo, endpointUrl: srv.url, pubKey: null, stakeAmount: 0n, isActive: true };
      let err = null;
      let out = null;
      try {
        out = await agent.call(provider, route, { body: { prompt: "x" } });
      } catch (e) {
        err = { code: e.code, message: e.message };
      }
      const toGateway = log.filter((l) => l.url.startsWith(gatewayUrl));
      const paid = log.some((l) => l.paymentSignature);
      L.record(
        id,
        `本專案代理 → 官方 server ${route}：拒絕且不誤付（不簽名、不向 Gateway 申請圈存、不帶付款標頭）`,
        err && !paid && toGateway.length === 0 && signCalls === 0 ? "PASS" : "FAIL",
        { error: err, status: out && out.status, requests: log, signCalls, events: agent.events.map((e) => e.step) }
      );
    }
    L.record("2-5", "官方 facilitator 被呼叫的端點（server 啟動時的同步）", "OBSERVE", facLog);
  } finally {
    for (const s of servers) await L.close(s);
    anvil.kill("SIGTERM");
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
