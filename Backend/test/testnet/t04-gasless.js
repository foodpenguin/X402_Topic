#!/usr/bin/env node
// test/testnet/t04-gasless.js
// Gasless 代送驗收（規格 v3 §13）：Base Sepolia 與來源鏈（預設 Ethereum Sepolia；--source arbitrumSepolia 可改用 Arbitrum Sepolia），
// 使用 Circle 真實的 USDC（EIP-3009）與 CCTP V2。
// 會送出兩條測試網的真實交易（全部由代送者送出；使用者帳戶只簽名）。約需 35～50 分鐘（含 Circle 標準 finality 的證明）。
//
// 前提：
//   node scripts/testnet/deploy-routers.js && node scripts/testnet/setup-env.js
//   node scripts/testnet/fund.js && node scripts/testnet/fund.js --chain ethereumSepolia   （或所用的來源鏈；代送者在兩條鏈都要有 gas）
//
// 涵蓋：
//   A  代送入金（Base Sepolia）：使用者簽 EIP-3009 授權 → 代送者送出 → Vault 入帳（扣手續費）→ Gateway 帳本同步
//   B  代送跨鏈燒毀（來源鏈）：同上，在來源鏈燒毀 → Solver 墊付 → Vault 入帳 → CCTP 報銷
//   C  代送出金：帳戶簽出金請求 → Gateway 以 userWithdrawFor 送出 → 款項到帳戶錢包
//   過程中確認：竄改手續費的請求被拒；使用者帳戶在兩條鏈上都沒有送出任何交易；手續費歸代送者。最後三方對帳。
// 每一步的交易雜湊、區塊、金額與耗時寫入 test/testnet/evidence/t04-gasless.json。
// 可續跑（test/testnet/.state/t04.json）。
//
//   node test/testnet/t04-gasless.js [--source arbitrumSepolia]   （續跑紀錄與證據檔依來源鏈分開）

"use strict";

const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { setup, teardown, log, saveEvidence, evidenceName, stateName, sleep, j } = require("./env");
const { runState, eventually, USDC } = require("./util");
const { shortMessage } = require("../../sdk/common/redact");

const coder = ethers.AbiCoder.defaultAbiCoder();
const ERC20 = ["function balanceOf(address) view returns (uint256)"];

async function main() {
  const env = await setup();
  const R = runState(stateName("t04"));
  const ev = { destinationChainId: 84532, sourceChainId: env.xc ? env.xc.sourceChainId : null, steps: R.steps };
  try {
    assert.ok(env.routers && env.config.gasless.enabled, "gasless is not enabled in Backend/.env (deploy the routers, then run scripts/testnet/setup-env.js)");
    const xc = env.xc;
    const user = env.address("user");
    const relayer = env.address("sender");
    const srcUsdc = new ethers.Contract(xc.source.usdc, ERC20, xc.sourceProvider);

    const cfg = (await env.api("GET", "/gasless/config")).body;
    // 本次使用的來源鏈的代送燒毀設定（多條來源鏈時在 burns[]；舊版 Gateway 只有 burn）
    cfg.burn = (cfg.burns || []).find((b) => b.chainId === xc.sourceChainId) || (cfg.burn && cfg.burn.chainId === xc.sourceChainId ? cfg.burn : { enabled: false });
    assert.equal(cfg.deposit.enabled && cfg.burn.enabled && cfg.withdraw.enabled, true, j(cfg));
    assert.equal(cfg.deposit.relayer, relayer);
    assert.equal(cfg.deposit.feeRecipient, relayer, "the fee recipient is bound into the signed nonce");
    assert.ok(cfg.deposit.usdcDomain && cfg.burn.usdcDomain, "USDC domains were verified against DOMAIN_SEPARATOR at startup");
    for (const role of ["ROLE_PAYMENT_GATEWAY", "ROLE_CROSS_CHAIN"]) {
      assert.equal(await env.read.vault.getAuthorizedContract(await env.read.vault[role]()), ethers.ZeroAddress, `${role} 沒有被授予`);
    }
    ev.contracts = { vault: env.manifest.contracts.vault, depositRouter: cfg.deposit.router, sourceRouter: cfg.burn.router, solver: cfg.burn.solver };
    R.step("config", { deposit: { router: cfg.deposit.router, minFee: cfg.deposit.minFee, usdcDomain: cfg.deposit.usdcDomain }, burn: { router: cfg.burn.router, minFee: cfg.burn.minFee, usdcDomain: cfg.burn.usdcDomain }, relayer });

    const sign = (domain, router, value, validBefore, nonce) =>
      env.wallets.user.signTypedData(domain, cfg.authorization.types, { from: user, to: router, value, validAfter: 0, validBefore, nonce });
    const request = async (id) => (await env.api("GET", `/gasless/requests/${id}`)).body;
    /** 驅動代送者，直到請求在鏈上生效 */
    const relay = async (id, what) => {
      const end = Date.now() + 10 * 60 * 1000;
      for (;;) {
        await env.gaslessWorker.runOnce();
        const r = await request(id);
        if (r.status === "CONFIRMED") return r;
        if (["FAILED", "EXPIRED", "CANCELLED"].includes(r.status)) throw new Error(`${what}: relay ${r.status}: ${r.lastError}`);
        if (Date.now() > end) throw new Error(`${what}: relay timeout, last ${j(r)}`);
        await sleep(4000);
      }
    };
    const snapshot = async () => ({
      wallet: await env.read.usdc.balanceOf(user),
      vault: await env.chainBalance("user"),
      relayerUsdc: await env.read.usdc.balanceOf(relayer),
      nonce: await env.provider.getTransactionCount(user),
      ledger: (await env.account("user")).available,
      srcWallet: await srcUsdc.balanceOf(user),
      srcRelayerUsdc: await srcUsdc.balanceOf(relayer),
      srcNonce: await xc.sourceProvider.getTransactionCount(user),
    });

    await env.sync();
    const start = await R.once("start", snapshot);
    const B = (v) => BigInt(v);

    // ── A：代送入金 ──
    const amountA = USDC(2);
    const feeA = BigInt(cfg.deposit.minFee);
    const a = await R.once("A", async () => {
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const validBefore = (await env.provider.getBlock("latest")).timestamp + 3600;
      const d = cfg.deposit;
      const nonce = ethers.keccak256(coder.encode(d.nonce.types, [d.nonce.tag, d.chainId, d.router, user, feeA, d.feeRecipient, salt]));
      const body = { from: user, beneficiary: user, amount: amountA.toString(), fee: feeA.toString(), validAfter: "0", validBefore: String(validBefore), salt, signature: await sign(d.usdcDomain, d.router, amountA, validBefore, nonce) };
      // 代送者想多收手續費：簽名不符，API 拒絕
      const tampered = await env.api("POST", "/gasless/deposit", { ...body, fee: (feeA + 1000n).toString() });
      assert.deepEqual([tampered.status, tampered.body.code], [400, 40013], j(tampered.body));
      const submittedAt = new Date().toISOString();
      const res = await env.api("POST", "/gasless/deposit", body);
      assert.equal(res.status, 200, j(res.body));
      return { id: res.body.id, nonce, submittedAt };
    });
    const ra = await relay(a.id, "A");
    R.step("A gasless deposit confirmed on Base Sepolia", { tx: ra.txHash, block: ra.blockNumber, amount: amountA.toString(), fee: feeA.toString(), relayer: ra.relayer, secondsFromSubmit: ra.confirmedAt - Math.floor(new Date(a.submittedAt).getTime() / 1000) });
    assert.equal(ra.relayer, relayer);
    await eventually(() => env.chainBalance("user"), (v) => v === B(start.vault) + amountA - feeA, "Vault credit of the gasless deposit");
    await eventually(() => env.read.usdc.balanceOf(relayer), (v) => v === B(start.relayerUsdc) + feeA, "relayer fee");
    assert.equal(await env.read.usdc.balanceOf(cfg.deposit.router), 0n, "the router keeps nothing");

    // ── B：代送跨鏈燒毀 ──
    const amountB = USDC(3);
    const feeB = BigInt(cfg.burn.minFee);
    const b = await R.once("B", async () => {
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const validBefore = (await xc.sourceProvider.getBlock("latest")).timestamp + 3600;
      const d = cfg.burn;
      const nonce = ethers.keccak256(
        coder.encode(d.nonce.types, [d.nonce.tag, d.chainId, d.router, user, feeB, d.feeRecipient, 0n, d.finality.standard, salt])
      );
      const body = { sourceChainId: xc.sourceChainId, from: user, beneficiary: user, amount: amountB.toString(), fee: feeB.toString(), validBefore: String(validBefore), salt, maxFee: "0", minFinalityThreshold: d.finality.standard, signature: await sign(d.usdcDomain, d.router, amountB, validBefore, nonce) };
      const tampered = await env.api("POST", "/gasless/burn", { ...body, beneficiary: relayer });
      assert.deepEqual([tampered.status, tampered.body.code], [400, 40013], j(tampered.body));
      const submittedAt = new Date().toISOString();
      const res = await env.api("POST", "/gasless/burn", body);
      assert.equal(res.status, 200, j(res.body));
      return { id: res.body.id, submittedAt };
    });
    const rb = await relay(b.id, "B");
    R.step(`B gasless burn confirmed on ${xc.sourceLabel}`, { tx: rb.txHash, block: rb.blockNumber, amount: amountB.toString(), fee: feeB.toString(), relayer: rb.relayer, hookSalt: rb.burn.hookSalt });
    await eventually(() => srcUsdc.balanceOf(relayer), (v) => v === B(start.srcRelayerUsdc) + feeB, "source-chain relayer fee");
    await eventually(() => srcUsdc.balanceOf(user), (v) => v === B(start.srcWallet) - amountB, "source-chain wallet debit");
    assert.equal(await srcUsdc.balanceOf(cfg.burn.router), 0n, "the source router keeps nothing");

    await env.api("POST", "/crosschain/deposits", { sourceChainId: xc.sourceChainId, txHash: rb.txHash });
    const fronted = await xc.drive(
      async () => {
        const d = await xc.depositOf(rb.txHash);
        return d && (d.status === "FRONTED" || d.status === "COMPLETED") ? d : null;
      },
      { what: "solver fronting of the relayed burn" }
    );
    assert.equal(fronted.payer, user, "the payer is taken from the router's event");
    assert.equal(fronted.depositor, ethers.getAddress(cfg.burn.router));
    assert.equal(fronted.amount, amountB - feeB);
    const view = (await env.api("GET", `/crosschain/deposits/${fronted.id}`)).body;
    const creditB = BigInt(view.credit.userAmount);
    R.step("B credited in the Vault", { depositId: fronted.id, path: view.path, creditTx: view.credit.txHash, userAmount: creditB.toString(), secondsFromSubmit: Math.round((Date.now() - new Date(b.submittedAt).getTime()) / 1000) });
    await eventually(() => env.chainBalance("user"), (v) => v === B(start.vault) + amountA - feeA + creditB, "Vault credit of the relayed burn");

    // ── 帳本同步（Indexer 依 safe 區塊套用 Deposit 事件）──
    await env.sync();
    assert.equal((await env.account("user")).available, B(start.ledger) + amountA - feeA + creditB, "ledger credits come only from Vault Deposit events");
    assert.equal((await request(a.id)).credit.ledgerApplied, true);
    R.step("ledger synced", { available: (await env.account("user")).available.toString() });

    // ── C：代送出金 ──
    const amountC = USDC(1);
    const c = await R.once("C", async () => {
      const timestamp = env.clock.nowSec();
      const signature = await env.wallets.user.signTypedData(env.eip712.domain(), env.eip712.WITHDRAW_REQUEST_TYPES, { account: user, amount: amountC, timestamp: BigInt(timestamp) });
      const res = await env.api("POST", `/user/${user}/withdraw`, { amount: amountC.toString(), timestamp, signature, relay: true });
      assert.equal(res.status, 200, j(res.body));
      assert.equal(res.body.relay.status, "QUEUED");
      return { requestId: res.body.relay.requestId, withdrawalId: res.body.withdrawalId, nonce: res.body.nonce, submittedAt: new Date().toISOString() };
    });
    const rc = await relay(c.requestId, "C");
    R.step("C relayed withdrawal confirmed", { tx: rc.txHash, block: rc.blockNumber, amount: amountC.toString(), relayer: rc.relayer, secondsFromSubmit: rc.confirmedAt - Math.floor(new Date(c.submittedAt).getTime() / 1000) });
    await eventually(() => env.read.usdc.balanceOf(user), (v) => v === B(start.wallet) - amountA + amountC, "wallet receives the withdrawal in full");
    assert.equal(await env.read.usdc.balanceOf(relayer), B(start.relayerUsdc) + feeA, "relayed withdrawals are free");

    // 使用者帳戶在兩條鏈上都沒有送出任何交易
    assert.equal(await env.provider.getTransactionCount(user), start.nonce, "no transaction from the user on Base Sepolia");
    assert.equal(await xc.sourceProvider.getTransactionCount(user), start.srcNonce, `no transaction from the user on ${xc.sourceLabel}`);
    R.step("user sent no transaction on either chain", { baseNonce: start.nonce, sepoliaNonce: start.srcNonce });

    // ── B 的 CCTP 報銷（Circle 標準 finality 的證明約 15～20 分鐘）──
    const done = await xc.drive(
      async () => {
        const d = await xc.depositOf(rb.txHash);
        return d && d.status === "COMPLETED" ? d : null;
      },
      { what: "CCTP reimbursement of the relayed burn", timeoutMs: 50 * 60 * 1000 }
    );
    R.step("B settled by CCTP", { outcome: done.outcome, settleTx: done.settleTxHash, secondsFromSubmit: Math.round((Date.now() - new Date(b.submittedAt).getTime()) / 1000) });

    await env.sync();
    const w = await env.prisma.withdrawal.findUnique({ where: { id: c.withdrawalId } });
    assert.equal(w.status, "USED", "the withdrawal is closed by the Indexer from the Withdrawn event");
    assert.equal((await request(c.requestId)).withdrawal.txHash, rc.txHash);
    const acct = await env.account("user");
    assert.equal(acct.available, B(start.ledger) + amountA - feeA + creditB - amountC);
    assert.equal(acct.withdrawPending, 0n);
    const rec = await env.assertReconciled(assert);
    R.step("reconciled", { chainMismatches: rec.chainMismatches.length, available: acct.available.toString() });

    const file = saveEvidence(evidenceName("t04-gasless", env), ev);
    log("PASSED", { evidence: file });
  } finally {
    await teardown(env);
  }
}

main().catch((e) => {
  console.error("[t04] FAILED:", shortMessage(e));
  if (process.env.DEBUG) console.error(e);
  process.exit(1);
});
