#!/usr/bin/env node
// test/testnet/t05-zap.js
// 原子化 Zap 驗收（規格 v3 §14）：真實的 Uniswap v3（SwapRouter02、QuoterV2）、Circle 的 USDC 與 CCTP V2。
// 會送出兩條測試網的真實交易。約需 30～45 分鐘（含 Circle 標準 finality 的證明）。
//
// 前提：同 t04（已部署周邊合約並寫入 Backend/.env）。
//
// 涵蓋：
//   A  跨鏈 Zap（來源鏈；預設 Ethereum Sepolia，--source arbitrumSepolia 可改用 Arbitrum Sepolia）：一筆交易把 ETH 換成 USDC 並經 CCTP 燒毀 → Solver 墊付 → Base Sepolia 的 Vault 入帳 → 報銷
//   B  同鏈 Zap（Base Sepolia）：一筆交易把 ETH 換成 USDC 並存入 Vault
//   過程中確認：報價來自鏈上的 QuoterV2，成交量不低於 minUsdcOut；Router 不留任何代幣；Vault 只收到 USDC。最後三方對帳。
// 測試網的池子價格是任意的，金額依報價換算成約 2 USDC（跨鏈）與約 1 USDC（同鏈）。
// 每一步的交易雜湊、區塊、金額與耗時寫入 test/testnet/evidence/t05-zap.json。可續跑（test/testnet/.state/t05.json）。
//
//   node test/testnet/t05-zap.js [--source arbitrumSepolia]   （續跑紀錄與證據檔依來源鏈分開）

"use strict";

const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, log, saveEvidence, evidenceName, stateName, j } = require("./env");
const { runState, eventually, USDC } = require("./util");
const { shortMessage } = require("../../sdk/common/redact");

const ERC20 = ["function balanceOf(address) view returns (uint256)"];

async function main() {
  const env = await setup();
  const R = runState(stateName("t05"));
  const ev = { destinationChainId: 84532, sourceChainId: env.xc ? env.xc.sourceChainId : null, steps: R.steps };
  try {
    assert.ok(env.routers && env.routers.deposit && env.routers.source, "routers are not configured in Backend/.env");
    const xc = env.xc;
    const user = env.address("user");
    const B = (v) => BigInt(v);

    const cfg = (await env.api("GET", "/zap/config")).body;
    // 本次使用的來源鏈的跨鏈 Zap（多條來源鏈時在 sources[]；舊版 Gateway 只有 source）
    cfg.source = (cfg.sources || []).find((s) => s.chainId === xc.sourceChainId) || (cfg.source && cfg.source.chainId === xc.sourceChainId ? cfg.source : { enabled: false });
    assert.equal(cfg.destination.enabled && cfg.source.enabled, true, j(cfg));
    assert.equal(cfg.destination.mockDex || cfg.source.mockDex, false, "real Uniswap contracts");
    ev.contracts = {
      vault: env.manifest.contracts.vault,
      depositRouter: cfg.destination.router,
      sourceRouter: cfg.source.router,
      uniswap: { baseSepolia: { swapRouter: cfg.destination.swapRouter, quoter: cfg.destination.quoter }, [xc.sourceName]: { swapRouter: cfg.source.swapRouter, quoter: cfg.source.quoter } },
    };
    R.step("config", ev.contracts);

    /** 依報價把 ETH 數量換算成目標的 USDC 數量（測試網池子的價格任意） */
    const quoteFor = async (chainId, targetUsdc, capEth) => {
      const probeIn = ethers.parseEther("0.0001");
      const probe = await env.api("GET", `/zap/quote?chainId=${chainId}&tokenIn=ETH&amountIn=${probeIn}`);
      assert.equal(probe.status, 200, j(probe.body));
      let amountIn = (probeIn * targetUsdc) / BigInt(probe.body.amountOut);
      if (amountIn > capEth) amountIn = capEth;
      const q = await env.api("GET", `/zap/quote?chainId=${chainId}&tokenIn=ETH&amountIn=${amountIn}&slippageBps=100`);
      assert.equal(q.status, 200, j(q.body));
      return q.body;
    };

    await env.sync();
    const start = await R.once("start", async () => ({ vault: await env.chainBalance("user"), ledger: (await env.account("user")).available }));

    // ── A：跨鏈 Zap ──
    const srcUsdc = new ethers.Contract(xc.source.usdc, ERC20, xc.sourceProvider);
    const a = await R.once("A", async () => {
      const q = await quoteFor(xc.sourceChainId, USDC(2), ethers.parseEther("0.02"));
      assert.equal(q.method, "zapAndBurn");
      assert.deepEqual([q.burn.mode, q.burn.maxFee], ["solver", "0"]);
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const router = env.routers.sourceRouter(xc.srcWallet("user"));
      const startedAt = new Date().toISOString();
      const receipt = await env.dependent(() =>
        router.zapAndBurn(q.swaps, q.minUsdcOut, q.deadline, { beneficiary: user, salt, maxFee: q.burn.maxFee, minFinalityThreshold: q.burn.minFinalityThreshold }, { value: q.value })
      );
      return { quote: q, txHash: receipt.hash.toLowerCase(), block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(), startedAt, salt };
    });
    R.step(`A zapAndBurn on ${xc.sourceLabel} (ETH → USDC → CCTP burn, one transaction)`, {
      tx: a.txHash,
      block: a.block,
      gasUsed: a.gasUsed,
      ethIn: a.quote.amountIn,
      quotedUsdc: a.quote.amountOut,
      minUsdcOut: a.quote.minUsdcOut,
      route: a.quote.route,
    });
    assert.equal(await srcUsdc.balanceOf(cfg.source.router), 0n, "the source router keeps no USDC");

    await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.sourceChainId, txHash: a.txHash });
    const fronted = await xc.drive(
      async () => {
        const d = await xc.depositOf(a.txHash);
        return d && (d.status === "FRONTED" || d.status === "COMPLETED") ? d : null;
      },
      { what: "solver fronting of the zap burn" }
    );
    assert.equal(fronted.payer, user);
    assert.equal(fronted.depositor, ethers.getAddress(cfg.source.router));
    assert.ok(fronted.amount >= B(a.quote.minUsdcOut), `burned ${fronted.amount} is at least minUsdcOut ${a.quote.minUsdcOut}`);
    const view = (await env.api("GET", `/crosschain/deposits/${fronted.id}`)).body;
    const creditA = BigInt(view.credit.userAmount);
    R.step("A credited in the Vault", {
      depositId: fronted.id,
      burnedUsdc: fronted.amount.toString(),
      path: view.path,
      creditTx: view.credit.txHash,
      userAmount: creditA.toString(),
      secondsFromStart: Math.round((Date.now() - new Date(a.startedAt).getTime()) / 1000),
    });
    await eventually(() => env.chainBalance("user"), (v) => v === B(start.vault) + creditA, "Vault credit of the cross-chain zap");

    // ── B：同鏈 Zap ──
    const b = await R.once("B", async () => {
      const q = await quoteFor(84532, USDC(1), ethers.parseEther("0.003"));
      assert.equal(q.method, "zapAndDeposit");
      const before = await env.chainBalance("user");
      const receipt = await env.dependent(() => env.routers.depositRouter(env.wallets.user).zapAndDeposit(q.swaps, q.minUsdcOut, q.deadline, user, { value: q.value }));
      return { quote: q, txHash: receipt.hash.toLowerCase(), block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(), before };
    });
    const afterB = await eventually(() => env.chainBalance("user"), (v) => v >= B(b.before) + B(b.quote.minUsdcOut), "Vault credit of the same-chain zap");
    const creditB = afterB - B(b.before);
    R.step("B zapAndDeposit on Base Sepolia (ETH → USDC → Vault, one transaction)", {
      tx: b.txHash,
      block: b.block,
      gasUsed: b.gasUsed,
      ethIn: b.quote.amountIn,
      quotedUsdc: b.quote.amountOut,
      minUsdcOut: b.quote.minUsdcOut,
      creditedUsdc: creditB.toString(),
      route: b.quote.route,
    });
    assert.equal(await env.read.usdc.balanceOf(cfg.destination.router), 0n, "the deposit router keeps no USDC");
    assert.equal(await new ethers.Contract(cfg.destination.weth, ERC20, env.provider).balanceOf(cfg.destination.router), 0n, "the deposit router keeps no WETH");

    // ── 帳本同步 ──
    await env.sync();
    assert.equal((await env.account("user")).available, B(start.ledger) + creditA + creditB, "ledger credits come only from Vault Deposit events");
    R.step("ledger synced", { available: (await env.account("user")).available.toString() });

    // ── A 的 CCTP 報銷 ──
    const done = await xc.drive(
      async () => {
        const d = await xc.depositOf(a.txHash);
        return d && d.status === "COMPLETED" ? d : null;
      },
      { what: "CCTP reimbursement of the zap burn", timeoutMs: 50 * 60 * 1000 }
    );
    R.step("A settled by CCTP", { outcome: done.outcome, settleTx: done.settleTxHash, secondsFromStart: Math.round((Date.now() - new Date(a.startedAt).getTime()) / 1000) });

    await env.sync();
    const rec = await env.assertReconciled(assert);
    R.step("reconciled", { chainMismatches: rec.chainMismatches.length });
    const file = saveEvidence(evidenceName("t05-zap", env), ev);
    log("PASSED", { evidence: file });
  } finally {
    await teardown(env);
  }
}

main().catch((e) => {
  console.error("[t05] FAILED:", shortMessage(e));
  if (process.env.DEBUG) console.error(e);
  process.exit(1);
});
