// X03：Gasless 代送（規格 v3 §13）
//
// 兩條真實的 anvil（來源鏈 31338、目標鏈 31337）＋ PostgreSQL ＋ Redis。USDC 是含 EIP-3009 的測試代幣
// （語意依 Circle FiatToken v2；與真實 USDC 的相容性由 foundry 的 fork 測試驗證）。Gateway 的程式沒有 mock。
//
// 驗證的性質：
//   - 使用者只簽名、不送任何交易：入金、跨鏈燒毀、出金都由代送者付 gas 完成
//   - 代送者不能更改簽名涵蓋的條件：手續費、受益人、金額任一被改動，簽名即失效（API 與鏈上都拒絕）
//   - 同一份簽名只生效一次：重送、回應遺失、別人搶先送出、使用者自行取消，都不會重複入帳或重複出金
//   - 帳本不因代送而改變規則：入帳只來自 Vault 的 Deposit 事件（Indexer 套用後才增加），出金由 Withdrawn 事件銷帳
//   - 代送失敗不影響資金：授權未被使用；出金的 proof 仍可由使用者自行送出；逾期由既有的回收流程處理
//   - 周邊合約不持有 Vault 角色、交易之間不留資金；三方對帳一致

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ethers } = require("ethers");
const { j } = require("./harness");
const { setup, teardown } = require("./crosschain-harness");

const USDC = (n) => BigInt(Math.round(n * 1e6));
const coder = ethers.AbiCoder.defaultAbiCoder();
const newSalt = () => ethers.hexlify(crypto.randomBytes(32));
const TRANSFER_ABI = ["function transfer(address,uint256) returns (bool)"];
const CANCEL_ABI = ["function cancelAuthorization(address authorizer, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"];
const DAILY_LIMIT = 4;

let env;
let xc;
let cfg;
let relayer; // Gateway 的送出者地址（兩條鏈相同）
let gw; // gaslessRelayer worker

before(async () => {
  env = await setup({ routers: true, env: { GASLESS_WITHDRAW_DAILY_LIMIT: String(DAILY_LIMIT) } });
  xc = env.xc;
  gw = xc.workers.gasless;
  relayer = env.address("sender");
  await xc.fundSolver(USDC(1000));
  await env.sync();
  cfg = (await env.api("GET", "/gasless/config")).body;
});
after(async () => teardown(env));

const destUsdc = () => env.read.usdc;
const chainTime = async (provider) => (await provider.getBlock("latest")).timestamp;
const mintDest = (name, amount) => env.send(env.contracts(env.wallets.owner).usdc.mint(env.address(name), amount));
const mintSrc = (name, amount) => env.send(xc.srcUsdcAs("owner").mint(env.address(name), amount));
const request = async (id) => (await env.api("GET", `/gasless/requests/${id}`)).body;

/** 用戶端的動作：依 /gasless/config 的資訊在本機算出 nonce，簽 USDC 的 ReceiveWithAuthorization */
async function signDeposit(name, o) {
  const d = cfg.deposit;
  const from = env.address(name);
  const beneficiary = o.beneficiary || from;
  const salt = o.salt || newSalt();
  const validAfter = o.validAfter ?? 0;
  const validBefore = o.validBefore ?? (await chainTime(env.provider)) + 3600;
  const nonce = ethers.keccak256(
    coder.encode(d.nonce.types, [d.nonce.tag, d.chainId, d.router, beneficiary, o.fee, o.feeRecipient || d.feeRecipient, salt])
  );
  const signature = await env
    .rawWallet(name)
    .signTypedData(d.usdcDomain, cfg.authorization.types, { from, to: d.router, value: o.amount, validAfter, validBefore, nonce });
  const sig = ethers.Signature.from(signature);
  return {
    nonce,
    auth: { from, amount: o.amount, validAfter, validBefore, v: sig.v, r: sig.r, s: sig.s },
    body: { from, beneficiary, amount: String(o.amount), fee: String(o.fee), validAfter: String(validAfter), validBefore: String(validBefore), salt, signature },
  };
}

async function signBurn(name, o) {
  const d = cfg.burn;
  const from = env.address(name);
  const beneficiary = o.beneficiary || from;
  const salt = o.salt || newSalt();
  const maxFee = o.maxFee ?? 0n;
  const minFinalityThreshold = o.minFinalityThreshold ?? 2000;
  const validBefore = o.validBefore ?? (await chainTime(xc.source.provider)) + 3600;
  const nonce = ethers.keccak256(
    coder.encode(d.nonce.types, [d.nonce.tag, d.chainId, d.router, beneficiary, o.fee, d.feeRecipient, maxFee, minFinalityThreshold, salt])
  );
  const signature = await env
    .rawWallet(name)
    .signTypedData(d.usdcDomain, cfg.authorization.types, { from, to: d.router, value: o.amount, validAfter: 0, validBefore, nonce });
  return {
    nonce,
    salt,
    body: {
      from,
      beneficiary,
      amount: String(o.amount),
      fee: String(o.fee),
      validBefore: String(validBefore),
      salt,
      maxFee: String(maxFee),
      minFinalityThreshold,
      signature,
    },
  };
}

/** 出金請求（帳戶簽 WithdrawRequest）；extra 可帶 relay */
async function withdraw(name, role, amount, extra = {}, timestamp = env.clock.nowSec()) {
  const account = env.address(name);
  const signature = await env
    .rawWallet(name)
    .signTypedData(env.eip712.domain(), env.eip712.WITHDRAW_REQUEST_TYPES, { account, amount: BigInt(amount), timestamp: BigInt(timestamp) });
  return env.api("POST", `/${role}/${account}/withdraw`, { amount: String(amount), timestamp, signature, ...extra });
}

test("設定：兩條鏈的 Router、USDC 的簽名 domain 與費用下限；Vault 沒有授予代付或跨鏈角色", async () => {
  assert.equal(cfg.enabled, true, j(cfg));
  assert.equal(cfg.deposit.enabled, true);
  assert.equal(cfg.deposit.chainId, 31337);
  assert.equal(cfg.deposit.router, ethers.getAddress(xc.routers.deposit.depositRouter));
  assert.deepEqual(cfg.deposit.usdcDomain, {
    name: "USD Coin",
    version: "2",
    chainId: 31337,
    verifyingContract: ethers.getAddress(env.manifest.contracts.usdc),
  });
  assert.equal(cfg.deposit.minFee, "10000");
  assert.equal(cfg.deposit.relayer, relayer);
  assert.equal(cfg.deposit.feeRecipient, relayer, "the fee recipient is part of what the user signs");
  assert.equal(cfg.burn.feeRecipient, relayer);
  assert.equal(cfg.burn.enabled, true);
  assert.equal(cfg.burn.chainId, xc.SOURCE_CHAIN_ID);
  assert.equal(cfg.burn.router, ethers.getAddress(xc.routers.source.sourceRouter));
  assert.equal(cfg.burn.usdcDomain.verifyingContract, ethers.getAddress(xc.src.usdc));
  assert.equal(cfg.burn.solver, ethers.getAddress(xc.manifest.contracts.solver));
  assert.deepEqual(cfg.withdraw, { enabled: true, fee: "0", dailyLimit: DAILY_LIMIT });
  assert.equal(cfg.authorization.primaryType, "ReceiveWithAuthorization");

  const meta = (await env.api("GET", "/meta")).body;
  assert.deepEqual(meta.gasless, { enabled: true, deposit: true, burn: true, withdraw: true });

  // D10：代送不使用 ROLE_PAYMENT_GATEWAY；周邊合約沒有任何 Vault 角色
  const vault = env.read.vault;
  assert.equal(await vault.getAuthorizedContract(await vault.ROLE_PAYMENT_GATEWAY()), ethers.ZeroAddress);
  assert.equal(await vault.getAuthorizedContract(await vault.ROLE_CROSS_CHAIN()), ethers.ZeroAddress);
});

test("入金：使用者只簽名；代送者送出後 Vault 入帳（扣手續費），帳本在 Indexer 套用後才增加", async () => {
  const user = env.address("user");
  const amount = USDC(10);
  const fee = USDC(0.02);
  await mintDest("user", amount);
  const before = {
    txCount: await env.provider.getTransactionCount(user),
    vault: await env.chainBalance("user"),
    relayerUsdc: await destUsdc().balanceOf(relayer),
    ledger: (await env.account("user")).available,
  };

  const s = await signDeposit("user", { amount, fee });
  const res = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(res.status, 200, j(res.body));
  assert.equal(res.body.status, "QUEUED");
  assert.equal(res.body.replay, false);
  assert.equal(res.body.netAmount, (amount - fee).toString());
  assert.equal(res.body.authNonce, s.nonce);
  // 受理不動資金
  assert.equal(await destUsdc().balanceOf(user), amount);

  const round = await gw.runOnce();
  assert.equal(round.confirmed, 1, j(round));

  let r = await request(res.body.id);
  assert.equal(r.status, "CONFIRMED", j(r));
  assert.equal(r.relayer, relayer);
  assert.equal(r.external, false);
  assert.match(r.txHash, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(r.credit, { onChain: true, ledgerApplied: false });

  assert.equal((await env.chainBalance("user")) - before.vault, amount - fee, "Vault credits the amount minus the signed fee");
  assert.equal((await destUsdc().balanceOf(relayer)) - before.relayerUsdc, fee, "the relayer receives exactly the signed fee");
  assert.equal(await destUsdc().balanceOf(user), 0n);
  assert.equal(await destUsdc().balanceOf(cfg.deposit.router), 0n, "the router keeps nothing");
  assert.equal(await env.provider.getTransactionCount(user), before.txCount, "the user sent no transaction");

  // 鏈上已入帳，但 Gateway 帳本要等 Indexer 套用 Deposit 事件
  assert.equal((await env.account("user")).available, before.ledger);
  await env.sync();
  assert.equal((await env.account("user")).available - before.ledger, amount - fee);
  r = await request(res.body.id);
  assert.equal(r.credit.ledgerApplied, true);

  const list = await env.api("GET", `/user/${user}/gasless/requests`);
  assert.equal(list.status, 200);
  assert.ok(list.body.data.some((x) => x.id === res.body.id));
});

test("入金：受益人可以不是付款人", async () => {
  const amount = USDC(5);
  const fee = USDC(0.01);
  await mintDest("user", amount);
  const before = await env.chainBalance("user2");
  const s = await signDeposit("user", { amount, fee, beneficiary: env.address("user2") });
  const res = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(res.status, 200, j(res.body));
  assert.equal((await gw.runOnce()).confirmed, 1);
  assert.equal((await env.chainBalance("user2")) - before, amount - fee);
  await env.sync();
});

test("竄改：手續費、受益人或金額與簽名不符時，API 拒絕受理，鏈上也無法執行", async () => {
  const amount = USDC(8);
  const fee = USDC(0.02);
  await mintDest("user", amount);
  const s = await signDeposit("user", { amount, fee });
  const rows = await env.prisma.relayRequest.count();

  for (const tampered of [
    { fee: String(fee + USDC(1)) }, // 代送者想多收
    { beneficiary: env.address("other") }, // 改入帳對象
    { amount: String(amount - 1n) },
    { salt: newSalt() },
  ]) {
    const res = await env.api("POST", "/gasless/deposit", { ...s.body, ...tampered });
    assert.equal(res.status, 400, j(res.body));
    assert.equal(res.body.code, 40013, `tampered ${Object.keys(tampered)[0]} must fail signature verification`);
  }
  assert.equal(await env.prisma.relayRequest.count(), rows, "nothing was queued");

  // 不經 Gateway、直接對 Router 送出被改過的條件：USDC 的簽名驗證失敗
  const router = xc.routers.depositRouter(env.wallets.other);
  await assert.rejects(router.depositWithAuthorization.staticCall(s.auth, env.address("other"), fee, relayer, s.body.salt), /invalid signature/);
  await assert.rejects(router.depositWithAuthorization.staticCall(s.auth, env.address("user"), fee + 1n, relayer, s.body.salt), /invalid signature/);
  // 抄走交易的人把手續費改成付給自己（或改成「付給送出者」）：收款人是簽名的一部分，同樣失敗
  await assert.rejects(router.depositWithAuthorization.staticCall(s.auth, env.address("user"), fee, env.address("other"), s.body.salt), /invalid signature/);
  await assert.rejects(router.depositWithAuthorization.staticCall(s.auth, env.address("user"), fee, ethers.ZeroAddress, s.body.salt), /invalid signature/);
  // API 也不接受別的收款人
  const wrongRecipient = await env.api("POST", "/gasless/deposit", { ...s.body, feeRecipient: env.address("other") });
  assert.deepEqual([wrongRecipient.status, wrongRecipient.body.code], [400, 40001], j(wrongRecipient.body));
  assert.equal(await destUsdc().balanceOf(env.address("user")), amount, "the wallet is untouched");

  // 原本的條件仍然可用
  const ok = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(ok.status, 200, j(ok.body));
  assert.equal((await gw.runOnce()).confirmed, 1);
  await env.sync();
});

test("受理條件：手續費低於下限、金額過小、期限太近、錢包餘額不足、格式錯誤", async () => {
  const now = await chainTime(env.provider);
  await mintDest("user", USDC(1));

  let s = await signDeposit("user", { amount: USDC(1), fee: 9999n });
  let res = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([res.status, res.body.code, res.body.minFee], [400, 40051, "10000"], j(res.body));

  s = await signDeposit("user", { amount: 100000n, fee: 10000n }); // 扣費後 0.09 < 0.1
  res = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([res.status, res.body.code], [400, 40011], j(res.body));

  s = await signDeposit("user", { amount: USDC(1), fee: 10000n, validBefore: now + 60 });
  res = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([res.status, res.body.code], [400, 40052], j(res.body));

  s = await signDeposit("user", { amount: USDC(1), fee: 10000n, validAfter: now + 600 });
  res = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([res.status, res.body.code], [400, 40052], j(res.body));

  s = await signDeposit("user", { amount: USDC(2), fee: 10000n }); // 錢包只有 1
  res = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([res.status, res.body.code, res.body.balance], [402, 40053, USDC(1).toString()], j(res.body));

  s = await signDeposit("user", { amount: USDC(1), fee: 10000n });
  res = await env.api("POST", "/gasless/deposit", { ...s.body, salt: "0x1234" });
  assert.deepEqual([res.status, res.body.code], [400, 40001]);
  res = await env.api("POST", "/gasless/deposit", { ...s.body, chainId: 1 });
  assert.deepEqual([res.status, res.body.code], [400, 40016]);
  res = await env.api("POST", "/gasless/deposit", { ...s.body, signature: "0x00" });
  assert.deepEqual([res.status, res.body.code], [400, 40013]);

  res = await env.api("GET", "/gasless/requests/00000000-0000-4000-8000-000000000000");
  assert.deepEqual([res.status, res.body.code], [404, 40405]);

  // 這一筆留給下一個測試使用的錢包餘額：清掉
  await env.send(new ethers.Contract(env.manifest.contracts.usdc, TRANSFER_ABI, env.wallets.user).transfer(env.address("owner"), USDC(1)));
});

test("冪等：同一份簽名重送只有一列；廣播回應遺失後不重送，以鏈上狀態結案，只入帳一次", async () => {
  const amount = USDC(6);
  const fee = USDC(0.02);
  await mintDest("user", amount);
  const before = await env.chainBalance("user");
  const s = await signDeposit("user", { amount, fee });

  const first = await env.api("POST", "/gasless/deposit", s.body);
  const again = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(first.status, 200, j(first.body));
  assert.equal(again.body.id, first.body.id);
  assert.equal(again.body.replay, true);
  assert.equal(await env.prisma.relayRequest.count({ where: { authNonce: s.nonce } }), 1);

  // 交易已送達節點並執行，但回應在途中遺失：結果未知
  env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "forward-then-drop", times: 1 });
  const lost = await gw.runOnce();
  assert.equal(lost.unknown, 1, j(lost));
  let r = await request(first.body.id);
  // 交易在廣播前就已簽名並保存：回應遺失後仍知道在途的是哪一筆
  assert.equal(r.status, "SENT", "unknown outcome leaves the request open");
  assert.match(r.txHash, /^0x[0-9a-f]{64}$/);
  assert.match(r.lastError, /outcome unknown/);
  const sentHash = r.txHash;

  // 下一輪：授權在鏈上已被使用 → 不再送出，從 Router 的事件找到那筆交易
  const sent = await env.provider.getTransactionCount(relayer);
  const next = await gw.runOnce();
  assert.equal(next.confirmed, 1, j(next));
  r = await request(first.body.id);
  assert.equal(r.status, "CONFIRMED");
  assert.equal(r.external, false, "it was this service's own transaction");
  assert.equal(r.relayer, relayer);
  assert.equal(r.txHash, sentHash);
  assert.equal(await env.provider.getTransactionCount(relayer), sent, "no second transaction was sent");
  assert.equal((await env.chainBalance("user")) - before, amount - fee, "credited exactly once");

  // 已完成的請求再送：回傳同一列，不會再排入
  const replay = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([replay.body.id, replay.body.status, replay.body.replay], [first.body.id, "CONFIRMED", true]);
  assert.equal((await gw.runOnce()).confirmed, 0);
  await env.sync();
});

test("無須許可：別人以同一份簽名搶先送出時，Gateway 不重送並記為外部完成；手續費仍歸簽名指定的收款人", async () => {
  const amount = USDC(4);
  const fee = USDC(0.02);
  await mintDest("user", amount);
  const before = { vault: await env.chainBalance("user"), other: await destUsdc().balanceOf(env.address("other")), relayer: await destUsdc().balanceOf(relayer) };
  const s = await signDeposit("user", { amount, fee });
  const res = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(res.status, 200, j(res.body));

  const receipt = await env.send(xc.routers.depositRouter(env.wallets.other).depositWithAuthorization(s.auth, s.body.beneficiary, fee, relayer, s.body.salt));

  const round = await gw.runOnce();
  assert.equal(round.external, 1, j(round));
  const r = await request(res.body.id);
  assert.deepEqual([r.status, r.external, r.relayer, r.txHash], ["CONFIRMED", true, env.address("other"), receipt.hash.toLowerCase()]);
  assert.equal((await env.chainBalance("user")) - before.vault, amount - fee, "credited exactly once");
  assert.equal(await destUsdc().balanceOf(env.address("other")), before.other, "whoever copies the transaction gains nothing");
  assert.equal((await destUsdc().balanceOf(relayer)) - before.relayer, fee, "the signed recipient is paid regardless of who submits");
  await env.sync();
});

test("使用者自行取消授權：請求標為 CANCELLED，資金沒有變動", async () => {
  const amount = USDC(3);
  await mintDest("user", amount);
  const before = await env.chainBalance("user");
  const s = await signDeposit("user", { amount, fee: USDC(0.02) });
  const res = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(res.status, 200, j(res.body));

  const user = env.address("user");
  const cancelSig = ethers.Signature.from(
    await env.rawWallet("user").signTypedData(
      cfg.deposit.usdcDomain,
      { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] },
      { authorizer: user, nonce: s.nonce }
    )
  );
  await env.send(new ethers.Contract(cfg.deposit.usdc, CANCEL_ABI, env.wallets.other).cancelAuthorization(user, s.nonce, cancelSig.v, cancelSig.r, cancelSig.s));

  // 第一輪只記下「授權已被使用但沒有事件」，下一輪確認後才結案（公開 RPC 的節點可能落後）
  assert.equal((await gw.runOnce()).pending, 1);
  assert.equal((await request(res.body.id)).status, "QUEUED");
  assert.equal((await gw.runOnce()).cancelled, 1);
  assert.equal((await request(res.body.id)).status, "CANCELLED");
  assert.equal(await env.chainBalance("user"), before);
  assert.equal(await destUsdc().balanceOf(user), amount);

  const again = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(again.body.status, "CANCELLED", "a cancelled authorization is not queued again");
  await env.send(new ethers.Contract(cfg.deposit.usdc, TRANSFER_ABI, env.wallets.user).transfer(env.address("owner"), amount));
});

test("鏈上不接受：重試後標為 FAILED，授權未被使用；條件恢復後以同一份簽名重新排入", async () => {
  const amount = USDC(7);
  const fee = USDC(0.02);
  await mintDest("user", amount);
  const usdcAsUser = new ethers.Contract(cfg.deposit.usdc, TRANSFER_ABI, env.wallets.user);
  const s = await signDeposit("user", { amount, fee });
  const res = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(res.status, 200, j(res.body));

  // 受理後使用者把錢轉走：Router 收不到款，交易在模擬時就 revert
  await env.send(usdcAsUser.transfer(env.address("owner"), amount));
  const sent = await env.provider.getTransactionCount(relayer);
  for (let i = 1; i <= 3; i++) {
    const round = await gw.runOnce();
    assert.equal(round.rejected, 1, j(round));
    const r = await request(res.body.id);
    assert.equal(r.attempts, i);
    assert.equal(r.status, i < 3 ? "QUEUED" : "FAILED");
  }
  const failed = await request(res.body.id);
  assert.match(failed.lastError, /not accepted on-chain/);
  assert.equal(failed.txHash, null, "no transaction was broadcast");
  assert.equal(await env.provider.getTransactionCount(relayer), sent, "the relayer spent no gas on it");
  assert.equal((await gw.runOnce()).rejected, 0, "a failed request is not retried on its own");

  // 錢回來後，同一份簽名可以重新排入
  await mintDest("user", amount);
  const before = await env.chainBalance("user");
  const again = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([again.body.id, again.body.status, again.body.requeued], [res.body.id, "QUEUED", true], j(again.body));
  assert.equal((await gw.runOnce()).confirmed, 1);
  assert.equal((await env.chainBalance("user")) - before, amount - fee);
  await env.sync();
});

test("在途的交易不會被重複送出：回應遺失且交易仍未上鏈時，只重播同一筆已簽交易", async () => {
  const amount = USDC(2);
  const fee = USDC(0.02);
  await mintDest("user", amount);
  const before = await env.chainBalance("user");
  const s = await signDeposit("user", { amount, fee });
  const res = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(res.status, 200, j(res.body));

  // 停止自動出塊：交易送出後停在 mempool（真實鏈上的常態）
  await env.provider.send("evm_setAutomine", [false]);
  try {
    env.faults.rules.push({ method: "eth_sendRawTransaction", mode: "forward-then-drop", times: 1 });
    assert.equal((await gw.runOnce()).unknown, 1);
    const sent = await request(res.body.id);
    assert.equal(sent.status, "SENT");
    const pendingCount = async () => (await env.provider.getTransactionCount(relayer, "pending")) - (await env.provider.getTransactionCount(relayer, "latest"));
    assert.equal(await pendingCount(), 1);
    // 之後的每一輪：授權仍未使用、交易仍在途 → 不建立第二筆交易
    for (let i = 0; i < 3; i++) {
      const round = await gw.runOnce();
      assert.equal(round.pending, 1, j(round));
      assert.equal(await pendingCount(), 1, "still exactly one pending transaction from the relayer");
    }
    assert.equal((await request(res.body.id)).txHash, sent.txHash);
  } finally {
    await env.provider.send("evm_setAutomine", [true]);
  }
  await env.mine(1);
  const done = await gw.runOnce();
  assert.equal(done.confirmed, 1, j(done));
  const r = await request(res.body.id);
  assert.deepEqual([r.status, r.txHash, r.external], ["CONFIRMED", r.txHash, false]);
  assert.equal((await env.chainBalance("user")) - before, amount - fee);
  await env.sync();
});

test("重組：已確認的代送交易被重組掉時，在 finality 核對後以同一份授權重送；使用者不需要重新簽名", async () => {
  const amount = USDC(2);
  const fee = USDC(0.02);
  await mintDest("user", amount);
  const before = await env.chainBalance("user");
  const s = await signDeposit("user", { amount, fee });
  const res = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(res.status, 200, j(res.body));

  const snapshot = await env.provider.send("evm_snapshot", []);
  assert.equal((await gw.runOnce()).confirmed, 1);
  let r = await request(res.body.id);
  assert.deepEqual([r.status, r.finalized], ["CONFIRMED", false], "one confirmation is not finality");
  const firstTx = r.txHash;
  assert.equal((await env.chainBalance("user")) - before, amount - fee);

  // 那個區塊被重組掉：交易不在鏈上，授權也回到未使用
  await env.provider.send("evm_revert", [snapshot]);
  assert.equal(await env.chainBalance("user"), before);
  await env.mine(Number(r.blockNumber) - (await env.provider.getBlockNumber()) + 3);

  // 重送同一份簽名：仍然回傳同一列（不會要求使用者重簽）
  const replay = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([replay.body.id, replay.body.replay], [res.body.id, true]);

  const round = await gw.runOnce();
  assert.equal(round.reopened, 1, j(round));
  assert.equal(round.confirmed, 1, "relayed again in the same round");
  r = await request(res.body.id);
  assert.equal(r.status, "CONFIRMED");
  assert.notEqual(r.txHash, firstTx);
  assert.equal((await env.chainBalance("user")) - before, amount - fee, "credited exactly once");

  // 達到 finality 後定案
  await env.sync();
  const fin = await gw.runOnce();
  assert.ok(fin.finalized >= 1, j(fin));
  assert.equal((await request(res.body.id)).finalized, true);
});

test("濫用防護：同一帳戶排隊中的請求有上限", async () => {
  await mintDest("user2", USDC(1));
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const s = await signDeposit("user2", { amount: USDC(0.2), fee: USDC(0.01) });
    const res = await env.api("POST", "/gasless/deposit", s.body);
    assert.equal(res.status, 200, j(res.body));
    ids.push(res.body.id);
  }
  const s = await signDeposit("user2", { amount: USDC(0.2), fee: USDC(0.01) });
  const over = await env.api("POST", "/gasless/deposit", s.body);
  assert.deepEqual([over.status, over.body.code], [429, 42902], j(over.body));

  // 並行送出多份不同的請求也擋得住（受理在帳戶層級串行化）
  const burst = await Promise.all(
    [1, 2, 3].map(async () => env.api("POST", "/gasless/deposit", (await signDeposit("user2", { amount: USDC(0.2), fee: USDC(0.01) })).body))
  );
  assert.deepEqual(burst.map((b) => b.status), [429, 429, 429]);
  assert.equal(await env.prisma.relayRequest.count({ where: { account: env.address("user2"), status: "QUEUED" } }), 3);

  const round = await gw.runOnce();
  assert.equal(round.confirmed, 3, j(round));
  // 佇列清空後可以再送
  const ok = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(ok.status, 200, j(ok.body));
  assert.equal((await gw.runOnce()).confirmed, 1);
  await env.sync();
  assert.equal((await env.account("user2")).available, await env.chainBalance("user2"));
});

test("跨鏈燒毀：使用者在來源鏈只簽名；代送後照一般跨鏈入金處理（Solver 墊付、CCTP 報銷），付款人記為使用者", async () => {
  const user = env.address("user");
  const amount = USDC(50);
  const fee = USDC(0.1);
  await mintSrc("user", amount);
  const before = {
    txCount: await xc.source.provider.getTransactionCount(user),
    relayerUsdc: await xc.srcUsdc.balanceOf(relayer),
    vault: await env.chainBalance("user"),
    ledger: (await env.account("user")).available,
  };

  const s = await signBurn("user", { amount, fee });
  // 改動跨鏈參數同樣使簽名失效
  for (const tampered of [{ maxFee: "1" }, { minFinalityThreshold: 1000 }, { fee: String(fee + 1n) }, { beneficiary: env.address("other") }]) {
    const bad = await env.api("POST", "/gasless/burn", { ...s.body, ...tampered });
    assert.deepEqual([bad.status, bad.body.code], [400, 40013], j(bad.body));
  }
  const res = await env.api("POST", "/gasless/burn", s.body);
  assert.equal(res.status, 200, j(res.body));
  assert.deepEqual([res.body.kind, res.body.status, res.body.chainId], ["BURN", "QUEUED", xc.SOURCE_CHAIN_ID]);

  const round = await gw.runOnce();
  assert.equal(round.confirmed, 1, j(round));
  let r = await request(res.body.id);
  assert.equal(r.status, "CONFIRMED", j(r));
  assert.equal((await xc.srcUsdc.balanceOf(relayer)) - before.relayerUsdc, fee, "the source-chain relayer receives the signed fee");
  assert.equal(await xc.srcUsdc.balanceOf(user), 0n);
  assert.equal(await xc.srcUsdc.balanceOf(cfg.burn.router), 0n, "the router keeps nothing");
  assert.equal(await xc.source.provider.getTransactionCount(user), before.txCount, "the user sent no transaction on the source chain");

  // 之後與一般跨鏈入金相同：來源鏈監看 → Solver 墊付 → CCTP 報銷
  await xc.mineSource(2);
  assert.equal((await xc.workers.watcher.runOnce()).found, 1);
  const d = await xc.depositOf(r.txHash);
  assert.equal(d.depositor, ethers.getAddress(cfg.burn.router), "on the source chain the router is the depositor");
  assert.equal(d.payer, user, "the payer comes from the router's own event");
  assert.equal(d.beneficiary, user);
  assert.equal(d.amount, amount - fee);
  assert.equal(d.salt, r.burn.hookSalt, "the destination salt binds the payer");
  assert.equal(d.eligible, true);

  assert.equal((await xc.workers.bot.runOnce()).fronted, 1);
  const view = (await env.api("GET", `/crosschain/deposits/${d.id}`)).body;
  assert.equal(view.payer, user);
  assert.equal(view.fronting.fronted, true);
  assert.equal((await env.chainBalance("user")) - before.vault, BigInt(view.credit.userAmount));
  assert.equal((await xc.workers.relayer.runOnce()).settled, 1);

  await env.sync();
  assert.equal((await env.account("user")).available - before.ledger, BigInt(view.credit.userAmount));
  r = await request(res.body.id);
  assert.equal(r.burn.crossChainDepositId, d.id);
  const mine = (await env.api("GET", `/user/${user}/crosschain/deposits`)).body;
  assert.ok(mine.data.some((x) => x.id === d.id));
});

test("出金代送：帳戶只簽出金請求；Gateway 以 userWithdrawFor 送出，款項只到帳戶本人", async () => {
  await env.mintAndDeposit("user2", USDC(30));
  await env.sync();
  const user2 = env.address("user2");
  const before = { wallet: await destUsdc().balanceOf(user2), txCount: await env.provider.getTransactionCount(user2), relayerUsdc: await destUsdc().balanceOf(relayer) };
  const ledger = (await env.account("user2")).available;

  const res = await withdraw("user2", "user", USDC(5), { relay: true });
  assert.equal(res.status, 200, j(res.body));
  assert.equal(res.body.relay.status, "QUEUED");
  assert.equal(res.body.method, "userWithdraw", "the proof stays usable by the account itself");
  assert.equal((await env.account("user2")).available, ledger - USDC(5), "the ledger is debited when the proof is issued");

  const round = await gw.runOnce();
  assert.equal(round.confirmed, 1, j(round));
  let r = await request(res.body.relay.requestId);
  assert.deepEqual([r.kind, r.status, r.fee, r.relayer], ["WITHDRAW", "CONFIRMED", "0", relayer], j(r));
  assert.equal(r.withdrawal.status, "PENDING", "the ledger entry is closed by the Indexer, not by the relayer");
  assert.equal((await destUsdc().balanceOf(user2)) - before.wallet, USDC(5), "paid to the account, in full");
  assert.equal(await destUsdc().balanceOf(relayer), before.relayerUsdc, "the relayer receives nothing");
  assert.equal(await env.provider.getTransactionCount(user2), before.txCount, "the account sent no transaction");

  await env.sync();
  r = await request(res.body.relay.requestId);
  assert.equal(r.withdrawal.status, "USED");
  assert.equal(r.withdrawal.txHash, r.txHash);
  assert.equal((await env.account("user2")).withdrawPending, 0n);
});

test("出金代送：供應商走 providerWithdrawFor；重試同一份請求時才要求代送也只會有一筆", async () => {
  await env.mintAndDeposit("provider", USDC(10));
  await env.sync();
  const provider = env.address("provider");
  const wallet = await destUsdc().balanceOf(provider);

  const ts = env.clock.nowSec();
  const plain = await withdraw("provider", "provider", USDC(2), {}, ts);
  assert.equal(plain.status, 200, j(plain.body));
  assert.equal(plain.body.relay, null);
  const asked = await withdraw("provider", "provider", USDC(2), { relay: true }, ts);
  assert.equal(asked.body.replay, true);
  assert.equal(asked.body.signature, plain.body.signature);
  assert.ok(asked.body.relay.requestId);
  const again = await withdraw("provider", "provider", USDC(2), { relay: true }, ts);
  assert.equal(again.body.relay.requestId, asked.body.relay.requestId);
  assert.equal((await env.account("provider")).withdrawPending, USDC(2), "one proof, one debit");

  assert.equal((await gw.runOnce()).confirmed, 1);
  assert.equal((await destUsdc().balanceOf(provider)) - wallet, USDC(2));
  await env.sync();
  const w = await env.prisma.withdrawal.findUnique({ where: { id: plain.body.withdrawalId } });
  assert.deepEqual([w.role, w.status], ["provider", "USED"]);

  const bad = await withdraw("provider", "provider", USDC(1), { relay: "yes" });
  assert.deepEqual([bad.status, bad.body.code], [400, 40001]);
});

test("代送失敗不影響 proof：Vault 暫停期間代送被拒；恢復後帳戶自行出金", async () => {
  const user2 = env.address("user2");
  const res = await withdraw("user2", "user", USDC(3), { relay: true });
  assert.equal(res.status, 200, j(res.body));
  const owner = env.contracts(env.wallets.owner).vault;
  await env.send(owner.pause());
  try {
    for (let i = 0; i < 3; i++) assert.equal((await gw.runOnce()).rejected, 1);
  } finally {
    await env.send(owner.unpause());
  }
  const r = await request(res.body.relay.requestId);
  assert.equal(r.status, "FAILED", j(r));
  assert.equal(r.withdrawal.status, "PENDING");

  const wallet = await destUsdc().balanceOf(user2);
  await env.executeWithdraw("user2", res.body);
  assert.equal((await destUsdc().balanceOf(user2)) - wallet, USDC(3));
  await env.sync();
  assert.equal((await env.account("user2")).withdrawPending, 0n);
  assert.equal((await gw.runOnce()).confirmed, 0, "nothing left to relay");
});

test("每日免費代送次數：超過時不簽出 proof（整筆回滾）；不要求代送則照常", async () => {
  const user = env.address("user");
  const start = await env.account("user");
  const ts = env.clock.nowSec();
  for (let i = 0; i < DAILY_LIMIT; i++) {
    const res = await withdraw("user", "user", USDC(1), { relay: true }, ts - i);
    assert.equal(res.status, 200, j(res.body));
  }
  const over = await withdraw("user", "user", USDC(1), { relay: true }, ts - 100);
  assert.deepEqual([over.status, over.body.code], [429, 42902], j(over.body));
  let acct = await env.account("user");
  assert.equal(acct.withdrawPending - start.withdrawPending, USDC(DAILY_LIMIT), "the rejected request reserved nothing");
  assert.equal(await env.prisma.withdrawal.count({ where: { account: user, status: "PENDING" } }), DAILY_LIMIT);

  const plain = await withdraw("user", "user", USDC(1), {}, ts - 100);
  assert.equal(plain.status, 200, j(plain.body));
  assert.equal(plain.body.relay, null);

  const round = await gw.runOnce();
  assert.equal(round.confirmed, DAILY_LIMIT, j(round));
  await env.executeWithdraw("user", plain.body);
  await env.sync();
  acct = await env.account("user");
  assert.equal(acct.withdrawPending, 0n);
  assert.equal(start.available - acct.available, USDC(DAILY_LIMIT + 1));
});

test("逾期：授權過期的入金請求標為 EXPIRED；沒送出的出金 proof 由既有流程在鏈上確認未使用後回收", async () => {
  const amount = USDC(2);
  await mintDest("user", amount);
  const wallet = await destUsdc().balanceOf(env.address("user"));
  const now = await chainTime(env.provider);
  const s = await signDeposit("user", { amount, fee: USDC(0.02), validBefore: now + 300 });
  const dep = await env.api("POST", "/gasless/deposit", s.body);
  assert.equal(dep.status, 200, j(dep.body));

  const ledger = await env.account("user2");
  const wd = await withdraw("user2", "user", USDC(2), { relay: true });
  assert.equal(wd.status, 200, j(wd.body));

  // 代送者停擺期間，授權與 proof 都過了期限
  await env.warp(env.config.withdraw.proofTtlSeconds + 200);
  await env.sync();
  const round = await gw.runOnce();
  assert.equal(round.expired, 2, j(round));
  assert.equal((await request(dep.body.id)).status, "EXPIRED");
  assert.equal((await request(wd.body.relay.requestId)).status, "EXPIRED");
  assert.equal(await destUsdc().balanceOf(env.address("user")), wallet, "the deposit authorization was never used");

  // 帳本的回收不由代送者決定：reclaimCron 在 finality 區塊確認 nonce 未使用後才退回
  assert.equal((await env.account("user2")).withdrawPending, USDC(2));
  const reclaimed = await env.workers.reclaim.runOnce();
  assert.equal(reclaimed.reclaimed, 1, j(reclaimed));
  const after = await env.account("user2");
  assert.equal(after.withdrawPending, 0n);
  assert.equal(after.available, ledger.available);

  // 過期的 proof 在鏈上也無法使用
  await assert.rejects(env.executeWithdraw("user2", wd.body));
});

test("結束時：周邊合約不留資金，沒有未結案的請求，三方對帳一致", async () => {
  assert.equal(await destUsdc().balanceOf(cfg.deposit.router), 0n);
  assert.equal(await xc.srcUsdc.balanceOf(cfg.burn.router), 0n);
  assert.equal(await env.prisma.relayRequest.count({ where: { status: { in: ["QUEUED", "SENT"] } } }), 0);
  const byStatus = await env.prisma.relayRequest.groupBy({ by: ["kind", "status"], _count: true });
  assert.ok(byStatus.length > 0);
  // 代送沒有寫過帳本：帳本的每一筆入帳都對得到 Vault 的事件（由對帳確認）
  await env.assertReconciled(assert);
});

// ── FIX_PLAN B-9、B-10 的回歸 ─────────────────────────────

test("全體每日免費名額（B-9）：不同帳戶並行請求時恰好用完；沒有上鏈的請求退回名額且只退一次", async () => {
  const names = ["other", "provider2", "arbiter"];
  for (const n of names) await env.mintAndDeposit(n, USDC(5));
  await env.sync();
  const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  const budget = async () => (await env.prisma.relayBudget.findUnique({ where: { chainId_kind_day: { chainId: 31337, kind: "WITHDRAW", day: today } } }))?.used ?? 0;
  const original = env.config.gasless.withdrawGlobalDailyLimit;
  env.config.gasless.withdrawGlobalDailyLimit = (await budget()) + 1;
  try {
    // 三個不同帳戶同時要求代送：只剩一個名額
    const res = await Promise.all(names.map((n) => withdraw(n, "user", USDC(1), { relay: true })));
    const ok = res.filter((r) => r.status === 200);
    assert.equal(ok.length, 1, j(res.map((r) => [r.status, r.body.code])));
    assert.ok(res.filter((r) => r.status !== 200).every((r) => r.body.code === 42902));
    const used = await budget();
    assert.equal(used, env.config.gasless.withdrawGlobalDailyLimit);

    // 那一筆代送失敗（Vault 暫停，重試到上限）→ FAILED，名額退回
    const owner = env.contracts(env.wallets.owner).vault;
    await env.send(owner.pause());
    try {
      for (let i = 0; i < 3; i++) await gw.runOnce();
    } finally {
      await env.send(owner.unpause());
    }
    const r = await env.prisma.relayRequest.findUnique({ where: { id: ok[0].body.relay.requestId } });
    assert.deepEqual([r.status, r.budgetRefunded], ["FAILED", true]);
    assert.equal(await budget(), used - 1, "refunded");
    await gw.runOnce();
    assert.equal(await budget(), used - 1, "refunded once");

    // 退回的名額可以再用
    const loser = names[res.findIndex((x) => x.status !== 200)];
    const again = await withdraw(loser, "user", USDC(1), { relay: true });
    assert.equal(again.status, 200, j(again.body));
    assert.equal(await budget(), used);
  } finally {
    env.config.gasless.withdrawGlobalDailyLimit = original;
  }
});

test("FAILED 的請求重新送件（B-10）：與新的請求一樣受排隊上限限制", async () => {
  const amount = USDC(3);
  const fee = USDC(0.02);
  await mintDest("user2", amount);
  const usdcAsUser2 = new ethers.Contract(cfg.deposit.usdc, TRANSFER_ABI, env.wallets.user2);
  const failing = await signDeposit("user2", { amount, fee });
  const first = await env.api("POST", "/gasless/deposit", failing.body);
  assert.equal(first.status, 200, j(first.body));
  // 把錢包裡的 USDC 全部轉走（之前的測試可能留有餘額）：模擬時 revert
  await env.send(usdcAsUser2.transfer(env.address("owner"), await destUsdc().balanceOf(env.address("user2"))));
  for (let i = 0; i < 3; i++) await gw.runOnce();
  assert.equal((await request(first.body.id)).status, "FAILED");

  // 帳戶已有上限數量的待處理請求
  const max = env.config.gasless.maxPendingPerAccount;
  await mintDest("user2", amount * BigInt(max + 1));
  const queued = [];
  for (let i = 0; i < max; i++) {
    const s = await signDeposit("user2", { amount, fee });
    const r = await env.api("POST", "/gasless/deposit", s.body);
    assert.equal(r.status, 200, j(r.body));
    queued.push(r.body.id);
  }
  const requeue = await env.api("POST", "/gasless/deposit", failing.body);
  assert.deepEqual([requeue.status, requeue.body.code], [429, 42902], j(requeue.body));
  assert.equal((await request(first.body.id)).status, "FAILED", "not requeued past the limit");

  // 處理完後可以重新排入
  assert.equal((await gw.runOnce()).confirmed, max);
  const later = await env.api("POST", "/gasless/deposit", failing.body);
  assert.deepEqual([later.status, later.body.requeued], [200, true], j(later.body));
  assert.equal((await gw.runOnce()).confirmed, 1);
  await env.sync();
});

test("R-4 代送出金的交易上鏈但執行失敗（Gateway 已付 gas）：最後 FAILED 時不退回免費名額", async () => {
  await env.mintAndDeposit("arbiter", USDC(5));
  await env.sync();
  const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  const budget = async () => (await env.prisma.relayBudget.findUnique({ where: { chainId_kind_day: { chainId: 31337, kind: "WITHDRAW", day: today } } }))?.used ?? 0;
  const res = await withdraw("arbiter", "user", USDC(1), { relay: true });
  assert.equal(res.status, 200, j(res.body));
  const used = await budget();

  // Vault 暫停：交易一定 revert。讓 Gateway 的 gas 估算照常回傳數值，交易因此被送出、上鏈並執行失敗（真的付了 gas）
  const vaultAddr = env.manifest.contracts.vault.toLowerCase();
  const rule = { method: "eth_estimateGas", match: (p) => String(p[0]?.to || "").toLowerCase() === vaultAddr, mode: "result", result: "0x7a120" };
  env.faults.rules.push(rule);
  const owner = env.contracts(env.wallets.owner).vault;
  await env.send(owner.pause());
  try {
    for (let i = 0; i < 3; i++) await gw.runOnce();
  } finally {
    await env.send(owner.unpause());
    env.faults.rules.splice(env.faults.rules.indexOf(rule), 1);
  }
  const r = await env.prisma.relayRequest.findUnique({ where: { id: res.body.relay.requestId } });
  assert.equal(r.status, "FAILED", j(r));
  assert.equal(r.budgetRefunded, false, "gas was paid: the free relay is not handed back");
  assert.equal(await budget(), used);
  assert.equal(r.gasSpent, true, "a relay transaction was mined (and reverted)");
  // 鏈上確實有執行失敗的交易
  const reverted = env.faults.log.filter((l) => l.method === "eth_estimateGas" && l.mode === "result").length;
  assert.ok(reverted >= 1);
});

test("R-5 代送出金的時間戳不得晚於伺服器時間 + RELAY_CONSENT_MAX_SKEW − 60 秒（Vault 只容許 300 秒）；不代送的請求照原本的窗口", async () => {
  await env.mintAndDeposit("provider2", USDC(5));
  await env.sync();
  const relaysBefore = await env.prisma.relayRequest.count({ where: { account: env.address("provider2") } });
  const withdrawalsBefore = await env.prisma.withdrawal.count({ where: { account: env.address("provider2") } });
  // +290 秒：在 SIGNATURE_WINDOW_SECONDS（300）內，但送上鏈時很可能已超過 Vault 的 300 秒（區塊時間落後於伺服器時鐘）
  const far = await withdraw("provider2", "user", USDC(1), { relay: true }, env.clock.nowSec() + 290);
  assert.equal(far.status, 400, j(far.body));
  assert.equal(far.body.code, 40052);
  assert.match(far.body.message, /future/i);
  assert.equal(far.body.maxFutureSeconds, 240);
  assert.equal(await env.prisma.relayRequest.count({ where: { account: env.address("provider2") } }), relaysBefore, "no relay request");
  assert.equal(await env.prisma.withdrawal.count({ where: { account: env.address("provider2") } }), withdrawalsBefore, "no proof was signed");

  // 安全邊際內的代送請求照常受理
  const near = await withdraw("provider2", "user", USDC(1), { relay: true }, env.clock.nowSec() + 230);
  assert.equal(near.status, 200, j(near.body));
  assert.ok(near.body.relay);
  // 不代送的請求（由帳戶自己送出，Vault 不檢查這份簽名）沿用原本的窗口
  const self = await withdraw("provider2", "user", USDC(1), {}, env.clock.nowSec() + 290);
  assert.equal(self.status, 200, j(self.body));
  assert.equal(self.body.relay, null);
});

// ── 第二輪審查 S-2、S-3 ─────────────────────────────────────

const todayBudget = async () => {
  const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  return (await env.prisma.relayBudget.findUnique({ where: { chainId_kind_day: { chainId: 31337, kind: "WITHDRAW", day: today } } }))?.used ?? 0;
};

test("S-2 代送出金的交易沒有上鏈、代送者的 nonce 被其他交易用掉：proof 到期回收後，請求結束並退回一次名額", async () => {
  await env.mintAndDeposit("other", USDC(5));
  await env.sync();
  const res = await withdraw("other", "user", USDC(1), { relay: true });
  assert.equal(res.status, 200, j(res.body));
  const id = res.body.relay.requestId;
  const used = await todayBudget();

  // 代送者的交易沒有送達節點（之後的重送也一樣）：請求停在 SENT、帶著交易雜湊
  const drop = { method: "eth_sendRawTransaction", mode: "drop" };
  env.faults.rules.push(drop);
  try {
    await gw.runOnce();
  } finally {
    env.faults.rules.splice(env.faults.rules.indexOf(drop), 1);
  }
  const sent = await env.prisma.relayRequest.findUnique({ where: { id } });
  assert.equal(sent.status, "SENT", j(sent));
  assert.ok(sent.txHash);

  // 代送者帳戶的這個 nonce 被另一筆交易用掉（直接送到節點）
  await env.send(env.wallets.sender.sendTransaction({ to: env.address("sender"), value: 0n, nonce: sent.txNonce }));
  // proof 到期，回收流程在 finality 區塊確認出金 nonce 未使用後回收
  await env.warp(env.config.withdraw.proofTtlSeconds + 200);
  await env.sync();
  const rc = await env.workers.reclaim.runOnce();
  assert.ok(rc.reclaimed >= 1, j(rc));
  assert.equal((await env.prisma.withdrawal.findUnique({ where: { id: sent.withdrawalId } })).status, "RECLAIMED");

  // 代送者的下一輪：nonce 已用、沒有收據。依規格 v3 §17 規則 5，第一次觀察只記下時間，寬限期後的一輪再查一次收據仍沒有，
  // 才判定「被取代且沒有收據」——什麼都沒上鏈，結束並退回名額（第三輪審查 T-5；寬限期在測試設為 0）。
  // （時間推進也讓同檔先前測試留下的請求過期；全體名額的變化等於這幾輪退回的列數）
  const refundedRows = () => env.prisma.relayRequest.count({ where: { kind: "WITHDRAW", budgetRefunded: true } });
  const budget0 = await todayBudget();
  const refunded0 = await refundedRows();
  const grace = env.config.gasless.replacedGraceMs;
  env.config.gasless.replacedGraceMs = 0;
  try {
    await gw.runOnce();
    const mid = await env.prisma.relayRequest.findUnique({ where: { id } });
    assert.equal(mid.status, "SENT", "not judged replaced on the first observation");
    assert.equal(mid.budgetRefunded, false);
    await gw.runOnce();
  } finally {
    env.config.gasless.replacedGraceMs = grace;
  }
  const r = await env.prisma.relayRequest.findUnique({ where: { id } });
  assert.equal(r.status, "EXPIRED", j(r));
  assert.equal(r.budgetRefunded, true, "nothing reached the chain: the free relay is handed back");
  assert.equal(r.txHash, null);
  const refunded1 = await refundedRows();
  assert.ok(refunded1 > refunded0);
  assert.equal(budget0 - (await todayBudget()), refunded1 - refunded0, "each refunded row gives back exactly one");
  assert.ok(used >= 1);
  await gw.runOnce();
  assert.equal(await refundedRows(), refunded1, "refunded once");
});

/** 在 finish 的交易內第一次讀取後，讓「另一個行程」動作（模擬兩個 Gateway 行程交錯） */
function interleave(prisma, hook) {
  let fired = false;
  const after = async (p) => {
    const v = await p;
    if (!fired) {
      fired = true;
      await hook();
    }
    return v;
  };
  const wrapDelegate = (d) => new Proxy(d, { get: (t, k) => (typeof t[k] === "function" ? (...a) => after(t[k](...a)) : t[k]) });
  const wrapTx = (tx) =>
    new Proxy(tx, {
      get: (t, k) => {
        if (k === "$queryRawUnsafe" || k === "$queryRaw") return (...a) => after(t[k](...a));
        if (k === "relayRequest") return wrapDelegate(t[k]);
        return t[k];
      },
    });
  return new Proxy(prisma, { get: (t, k) => (k === "$transaction" ? (fn, opts) => t.$transaction((tx) => fn(wrapTx(tx)), opts) : t[k]) });
}

test("S-3 判斷要不要退名額時鎖住該列：另一個行程在中間把請求改成 SENT（之後就廣播）時，不會依舊的快照退名額", async () => {
  await env.mintAndDeposit("user2", USDC(3));
  await env.sync();
  const res = await withdraw("user2", "user", USDC(1), { relay: true });
  assert.equal(res.status, 200, j(res.body));
  const id = res.body.relay.requestId;
  const r = await env.prisma.relayRequest.findUnique({ where: { id } });
  assert.equal(r.status, "QUEUED");
  const { _test } = require("../../src/workers/gaslessRelayer");

  // 這個行程判定請求過期；另一個行程在它讀取之後、更新之前，把請求改成 SENT（改成功就會廣播）
  let other;
  const hooked = interleave(env.prisma, async () => {
    other = env.prisma.relayRequest
      .updateMany({ where: { id, status: { in: ["QUEUED", "SENT"] } }, data: { status: "SENT", txHash: "0x" + "ab".repeat(32), rawTx: "0x01", txNonce: 999, sentAt: new Date() } })
      .then((x) => x.count);
    await Promise.race([other, new Promise((ok) => setTimeout(ok, 300))]);
  });
  await _test.finish(hooked, r, "EXPIRED", { lastError: "authorization expired (test)" });
  const broadcastWouldHappen = (await other) === 1;
  const row = await env.prisma.relayRequest.findUnique({ where: { id } });
  assert.ok(!(broadcastWouldHappen && row.budgetRefunded), `refunded although the other process moved it to SENT: ${j({ status: row.status, txHash: row.txHash, budgetRefunded: row.budgetRefunded })}`);
  // 有鎖時，另一個行程等到這邊結案後才更新，因為已是終態而更新不到（不會廣播）
  assert.equal(broadcastWouldHappen, false);
  assert.equal(row.status, "EXPIRED");
  assert.equal(row.budgetRefunded, true);
});
