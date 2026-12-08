// test/testnet/env.js
// 公開測試網（Base Sepolia）的驗收環境。
//
// 與本機整合測試（test/integration/harness.js）的差別：
//   - 不啟動 anvil、不鑄幣、不快轉時間。鏈上時間就是真實時間；Indexer 以 safe 區塊為準，
//     所以每次「等帳本反映鏈上事件」大約要等 safe 落後 head 的時間（Base Sepolia 約 8 分鐘）。
//   - 合約已由 scripts/testnet/deploy.js 部署；金鑰與 RPC 來自 foundry/.env 與 Backend/.env.testnet-keys。
//   - Gateway（API、Indexer、workers）仍在本機行程內執行，資料庫與 Redis 是本機測試容器。
//   - Gateway 的 RPC 經過本機的故障注入代理，可模擬回應遺失與 RPC 中斷；測試角色直接連 RPC。
//
// 會送出真實的測試網交易。只允許 chainId 84532。
//
// 跨鏈的來源鏈（規格 v3 §12.10）：以 --source <名稱或 chainId>（或環境變數 X402_TESTNET_SOURCE）指定，
// 例如 `node test/testnet/t02-crosschain.js --source arbitrumSepolia`；省略時為 Backend/.env 設定的第一條來源鏈。
// 指定的來源鏈必須在 Backend/.env 的跨鏈設定中（setup-env.js 會寫入 Solver 已登記的來源鏈）。

"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { Client } = require("pg");
const dotenv = require("dotenv");
const { ethers } = require("ethers");
const harness = require("../integration/harness");
const lib = require("../../scripts/testnet/lib");

const BACKEND = lib.BACKEND;
const ENV_FILE = path.join(BACKEND, ".env");

function log(msg, extra) {
  console.log(`[testnet ${new Date().toISOString().slice(11, 19)}] ${msg}${extra ? " " + harness.j(extra) : ""}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 命令列或環境變數指定的來源鏈名稱（lib.js 的 CHAINS 鍵）；未指定時為 null */
function requestedSource() {
  const i = process.argv.indexOf("--source");
  const v = i >= 0 ? process.argv[i + 1] : process.env.X402_TESTNET_SOURCE;
  return v ? lib.chainByName(v) : null;
}

/** 本次使用的來源鏈：{ name, chainId, src（config.crosschain.sources 的一項）} */
function pickSource(config) {
  const name = requestedSource();
  const list = config.crosschain.sources;
  const src = name ? list.find((s) => s.chainId === lib.CHAINS[name].chainId) : list[0];
  if (!src) throw new Error(`來源鏈 ${name} 不在 Backend/.env 的跨鏈設定中（已設定：${list.map((s) => s.chainId).join(", ")}）`);
  const key = Object.keys(lib.CHAINS).find((k) => lib.CHAINS[k].chainId === src.chainId);
  if (!key) throw new Error(`來源鏈 ${src.chainId} 不在 scripts/testnet/lib.js 的 CHAINS`);
  return { name: key, chainId: src.chainId, src };
}

/** 續跑紀錄的名稱：以命令列指定了 Ethereum Sepolia 以外的來源鏈時加上 chainId，不與預設來源鏈的紀錄混用 */
function stateName(base) {
  const name = requestedSource();
  return name && name !== "ethereumSepolia" ? `${base}-${lib.CHAINS[name].chainId}` : base;
}

/** 證據檔名：預設來源鏈（Ethereum Sepolia）沿用原本的名稱，其他來源鏈加上 chainId */
function evidenceName(base, env) {
  const chainId = env && env.xc ? env.xc.sourceChainId : null;
  return chainId && chainId !== lib.CHAINS.ethereumSepolia.chainId ? `${base}-${chainId}` : base;
}

/**
 * 確保資料庫存在並已套用全部 migration（可重複執行）。
 * reset：先刪除再建立。只允許名稱以 x402_base_sepolia 開頭的資料庫（本任務專用），
 * 之後 Indexer 會自部署區塊重新掃描，帳本完全由鏈上事件重建。
 */
async function ensureDatabase(url, { reset = false } = {}) {
  const u = new URL(url);
  const name = u.pathname.slice(1);
  const admin = new URL(url);
  admin.pathname = "/x402_test";
  const c = new Client({ connectionString: admin.toString() });
  await c.connect();
  try {
    if (reset) {
      if (!/^x402_base_sepolia/.test(name)) throw new Error(`拒絕重設資料庫 ${name}`);
      await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
    const exists = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (exists.rowCount === 0) await c.query(`CREATE DATABASE "${name}"`);
  } finally {
    await c.end();
  }
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    cwd: BACKEND,
    env: { ...process.env, DATABASE_URL: url },
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
  return name;
}

/**
 * @param {object} [opts]
 * @param {number} [opts.port]  API 埠（預設隨機）
 * @param {object} [opts.env]   額外的環境變數覆寫
 * @param {boolean} [opts.resetDatabase]  重建測試網專用資料庫與 Redis 投影（上一輪中途失敗、留下測試用的髒資料時使用）
 */
async function setup(opts = {}) {
  if (!fs.existsSync(ENV_FILE)) throw new Error("Backend/.env 不存在；先執行 node scripts/testnet/setup-env.js");
  const fileEnv = dotenv.parse(fs.readFileSync(ENV_FILE));
  if (fileEnv.X402_TESTNET_ENV !== "1") throw new Error("Backend/.env 不是測試網設定（缺 X402_TESTNET_ENV=1）");
  const manifestFile = lib.manifestPath(lib.CHAINS.baseSepolia.chainId);
  if (!fs.existsSync(manifestFile)) throw new Error("尚未部署：先執行 node scripts/testnet/deploy.js");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  if (Number(manifest.chainId) !== 84532) throw new Error("manifest 不是 Base Sepolia");

  const keys = lib.loadRoleKeys();
  const provider = lib.provider("baseSepolia");
  // 備援端點也要經過代理：主要端點被節流（429）時代理會改用下一個，情境測試才不會因額度中斷
  const proxy = await harness.startRpcProxy([fileEnv.RPC_URL, ...String(fileEnv.RPC_URL_FALLBACKS || "").split(",")]);
  // Backend/.env 同時是常駐服務的設定時，以 X402_TESTNET_DATABASE_URL／X402_TESTNET_REDIS_URL 改用另一個資料庫與 Redis
  // （例如本機測試容器），不與常駐服務共用帳本
  const databaseUrl = process.env.X402_TESTNET_DATABASE_URL || fileEnv.DATABASE_URL;
  await ensureDatabase(databaseUrl, { reset: !!opts.resetDatabase });

  Object.assign(process.env, {
    X402_ENV_FILE: ENV_FILE,
    RPC_URL: proxy.url, // 優先於 .env 內的值（dotenv 不覆寫已存在的變數）
    DEPLOYMENT_MANIFEST: manifestFile,
    ...(process.env.X402_TESTNET_DATABASE_URL ? { DATABASE_URL: databaseUrl } : {}),
    ...(process.env.X402_TESTNET_REDIS_URL ? { REDIS_URL: process.env.X402_TESTNET_REDIS_URL } : {}),
    ...(opts.env || {}),
  });
  delete process.env.CHAIN_ID;

  const { config, validate } = require("../../src/core/config");
  validate("api");
  validate("worker");
  validate("indexer");
  if (config.chain.chainId !== 84532) throw new Error(`設定的 chainId 是 ${config.chain.chainId}，不是 84532；中止`);
  const server = require("../../src/api/server");
  const redis = require("../../src/redis");
  await server.init();
  if (opts.resetDatabase) await redis.projection.clearAll(); // 投影的版本號隨資料庫重來，舊快照不可留

  const app = server.createApp();
  const http = await new Promise((resolve) => {
    const s = app.listen(opts.port || 0, "127.0.0.1", () => resolve(s));
  });

  const wallets = {};
  for (const [name, key] of Object.entries(keys)) wallets[name] = new ethers.Wallet(key, provider);
  const abis = require("../../src/chain/abis");
  const c = manifest.contracts;
  const contracts = (runner) => ({
    vault: new ethers.Contract(c.vault, abis.VAULT_ABI, runner),
    registry: new ethers.Contract(c.registry, abis.REGISTRY_ABI, runner),
    dispute: new ethers.Contract(c.dispute, abis.DISPUTE_ABI, runner),
    exitManager: new ethers.Contract(c.exitManager, abis.EXIT_MANAGER_ABI, runner),
    usdc: new ethers.Contract(c.usdc, abis.ERC20_ABI, runner),
  });

  const env = {
    testnet: true,
    provider,
    proxy,
    faults: proxy.faults,
    manifest,
    config,
    baseUrl: `http://127.0.0.1:${http.address().port}/v1`,
    http,
    wallets,
    address: (name) => wallets[name].address,
    keyOf: (name) => keys[name],
    contracts,
    read: contracts(provider),
    prisma: require("../../src/core/db").getPrisma(),
    redis,
    chain: require("../../src/chain"),
    clock: require("../../src/core/clock"),
    eip712: require("../../src/core/eip712"),
    ledger: require("../../src/core/ledger"),
    indexer: require("../../src/indexer"),
    indexerStatus: require("../../src/indexer/status"),
    adminKey: fileEnv.ADMIN_API_KEY,
    // 公開 RPC 由多個節點提供服務，剛上鏈的交易不一定每個節點都看得到：等兩個確認
    confirmations: 2,
    workers: {
      outbox: require("../../src/workers/outboxWorker"),
      expiry: require("../../src/workers/expiryCron"),
      reclaim: require("../../src/workers/reclaimCron"),
      settlement: require("../../src/workers/settlementPoster"),
      exitChallenger: require("../../src/workers/exitChallenger"),
      reconciliation: require("../../src/workers/reconciliation"),
    },
  };
  const h = harness.helpers(env);
  Object.assign(env, h);

  // ── 測試網專用的覆寫 ──
  const unsupported = (what) => async () => {
    throw new Error(`${what} 在公開測試網上不可用`);
  };
  env.mine = unsupported("mine");
  env.warp = unsupported("warp");
  env.fundWallet = unsupported("fundWallet（請用 scripts/testnet/fund.js）");

  /** 讓 Indexer 推進一輪並處理 Outbox（不等待） */
  env.pump = async () => {
    // X402_EXTERNAL_GATEWAY=1：另有常駐的 Gateway（Indexer 與 workers）在處理同一個資料庫時，這裡不自己推進 Indexer，只等它的進度
    if (process.env.X402_EXTERNAL_GATEWAY === "1") return { external: true };
    const r = await env.indexer.tick();
    await env.workers.outbox.drain();
    return r;
  };

  /**
   * 等到 Indexer 已掃描到指定區塊（預設：呼叫當下的 head）。
   * safe 區塊落後 head 數分鐘，這裡就是等那段時間。
   */
  env.sync = async (targetBlock, { timeoutMs = 25 * 60 * 1000 } = {}) => {
    const target = targetBlock ?? (await provider.getBlockNumber());
    const started = Date.now();
    let lastLog = 0;
    for (;;) {
      const r = await env.pump();
      const state = await env.prisma.indexerState.findFirst({ where: { chainId: config.chain.chainId } });
      const scanned = state ? Number(state.scannedBlock) : -1;
      if (scanned >= target) return scanned;
      if (Date.now() - started > timeoutMs) throw new Error(`sync timeout: scanned ${scanned} < target ${target}${r.error ? ` (${r.error})` : ""}`);
      if (Date.now() - lastLog > 60000) {
        log("waiting for safe block", { target, scanned, behind: target - scanned, error: r.error });
        lastLog = Date.now();
      }
      await sleep(10000);
    }
  };

  /**
   * 依賴前一筆交易結果的操作：節點讀取落後時（估算 gas 看到舊狀態而 revert、nonce 過舊）重試。
   * 只重試「尚未送出」的失敗；交易一旦送出就不會再送第二次。
   */
  const dependent = async (fn, attempts = 5) => {
    for (let i = 1; ; i++) {
      try {
        return await h.send(fn());
      } catch (e) {
        const notSent = e.action === "estimateGas" || e.code === "NONCE_EXPIRED" || /nonce too low|nonce has already been used/i.test(e.message);
        if (!notSent || i >= attempts) throw e;
        await sleep(3000);
      }
    }
  };
  env.dependent = dependent;

  // ── 跨鏈入金（已部署 Solver 並在 .env 設定 CROSSCHAIN_MANIFEST 時）──
  if (config.crosschain.enabled) {
    const x = config.crosschain;
    const picked = pickSource(config);
    const s = picked.src; // 本次使用的來源鏈
    const cctp = require("../../src/crosschain/cctp");
    const sourceProvider = lib.provider(picked.name);
    const srcWallet = (name) => new ethers.Wallet(keys[name], sourceProvider);
    const SRC_ERC20 = [
      "function balanceOf(address) view returns (uint256)",
      "function approve(address,uint256) returns (bool)",
      "function allowance(address,address) view returns (uint256)",
    ];
    const solver32 = cctp.toBytes32(x.solver);
    log("source chain", { chain: picked.name, chainId: s.chainId, domain: s.domain });
    env.xc = {
      config: x,
      // 本次使用的來源鏈（config.crosschain.sources 的一項）；t02／t04／t05 依此送交易與查詢
      source: s,
      sourceName: picked.name,
      sourceChainId: s.chainId,
      sourceLabel: lib.CHAINS[picked.name].name,
      sourceProvider,
      solver: new ethers.Contract(x.solver, abis.SOLVER_ABI, provider),
      solverAs: (name) => new ethers.Contract(x.solver, abis.SOLVER_ABI, wallets[name]),
      solverAddress: wallets.solver.address,
      workers: {
        watcher: require("../../src/workers/cctpWatcher"),
        bot: require("../../src/workers/solverBot"),
        relayer: require("../../src/workers/cctpRelayer"),
      },
      srcWallet,
      sourceBalance: (name) => new ethers.Contract(s.usdc, SRC_ERC20, sourceProvider).balanceOf(wallets[name].address),
      /** 在來源鏈燒毀：使用者自己的錢包送出，受益人預設為自己 */
      async burn(name, amount, o = {}) {
        const w = srcWallet(name);
        const usdc = new ethers.Contract(s.usdc, SRC_ERC20, w);
        const messenger = new ethers.Contract(s.tokenMessenger, cctp.TOKEN_MESSENGER_ABI, w);
        const beneficiary = o.beneficiary || w.address;
        const salt = o.salt || ethers.hexlify(ethers.randomBytes(32));
        if ((await usdc.allowance(w.address, s.tokenMessenger)) < amount) {
          await dependent(() => usdc.approve(s.tokenMessenger, ethers.MaxUint256));
        }
        const receipt = await dependent(() =>
          messenger.depositForBurnWithHook(
            amount,
            x.localDomain,
            solver32,
            s.usdc,
            solver32,
            o.maxFee ?? 0n,
            o.minFinalityThreshold ?? x.standardFinalityThreshold,
            cctp.encodeHook(beneficiary, salt)
          )
        );
        return { receipt, txHash: receipt.hash.toLowerCase(), salt, beneficiary };
      },
      depositOf: (txHash) => env.prisma.crossChainDeposit.findFirst({ where: { sourceChainId: s.chainId, sourceTxHash: txHash.toLowerCase() } }),
      /**
       * 驅動 Indexer 與跨鏈 worker，直到 predicate 回傳真值。
       * @param {() => Promise<any>} predicate
       * @param {{bot?:boolean, relayer?:boolean, timeoutMs?:number, what?:string}} [o]
       */
      async drive(predicate, o = {}) {
        const { bot = true, relayer = true, timeoutMs = 40 * 60 * 1000, what = "condition" } = o;
        const started = Date.now();
        let lastLog = Date.now();
        for (;;) {
          const rounds = { watcher: await env.xc.workers.watcher.runOnce() };
          if (bot) rounds.bot = await env.xc.workers.bot.runOnce();
          if (relayer) rounds.relayer = await env.xc.workers.relayer.runOnce();
          await env.pump();
          const v = await predicate();
          if (v) return v;
          if (Date.now() - started > timeoutMs) throw new Error("timeout waiting for " + what + ": " + harness.j(rounds));
          if (Date.now() - lastLog > 120000) {
            log("waiting for " + what, { elapsedSec: Math.round((Date.now() - started) / 1000) });
            lastLog = Date.now();
          }
          await sleep(6000);
        }
      },
    };
  }

  // ── 周邊合約（已部署 Router 並在 .env 設定 manifest 時）──
  // 來源鏈的 Router 是本次使用的來源鏈（env.xc.source）的那一個
  const sourceRouterCfg = env.xc ? env.xc.source.router : null;
  if (config.routers.deposit || sourceRouterCfg) {
    const r = config.routers;
    env.routers = {
      deposit: r.deposit,
      source: sourceRouterCfg,
      depositRouter: (runner) => new ethers.Contract(r.deposit.address, abis.DEPOSIT_ROUTER_ABI, runner || provider),
      sourceRouter: (runner) => new ethers.Contract(sourceRouterCfg.address, abis.SOURCE_ROUTER_ABI, runner || env.xc.sourceProvider),
    };
    env.gaslessWorker = require("../../src/workers/gaslessRelayer");
  }

  /** approve + deposit（使用帳戶錢包內既有的 USDC） */
  env.deposit = async (name, amount) => {
    const cc = env.contracts(env.wallets[name]);
    await dependent(() => cc.usdc.approve(c.vault, amount));
    return dependent(() => cc.vault.deposit(amount));
  };
  env.mintAndDeposit = env.deposit;

  env.registerProvider = async (name, stake, endpoint = "https://provider.example/api") => {
    const cc = env.contracts(env.wallets[name]);
    await dependent(() => cc.usdc.approve(c.registry, stake));
    return dependent(() => cc.registry.registerProvider(endpoint, "0x", "", stake));
  };

  env.walletBalance = (name) => env.read.usdc.balanceOf(env.address(name));
  /** 對 Vault 的 USDC 授權（爭議保證金由錢包支付） */
  env.approveVault = (name, amount = ethers.MaxUint256) => dependent(() => env.contracts(env.wallets[name]).usdc.approve(c.vault, amount));
  /** 以 proof 出金（proof 剛簽出、鏈上狀態剛變動時同樣可能遇到讀取落後） */
  env.executeWithdraw = (name, proof) =>
    dependent(() => env.contracts(env.wallets[name]).vault[proof.method](proof.amount, proof.deadline, proof.nonce, proof.signature));

  env.assertReconciled = async (assert) => {
    const r = await env.workers.reconciliation.runOnce();
    assert.deepEqual(r.chainMismatches, [], "ledger must match on-chain balances");
    assert.equal(r.chainUnknown, 0, "chain balances must be readable at the scanned block");
    const again = await env.workers.reconciliation.runOnce({ repairRedis: false });
    assert.equal(again.redisMismatches, 0, "redis projection must match PostgreSQL");
    return r;
  };

  log("environment ready", { api: env.baseUrl, vault: c.vault, database: new URL(databaseUrl).pathname.slice(1) });
  return env;
}

async function teardown(env) {
  if (!env) return;
  env.http.closeAllConnections?.();
  await new Promise((r) => env.http.close(r));
  await require("../../src/core/db").disconnect();
  try {
    await env.redis.close();
  } catch {
    /* ignore */
  }
  env.chain.resetProvider();
  if (env.xc) {
    require("../../src/crosschain").reset();
    env.xc.sourceProvider.destroy();
  }
  require("../../src/gasless").reset();
  env.proxy.server.closeAllConnections?.();
  await new Promise((r) => env.proxy.server.close(r));
  env.provider.destroy();
}

/** 把一次執行的結果寫成證據檔（只含公開資料：地址、交易雜湊、金額） */
function saveEvidence(name, data) {
  const dir = path.join(__dirname, "evidence");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.json`);
  const body = JSON.stringify({ recordedAt: new Date().toISOString(), ...data }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
  fs.writeFileSync(file, body + "\n");
  return file;
}

module.exports = { setup, teardown, log, sleep, saveEvidence, evidenceName, stateName, requestedSource, j: harness.j };
