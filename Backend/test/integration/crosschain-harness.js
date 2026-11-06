// test/integration/crosschain-harness.js
// 跨鏈入金的整合測試環境（harness.js 的擴充）。
//
//   - 來源鏈：第二個 anvil（chainId 31338），部署 MockUSDC 與模擬的 Circle CCTP V2 合約。
//   - 目標鏈：harness 的 anvil（31337），以 foundry/script/DeploySolver.s.sol 部署 Solver 與模擬的 CCTP 合約。
//   - Circle 證明服務：本檔內的 HTTP 伺服器，回應格式與 Iris 的 /v2/messages 相同。
//     它讀來源鏈的 MessageSent 事件，填入 nonce 與實際費用後，以測試用的簽署者金鑰簽名。
//     可由測試控制：暫不出證明（hold）、服務不可用（down）。
//
//   - 周邊合約（opts.routers）：目標鏈的 DepositRouter 與來源鏈的 SourceRouter（script/DeployRouters.s.sol），
//     各自搭配固定匯率的模擬 Uniswap（1 WETH = 2,000 USDC；1 TKN = 2 USDC）。與真實 Uniswap 的相容性由 fork 測試驗證。
//
// Gateway 的程式沒有任何 mock：worker 連的是真實的 RPC（經故障注入代理）與這個 HTTP 服務。

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { ethers } = require("ethers");
const harness = require("./harness");

const { KEYS, ROLE, FOUNDRY } = harness;
const SOURCE_CHAIN_ID = 31338;
const SOURCE_DOMAIN = 0;
const LOCAL_DOMAIN = 6;
const TMP = path.join(__dirname, ".tmp");

// 角色：參考 Solver = other；模擬的 Circle 證明簽署者 = arbiter（anvil 的公開測試金鑰）
const SOLVER_KEY = KEYS[ROLE.other];
const ATTESTER_KEY = KEYS[ROLE.arbiter];

const MOCK_USDC_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function mint(address,uint256)",
];
const MOCK_TOKEN_MESSENGER_ABI = [
  "function setRemoteTokenMessenger(uint32 domain, bytes32 tokenMessenger)",
  "function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)",
  "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)",
];
const MOCK_TRANSMITTER_ABI = [
  "event MessageSent(bytes message)",
  "function receiveMessage(bytes message, bytes attestation) returns (bool)",
  "function usedNonces(bytes32) view returns (bool)",
];
const transmitterIface = new ethers.Interface(MOCK_TRANSMITTER_ABI);

/** --slow：見 harness.js 的 deployContracts（同一個帳戶的交易同時送出時，anvil 偶爾把其中幾筆永遠留在 queued） */
function forgeScript(target, rpcUrl, env) {
  return harness.run(`forge script ${target}`, "forge", ["script", target, "--rpc-url", rpcUrl, "--broadcast", "--slow", "--private-key", KEYS[ROLE.owner], "--silent"], {
    cwd: FOUNDRY,
    env: { ...process.env, FOUNDRY_DISABLE_NIGHTLY_WARNING: "1", ...env },
  }, 180_000, () => harness.poolStatus(rpcUrl));
}

const b32 = (address) => ethers.zeroPadValue(address, 32);

/** 模擬的 Circle 證明服務 */
async function startAttestationService({ sourceProvider, sourceTransmitter }) {
  const state = {
    down: false, // 服務不可用（503）
    hold: false, // 證明尚未完成（status = pending_confirmations）
    stale: false, // 回傳無法通過驗證的證明（模擬已過期、需要重新簽署的證明）
    fastFeeBps: 1,
    requests: 0,
    reattestRequests: 0,
  };
  const signingKey = new ethers.SigningKey(ATTESTER_KEY);
  const wrongKey = new ethers.SigningKey(KEYS[ROLE.user2]);

  /** 把來源鏈事件中的訊息補成 Circle 會簽署的最終版本 */
  function finalize(raw, txHash, logIndex) {
    const bytes = ethers.getBytes(raw);
    const nonce = ethers.getBytes(ethers.keccak256(ethers.solidityPacked(["bytes32", "uint256"], [txHash, logIndex])));
    bytes.set(nonce, 12);
    bytes.set(bytes.slice(140, 144), 144); // finalityThresholdExecuted = minFinalityThreshold
    const minFinality = Number(BigInt(ethers.hexlify(bytes.slice(140, 144))));
    const amount = BigInt(ethers.hexlify(bytes.slice(148 + 68, 148 + 100)));
    const maxFee = BigInt(ethers.hexlify(bytes.slice(148 + 132, 148 + 164)));
    let fee = 0n;
    if (minFinality <= 1000) {
      fee = (amount * BigInt(state.fastFeeBps) + 9999n) / 10000n;
      if (fee > maxFee) fee = maxFee;
    }
    bytes.set(ethers.getBytes(ethers.zeroPadValue(ethers.toBeHex(fee), 32)), 148 + 164);
    const message = ethers.hexlify(bytes);
    return { message, attestation: (state.stale ? wrongKey : signingKey).sign(ethers.keccak256(message)).serialized };
  }

  async function messagesOf(txHash) {
    const receipt = await sourceProvider.getTransactionReceipt(txHash);
    if (!receipt) return null;
    const out = [];
    for (const l of receipt.logs) {
      if (l.address.toLowerCase() !== sourceTransmitter.toLowerCase()) continue;
      let ev;
      try {
        ev = transmitterIface.parseLog({ topics: [...l.topics], data: l.data });
      } catch {
        continue;
      }
      if (!ev || ev.name !== "MessageSent") continue;
      if (state.hold) out.push({ message: "0x", attestation: "PENDING", status: "pending_confirmations", cctpVersion: 2 });
      else out.push({ ...finalize(ev.args.message, txHash, l.index), status: "complete", cctpVersion: 2 });
    }
    return out;
  }

  const server = http.createServer(async (req, res) => {
    state.requests++;
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (state.down) return send(503, { error: "service unavailable" });
      const url = new URL(req.url, "http://localhost");
      const fees = /^\/v2\/burn\/USDC\/fees\/(\d+)\/(\d+)$/.exec(url.pathname);
      if (fees) {
        return send(200, [
          { finalityThreshold: 1000, minimumFee: state.fastFeeBps },
          { finalityThreshold: 2000, minimumFee: 0 },
        ]);
      }
      if (req.method === "POST" && /^\/v2\/reattest\/0x[0-9a-fA-F]{64}$/.test(url.pathname)) {
        state.reattestRequests++;
        return send(200, { message: "Re-attestation successfully requested for nonce." });
      }
      const m = /^\/v2\/messages\/(\d+)$/.exec(url.pathname);
      if (!m) return send(404, { code: 404, error: "not found" });
      const txHash = url.searchParams.get("transactionHash");
      const messages = txHash ? await messagesOf(txHash) : null;
      if (!messages || messages.length === 0) return send(404, { code: 404, error: "Message not found" });
      return send(200, { messages });
    } catch (e) {
      send(500, { error: e.message });
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, state, messagesOf };
}

/**
 * 建立含跨鏈的完整環境。
 * @param {object} [opts]  同 harness.setup；另可用 opts.solver=false 不設定參考 Solver、
 *                         opts.routers=true 部署周邊合約並啟用 Gasless 代送與 Zap 報價
 */
async function setup(opts = {}) {
  // 建立環境失敗時收掉已經啟動的來源鏈、代理與證明服務（目標鏈的部分由 harness.setup 自己收掉；第四輪審查 U-1）
  const undo = [];
  // 建立環境途中收到 SIGINT／SIGTERM：收掉來源鏈、代理與證明服務（目標鏈的部分由 harness.setup 自己登記；審查第五輪後的第 10 項）
  const unhook = harness.onShutdown(() => harness.undoAll(undo));
  try {
    return await _setup(opts, undo);
  } catch (e) {
    harness.trace(`crosschain setup failed: ${e.message}; stopping what was started`);
    unhook();
    await harness.undoAll(undo);
    throw e;
  } finally {
    unhook();
  }
}

async function _setup(opts, undo) {
  const attester = new ethers.Wallet(ATTESTER_KEY).address;
  const solverAddress = new ethers.Wallet(SOLVER_KEY).address;

  // 來源鏈
  const source = await harness.step("start source anvil", () => harness.startAnvil(SOURCE_CHAIN_ID), 30_000);
  undo.push(() => harness.stopProc(source.proc));
  await forgeScript("script/DeploySolver.s.sol:DeployMockCctpSource", source.rpcUrl, {
    CCTP_ATTESTER: attester,
    SOURCE_DOMAIN: String(SOURCE_DOMAIN),
  });
  const src = JSON.parse(fs.readFileSync(path.join(FOUNDRY, "deployments", `${SOURCE_CHAIN_ID}.cctp-source.json`), "utf8"));
  const sourceProxy = await harness.step("start source rpc proxy", () => harness.startRpcProxy(source.rpcUrl), 10_000);
  undo.push(() => harness.closeServer(sourceProxy.server));
  const iris = await harness.step("start attestation service", () => startAttestationService({ sourceProvider: source.provider, sourceTransmitter: src.messageTransmitter }), 10_000);
  undo.push(() => harness.closeServer(iris.server));

  fs.mkdirSync(TMP, { recursive: true });
  const tag = crypto.randomBytes(4).toString("hex");
  const xManifestFile = path.join(TMP, `crosschain-${tag}.json`);
  const depositRouterFile = path.join(TMP, `deposit-router-${tag}.json`);
  const sourceRouterFile = path.join(TMP, `source-router-${tag}.json`);

  const env = await harness.setup({
    ...opts,
    // 核心合約部署完成後、Gateway 載入設定之前：部署 Solver 並寫出跨鏈 manifest
    afterDeploy: async ({ anvil, manifest }) => {
      await forgeScript("script/DeploySolver.s.sol:DeploySolver", anvil.rpcUrl, {
        VAULT: manifest.contracts.vault,
        SOURCE_DOMAIN: String(SOURCE_DOMAIN),
        REMOTE_TOKEN_MESSENGER: src.tokenMessenger,
        CCTP_ATTESTER: attester,
        LOCAL_DOMAIN: String(LOCAL_DOMAIN),
        SOLVERS: solverAddress,
        PLATFORM_FEE_BPS: "10",
        SOLVER_SPREAD_BPS: "20",
      });
      fs.copyFileSync(path.join(FOUNDRY, "deployments", "31337.crosschain.json"), xManifestFile);
      if (!opts.routers) return;
      const solver = JSON.parse(fs.readFileSync(xManifestFile, "utf8")).contracts.solver;
      await forgeScript("script/DeployRouters.s.sol:DeployDepositRouter", anvil.rpcUrl, { VAULT: manifest.contracts.vault });
      fs.copyFileSync(path.join(FOUNDRY, "deployments", "31337.deposit-router.json"), depositRouterFile);
      await forgeScript("script/DeployRouters.s.sol:DeploySourceRouter", source.rpcUrl, {
        USDC: src.usdc,
        TOKEN_MESSENGER: src.tokenMessenger,
        DESTINATION_DOMAIN: String(LOCAL_DOMAIN),
        DESTINATION_SOLVER: solver,
      });
      fs.copyFileSync(path.join(FOUNDRY, "deployments", `${SOURCE_CHAIN_ID}.source-router.json`), sourceRouterFile);
    },
    env: {
      CROSSCHAIN_MANIFEST: xManifestFile,
      CROSSCHAIN_SOURCE_CHAIN_ID: String(SOURCE_CHAIN_ID),
      CROSSCHAIN_SOURCE_NAME: "Source Anvil",
      CROSSCHAIN_SOURCE_RPC_URL: sourceProxy.url,
      CROSSCHAIN_SOURCE_USDC: src.usdc,
      CROSSCHAIN_SOURCE_START_BLOCK: "0",
      CROSSCHAIN_SOURCE_CONFIRMATIONS: "2",
      CCTP_ATTESTATION_API: iris.url,
      CROSSCHAIN_TX_TIMEOUT_MS: "15000",
      CROSSCHAIN_RELAY_RETRY_BASE_MS: "0", // 測試不等待重試間隔
      ...(opts.solver === false ? {} : { SOLVER_KEY }),
      ...(opts.routers
        ? {
            DEPOSIT_ROUTER_MANIFEST: depositRouterFile,
            SOURCE_ROUTER_MANIFEST: sourceRouterFile,
            GASLESS_ENABLED: "true",
            GASLESS_TX_TIMEOUT_MS: "15000",
            GASLESS_RETRY_BASE_MS: "0", // 測試不等待重試間隔
            GASLESS_CANCEL_CONFIRM_MS: "0",
          }
        : {}),
      ...(opts.env || {}),
    },
  });

  undo.push(() => harness.teardown(env));

  const xManifest = JSON.parse(fs.readFileSync(xManifestFile, "utf8"));
  const abis = require("../../src/chain/abis");
  const srcWallet = (name) => new ethers.Wallet(KEYS[ROLE[name]], source.provider);
  const srcUsdc = (runner) => new ethers.Contract(src.usdc, MOCK_USDC_ABI, runner);
  const srcMessenger = (runner) => new ethers.Contract(src.tokenMessenger, MOCK_TOKEN_MESSENGER_ABI, runner);
  const solverContract = (runner) => new ethers.Contract(xManifest.contracts.solver, abis.SOLVER_ABI, runner);

  // 來源鏈的 TokenMessenger 需要知道目標鏈的對應合約才能燒毀
  await env.send(srcMessenger(srcWallet("owner")).setRemoteTokenMessenger(LOCAL_DOMAIN, b32(xManifest.contracts.tokenMessenger)));

  const workers = {
    watcher: require("../../src/workers/cctpWatcher"),
    bot: require("../../src/workers/solverBot"),
    relayer: require("../../src/workers/cctpRelayer"),
    gasless: require("../../src/workers/gaslessRelayer"),
  };

  // 周邊合約（opts.routers）
  let routers = null;
  if (opts.routers) {
    const dm = JSON.parse(fs.readFileSync(depositRouterFile, "utf8"));
    const sm = JSON.parse(fs.readFileSync(sourceRouterFile, "utf8"));
    const MOCK_DEX_ABI = ["function setRate(address tokenIn, address tokenOut, uint256 rateE18)", "function rate(address, address) view returns (uint256)"];
    const TOKEN_ABI = [...MOCK_USDC_ABI, "function allowance(address,address) view returns (uint256)"];
    routers = {
      deposit: dm,
      source: sm,
      depositRouter: (runner) => new ethers.Contract(dm.depositRouter, abis.DEPOSIT_ROUTER_ABI, runner || env.provider),
      sourceRouter: (runner) => new ethers.Contract(sm.sourceRouter, abis.SOURCE_ROUTER_ABI, runner || source.provider),
      destDex: (runner) => new ethers.Contract(dm.swapRouter, MOCK_DEX_ABI, runner || env.provider),
      srcDex: (runner) => new ethers.Contract(sm.swapRouter, MOCK_DEX_ABI, runner || source.provider),
      destToken: (address, runner) => new ethers.Contract(address, TOKEN_ABI, runner || env.provider),
      srcToken: (address, runner) => new ethers.Contract(address, TOKEN_ABI, runner || source.provider),
    };
  }

  const xc = {
    source,
    sourceProxy,
    sourceFaults: sourceProxy.faults,
    src,
    iris,
    manifest: xManifest,
    manifestFile: xManifestFile,
    solverAddress,
    attester,
    workers,
    routers,
    srcWallet,
    srcUsdc: srcUsdc(source.provider),
    srcUsdcAs: (name) => srcUsdc(srcWallet(name)),
    srcMessengerAs: (name) => srcMessenger(srcWallet(name)),
    solver: solverContract(env.provider),
    solverAs: (name) => solverContract(env.wallets[name]),
    transmitter: new ethers.Contract(xManifest.contracts.messageTransmitter, MOCK_TRANSMITTER_ABI, env.provider),
    SOURCE_CHAIN_ID,
    SOURCE_DOMAIN,
    LOCAL_DOMAIN,

    async mineSource(n = 1) {
      await source.provider.send("anvil_mine", [ethers.toQuantity(n)]);
    },

    /** 參考 Solver 存入流動性（目標鏈） */
    async fundSolver(amount) {
      const w = env.wallets.other;
      const c = env.contracts(w);
      await env.send(env.contracts(env.wallets.owner).usdc.mint(solverAddress, amount));
      await env.send(c.usdc.approve(xManifest.contracts.solver, amount));
      return env.send(solverContract(w).depositLiquidity(amount));
    },

    /**
     * 在來源鏈燒毀（使用者的動作）。預設為標準 finality、受益人是自己、destinationCaller 為 Solver 合約。
     * @returns {Promise<{receipt, salt, beneficiary, amount, maxFee}>}
     */
    async burn(name, amount, o = {}) {
      const w = srcWallet(name);
      const beneficiary = o.beneficiary || env.address(name);
      const salt = o.salt || ethers.hexlify(crypto.randomBytes(32));
      const maxFee = o.maxFee ?? 0n;
      const destinationCaller = o.destinationCaller === undefined ? b32(xManifest.contracts.solver) : o.destinationCaller;
      const hookData = o.hookData ?? ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [beneficiary, salt]);
      await env.send(srcUsdc(srcWallet("owner")).mint(w.address, amount));
      await env.send(srcUsdc(w).approve(src.tokenMessenger, amount));
      const receipt = await env.send(
        srcMessenger(w).depositForBurnWithHook(
          amount,
          LOCAL_DOMAIN,
          o.mintRecipient || b32(xManifest.contracts.solver),
          src.usdc,
          destinationCaller,
          maxFee,
          o.minFinalityThreshold ?? 2000,
          hookData
        )
      );
      return { receipt, txHash: receipt.hash.toLowerCase(), salt, beneficiary, amount, maxFee };
    },

    /** 今天（UTC）已用掉的代送出金免費名額 */
    async relayWithdrawBudgetUsed() {
      const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
      return (await env.prisma.relayBudget.findUnique({ where: { chainId_kind_day: { chainId: 31337, kind: "WITHDRAW", day: today } } }))?.used ?? 0;
    },

    deposits: () => env.prisma.crossChainDeposit.findMany({ orderBy: { createdAt: "asc" } }),
    depositOf: (txHash) => env.prisma.crossChainDeposit.findFirst({ where: { sourceTxHash: txHash.toLowerCase() } }),

    /** Circle 的訊息與證明（使用者在 Gateway 停機時自行取得的資料） */
    async attested(txHash) {
      const list = await iris.messagesOf(txHash);
      return list && list[0];
    },

    async teardown() {
      iris.server.closeAllConnections?.();
      await new Promise((r) => iris.server.close(r));
      sourceProxy.server.closeAllConnections?.();
      await new Promise((r) => sourceProxy.server.close(r));
      require("../../src/crosschain").reset();
      require("../../src/gasless").reset();
      source.provider.destroy();
      await harness.stopProc(source.proc);
      for (const f of [xManifestFile, depositRouterFile, sourceRouterFile]) {
        try {
          fs.unlinkSync(f);
        } catch {
          /* ignore */
        }
      }
    },
  };
  env.xc = xc;
  return env;
}

async function teardown(env, opts) {
  if (!env) return;
  if (env.xc) await env.xc.teardown();
  await harness.teardown(env, opts);
}

module.exports = { setup, teardown, SOLVER_KEY, ATTESTER_KEY, SOURCE_CHAIN_ID, SOURCE_DOMAIN, LOCAL_DOMAIN, b32 };
