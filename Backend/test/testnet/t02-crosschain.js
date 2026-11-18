#!/usr/bin/env node
// test/testnet/t02-crosschain.js
// 跨鏈入金驗收：來源鏈（預設 Ethereum Sepolia；--source arbitrumSepolia 可改用 Arbitrum Sepolia）→ Base Sepolia，使用 Circle 真實的 CCTP V2 合約與證明服務（sandbox）。
// 會送出兩條測試網的真實交易；約需 25～40 分鐘（標準 finality 的 Circle 證明約 15～20 分鐘）。
//
// 前提：
//   node scripts/testnet/deploy-solver.js && node scripts/testnet/deploy-solver.js --liquidity 25
//   node scripts/testnet/fund.js --chain ethereumSepolia   （或所用的來源鏈，例如 --chain arbitrumSepolia；Solver 須已登記該鏈：deploy-solver.js --add-source）
//   node scripts/testnet/setup-env.js
//
// 涵蓋：
//   A  Solver 墊付（標準 finality）：來源鏈達確認數後 Vault 入帳 → Gateway 帳本同步 → Circle 證明後報銷 Solver
//   B  標準路徑（Circle 快速轉帳，不墊付）：證明後由 Gateway 的轉送者直接入帳
//   C  轉送者停止：使用者自行向 Circle 取得證明並送出 settle；Gateway 恢復後只結案、不重複入帳
//   最後三方對帳。每一步的交易雜湊、區塊、金額與耗時寫入 test/testnet/evidence/t02-crosschain.json。
//
// 可續跑：已送出的燒毀與當時的餘額記在 test/testnet/.state/t02.json（被 git 忽略），中途失敗後重跑會接續，
// 不會重新燒毀。要從頭再跑一輪，先刪除該檔。
// 公開 RPC 由多個節點提供服務，剛上鏈的狀態不一定立刻讀得到：鏈上餘額的斷言一律以 eventually 輪詢。
//
//   node test/testnet/t02-crosschain.js [--source arbitrumSepolia]   （續跑紀錄與證據檔依來源鏈分開）

"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { setup, teardown, log, saveEvidence, evidenceName, stateName, sleep, j } = require("./env");
const { shortMessage, redactUrls } = require("../../sdk/common/redact");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const bps = (amount, rate) => (amount * BigInt(rate)) / 10000n;

const STATE_FILE = path.join(__dirname, ".state", `${stateName("t02")}.json`);
function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { steps: [] };
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
}
function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

async function main() {
  const env = await setup();
  const state = loadState();
  const ev = { destinationChainId: 84532, sourceChainId: null, steps: state.steps };
  const step = (name, data = {}) => {
    if (state.steps.some((s) => s.name === name)) return; // 續跑時不重複記錄
    state.steps.push(JSON.parse(JSON.stringify({ name, at: new Date().toISOString(), ...data }, (_k, v) => (typeof v === "bigint" ? v.toString() : v))));
    saveState(state);
    log(name, data);
  };
  /** 只執行一次並保存結果（字串化的 JSON）；續跑時直接取回 */
  const once = async (key, fn) => {
    if (state[key] === undefined) {
      state[key] = JSON.parse(JSON.stringify(await fn(), (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
      saveState(state);
    }
    return state[key];
  };
  /** 輪詢到讀取結果符合條件（容忍公開 RPC 的讀取落後） */
  const eventually = async (read, ok, what, timeoutMs = 90000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await read();
      if (ok(v)) return v;
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}: last value ${j(v)}`);
      await sleep(3000);
    }
  };
  const secondsSince = (iso) => Math.round((Date.now() - new Date(iso).getTime()) / 1000);

  try {
    assert.ok(env.xc, "cross-chain is not enabled in Backend/.env (run scripts/testnet/setup-env.js after deploying the Solver)");
    const xc = env.xc;
    const cctp = require("../../src/crosschain/cctp");
    ev.contracts = { solver: xc.config.solver, vault: env.manifest.contracts.vault, tokenMessenger: xc.config.tokenMessenger };

    // ── 設定 ──
    const cfg = await env.api("GET", "/crosschain/config");
    assert.equal(cfg.status, 200, j(cfg.body));
    assert.equal(cfg.body.enabled, true);
    assert.equal(cfg.body.mockCctp, false);
    ev.sourceChainId = xc.sourceChainId;
    const srcCfg = cfg.body.sources.find((s) => s.chainId === xc.sourceChainId);
    assert.ok(srcCfg && srcCfg.status === "ok", j(cfg.body.sources));
    assert.equal(cfg.body.destination.domain, 6);
    const { platformFeeBps, solverSpreadBps } = cfg.body.fees;
    const role = await env.read.vault.ROLE_CROSS_CHAIN();
    assert.equal(await env.read.vault.getAuthorizedContract(role), "0x0000000000000000000000000000000000000000", "Vault 沒有授予跨鏈角色");
    step("config", { fees: cfg.body.fees, solver: cfg.body.solver, mockCctp: cfg.body.mockCctp });

    await env.pump();
    const view = async (id) => (await env.api("GET", `/crosschain/deposits/${id}`)).body;
    const solverInfo = async () => {
      const r = await xc.solver.getSolverInfo(xc.solverAddress);
      return { liquidity: r.liquidity, pending: r.pending };
    };

    // ── A：Solver 墊付（標準 finality；Circle 的證明要等來源鏈 finality）──
    const amountA = USDC(5);
    const userAmountA = amountA - bps(amountA, platformFeeBps) - bps(amountA, solverSpreadBps);
    const outlayA = userAmountA + bps(amountA, platformFeeBps);
    const a = await once("A", async () => {
      assert.equal(cfg.body.solver.available, true, j(cfg.body.solver));
      const quote = (await env.api("GET", `/crosschain/quote?amount=${amountA}&sourceChainId=${xc.sourceChainId}`)).body;
      assert.equal(quote.fronted.available, true, j(quote));
      assert.equal(quote.maxFee, "0");
      assert.equal(quote.fronted.userAmount, userAmountA.toString());
      const before = { chain: await env.chainBalance("user"), ledger: (await env.account("user")).available, solver: await solverInfo() };
      const startedAt = new Date().toISOString();
      const burn = await xc.burn("user", amountA);
      return { txHash: burn.txHash, block: burn.receipt.blockNumber, startedAt, before };
    });
    step(`A burn on ${xc.sourceLabel} (standard finality)`, { tx: a.txHash, block: a.block, amount: amountA.toString() });
    const regA = await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.sourceChainId, txHash: a.txHash });
    assert.equal(regA.body.data.length, 1, j(regA.body));
    const idA = regA.body.data[0].id;
    assert.equal(regA.body.data[0].beneficiary, env.address("user"));

    const frontedA = await xc.drive(async () => {
      const d = await xc.depositOf(a.txHash);
      return d.status === "FRONTED" || d.status === "COMPLETED" ? d : null;
    }, { what: "solver fronting (A)", timeoutMs: 10 * 60 * 1000 });
    assert.equal(frontedA.frontSolver, xc.solverAddress);
    await eventually(() => env.chainBalance("user"), (v) => v - BigInt(a.before.chain) === userAmountA, "Vault credited on-chain by the solver (A)");
    step("A fronted by the solver: Vault credited on-chain", {
      tx: frontedA.frontTxHash,
      block: Number(frontedA.frontBlockNumber),
      userAmount: userAmountA.toString(),
      secondsFromBurnStart: secondsSince(a.startedAt),
    });
    assert.equal((await view(idA)).credit.onChain, true);

    // ── B：Circle 快速轉帳，不經 Solver ──
    const amountB = USDC(3);
    const b = await once("B", async () => {
      const quote = (await env.api("GET", `/crosschain/quote?amount=${amountB}&sourceChainId=${xc.sourceChainId}&mode=fast`)).body;
      assert.equal(quote.minFinalityThreshold, 1000);
      assert.equal(quote.fronted.available, false);
      const before = { chain: await env.chainBalance("user2") };
      const startedAt = new Date().toISOString();
      const burn = await xc.burn("user2", amountB, { minFinalityThreshold: 1000, maxFee: BigInt(quote.maxFee) });
      return { txHash: burn.txHash, startedAt, before, maxFee: quote.maxFee, feeSource: quote.fees.cctpFeeSource };
    });
    step(`B burn on ${xc.sourceLabel} (fast transfer)`, { tx: b.txHash, maxFee: b.maxFee, feeSource: b.feeSource });
    const doneB = await xc.drive(async () => {
      const d = await xc.depositOf(b.txHash);
      return d && d.status === "COMPLETED" ? d : null;
    }, { what: "direct deposit after Circle attestation (B)", timeoutMs: 20 * 60 * 1000 });
    assert.equal(doneB.outcome, "DIRECT");
    assert.equal(doneB.frontSkipReason, "FAST_TRANSFER");
    assert.ok(doneB.feeExecuted <= BigInt(b.maxFee));
    const expectedB = amountB - doneB.feeExecuted - bps(amountB, platformFeeBps);
    step("B settled by the Gateway relayer: direct deposit", {
      tx: doneB.settleTxHash,
      cctpFee: doneB.feeExecuted.toString(),
      credited: expectedB.toString(),
      secondsFromBurnStartToSettle: Math.round((doneB.settledAt.getTime() - new Date(b.startedAt).getTime()) / 1000),
    });

    // ── C：轉送者停止，使用者自行完成 ──
    const amountC = USDC(2);
    const c = await once("C", async () => {
      // B 的入帳先確定讀得到，C 的「之前」餘額才正確
      const chainBefore = await eventually(() => env.chainBalance("user2"), (v) => v - BigInt(b.before.chain) === expectedB, "direct deposit visible on-chain (B)");
      const maxFee = BigInt((await env.api("GET", `/crosschain/quote?amount=${amountC}&sourceChainId=${xc.sourceChainId}&mode=fast`)).body.maxFee);
      const senderNonce = await env.provider.getTransactionCount(env.address("sender"));
      const burn = await xc.burn("user2", amountC, { minFinalityThreshold: 1000, maxFee });
      return { txHash: burn.txHash, startedAt: new Date().toISOString(), before: { chain: chainBefore, senderNonce } };
    });
    assert.equal(BigInt(c.before.chain) - BigInt(b.before.chain), expectedB, "minted amount minus the platform fee (B)");
    step(`C burn on ${xc.sourceLabel} (relayer stopped)`, { tx: c.txHash });
    const selfTx = await once("C_settle", async () => {
      // 使用者直接向 Circle 取得訊息與證明（不經 Gateway），以自己的錢包送出
      let proof = null;
      const t0 = Date.now();
      while (!proof) {
        const list = await cctp.fetchMessages(xc.source.domain, c.txHash).catch(() => []);
        proof = list.find((m) => m.complete) || null;
        if (!proof) {
          if (Date.now() - t0 > 20 * 60 * 1000) throw new Error("timeout waiting for Circle attestation (C)");
          await sleep(6000);
        }
      }
      // 這筆訊息若已被接收（上一輪送出後才中斷），不再重送
      const nonce = cctp.parseMessage(proof.message).nonce;
      if (await require("../../src/crosschain").isNonceUsed(nonce)) return { tx: null, alreadyReceived: true };
      const r = await env.dependent(() => xc.solverAs("user2").settle(proof.message, proof.attestation));
      return { tx: r.hash.toLowerCase(), block: r.blockNumber, gasUsed: r.gasUsed.toString() };
    });
    const creditedC = (await eventually(() => env.chainBalance("user2"), (v) => v > BigInt(c.before.chain), "user-settled deposit visible on-chain (C)")) - BigInt(c.before.chain);
    assert.ok(creditedC > 0n && creditedC <= amountC - bps(amountC, platformFeeBps));
    step("C user submitted settle on Base Sepolia", { ...selfTx, credited: creditedC.toString() });
    // 轉送者恢復：不重送；鏡像到達後結案
    const doneC = await xc.drive(async () => {
      const d = await xc.depositOf(c.txHash);
      return d && d.status === "COMPLETED" ? d : null;
    }, { what: "gateway closes the user-settled deposit (C)", timeoutMs: 25 * 60 * 1000 });
    assert.equal(doneC.outcome, "DIRECT");
    if (selfTx.tx) assert.equal(doneC.settleTxHash, selfTx.tx, "closed with the user's transaction, taken from the mirrored event");
    assert.equal((await env.chainBalance("user2")) - BigInt(c.before.chain), creditedC, "credited exactly once");
    assert.equal(creditedC, amountC - doneC.feeExecuted - bps(amountC, platformFeeBps));
    step("C closed by the Gateway from the mirrored event (no second settle)", {
      closedWithTx: doneC.settleTxHash,
      senderTxsDuringC: (await env.provider.getTransactionCount(env.address("sender"))) - c.before.senderNonce,
    });

    // ── A：帳本同步，之後等 Circle 的標準證明並報銷 ──
    const creditedA = await xc.drive(async () => {
      const v = await view(idA);
      return v.credit.ledgerApplied ? v : null;
    }, { what: "ledger applied (A)", timeoutMs: 25 * 60 * 1000 });
    step("A ledger applied by the Indexer", { phase: creditedA.phase, secondsFromBurnStart: secondsSince(a.startedAt) });

    log("waiting for Circle's standard attestation of A (source-chain finality, typically 15-20 minutes)");
    const doneA = await xc.drive(async () => {
      const d = await xc.depositOf(a.txHash);
      return d.status === "COMPLETED" ? d : null;
    }, { what: "solver reimbursement (A)", timeoutMs: 45 * 60 * 1000 });
    assert.equal(doneA.outcome, "REIMBURSED");
    const expectedLiquidity = BigInt(a.before.solver.liquidity) - outlayA + (amountA - doneA.feeExecuted);
    const solverAfter = await eventually(solverInfo, (s) => s.pending === BigInt(a.before.solver.pending) && s.liquidity === expectedLiquidity, "solver reimbursed (A)");
    assert.equal((await env.chainBalance("user")) - BigInt(a.before.chain), userAmountA, "beneficiary is not credited twice");
    step("A solver reimbursed by the CCTP mint", {
      tx: doneA.settleTxHash,
      reimbursed: (amountA - doneA.feeExecuted).toString(),
      solverProfit: (solverAfter.liquidity - BigInt(a.before.solver.liquidity)).toString(),
      secondsFromBurnStart: Math.round((doneA.settledAt.getTime() - new Date(a.startedAt).getTime()) / 1000),
    });

    // ── 結尾：鏡像、API 與三方對帳 ──
    await xc.drive(async () => (await view(idA)).phase === "COMPLETED", { what: "final mirror", timeoutMs: 25 * 60 * 1000 });
    await env.sync();
    const finalA = await view(idA);
    assert.equal(finalA.path, "SOLVER");
    assert.equal(finalA.settlement.outcome, "REIMBURSED");
    assert.equal((await env.account("user")).available - BigInt(a.before.ledger), userAmountA, "ledger credited once by the Vault Deposit event");
    const list = await env.api("GET", `/user/${env.address("user2")}/crosschain/deposits`);
    assert.ok(list.body.data.length >= 2);
    await eventually(
      async () => [await xc.solver.getUnaccounted(), await env.read.usdc.balanceOf(xc.config.solver), await xc.solver.getTotalLiquidity()],
      ([unaccounted, held, total]) => unaccounted === 0n && held === total,
      "solver contract holds exactly the total liquidity"
    );
    const recon = await env.assertReconciled(assert);
    const meta = await env.api("GET", "/meta");
    assert.equal(meta.body.indexer.gaps.count, 0);
    step("final reconciliation clean", { reconciledAtBlock: recon.block, accounts: recon.accounts, watcher: meta.body.crosschain.watcher });

    ev.result = "passed";
  } catch (e) {
    ev.result = "failed";
    ev.error = shortMessage(e);
    throw e;
  } finally {
    const file = saveEvidence(evidenceName("t02-crosschain", env), ev);
    log("evidence written", { file });
    await teardown(env);
  }
}

main().then(
  () => {
    console.log("T02 PASSED");
    process.exit(0);
  },
  (e) => {
    console.error("T02 FAILED:", redactUrls(e.stack || e.message));
    process.exit(1);
  }
);
