// 加固項目的回歸測試（後端／API 面）
//   - 任何人提交的鏈上內容（無效 UTF-8、NUL 字元）不得使 Indexer 停住
//   - Indexer 停滯時停止簽發與出金
//   - 限流不能以更換（未經驗證的）地址繞過
//   - 超出範圍或格式錯誤的輸入回 4xx，不回 500、不改變狀態
//   - 帳本只對應一個部署：資料庫屬於另一個部署時拒絕啟動

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ethers } = require("ethers");
const { setup, teardown, j } = require("./harness");

let env;
before(async () => {
  env = await setup();
  await env.registerProvider("provider", 1000_000000n);
  await env.mintAndDeposit("user", 20_000000n);
  await env.sync();
});
after(async () => teardown(env));

test("供應商以無效 UTF-8 與 NUL 字元註冊：Indexer 不停住，內容以容錯方式保存", async () => {
  const other = env.address("other");
  const stake = 100_000000n;
  await env.send(env.contracts(env.wallets.owner).usdc.mint(other, stake));
  await env.send(env.contracts(env.wallets.other).usdc.approve(env.manifest.contracts.registry, stake));

  // registerProvider(string,bytes,string,uint256)：string 與 bytes 編碼相同，直接放入非法位元組
  const selector = env.read.registry.interface.getFunction("registerProvider").selector;
  const badEndpoint = "0x68747470733a2f2f" + "fffe" + "00" + "c328" + "2e6578616d706c65"; // https:// + 無效序列 + NUL
  const badUri = "0x00ff00";
  const data = selector + ethers.AbiCoder.defaultAbiCoder().encode(["bytes", "bytes", "bytes", "uint256"], [badEndpoint, "0x", badUri, stake]).slice(2);
  const tx = await env.wallets.other.sendTransaction({ to: env.manifest.contracts.registry, data });
  assert.equal((await tx.wait()).status, 1);

  // 之後的正常事件
  await env.mintAndDeposit("user2", 4_000000n);
  await env.sync();

  // 沒有停住：後面的入金已入帳；沒有死信
  assert.equal((await env.account("user2")).available, 4_000000n);
  assert.equal(await env.prisma.processedEvent.count({ where: { status: "DEAD" } }), 0);
  const meta = await env.api("GET", "/meta");
  assert.equal(meta.body.indexer.status, "synced");

  // 供應商已鏡像；字串不含 NUL
  const row = await env.prisma.provider.findUnique({ where: { address: other } });
  assert.ok(row, "provider mirrored");
  assert.equal(row.isActive, true);
  assert.equal(row.endpointUrl.includes("\u0000"), false);
  assert.ok(row.endpointUrl.startsWith("https://"));
  const list = await env.api("GET", "/providers");
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 2);
});

test("Indexer 停滯或最近一輪失敗：簽發與出金停止；恢復後照常", async () => {
  const saved = env.config.indexer.staleMs;
  env.config.indexer.staleMs = 1;
  try {
    await new Promise((r) => setTimeout(r, 20));
    const issued = await env.issue("user", "provider", 1_000000n);
    assert.equal(issued.res.status, 503, j(issued.res.body));
    assert.equal(issued.res.body.code, 50302);
    const wd = await env.requestWithdraw("user", "user", 1_000000n);
    assert.equal(wd.status, 503);
    // 沒有殘留的圈存或扣款
    const a = await env.account("user");
    assert.equal(a.locked, 0n);
    assert.equal(a.withdrawPending, 0n);
  } finally {
    env.config.indexer.staleMs = saved;
  }

  // finality 區塊不可用：最近一輪失敗，同樣停止
  env.faults.rules.push({ method: "eth_getBlockByNumber", match: (p) => p[0] === "safe", mode: "null" });
  try {
    await env.indexer.tick();
    const issued = await env.issue("user", "provider", 1_000000n);
    assert.equal(issued.res.status, 503);
  } finally {
    env.faults.rules.length = 0;
  }
  await env.sync();
  const ok = await env.issue("user", "provider", 1_000000n);
  assert.equal(ok.res.status, 200, j(ok.res.body));
});

test("限流：更換未經驗證的地址不能繞過（同一來源 IP 有總量上限）", async () => {
  const saved = env.config.server.rateLimitMultiplier;
  const savedLoopback = env.config.agent.loopbackIpFactor;
  env.config.server.rateLimitMultiplier = 1;
  // 測試從 loopback 呼叫：AGENT_LOOPBACK_IP_FACTOR（本機代理服務的 IP 桶倍數，預設 1；環境若有開啟）要先關掉，才量得到一般來源的 IP 上限
  env.config.agent.loopbackIpFactor = 1;
  await env.redis.getClient().flushdb();
  try {
    const { LIMITS, IP_FACTOR } = env.redis.rateLimiter;
    const ipCap = LIMITS.auth_prepare.maxRequests * IP_FACTOR;
    let limitedAt = null;
    const before = await env.prisma.macaroonTicket.count();
    for (let i = 0; i < ipCap + 5 && limitedAt === null; i += 10) {
      const batch = await Promise.all(
        Array.from({ length: 10 }, () =>
          env.api("POST", "/auth/macaroon/prepare", {
            userAddress: ethers.Wallet.createRandom().address,
            providerAddress: env.address("provider"),
            maxCapAmount: "1000",
          })
        )
      );
      if (batch.some((r) => r.status === 429)) limitedAt = i;
    }
    assert.ok(limitedAt !== null, "rotating addresses is eventually rate-limited by source IP");
    const created = (await env.prisma.macaroonTicket.count()) - before;
    assert.ok(created <= ipCap, "at most the IP cap of PREPARED rows was written: " + created);

    // 單一地址仍有自己的上限；大小寫變體算同一個桶
    const addr = env.address("user2");
    let r;
    for (let i = 0; i < LIMITS.user_balance.maxRequests + 1; i++) {
      r = await env.api("GET", "/user/" + (i % 2 ? addr.toLowerCase() : addr) + "/balance");
    }
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("retry-after")) > 0);
  } finally {
    env.config.server.rateLimitMultiplier = saved;
    env.config.agent.loopbackIpFactor = savedLoopback;
    await env.redis.getClient().flushdb();
  }
});

test("證據匯出限流：以供應商地址送的無效請求不會擋住本人；驗簽後以簽名者本人計次", async () => {
  const saved = env.config.server.rateLimitMultiplier;
  const savedLoopback = env.config.agent.loopbackIpFactor;
  env.config.server.rateLimitMultiplier = 1;
  env.config.agent.loopbackIpFactor = 1;
  await env.redis.getClient().flushdb();
  try {
    const { LIMITS, IP_FACTOR } = env.redis.rateLimiter;
    const cap = LIMITS.provider_evidence.maxRequests;
    const path = "/provider/" + env.address("provider") + "/evidence";
    // 未簽名、簽錯人的請求超過單一地址的上限：只計 IP 桶（上限 × IP_FACTOR），不會讓供應商的桶滿
    const junk = [];
    for (let i = 0; i < cap + 5; i += 13) {
      junk.push(
        ...(await Promise.all(
          Array.from({ length: Math.min(13, cap + 5 - i) }, async (_, k) =>
            (i + k) % 2 ? env.api("GET", path) : env.api("GET", path, undefined, await env.authHeaders("other", "*"))
          )
        ))
      );
    }
    assert.equal(junk.length, cap + 5);
    assert.ok(junk.every((r) => r.status === 401 || r.status === 403), j(junk.map((r) => r.status)));
    assert.ok(cap + 5 < cap * IP_FACTOR);

    // 供應商本人照常下載；本人另有以簽名者為鍵的上限
    const headers = await env.authHeaders("provider", "*");
    let r;
    for (let i = 0; i < cap; i++) {
      r = await env.api("GET", path + "?cursor=", undefined, headers);
      assert.equal(r.status, 200, `request ${i}: ` + j(r.body));
    }
    r = await env.api("GET", path + "?cursor=", undefined, headers);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("retry-after")) > 0);
  } finally {
    env.config.server.rateLimitMultiplier = saved;
    env.config.agent.loopbackIpFactor = savedLoopback;
    await env.redis.getClient().flushdb();
  }
});

test("超出範圍或格式錯誤的輸入：回 4xx，不回 500，也不改變狀態", async () => {
  const before = await env.account("user");
  const user = env.address("user");
  const provider = env.address("provider");
  const cases = [];

  // 超過 BIGINT 的金額與 nonce（/x402/settle 的 allowUnprepared 路徑）
  for (const over of [{ maxCap: (2n ** 70n).toString() }, { nonce: (2n ** 70n).toString() }]) {
    const auth = {
      user,
      provider,
      macaroonId: ethers.hexlify(crypto.randomBytes(32)),
      maxCap: "1000",
      chainId: String(env.config.chain.chainId),
      expiresAt: String(env.clock.nowSec() + 600),
      nonce: "1",
      ...over,
    };
    const signature = await env.rawWallet("user").signTypedData(env.eip712.domain(), env.eip712.LOCK_AUTHORIZATION_TYPES, auth);
    const res = await env.api("POST", "/x402/settle", {
      paymentPayload: { x402Version: 2, payload: { authorization: auth, signature } },
      paymentRequirements: { scheme: "settle402-batch", network: "eip155:" + env.config.chain.chainId, payTo: provider, asset: env.manifest.contracts.usdc, amount: "1000" },
    });
    cases.push(["x402 settle " + Object.keys(over)[0], res]);
    assert.equal(res.status, 200);
    assert.equal(res.body.success, false, j(res.body));
  }

  const checks = [
    ["prepare huge amount", "POST", "/auth/macaroon/prepare", { userAddress: user, providerAddress: provider, maxCapAmount: (2n ** 70n).toString() }, 400],
    ["prepare negative", "POST", "/auth/macaroon/prepare", { userAddress: user, providerAddress: provider, maxCapAmount: "-5" }, 400],
    ["prepare float", "POST", "/auth/macaroon/prepare", { userAddress: user, providerAddress: provider, maxCapAmount: "1.5" }, 400],
    ["prepare bad ttl", "POST", "/auth/macaroon/prepare", { userAddress: user, providerAddress: provider, maxCapAmount: "1000", ttlSeconds: "abc" }, 400],
    ["report huge amount", "POST", "/provider/report", { macaroonId: crypto.randomUUID(), actualAmount: "9".repeat(30), reportedAt: 1, providerSignature: "0x00" }, 400],
    ["report bad time", "POST", "/provider/report", { macaroonId: crypto.randomUUID(), actualAmount: "1", reportedAt: "1e400", providerSignature: "0x00" }, 400],
    ["withdraw huge", "POST", "/user/" + user + "/withdraw", { amount: (2n ** 70n).toString(), timestamp: env.clock.nowSec(), signature: "0x00" }, 400],
    ["dispute id not uuid", "GET", "/disputes/" + "z".repeat(36), undefined, 404],
    ["dispute id dashes", "GET", "/disputes/" + "-".repeat(36), undefined, 404],
    ["page overflow", "GET", "/providers?page=1e30&pageSize=-3", undefined, 200],
    ["macaroons bad status", "GET", "/user/" + user + "/macaroons?status=DROP", undefined, 400],
    ["bad address", "GET", "/user/0x123/balance", undefined, 400],
    ["malformed json", "POST", "/auth/macaroon", "{not json", 400],
  ];
  for (const [name, method, path, body, expected] of checks) {
    const res =
      typeof body === "string"
        ? await fetch(env.baseUrl + path, { method, headers: { "content-type": "application/json" }, body }).then(async (r) => ({ status: r.status, body: await r.json() }))
        : await env.api(method, path, body);
    assert.equal(res.status, expected, name + ": " + j(res.body));
    assert.notEqual(res.status, 500, name);
  }

  // 需簽名的匯出端點：參數錯誤同樣是 400
  const h = await env.authHeaders("provider", "*");
  const bad1 = await env.api("GET", "/provider/" + provider + "/evidence?onChainStatus=BOGUS", undefined, h);
  assert.equal(bad1.status, 400);
  const bad2 = await env.api("GET", "/provider/" + provider + "/evidence?since=abc", undefined, h);
  assert.equal(bad2.status, 400);

  const after = await env.account("user");
  assert.deepEqual([after.available, after.locked, after.version], [before.available, before.locked, before.version]);
});

test("帳本只對應一個部署：資料庫已有另一個部署的 Indexer 進度時拒絕啟動", async () => {
  const server = require("../../src/api/server");
  const { assertLedgerMatchesDeployment } = require("../../src/core/deployment");
  await assertLedgerMatchesDeployment(env.prisma); // 目前的部署：通過

  const foreign = "31337:0x00000000000000000000000000000000000000aa";
  await env.prisma.indexerState.create({ data: { id: foreign, chainId: 31337, startBlock: 0n, scannedBlock: 10n } });
  try {
    await assert.rejects(() => server.init(), /屬於另一個部署/);
    await assert.rejects(() => assertLedgerMatchesDeployment(env.prisma), /必須使用新的資料庫/);
  } finally {
    await env.prisma.indexerState.delete({ where: { id: foreign } });
  }
  await server.init();
});

test("啟動核對：錯鏈、錯誤的簽署金鑰或被授權的凍結模組都使服務拒絕啟動", async () => {
  const good = { attestationSigner: env.address("attestationSigner"), withdrawSigner: env.address("withdrawSigner") };
  await env.chain.verifyDeployment(good);

  // 本服務的金鑰不是鏈上設定的簽署者
  await assert.rejects(() => env.chain.verifyDeployment({ ...good, attestationSigner: env.address("other") }), /附署金鑰/);
  await assert.rejects(() => env.chain.verifyDeployment({ ...good, withdrawSigner: env.address("other") }), /出金簽署金鑰/);

  // 設定的 chainId 與 RPC 不同（例如把本機鏈誤設為測試網）
  const savedChain = env.config.chain.chainId;
  env.config.chain.chainId = 84532;
  try {
    await assert.rejects(() => env.chain.verifyDeployment(good), /chainId/);
  } finally {
    env.config.chain.chainId = savedChain;
  }

  // 設定的地址上沒有合約（指到舊的或錯誤的部署）
  const savedVault = env.config.chain.contracts.dispute;
  env.config.chain.contracts.dispute = "0x00000000000000000000000000000000000000aa";
  try {
    await assert.rejects(() => env.chain.verifyDeployment(good), /沒有合約/);
  } finally {
    env.config.chain.contracts.dispute = savedVault;
  }

  // 治理把凍結的 Gas 代付角色授予某個地址：Gateway 拒絕啟動（規格 v3 §1）
  const vault = env.contracts(env.wallets.owner).vault;
  const role = await env.read.vault.ROLE_PAYMENT_GATEWAY();
  await env.send(vault.setAuthorizedContract(role, env.address("other")));
  try {
    await assert.rejects(() => env.chain.verifyDeployment(good), /ROLE_PAYMENT_GATEWAY/);
  } finally {
    await env.send(vault.setAuthorizedContract(role, ethers.ZeroAddress));
  }
  await env.chain.verifyDeployment(good);
});

test("付款中介層下載：未簽名 401、簽名者與路徑不符 403、未註冊供應商 404；已註冊供應商拿到可解壓的 tgz", async () => {
  const zlib = require("zlib");
  const providerAddr = env.address("provider");
  const path = "/provider/" + providerAddr + "/sdk";
  const get = async (p, headers = {}) => {
    const res = await fetch(env.baseUrl + p, { headers });
    return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
  };

  // 沒有簽名
  assert.equal((await get(path)).status, 401);
  // 簽名內容的資源 ID 不是 "sdk"（例如拿證據匯出的簽名來用）
  assert.equal((await get(path, await env.authHeaders("provider", "*"))).status, 401);
  // 簽名者不是路徑上的供應商（other 已註冊，但路徑是 provider）
  assert.equal((await get(path, await env.authHeaders("other", "sdk"))).status, 403);
  // 簽名者與路徑相同，但不是供應商（user 只有入金）
  const notRegistered = await get("/provider/" + env.address("user") + "/sdk", await env.authHeaders("user", "sdk"));
  assert.equal(notRegistered.status, 404);
  assert.equal(JSON.parse(notRegistered.buf.toString("utf8")).code, 40402);

  // 已註冊的供應商
  const ok = await get(path, await env.authHeaders("provider", "sdk"));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "application/gzip");
  const version = require("../../package.json").version;
  assert.equal(ok.headers.get("content-disposition"), `attachment; filename="settle402-provider-${version}.tgz"`);
  assert.deepEqual([...ok.buf.subarray(0, 2)], [0x1f, 0x8b]);

  // 可解壓，內含 package.json 與入口
  const tar = zlib.gunzipSync(ok.buf);
  const names = [];
  const files = new Map();
  for (let off = 0; off + 512 <= tar.length && tar[off] !== 0; ) {
    const name = tar.subarray(off, off + 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(tar.subarray(off + 124, off + 136).toString("ascii"), 8);
    names.push(name);
    files.set(name, tar.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  const pkg = JSON.parse(files.get("package/package.json").toString("utf8"));
  assert.equal(pkg.name, "settle402-provider");
  assert.equal(pkg.version, version);
  assert.ok(names.includes("package/" + pkg.main), pkg.main);
  assert.ok(names.includes("package/provider/index.js"));
  assert.ok(!names.some((n) => n.startsWith("package/agent/")));

  // 同一版程式的 bytes 固定
  const again = await get(path, await env.authHeaders("provider", "sdk"));
  assert.ok(again.buf.equals(ok.buf));
});

test("付款中介層下載限流：驗簽前只計 IP；驗簽後以簽名者本人計次", async () => {
  const saved = env.config.server.rateLimitMultiplier;
  const savedLoopback = env.config.agent.loopbackIpFactor;
  env.config.server.rateLimitMultiplier = 1;
  env.config.agent.loopbackIpFactor = 1;
  await env.redis.getClient().flushdb();
  try {
    const cap = env.redis.rateLimiter.LIMITS.provider_sdk.maxRequests;
    const path = "/provider/" + env.address("provider") + "/sdk";
    // 以供應商地址送的無效請求超過單一地址的上限：只計 IP 桶，不擋住本人
    for (let i = 0; i < cap + 3; i++) assert.equal((await fetch(env.baseUrl + path)).status, 401);
    const headers = await env.authHeaders("provider", "sdk");
    for (let i = 0; i < cap; i++) {
      const r = await fetch(env.baseUrl + path, { headers });
      assert.equal(r.status, 200, `request ${i}`);
      await r.arrayBuffer();
    }
    const limited = await fetch(env.baseUrl + path, { headers });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
  } finally {
    env.config.server.rateLimitMultiplier = saved;
    env.config.agent.loopbackIpFactor = savedLoopback;
    await env.redis.getClient().flushdb();
  }
});
