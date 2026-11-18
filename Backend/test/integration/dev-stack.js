#!/usr/bin/env node
// test/integration/dev-stack.js
// 本機完整環境：anvil＋部署 v3 合約＋Gateway API＋Indexer＋workers，並以真實交易產生示範資料。
// 用於前端串接驗收（TASK-FE-A1～A7、E12）與手動操作。全部是本機測試資源，金鑰為 anvil 公開的預設測試金鑰。
//
// 前提：npm run test:env:up（測試用 PostgreSQL／Redis，只綁 127.0.0.1）
// 啟動：node test/integration/dev-stack.js            （API 於 http://127.0.0.1:3001/v1）
// 前端：NEXT_PUBLIC_API_BASE_URL=http://localhost:3001/v1  NEXT_PUBLIC_CHAIN_ID=31337
//
// 控制端點（只綁 127.0.0.1:3999；驗收時用來製造狀態）：
//   GET /state                         目前位址、區塊與帳本摘要
//   POST /deposit?who=user&amount=N    鏈上入金
//   POST /issue?who=user&cap=N         簽發一張憑證
//   POST /report?id=UUID&amount=N      供應商回報
//   POST /settle                       立即執行一輪結算代送
//   POST /indexer?run=0|1              暫停／恢復 Indexer
//   POST /mining?run=0|1               暫停／恢復出塊
//   POST /gap                          製造一筆死信（入金事件套用失敗）
//   POST /gap/resolve                  排除原因並重試全部死信
//   POST /unstake                      供應商 provider2 發起解質押
//   POST /rpc?down=0|1                 讓 Gateway 的 RPC 中斷／恢復
// 跨鏈入金（DEV_STACK_CROSSCHAIN=1 時啟用：另起一條來源鏈的 anvil 與模擬的 Circle 證明服務）：
//   DEV_STACK_CROSSCHAIN_SOURCES=2 時另起第二條來源鏈（31339、CCTP domain 3），Gateway 以多來源鏈格式設定（規格 v3 §12.10）
//   POST /xc/burn?who=user&amount=N&mode=solver|fast[&source=31339]   在來源鏈燒毀（使用者的動作），回傳來源鏈交易雜湊
//   POST /xc/attest?hold=0|1           讓模擬的 Circle 證明服務暫不／恢復出證明
//   POST /xc/attest?down=0|1           讓證明服務不可用／恢復
//   POST /xc/workers?run=0|1           暫停／恢復跨鏈 worker（來源鏈監看、Solver 墊付、轉送）
//   POST /xc/settle?tx=0x…[&source=31339]  以使用者的錢包自行送出 settle（Gateway 轉送者停機時的退路）
//   POST /shutdown                     乾淨結束
// 結束：Ctrl+C 或 POST /shutdown（會停止 anvil 並刪除本次建立的資料庫）

"use strict";

const http = require("http");
const harness = require("./harness");
const crosschainHarness = require("./crosschain-harness");
const { j } = harness;

const CROSSCHAIN = process.env.DEV_STACK_CROSSCHAIN === "1";
const SECOND_SOURCE = CROSSCHAIN && process.env.DEV_STACK_CROSSCHAIN_SOURCES === "2";
const { setup, teardown } = CROSSCHAIN ? crosschainHarness : harness;

const API_PORT = Number(process.env.DEV_STACK_PORT || 3001);
const CTRL_PORT = Number(process.env.DEV_STACK_CTRL_PORT || 3999);

async function main() {
  const env = await setup({
    port: API_PORT,
    ...(SECOND_SOURCE ? { secondSource: true } : {}),
    env: {
      CORS_ORIGINS: process.env.CORS_ORIGINS || "http://localhost:3000,http://127.0.0.1:3000",
      // 預設與正式相同的限流；自動化檢查會密集輪詢，可用 DEV_STACK_RATE_LIMIT_MULTIPLIER 調高
      RATE_LIMIT_MULTIPLIER: process.env.DEV_STACK_RATE_LIMIT_MULTIPLIER || "1",
    },
  });

  // 建立示範資料期間就要能清理：setup 完成後它自己的清理已取消登記，這裡先登記一個簡單的（刪除資料庫、關閉 Redis），
  // 之後換成完整的（審查第五輪後的第 10 項：原本要等示範資料與控制端點都好了才登記，這段時間按 Ctrl-C 會留下資料庫）
  let unhookEarly = harness.onShutdown(() => teardown(env).catch((e) => console.error("[dev-stack] teardown:", e.message)));

  // ── 示範資料（全部經由真實交易與 API）──
  await env.registerProvider("provider", 500_000000n, "https://api.alpha-llm.example/v1");
  await env.registerProvider("provider2", 150_000000n, "https://inference.beta.example");
  await env.mintAndDeposit("user", 25_000000n);
  await env.sync();
  const t1 = await env.issue("user", "provider", 3_000000n);
  await env.report("provider", t1.res.body.macaroonId, t1.res.body.macaroonIdHash, 1_250000n);
  await env.workers.settlement.runOnce();
  const t2 = await env.issue("user", "provider", 2_000000n);
  await env.report("provider", t2.res.body.macaroonId, t2.res.body.macaroonIdHash, 800000n); // 已回報、尚未上鏈
  await env.issue("user", "provider2", 1_500000n); // 圈存中
  await env.sync();

  if (CROSSCHAIN) {
    await env.xc.fundSolver(1000_000000n);
    await env.sync();
  }

  // ── 背景：出塊、Indexer、workers ──
  const flags = { indexer: true, mining: true, crosschain: CROSSCHAIN };
  const poison = [];
  let busy = false;
  const loop = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (flags.mining) await env.mine(1);
      if (flags.indexer) await env.indexer.tick();
      await env.workers.outbox.runOnce();
      if (CROSSCHAIN) {
        if (flags.mining) for (const s of env.xc.sources) await s.mine(1);
        if (flags.crosschain) {
          await env.xc.workers.watcher.runOnce();
          await env.xc.workers.bot.runOnce();
          await env.xc.workers.relayer.runOnce();
        }
      }
    } catch (e) {
      console.error("[dev-stack] loop:", e.message);
    } finally {
      busy = false;
    }
  }, 1500);
  const slow = setInterval(async () => {
    try {
      await env.workers.expiry.runOnce();
      await env.workers.reclaim.runOnce();
      await env.workers.exitChallenger.runOnce();
    } catch (e) {
      console.error("[dev-stack] workers:", e.message);
    }
  }, 15000);

  const actions = {
    "GET /state": async () => ({
      api: `http://127.0.0.1:${API_PORT}/v1`,
      rpc: env.anvil.rpcUrl,
      chainId: env.config.chain.chainId,
      contracts: env.manifest.contracts,
      accounts: Object.fromEntries(["user", "user2", "provider", "provider2", "other"].map((n) => [n, env.address(n)])),
      head: await env.provider.getBlockNumber(),
      flags,
      indexer: await env.indexerStatus.getStatus(env.prisma),
      user: await env.account("user"),
      provider: await env.account("provider"),
    }),
    "POST /deposit": async (q) => {
      const r = await env.mintAndDeposit(q.get("who") || "user", BigInt(q.get("amount") || "1000000"));
      return { txHash: r.hash, blockNumber: r.blockNumber };
    },
    "POST /issue": async (q) => {
      const t = await env.issue(q.get("who") || "user", q.get("provider") || "provider", BigInt(q.get("cap") || "1000000"), Number(q.get("ttl") || 600));
      return t.res.body;
    },
    "POST /report": async (q) => {
      const t = await env.ticket(q.get("id"));
      const name = t.providerAddress === env.address("provider") ? "provider" : "provider2";
      return (await env.report(name, t.macaroonId, t.macaroonIdHash, BigInt(q.get("amount") || "0"))).body;
    },
    "POST /settle": async () => env.workers.settlement.runOnce(),
    "POST /indexer": async (q) => ((flags.indexer = q.get("run") !== "0"), flags),
    "POST /mining": async (q) => ((flags.mining = q.get("run") !== "0"), flags),
    "POST /gap": async () => {
      const receipt = await env.mintAndDeposit("user", 1_000000n);
      const vault = env.manifest.contracts.vault.toLowerCase();
      const log = receipt.logs.find((l) => l.address.toLowerCase() === vault);
      const row = await env.prisma.onChainTransaction.create({
        data: { txHash: receipt.hash, chainId: env.config.chain.chainId, type: "DEPOSIT", status: "SUCCESS", logIndex: log.index },
      });
      poison.push(row.id);
      return { poisoned: receipt.hash, note: "the Deposit event will be dead-lettered after INDEXER_MAX_ATTEMPTS ticks" };
    },
    "POST /gap/resolve": async () => {
      while (poison.length) await env.prisma.onChainTransaction.deleteMany({ where: { id: poison.pop() } });
      const dead = await env.prisma.processedEvent.findMany({ where: { status: "DEAD" } });
      const out = [];
      for (const d of dead) out.push(await env.indexer.retryDead(d.id));
      return out;
    },
    "POST /unstake": async () => {
      const r = await env.send(env.contracts(env.wallets.provider2).registry.initiateUnstake());
      return { txHash: r.hash };
    },
    "POST /rpc": async (q) => ((env.faults.down = q.get("down") === "1"), { down: env.faults.down }),
  };

  if (CROSSCHAIN) {
    const xc = env.xc;
    actions["GET /xc/state"] = async () => ({
      sourceChainId: xc.SOURCE_CHAIN_ID,
      sourceRpc: xc.source.rpcUrl,
      source: xc.src,
      sources: xc.sources.map((s) => ({ chainId: s.chainId, domain: s.domain, rpc: s.chain.rpcUrl, contracts: s.info })),
      solver: xc.manifest.contracts.solver,
      referenceSolver: xc.solverAddress,
      attestation: { url: xc.iris.url, hold: xc.iris.state.hold, down: xc.iris.state.down },
      workers: flags.crosschain,
      solverInfo: await xc.solver.getSolverInfo(xc.solverAddress).then((r) => ({ liquidity: r.liquidity, pending: r.pending })),
    });
    actions["POST /xc/burn"] = async (q) => {
      const fast = q.get("mode") === "fast";
      const amount = BigInt(q.get("amount") || "10000000");
      const s = xc.sources.find((x) => String(x.chainId) === (q.get("source") || String(xc.SOURCE_CHAIN_ID)));
      if (!s) return { error: "unknown source chain" };
      const b = await s.burn(q.get("who") || "user", amount, {
        minFinalityThreshold: fast ? 1000 : 2000,
        maxFee: fast ? (amount + 9999n) / 10000n : 0n,
      });
      return { txHash: b.txHash, sourceChainId: s.chainId, beneficiary: b.beneficiary, amount: amount.toString() };
    };
    actions["POST /xc/attest"] = async (q) => {
      if (q.has("hold")) xc.iris.state.hold = q.get("hold") === "1";
      if (q.has("down")) xc.iris.state.down = q.get("down") === "1";
      return { hold: xc.iris.state.hold, down: xc.iris.state.down };
    };
    actions["POST /xc/workers"] = async (q) => ((flags.crosschain = q.get("run") !== "0"), flags);
    actions["POST /xc/settle"] = async (q) => {
      const s = xc.sources.find((x) => String(x.chainId) === (q.get("source") || String(xc.SOURCE_CHAIN_ID)));
      if (!s) return { settled: false, reason: "unknown source chain" };
      const proof = await xc.attested(q.get("tx"), s.domain);
      if (!proof || proof.status !== "complete") return { settled: false, reason: "attestation not ready" };
      const r = await env.send(xc.solverAs(q.get("who") || "user").settle(proof.message, proof.attestation));
      return { settled: true, txHash: r.hash };
    };
  }

  const ctrl = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const fn = actions[`${req.method} ${url.pathname}`];
    res.setHeader("content-type", "application/json");
    if (!fn) {
      res.statusCode = 404;
      return res.end(j({ error: "unknown", available: Object.keys(actions) }));
    }
    try {
      res.end(j(await fn(url.searchParams)));
    } catch (e) {
      res.statusCode = 500;
      res.end(j({ error: e.message }));
    }
  });
  await new Promise((r) => ctrl.listen(CTRL_PORT, "127.0.0.1", r));

  console.log(
    j({
      msg: "dev stack ready",
      api: `http://127.0.0.1:${API_PORT}/v1`,
      control: `http://127.0.0.1:${CTRL_PORT}`,
      rpc: env.anvil.rpcUrl,
      chainId: env.config.chain.chainId,
      accounts: { user: env.address("user"), provider: env.address("provider"), provider2: env.address("provider2") },
    })
  );

  // 結束時的清理登記在 harness：收到 SIGINT／SIGTERM 時 harness 先依序執行完清理（停止 workers、刪除本次的資料庫、關閉 Redis），
  // 才結束子行程與這個行程（第五輪審查 V-8：原本 harness 的訊號處理先呼叫 process.exit，這裡的清理來不及執行）
  unhookEarly();
  unhookEarly = () => {};
  harness.onShutdown(async () => {
    clearInterval(loop);
    clearInterval(slow);
    ctrl.closeAllConnections?.();
    ctrl.close();
    await new Promise((r) => setTimeout(r, 1600)); // 等進行中的 worker 迴圈結束
    await teardown(env).catch((e) => console.error("[dev-stack] teardown:", e.message));
    console.log("[dev-stack] stopped (database dropped, Redis closed)");
  });
  // Windows 下背景行程不一定收得到訊號：POST /shutdown 可乾淨結束（停止 anvil、刪除本次的資料庫）
  actions["POST /shutdown"] = async () => {
    setTimeout(() => harness.shutdown(0), 50);
    return { stopping: true };
  };
}

main().catch((e) => {
  console.error("[dev-stack] fatal:", e);
  process.exit(1);
});
