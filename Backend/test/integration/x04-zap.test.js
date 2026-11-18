// X04：原子化 Zap（規格 v3 §14）
//
// 兩條真實的 anvil ＋ PostgreSQL ＋ Redis。Uniswap 以固定匯率的模擬合約代替（1 WETH = 2,000 USDC、1 TKN = 2 USDC；
// 介面與 SwapRouter02／QuoterV2 相同），與真實 Uniswap 的相容性由 foundry 的 fork 測試驗證。Gateway 的程式沒有 mock。
//
// 驗證的性質：
//   - 單筆交易完成「換幣 → 入金」（同鏈）或「換幣 → CCTP 燒毀」（跨鏈）；交易由使用者自己送出，Gateway 只報價
//   - 報價的參數可直接帶入 Router；成交量低於 minUsdcOut 時整筆 revert，不會留下半完成的狀態
//   - Vault 仍只持有 USDC；入帳只來自 Vault 的 Deposit 事件；Router 在交易之間不留任何代幣
//   - 經 Router 的跨鏈燒毀與一般跨鏈入金走同一條路（Solver 墊付、CCTP 報銷），付款人記為實際送出交易的人

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ethers } = require("ethers");
const { j } = require("./harness");
const { setup, teardown } = require("./crosschain-harness");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const ETH = (s) => ethers.parseEther(s);
const newSalt = () => ethers.hexlify(crypto.randomBytes(32));

let env;
let xc;
let cfg;
let dest; // 目標鏈的位址
let src; // 來源鏈的位址

before(async () => {
  env = await setup({ routers: true });
  xc = env.xc;
  await xc.fundSolver(USDC(1000));
  await env.sync();
  cfg = (await env.api("GET", "/zap/config")).body;
  dest = xc.routers.deposit;
  src = xc.routers.source;
});
after(async () => teardown(env));

const quote = (params) => env.api("GET", `/zap/quote?${new URLSearchParams(params)}`);
const depositRouter = (name) => xc.routers.depositRouter(env.wallets[name]);
const sourceRouter = (name) => xc.routers.sourceRouter(xc.srcWallet(name));
const burnParams = (q, beneficiary, salt = newSalt()) => ({
  beneficiary,
  salt,
  maxFee: q.burn.maxFee,
  minFinalityThreshold: q.burn.minFinalityThreshold,
});

/** 來源鏈監看 → Solver 墊付 → 轉送，各跑一輪 */
async function crossChainRound() {
  await xc.mineSource(2);
  return {
    watcher: await xc.workers.watcher.runOnce(),
    bot: await xc.workers.bot.runOnce(),
    relayer: await xc.workers.relayer.runOnce(),
  };
}

test("設定：兩條鏈的 Router 與 Uniswap 位址；列出的代幣只是常用清單", async () => {
  assert.equal(cfg.destination.enabled, true, j(cfg));
  assert.equal(cfg.destination.chainId, 31337);
  assert.equal(cfg.destination.router, ethers.getAddress(dest.depositRouter));
  assert.equal(cfg.destination.method, "zapAndDeposit");
  assert.equal(cfg.destination.usdc, ethers.getAddress(env.manifest.contracts.usdc));
  assert.equal(cfg.destination.quotable, true);
  assert.deepEqual(
    cfg.destination.tokens.map((t) => t.symbol),
    ["ETH", "WETH", "TKN"]
  );
  assert.equal(cfg.source.enabled, true);
  assert.equal(cfg.source.chainId, xc.SOURCE_CHAIN_ID);
  assert.equal(cfg.source.router, ethers.getAddress(src.sourceRouter));
  assert.equal(cfg.source.method, "zapAndBurn");
  assert.equal(cfg.defaultSlippageBps, 50);

  const meta = (await env.api("GET", "/meta")).body;
  assert.deepEqual(meta.zap, { destination: true, source: true, sourceChainIds: [xc.SOURCE_CHAIN_ID] });
  // Router 的不可變參數與設定一致（啟動時也核對過）
  assert.equal(await xc.routers.depositRouter().vault(), ethers.getAddress(env.manifest.contracts.vault));
  assert.equal(await xc.routers.sourceRouter().destinationSolver(), ethers.zeroPadValue(xc.manifest.contracts.solver, 32).toLowerCase());
});

test("同鏈 Zap（ETH）：依報價送出一筆交易，Vault 入帳 USDC；帳本在 Indexer 套用後才增加", async () => {
  const user = env.address("user");
  const q = await quote({ chainId: 31337, tokenIn: "ETH", amountIn: ETH("0.01").toString() });
  assert.equal(q.status, 200, j(q.body));
  assert.equal(q.body.kind, "deposit");
  assert.equal(q.body.method, "zapAndDeposit");
  assert.equal(q.body.native, true);
  assert.equal(q.body.amountOut, USDC(20).toString());
  assert.equal(q.body.minUsdcOut, ((USDC(20) * 9950n) / 10000n).toString());
  assert.deepEqual(q.body.route.tokens, [ethers.getAddress(dest.weth), ethers.getAddress(dest.usdc)]);
  assert.equal(q.body.route.hops, 1);
  assert.equal(q.body.value, ETH("0.01").toString());
  assert.equal(q.body.approval, null);
  assert.equal(q.body.burn, undefined);

  const before = { vault: await env.chainBalance("user"), ledger: (await env.account("user")).available, eth: await env.provider.getBalance(user) };
  const receipt = await env.send(depositRouter("user").zapAndDeposit(q.body.swaps, q.body.minUsdcOut, q.body.deadline, user, { value: q.body.value }));

  assert.equal((await env.chainBalance("user")) - before.vault, USDC(20), "the Vault is credited in USDC");
  assert.ok(before.eth - (await env.provider.getBalance(user)) >= ETH("0.01"), "the user paid in ETH");
  const usdc = env.read.usdc;
  assert.equal(await usdc.balanceOf(dest.depositRouter), 0n, "the router keeps no USDC");
  assert.equal(await xc.routers.destToken(dest.weth).balanceOf(dest.depositRouter), 0n, "the router keeps no WETH");
  assert.equal(await env.provider.getBalance(dest.depositRouter), 0n, "the router keeps no ETH");

  // 入帳只來自 Vault 的 Deposit 事件
  assert.equal((await env.account("user")).available, before.ledger);
  await env.sync();
  assert.equal((await env.account("user")).available - before.ledger, USDC(20));
  const tx = await env.prisma.onChainTransaction.findFirst({ where: { txHash: receipt.hash.toLowerCase(), type: "DEPOSIT" } });
  assert.equal(tx.userAddress, user);
});

test("同鏈 Zap（ERC-20）：授權恰好的金額後換幣入金；受益人可以不是付款人", async () => {
  const user = env.address("user");
  const tkn = xc.routers.destToken(dest.testToken, env.wallets.user);
  const amountIn = ETH("10"); // 10 TKN = 20 USDC
  await env.send(tkn.mint(user, amountIn));

  const q = await quote({ chainId: 31337, tokenIn: dest.testToken, amountIn: amountIn.toString(), slippageBps: 100 });
  assert.equal(q.status, 200, j(q.body));
  assert.equal(q.body.native, false);
  assert.equal(q.body.amountOut, USDC(20).toString());
  assert.equal(q.body.minUsdcOut, USDC(19.8).toString());
  assert.equal(q.body.value, "0");
  assert.deepEqual(q.body.approval, { token: ethers.getAddress(dest.testToken), spender: ethers.getAddress(dest.depositRouter), amount: amountIn.toString() });

  const before = await env.chainBalance("user2");
  // 沒有授權時無法執行
  await assert.rejects(depositRouter("user").zapAndDeposit.staticCall(q.body.swaps, q.body.minUsdcOut, q.body.deadline, env.address("user2")));
  await env.send(tkn.approve(q.body.approval.spender, q.body.approval.amount));
  await env.send(depositRouter("user").zapAndDeposit(q.body.swaps, q.body.minUsdcOut, q.body.deadline, env.address("user2")));

  assert.equal((await env.chainBalance("user2")) - before, USDC(20));
  assert.equal(await tkn.balanceOf(user), 0n);
  assert.equal(await tkn.balanceOf(dest.depositRouter), 0n);
  assert.equal(await tkn.allowance(user, dest.depositRouter), 0n, "the exact allowance was consumed");
  await env.sync();
});

test("滑價保護：價格在報價後變差到超過容許範圍時整筆 revert，沒有任何入帳", async () => {
  const user = env.address("user");
  const q = await quote({ chainId: 31337, tokenIn: "ETH", amountIn: ETH("0.01").toString() });
  const before = { vault: await env.chainBalance("user"), eth: await env.provider.getBalance(user) };
  const dex = xc.routers.destDex(env.wallets.owner);
  const rate = await dex.rate(dest.weth, dest.usdc);

  await env.send(dex.setRate(dest.weth, dest.usdc, (rate * 98n) / 100n)); // 跌 2%，容許 0.5%
  try {
    await assert.rejects(
      depositRouter("user").zapAndDeposit.staticCall(q.body.swaps, q.body.minUsdcOut, q.body.deadline, user, { value: q.body.value }),
      (e) => e.revert?.name === "Router__InsufficientOutput" || /Too little received/.test(e.message)
    );
    // 新的報價反映新的價格
    const q2 = await quote({ chainId: 31337, tokenIn: "ETH", amountIn: ETH("0.01").toString() });
    assert.equal(q2.body.amountOut, USDC(19.6).toString());
  } finally {
    await env.send(dex.setRate(dest.weth, dest.usdc, rate));
  }
  assert.equal(await env.chainBalance("user"), before.vault);
  assert.equal(await env.provider.getBalance(user), before.eth, "a simulated revert costs nothing");

  // 期限已過的報價不能使用
  await assert.rejects(depositRouter("user").zapAndDeposit.staticCall(q.body.swaps, q.body.minUsdcOut, 1, user, { value: q.body.value }));
});

test("路徑檢查：終點不是 USDC、起點與輸入代幣不符、附帶的 ETH 與輸入不符，Router 都拒絕", async () => {
  const user = env.address("user");
  const amountIn = ETH("0.01");
  const pack = (a, b) => ethers.solidityPacked(["address", "uint24", "address"], [a, 500, b]);
  const call = (swaps, value) => depositRouter("user").zapAndDeposit.staticCall(swaps, 1, 2n ** 32n, user, { value });

  // 換成別的代幣（想把 Router 當成一般的換幣工具，或讓 Vault 收到非 USDC）
  await assert.rejects(call([{ tokenIn: ethers.ZeroAddress, amountIn, path: pack(dest.weth, dest.testToken) }], amountIn));
  // 路徑起點不是輸入代幣
  await assert.rejects(call([{ tokenIn: ethers.ZeroAddress, amountIn, path: pack(dest.testToken, dest.usdc) }], amountIn));
  // msg.value 與 ETH 輸入不符
  await assert.rejects(call([{ tokenIn: ethers.ZeroAddress, amountIn, path: pack(dest.weth, dest.usdc) }], amountIn - 1n));
  await assert.rejects(call([{ tokenIn: ethers.ZeroAddress, amountIn, path: pack(dest.weth, dest.usdc) }], amountIn + 1n));
  // 沒有任何輸入
  await assert.rejects(call([], 0n));
  // 對照：正確的參數可以執行
  assert.equal(await call([{ tokenIn: ethers.ZeroAddress, amountIn, path: pack(dest.weth, dest.usdc) }], amountIn), USDC(20));
});

test("跨鏈 Zap（ETH）：來源鏈一筆交易完成換幣與燒毀；Solver 墊付後 Vault 入帳，付款人記為使用者", async () => {
  const user = env.address("user");
  const q = await quote({ chainId: xc.SOURCE_CHAIN_ID, tokenIn: "ETH", amountIn: ETH("0.025").toString() });
  assert.equal(q.status, 200, j(q.body));
  assert.equal(q.body.kind, "burn");
  assert.equal(q.body.method, "zapAndBurn");
  assert.equal(q.body.router, ethers.getAddress(src.sourceRouter));
  assert.equal(q.body.amountOut, USDC(50).toString());
  assert.deepEqual(q.body.burn, { mode: "solver", minFinalityThreshold: 2000, maxFee: "0", destinationChainId: 31337 });

  const before = { vault: await env.chainBalance("user"), ledger: (await env.account("user")).available };
  const salt = newSalt();
  const receipt = await env.send(
    sourceRouter("user").zapAndBurn(q.body.swaps, q.body.minUsdcOut, q.body.deadline, burnParams(q.body, user, salt), { value: q.body.value })
  );
  assert.equal(await xc.srcUsdc.balanceOf(src.sourceRouter), 0n, "the router keeps no USDC on the source chain");
  assert.equal(await xc.routers.srcToken(src.weth).balanceOf(src.sourceRouter), 0n);

  const round = await crossChainRound();
  assert.equal(round.watcher.found, 1, j(round));
  assert.equal(round.bot.fronted, 1, j(round));
  assert.equal(round.relayer.settled, 1, j(round));

  const d = await xc.depositOf(receipt.hash);
  assert.equal(d.depositor, ethers.getAddress(src.sourceRouter));
  assert.equal(d.payer, user);
  assert.equal(d.beneficiary, user);
  assert.equal(d.amount, USDC(50), "the burned amount is exactly what the swap produced");
  assert.equal(d.salt, (await xc.routers.sourceRouter().hookSaltOf(user, salt)).toLowerCase());
  assert.deepEqual([d.status, d.outcome], ["COMPLETED", "REIMBURSED"]);

  const view = (await env.api("GET", `/crosschain/deposits/${d.id}`)).body;
  assert.equal(view.payer, user);
  assert.equal((await env.chainBalance("user")) - before.vault, BigInt(view.credit.userAmount));
  await env.sync();
  assert.equal((await env.account("user")).available - before.ledger, BigInt(view.credit.userAmount));
  assert.equal((await env.api("GET", `/crosschain/deposits/${d.id}`)).body.phase, "COMPLETED");
});

test("跨鏈 Zap：已經是 USDC 時不換幣（路徑為空）；快速模式的報價帶有 Circle 的費用上限", async () => {
  const user = env.address("user");
  const amount = USDC(10);
  await env.send(xc.srcUsdcAs("owner").mint(user, amount));

  const q = await quote({ chainId: xc.SOURCE_CHAIN_ID, tokenIn: src.usdc, amountIn: amount.toString() });
  assert.equal(q.status, 200, j(q.body));
  assert.deepEqual([q.body.route.path, q.body.route.hops, q.body.amountOut], ["0x", 0, amount.toString()]);

  const before = await env.chainBalance("user");
  await env.send(xc.srcUsdcAs("user").approve(q.body.approval.spender, q.body.approval.amount));
  const receipt = await env.send(sourceRouter("user").zapAndBurn(q.body.swaps, q.body.minUsdcOut, q.body.deadline, burnParams(q.body, user)));
  const round = await crossChainRound();
  assert.equal(round.bot.fronted, 1, j(round));
  const d = await xc.depositOf(receipt.hash);
  assert.deepEqual([d.amount, d.payer, d.status], [amount, user, "COMPLETED"]);
  assert.ok((await env.chainBalance("user")) > before);
  await env.sync();

  const fast = await quote({ chainId: xc.SOURCE_CHAIN_ID, tokenIn: "ETH", amountIn: ETH("0.025").toString(), mode: "fast" });
  assert.equal(fast.status, 200, j(fast.body));
  assert.equal(fast.body.burn.minFinalityThreshold, 1000);
  // 1 bps of 50 USDC = 5000，加 2% 餘量與 1 個最小單位
  assert.equal(fast.body.burn.maxFee, "5101");
});

test("報價的錯誤情況：沒有池子、不支援的鏈、參數格式", async () => {
  const base = { chainId: 31337, tokenIn: "ETH", amountIn: ETH("0.01").toString() };
  let r = await quote({ ...base, tokenIn: ethers.Wallet.createRandom().address });
  assert.deepEqual([r.status, r.body.code], [400, 40054], j(r.body));
  r = await quote({ ...base, chainId: 1 });
  assert.deepEqual([r.status, r.body.code], [400, 40016]);
  r = await quote({ ...base, slippageBps: 5000 });
  assert.deepEqual([r.status, r.body.code], [400, 40001]);
  r = await quote({ ...base, amountIn: "0" });
  assert.deepEqual([r.status, r.body.code], [400, 40011]);
  r = await quote({ ...base, tokenIn: "not-an-address" });
  assert.deepEqual([r.status, r.body.code], [400, 40010]);
  r = await quote({ ...base, chainId: xc.SOURCE_CHAIN_ID, mode: "instant" });
  assert.deepEqual([r.status, r.body.code], [400, 40001]);
  // 金額小到換不出任何 USDC
  r = await quote({ ...base, amountIn: "1" });
  assert.deepEqual([r.status, r.body.code], [400, 40054], j(r.body));
});

test("結束時：Router 不留資金，Vault 的角色未變，三方對帳一致", async () => {
  assert.equal(await env.read.usdc.balanceOf(dest.depositRouter), 0n);
  assert.equal(await xc.srcUsdc.balanceOf(src.sourceRouter), 0n);
  const vault = env.read.vault;
  assert.equal(await vault.getAuthorizedContract(await vault.ROLE_PAYMENT_GATEWAY()), ethers.ZeroAddress);
  assert.equal(await vault.getAuthorizedContract(await vault.ROLE_CROSS_CHAIN()), ethers.ZeroAddress);
  const solver = await xc.solver.getSolverInfo(xc.solverAddress);
  assert.equal(solver.pending, 0n, "every fronted deposit was reimbursed");
  await env.assertReconciled(assert);
});
