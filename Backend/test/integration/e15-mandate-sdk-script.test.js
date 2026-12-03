// E15：支出委託的 SDK 與撤銷腳本——以本機 anvil 上的真實 Vault 驗證（AGENT_MANDATE_PLAN_2026-12 §5.4、§5.6、§7.5；AC-7、AC-8、AC-11）
//
// 只需要 anvil 與 foundry/out 的合約 artifact（forge build 的輸出）；不需要 PostgreSQL、Redis 或 Gateway：
//   - 部署 MockUSDC 與 Vault（proxy），擁有者的帳戶**沒有 ETH**：撤銷由代送者付 gas（任何人憑簽名都能代送）
//   - 登記一份委託；委派金鑰簽的憑證由供應商 SDK 驗證（credential.checkOnChain 讀鏈上的委託、撤銷與已用額度）
//   - scripts/provider-verify.js：--allow-delegated 才接受委派簽名，輸出 signer 與委託狀態
//   - scripts/revoke-mandate.js：--print-typed-data 給任何錢包簽；擁有者的簽名由代送者送出（revokeMandateFor）；
//     簽名不符不花 gas、已撤銷不重送、沒有 RELAYER_KEY 不送、私鑰不出現在輸出；尚未登記的委託也能撤銷，之後不能再登記
//   - AC-8：Gateway 不在場，供應商以既有格式的證據包（SettlementItem）自行結算委託憑證；超過額度的項目以原因碼 15 被拒、
//     SDK 把它標為最終狀態；撤銷界線外的憑證在預檢就被歸類為 MANDATE_REVOKED_BOUND

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { ethers } = require("ethers");
const { startAnvil, stopProc, KEYS, FOUNDRY, BACKEND } = require("./harness");
const t = require("../../sdk/common/types");
const credential = require("../../sdk/common/credential");
const mandateRules = require("../../sdk/common/mandate");
const { selfSettle, REJECT_REASONS } = require("../../sdk/provider/settle");
const { verify: providerVerify } = require("../../scripts/provider-verify");
const revokeScript = path.join(BACKEND, "scripts", "revoke-mandate.js");

const artifact = (sol, name) => JSON.parse(fs.readFileSync(path.join(FOUNDRY, "out", `${sol}.sol`, `${name}.json`), "utf8"));
const deployFrom = async (art, signer, args = []) => {
  const f = new ethers.ContractFactory(art.abi, art.bytecode.object, signer);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  return c;
};

let anvil;
let provider;
let chainId;
let vault;
let vaultAddr;
let usdc;
let domain;
let relayer; // 代送者與付 gas 的帳戶
let attester; // Gateway 的附署金鑰
let owner; // 擁有者：沒有 ETH
let delegate;
let stranger;
let providerW;
let M; // 登記的委託
let MH; // 它的 mandateHash
let head;
const CAP = 500_000n;
const TOTAL = 1_000_000n;

before(async () => {
  anvil = await startAnvil(31337);
  provider = anvil.provider;
  chainId = 31337;
  const deployer = new ethers.Wallet(KEYS[0], provider);
  relayer = new ethers.Wallet(KEYS[3], provider);
  attester = new ethers.Wallet(KEYS[2], provider);
  owner = ethers.Wallet.createRandom().connect(provider);
  delegate = ethers.Wallet.createRandom().connect(provider);
  stranger = ethers.Wallet.createRandom().connect(provider);
  providerW = ethers.Wallet.createRandom().connect(provider);

  usdc = await deployFrom(artifact("MockUSDC", "MockUSDC"), deployer);
  const impl = await deployFrom(artifact("Vault", "Vault"), deployer);
  const vaultArt = artifact("Vault", "Vault");
  const init = new ethers.Interface(vaultArt.abi).encodeFunctionData("initialize", [await usdc.getAddress(), new ethers.Wallet(KEYS[1]).address, attester.address, deployer.address]);
  const proxy = await deployFrom(artifact("ERC1967Proxy", "ERC1967Proxy"), deployer, [await impl.getAddress(), init]);
  vaultAddr = ethers.getAddress(await proxy.getAddress());
  vault = new ethers.Contract(vaultAddr, vaultArt.abi, relayer);
  domain = t.domain(chainId, vaultAddr);

  // 擁有者的 Vault 餘額：由部署者以 depositFor 入帳（擁有者自己不需要 ETH）
  await (await usdc.connect(deployer).mint(deployer.address, 10_000_000n)).wait();
  await (await usdc.connect(deployer).approve(vaultAddr, 10_000_000n)).wait();
  await (await vault.connect(deployer).depositFor(owner.address, 10_000_000n)).wait();

  head = (await provider.getBlock("latest")).timestamp;
  M = {
    owner: owner.address,
    delegate: delegate.address,
    maxPerLock: CAP,
    totalCap: TOTAL,
    validAfter: BigInt(head - 60),
    expiresAt: BigInt(head + 7 * 86400),
    registerBy: BigInt(head + 3600),
    salt: ethers.id("e15-mandate"),
  };
  MH = t.mandateHash(domain, M);
  const mandateTd = t.buildSpendingMandateTypedData(domain, M);
  const ownerSig = await owner.signTypedData(mandateTd.domain, mandateTd.types, mandateTd.message);
  const delegateSig = await delegate.signTypedData(domain, t.DELEGATE_ACCEPTANCE_TYPES, { mandateHash: MH });
  await (await vault.registerMandate(M, ownerSig, delegateSig)).wait();
});

after(async () => {
  if (anvil) await stopProc(anvil.proc);
});

// ── 憑證 ──────────────────────────────────

const acceptedFor = (providerAddr) => ({
  scheme: t.SCHEME,
  network: `eip155:${chainId}`,
  asset: ethers.ZeroAddress,
  payTo: providerAddr,
  amount: "1000",
  extra: { vault: vaultAddr, pricePerCall: "1000", delegatedSigners: true },
});

let seq = 0;
/** 一張委派簽名的憑證（Gateway 以 attester 附署）與供應商簽的用量回報組成的證據包 */
async function make({ signer = delegate, user = owner, maxCap = 300_000n, expiresAt = head + 600, report = 100_000n } = {}) {
  const macaroonId = ethers.id(`e15-${++seq}`);
  const auth = { user: user.address, provider: providerW.address, macaroonId, maxCap: String(maxCap), chainId: String(chainId), expiresAt: String(expiresAt), nonce: String(seq) };
  const norm = t.normalizeLockAuth(auth);
  const payment = {
    x402Version: 2,
    accepted: acceptedFor(providerW.address),
    payload: {
      authorization: auth,
      signature: t.normalizeSignature(await signer.signTypedData(domain, t.LOCK_AUTHORIZATION_TYPES, norm)),
      gatewayAttestation: t.normalizeSignature(await attester.signTypedData(domain, t.LOCK_AUTHORIZATION_TYPES, norm)),
    },
  };
  const signedReport = await credential.signUsageReport(providerW, { chainId, vault: vaultAddr }, { macaroonId, actualAmount: report, reportedAt: head });
  return { payment, macaroonId, evidence: credential.buildEvidence(payment, { chainId, vault: vaultAddr }, signedReport, null) };
}

const verifyOf = (payment, delegation = "allow") =>
  credential.verifyPaymentPayload(payment, { provider: providerW.address, chainId, vault: vaultAddr, now: head, delegation });

// ── SDK：checkOnChain ─────────────────────

test("checkOnChain：委派簽名的憑證讀鏈上的委託；通過時回傳委託編號與剩餘額度；擁有者本人簽的憑證不讀委託", async () => {
  const c = await make();
  const v = verifyOf(c.payment);
  assert.deepEqual([v.ok, v.delegated, v.signer, v.payer], [true, true, delegate.address, owner.address]);
  const oc = await credential.checkOnChain(provider, vaultAddr, v);
  assert.equal(oc.ok, true, JSON.stringify(oc, (_, x) => (typeof x === "bigint" ? x.toString() : x)));
  assert.deepEqual([oc.mandate.hash, oc.mandate.owner, oc.mandate.remaining, oc.mandate.revokedAt, oc.mandate.notYetValid], [MH, owner.address, TOTAL, 0n, false]);

  const own = await make({ signer: owner });
  const vo = verifyOf(own.payment);
  assert.equal(vo.delegated, false);
  assert.deepEqual(await credential.checkOnChain(provider, vaultAddr, vo), { ok: true });
});

test("checkOnChain：沒有登記的簽名者、擁有者不符、超過單張上限、期限落在委託之外，都以合約相同的原因拒絕", async () => {
  const reason = async (o) => {
    const c = await make(o);
    const v = verifyOf(c.payment);
    assert.equal(v.ok, true);
    const oc = await credential.checkOnChain(provider, vaultAddr, v);
    assert.equal(oc.ok, false);
    return oc.reason;
  };
  assert.equal(await reason({ signer: stranger }), "invalid_user_signature", "an unregistered signer looks like a bad signature");
  assert.equal(await reason({ user: stranger }), "mandate_owner_mismatch");
  assert.equal(await reason({ maxCap: CAP + 1n }), "mandate_cap_per_lock");
  assert.equal(await reason({ expiresAt: Number(M.expiresAt) + 3601 }), "mandate_time_bound");
  // 附署者不在有效集合：與委託無關的原因先判斷
  const c = await make();
  const v = verifyOf(c.payment);
  assert.equal((await credential.checkOnChain(provider, vaultAddr, { ...v, attester: stranger.address })).reason, "invalid_attestation");
});

test("scripts/provider-verify.js：預設拒絕委派簽名；--allow-delegated 才接受，輸出 payer、signer 與委託狀態", async () => {
  const c = await make();
  const args = { rpc: anvil.rpcUrl, payment: c.payment, providerAddress: providerW.address };
  assert.deepEqual(await providerVerify(args), { ok: false, reason: "invalid_user_signature" });
  const out = await providerVerify({ ...args, allowDelegated: true });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual([out.payer, out.signer, out.delegated, out.macaroonId], [owner.address, delegate.address, true, c.macaroonId]);
  assert.deepEqual(out.mandate, { hash: MH, owner: owner.address, remaining: TOTAL.toString(), revokedAt: "0", notYetValid: false });
  // 擁有者本人簽的憑證：不需要 --allow-delegated，欄位不含 mandate
  const own = await make({ signer: owner });
  const o2 = await providerVerify({ ...args, payment: own.payment });
  assert.deepEqual([o2.ok, o2.signer, o2.delegated, "mandate" in o2], [true, owner.address, false, false]);
  // 沒登記的簽名者：allow 也被鏈上核對擋下
  const bad = await make({ signer: stranger });
  assert.deepEqual(await providerVerify({ ...args, payment: bad.payment, allowDelegated: true }), { ok: false, reason: "invalid_user_signature" });
});

// ── scripts/revoke-mandate.js（AC-11）───────

const mandateJson = (m) => ({ owner: m.owner, delegate: m.delegate, maxPerLock: m.maxPerLock.toString(), totalCap: m.totalCap.toString(), validAfter: m.validAfter.toString(), expiresAt: m.expiresAt.toString(), registerBy: m.registerBy.toString(), salt: m.salt });
let tmpDir;
function writeMandate(m, name = "mandate.json") {
  tmpDir ||= fs.mkdtempSync(path.join(os.tmpdir(), "e15-"));
  const f = path.join(tmpDir, name);
  fs.writeFileSync(f, JSON.stringify(mandateJson(m)));
  return f;
}
/** 在子行程執行腳本（與使用者實際的用法相同）；env 只帶需要的變數 */
function run(args, env = {}) {
  const r = spawnSync(process.execPath, [revokeScript, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env }, timeout: 60000 });
  let json = null;
  try {
    json = JSON.parse(r.status === 0 ? r.stdout : r.stdout || r.stderr.split("\n")[0]);
  } catch {
    /* 非 JSON */
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

test("revoke-mandate：--print-typed-data 的輸出可交給任何錢包簽；簽出來的簽名就是 Vault 驗證的 RevokeMandate", async () => {
  const f = writeMandate(M);
  const r = run(["--print-typed-data", "--vault", vaultAddr, "--chain-id", String(chainId), "--mandate", f]);
  assert.equal(r.status, 0, r.stderr);
  const out = r.json;
  assert.equal(out.mandateHash, MH);
  assert.equal(out.owner, owner.address);
  assert.equal(out.typedData.primaryType, "RevokeMandate");
  // 錢包格式含 EIP712Domain
  assert.equal(out.eth_signTypedData_v4.types.EIP712Domain.length, 4);
  assert.deepEqual(out.eth_signTypedData_v4.domain, domain);
  // 逐欄位給也可以，結果相同；缺欄位、數字格式錯誤是用法錯誤（結束狀態 2）
  const byFlags = run(["--print-typed-data", "--vault", vaultAddr, "--chain-id", String(chainId), "--owner", M.owner, "--delegate", M.delegate, "--max-per-lock", M.maxPerLock.toString(), "--total-cap", M.totalCap.toString(), "--valid-after", M.validAfter.toString(), "--expires-at", M.expiresAt.toString(), "--register-by", M.registerBy.toString(), "--salt", M.salt]);
  assert.equal(byFlags.status, 0, byFlags.stderr);
  assert.equal(byFlags.json.mandateHash, MH);
  assert.equal(run(["--print-typed-data", "--vault", vaultAddr, "--chain-id", String(chainId), "--owner", M.owner]).status, 2);
  const badNum = { ...mandateJson(M), totalCap: "-1" };
  fs.writeFileSync(path.join(tmpDir, "bad.json"), JSON.stringify(badNum));
  assert.equal(run(["--print-typed-data", "--vault", vaultAddr, "--chain-id", String(chainId), "--mandate", path.join(tmpDir, "bad.json")]).status, 2);
  // 錢包（這裡用擁有者的金鑰代表）簽 typedData：簽名者是 owner
  const td = out.typedData;
  const sig = await owner.signTypedData(td.domain, td.types, td.message);
  assert.equal(ethers.verifyTypedData(td.domain, td.types, td.message, sig), owner.address);
});

test("revoke-mandate：用法與簽名檢查——沒有 RELAYER_KEY 不送；簽名不是 owner 的不花 gas；--dry-run 只模擬", async () => {
  const f = writeMandate(M);
  const td = run(["--print-typed-data", "--vault", vaultAddr, "--chain-id", String(chainId), "--mandate", f]).json.typedData;
  const good = await owner.signTypedData(td.domain, td.types, td.message);
  const bad = await delegate.signTypedData(td.domain, td.types, td.message);
  const base = ["--rpc", anvil.rpcUrl, "--vault", vaultAddr, "--mandate", f];

  // 沒有 RELAYER_KEY：用法錯誤，什麼都沒送
  assert.equal(run([...base, "--signature", good]).status, 2);
  // 簽名不是 owner 簽的：結束狀態 1，沒有交易（代送者餘額不變）
  const before = await provider.getBalance(relayer.address);
  const wrong = run([...base, "--signature", bad], { RELAYER_KEY: KEYS[3] });
  assert.equal(wrong.status, 1);
  assert.equal(wrong.json.reason, "signature_not_from_owner");
  assert.equal(await provider.getBalance(relayer.address), before);
  // 簽的是別的委託（欄位不同）：同樣不是 owner 對這份委託的簽名
  const other = writeMandate({ ...M, salt: ethers.id("another") }, "other.json");
  assert.equal(run(["--rpc", anvil.rpcUrl, "--vault", vaultAddr, "--mandate", other, "--signature", good], { RELAYER_KEY: KEYS[3] }).json.reason, "signature_not_from_owner");
  // 簽名格式錯誤
  assert.match(run([...base, "--signature", "0x1234"], { RELAYER_KEY: KEYS[3] }).json.reason, /^bad_signature/);
  // 不是 Vault 的位址：讀鏈失敗，結束狀態 1
  const notVault = run(["--rpc", anvil.rpcUrl, "--vault", owner.address, "--mandate", f, "--signature", good], { RELAYER_KEY: KEYS[3] });
  assert.equal(notVault.status, 1);
  assert.equal(await vault.getMandateRevokedAt(MH), 0n, "nothing was revoked by the failed attempts");
  // --dry-run：模擬通過，不送交易，也不需要 RELAYER_KEY
  const dry = run([...base, "--signature", good, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual([dry.json.ok, dry.json.dryRun, dry.json.alreadyRevoked], [true, true, false]);
  assert.equal(await vault.getMandateRevokedAt(MH), 0n);
});

test("AC-11 revoke-mandate：擁有者沒有 ETH，任何人憑擁有者的簽名代送 revokeMandateFor；私鑰不出現在輸出；重送不再上鏈", async () => {
  assert.equal(await provider.getBalance(owner.address), 0n, "the owner has no ETH");
  const f = writeMandate(M);
  const td = run(["--print-typed-data", "--vault", vaultAddr, "--chain-id", String(chainId), "--mandate", f]).json.typedData;
  const sigFile = path.join(tmpDir, "owner.sig");
  fs.writeFileSync(sigFile, `${await owner.signTypedData(td.domain, td.types, td.message)}\n`);
  const args = ["--rpc", anvil.rpcUrl, "--vault", vaultAddr, "--mandate", f, "--signature-file", sigFile];

  const r = run(args, { RELAYER_KEY: KEYS[3] });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const onChain = await vault.getMandateRevokedAt(MH);
  assert.ok(onChain > 0n);
  assert.deepEqual([r.json.ok, r.json.alreadyRevoked, r.json.mandateHash, r.json.revokedAt], [true, false, MH, onChain.toString()]);
  const rc = await provider.getTransactionReceipt(r.json.txHash);
  assert.equal(rc.from, relayer.address, "the relayer paid the gas, not the owner");
  assert.equal(rc.status, 1);
  // 私鑰不出現在任何輸出
  assert.ok(!r.stdout.includes(KEYS[3].slice(2)) && !r.stderr.includes(KEYS[3].slice(2)));
  // 鏈上事件
  const logs = await vault.queryFilter(vault.filters.MandateRevoked(MH), 0, "latest");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].args.owner, owner.address);

  // 重送：已撤銷，不送交易，回報既有的 revokedAt（revokedAt 只寫第一次）
  const nonceBefore = await provider.getTransactionCount(relayer.address);
  const again = run(args, { RELAYER_KEY: KEYS[3] });
  assert.equal(again.status, 0);
  assert.deepEqual([again.json.alreadyRevoked, again.json.revokedAt, again.json.txHash], [true, onChain.toString(), undefined]);
  assert.equal(await provider.getTransactionCount(relayer.address), nonceBefore);

  // 撤銷之後不能再登記（即使簽名有效、仍在 registerBy 之內）
  const ownerSig = await owner.signTypedData(domain, t.SPENDING_MANDATE_TYPES, t.normalizeMandate(M));
  const delegateSig = await delegate.signTypedData(domain, t.DELEGATE_ACCEPTANCE_TYPES, { mandateHash: MH });
  // 已登記的委託重送回傳成功（冪等，含已撤銷者；第 4.1 節第 1 步）
  await vault.registerMandate.staticCall(M, ownerSig, delegateSig);
});

test("AC-11 revoke-mandate：尚未登記的委託也能撤銷，之後不能登記（擁有者簽了卻不想用的委託可事先作廢）", async () => {
  const delegate2 = ethers.Wallet.createRandom();
  const m2 = { ...M, delegate: delegate2.address, salt: ethers.id("never-registered") };
  const h2 = t.mandateHash(domain, m2);
  const f = writeMandate(m2, "m2.json");
  const td = run(["--print-typed-data", "--vault", vaultAddr, "--chain-id", String(chainId), "--mandate", f]).json.typedData;
  const sig = await owner.signTypedData(td.domain, td.types, td.message);
  const r = run(["--rpc", anvil.rpcUrl, "--vault", vaultAddr, "--mandate", f, "--signature", sig], { RELAYER_KEY: KEYS[3] });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok((await vault.getMandateRevokedAt(h2)) > 0n);
  assert.equal((await vault.getMandate(h2)).owner, ethers.ZeroAddress, "it was never registered");
  const ownerSig = await owner.signTypedData(domain, t.SPENDING_MANDATE_TYPES, t.normalizeMandate(m2));
  const delegateSig = await delegate2.signTypedData(domain, t.DELEGATE_ACCEPTANCE_TYPES, { mandateHash: h2 });
  await assert.rejects(vault.registerMandate.staticCall(m2, ownerSig, delegateSig), /Vault__MandateRevoked/);
});

// ── 撤銷之後的 SDK 與自行結算（AC-8）──────

test("撤銷之後：checkOnChain 對撤銷界線內的憑證仍通過、界線外的以 mandate_revoked_bound 拒絕", async () => {
  const revokedAt = await vault.getMandateRevokedAt(MH);
  const inside = await make({ expiresAt: Number(revokedAt) + 3600 + 600 }); // 剛好在界線上：仍可結算
  const vi = credential.verifyPaymentPayload(inside.payment, { provider: providerW.address, chainId, vault: vaultAddr, now: head, delegation: "allow" });
  const oi = await credential.checkOnChain(provider, vaultAddr, vi);
  assert.equal(oi.ok, true);
  assert.equal(oi.mandate.revokedAt, revokedAt);
  const outside = await make({ expiresAt: Number(revokedAt) + 3600 + 600 + 1 });
  const vo = credential.verifyPaymentPayload(outside.payment, { provider: providerW.address, chainId, vault: vaultAddr, now: head, delegation: "allow" });
  assert.deepEqual(await credential.checkOnChain(provider, vaultAddr, vo), { ok: false, reason: "mandate_revoked_bound" });
});

test("AC-8 Gateway 不在場：供應商以既有格式的證據包自行結算委託憑證；超過額度的項目被拒（15）並標為最終狀態；撤銷界線外的在預檢歸類為 MANDATE_REVOKED_BOUND", async () => {
  const revokedAt = Number(await vault.getMandateRevokedAt(MH));
  // 前三張到期時間相同（head + 600）：撤銷界線內，依序占用 100k、500k、再 500k（超過 totalCap 1M）
  const e1 = await make({ maxCap: 300_000n, report: 100_000n });
  const e2 = await make({ maxCap: 500_000n, report: 500_000n });
  const e3 = await make({ maxCap: 500_000n, report: 500_000n });
  // 第四張的到期時間在撤銷界線外
  const e4 = await make({ maxCap: 300_000n, expiresAt: revokedAt + 3600 + 600 + 60, report: 100_000n });
  const evidences = [e1, e2, e3, e4].map((e) => e.evidence);

  // 供應商側證據的格式與非委託憑證相同：沒有任何委託專用欄位
  assert.deepEqual(Object.keys(e1.evidence).sort(), ["authorization", "chainId", "lockAttestation", "macaroonId", "providerSignature", "report", "settlementAttestation", "userSignature", "vault", "version"]);

  // 時間走到所有憑證的結算寬限期之後、自行送鏈窗口之內（不需要 Gateway 的結算附署）
  const e4Expiry = revokedAt + 3600 + 600 + 60;
  await provider.send("evm_setNextBlockTimestamp", [e4Expiry + 7200 + 120]);
  await provider.send("evm_mine", []);

  const balBefore = await vault.getUserBalance(owner.address);
  const out = await selfSettle({ wallet: relayer, evidences, limits: { waitTimeoutMs: 30_000, pollMs: 100 } });
  const byId = Object.fromEntries(out.items.map((i) => [i.macaroonId, i]));

  assert.equal(byId[e1.macaroonId].applied, true, JSON.stringify(byId[e1.macaroonId]));
  assert.equal(byId[e2.macaroonId].applied, true);
  // e3：預檢時額度還夠（e1、e2 尚未上鏈），同一批上鏈時被合約以 15 拒絕；SDK 的原因名稱與最終狀態
  assert.equal(byId[e3.macaroonId].applied, false);
  assert.equal(byId[e3.macaroonId].reason, "MANDATE_TOTAL_EXCEEDED");
  assert.equal(byId[e3.macaroonId].final, true, "a permanent mandate rejection is final");
  assert.deepEqual(out.rejected.map((r) => r.reason), ["MANDATE_TOTAL_EXCEEDED"]);
  assert.equal(REJECT_REASONS[15], "MANDATE_TOTAL_EXCEEDED");
  // e4：預檢的模擬就被拒，歸類出撤銷界線（沒有送上鏈）
  assert.equal(byId[e4.macaroonId].action, "skip");
  assert.equal(byId[e4.macaroonId].reason, "MANDATE_REVOKED_BOUND");
  assert.equal(byId[e4.macaroonId].final, true);

  // 鏈上事實：額度只計入成功的兩筆；擁有者被扣 600k、供應商入帳 600k；事件順序與 spentAfter 遞增
  assert.equal(await vault.getMandateSpent(MH), 600_000n);
  assert.equal(await vault.getUserBalance(owner.address), balBefore - 600_000n);
  assert.equal(await vault.getUserBalance(providerW.address), 600_000n);
  assert.equal(await vault.isSettled(e3.macaroonId), false);
  assert.equal(await vault.isSettled(e4.macaroonId), false);
  const applied = await vault.queryFilter(vault.filters.DelegatedSettlementApplied(), 0, "latest");
  assert.deepEqual(applied.map((l) => [l.args.mandateHash, l.args.owner, l.args.amount, l.args.spentAfter]), [
    [MH, owner.address, 100_000n, 100_000n],
    [MH, owner.address, 500_000n, 600_000n],
  ]);

  // 再跑一次：已結算的是 already settled（最終），被拒的仍是同樣的永久原因（不再嘗試上鏈）
  const again = await selfSettle({ wallet: relayer, evidences, limits: { waitTimeoutMs: 30_000, pollMs: 100 } });
  const reasons = Object.fromEntries(again.items.map((i) => [i.macaroonId, i.reason]));
  assert.match(reasons[e1.macaroonId], /already settled/);
  assert.equal(reasons[e3.macaroonId], "MANDATE_TOTAL_EXCEEDED");
  assert.equal(reasons[e4.macaroonId], "MANDATE_REVOKED_BOUND");
  assert.ok(again.items.every((i) => i.final === true));
  assert.equal(again.txs.length, 0, "nothing more was sent");

  // 用 sdk/common/mandate.js 的純函式對照鏈上的狀態（與合約同一個順序）
  const m = await vault.getMandate(MH);
  const c = mandateRules.classifyDelegated({
    auth: t.normalizeLockAuth(e3.evidence.authorization),
    amount: 500_000n,
    mandate: { owner: m.owner, validAfter: m.validAfter, expiresAt: m.expiresAt, maxPerLock: m.maxPerLock, totalCap: m.totalCap },
    spent: await vault.getMandateSpent(MH),
    revokedAt: await vault.getMandateRevokedAt(MH),
    blockTimestamp: BigInt((await provider.getBlock("latest")).timestamp),
  });
  assert.equal(c.reason, 15);
});
