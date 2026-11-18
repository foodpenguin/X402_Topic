// test/unit/crosschain-sources.test.js
// 跨鏈入金的來源鏈清單解析（src/core/crosschainSources.js；規格 v3 §12.10）：舊格式、新格式與各種錯誤。
// 純函式：不需要資料庫、Redis 或鏈。

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseSources, missingFor } = require("../../src/core/crosschainSources");

const SOLVER = "0x6559a8B370Aa2eEde2f93A9F4c03c02844300e23";
const TM = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";
const SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const ARB_USDC = "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d";
const X = { chainId: 84532, localDomain: 6, contracts: { solver: SOLVER }, source: { domain: 0, tokenMessenger: TM } };

const router = (over = {}) => ({
  chainId: 11155111,
  deployBlock: 100,
  sourceRouter: "0x1f256ae0941f9Ba3DBC22823034D745B7318Dec1",
  usdc: SEPOLIA_USDC,
  tokenMessenger: TM,
  destinationDomain: 6,
  destinationSolver: SOLVER,
  swapRouter: "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E",
  weth: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14",
  quoter: "0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3",
  ...over,
});

function parse(env, { xManifest = X, files = {} } = {}) {
  return parseSources({
    env,
    xManifest,
    destinationChainId: 84532,
    readJson: (f) => {
      if (!(f in files)) throw new Error(`no such file ${f}`);
      return files[f];
    },
  });
}

test("舊格式：未設定 CROSSCHAIN_SOURCES 時對應成只有一條的清單，domain 與 TokenMessenger 取自跨鏈 manifest", () => {
  const { sources, legacy } = parse({
    CROSSCHAIN_SOURCE_RPC_URL: "http://rpc.example/sepolia",
    CROSSCHAIN_SOURCE_USDC: SEPOLIA_USDC,
    CROSSCHAIN_SOURCE_START_BLOCK: "123",
    SOURCE_ROUTER_MANIFEST: "sr.json",
    GASLESS_SOURCE_MAX_GAS_PRICE_GWEI: "30",
  }, { files: { "sr.json": router() } });
  assert.equal(legacy, true);
  assert.equal(sources.length, 1);
  const s = sources[0];
  assert.deepEqual(
    [s.chainId, s.name, s.domain, s.tokenMessenger, s.usdc, s.confirmations, s.startBlock, s.maxRange, s.explorerUrl, s.maxGasPriceGwei, s.blockSeconds],
    [11155111, "Ethereum Sepolia", 0, TM, SEPOLIA_USDC, 2, 123, 2000, "https://sepolia.etherscan.io", 30, 12]
  );
  assert.equal(s.router.address, router().sourceRouter);
  assert.equal(s.router.deployBlock, 100);
  assert.equal(s.router.dex.quoter, router().quoter);
  assert.deepEqual(missingFor(sources, "worker"), []);
});

test("舊格式：缺少的必填設定依角色列出（START_BLOCK 只有 worker 需要）", () => {
  const { sources } = parse({});
  assert.deepEqual(missingFor(sources, "api"), ["CROSSCHAIN_SOURCE_RPC_URL", "CROSSCHAIN_SOURCE_USDC"]);
  assert.equal(missingFor(sources, "worker").length, 3);
  assert.equal(sources[0].startBlock, null);
});

test("新格式：兩條來源鏈各自的設定；domain 依 manifest 的 sources[]、已知鏈或明確指定", () => {
  const xManifest = { ...X, sources: [{ chainId: 11155111, domain: 0, tokenMessenger: TM }] };
  const { sources, legacy } = parse(
    {
      CROSSCHAIN_SOURCES: "11155111, 421614",
      CROSSCHAIN_SOURCE_11155111_RPC_URL: "http://rpc.example/sepolia",
      CROSSCHAIN_SOURCE_11155111_USDC: SEPOLIA_USDC,
      CROSSCHAIN_SOURCE_11155111_START_BLOCK: "10",
      CROSSCHAIN_SOURCE_11155111_ROUTER_MANIFEST: "sr.json",
      CROSSCHAIN_SOURCE_421614_RPC_URL: "http://rpc.example/arb",
      CROSSCHAIN_SOURCE_421614_USDC: ARB_USDC,
      CROSSCHAIN_SOURCE_421614_START_BLOCK: "20",
      CROSSCHAIN_SOURCE_421614_CONFIRMATIONS: "240",
      CROSSCHAIN_SOURCE_421614_MAX_RANGE: "5000",
      CROSSCHAIN_SOURCE_421614_MAX_GAS_PRICE_GWEI: "1",
      GASLESS_SOURCE_MAX_GAS_PRICE_GWEI: "30",
    },
    { xManifest, files: { "sr.json": router() } }
  );
  assert.equal(legacy, false);
  assert.deepEqual(sources.map((s) => s.chainId), [11155111, 421614]);
  const [eth, arb] = sources;
  assert.deepEqual([eth.domain, eth.tokenMessenger, eth.maxGasPriceGwei, eth.startBlock, !!eth.router], [0, TM, 30, 10, true]);
  assert.deepEqual(
    [arb.name, arb.domain, arb.tokenMessenger, arb.confirmations, arb.maxRange, arb.explorerUrl, arb.maxGasPriceGwei, arb.router, arb.blockSeconds],
    ["Arbitrum Sepolia", 3, TM, 240, 5000, "https://sepolia.arbiscan.io", 1, null, 0.25]
  );
  assert.deepEqual(missingFor(sources, "worker"), []);
});

test("新格式：未知鏈需要明確的 DOMAIN；TOKEN_MESSENGER 可覆寫", () => {
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "31339" }), /CCTP domain 未知.*CROSSCHAIN_SOURCE_31339_DOMAIN/);
  const other = "0x00000000000000000000000000000000000000aa";
  const { sources } = parse({ CROSSCHAIN_SOURCES: "31339", CROSSCHAIN_SOURCE_31339_DOMAIN: "3", CROSSCHAIN_SOURCE_31339_TOKEN_MESSENGER: other });
  assert.deepEqual([sources[0].domain, sources[0].tokenMessenger, sources[0].name, sources[0].envPrefix], [3, other, "Chain 31339", "CROSSCHAIN_SOURCE_31339_"]);
  assert.deepEqual(missingFor(sources, "api"), ["CROSSCHAIN_SOURCE_31339_RPC_URL", "CROSSCHAIN_SOURCE_31339_USDC"]);
});

test("錯誤：新舊格式混用、chainId 重複、等於目標鏈、格式錯誤", () => {
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "11155111", CROSSCHAIN_SOURCE_RPC_URL: "http://x" }), /不可同時使用.*CROSSCHAIN_SOURCE_RPC_URL/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "11155111", SOURCE_ROUTER_MANIFEST: "sr.json" }), /不可同時使用.*SOURCE_ROUTER_MANIFEST/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "11155111,421614,11155111" }), /chainId 重複: 11155111/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "84532", CROSSCHAIN_SOURCE_84532_DOMAIN: "9" }), /不得與目標鏈相同/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCE_CHAIN_ID: "84532" }), /不得與目標鏈相同/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "abc" }), /正整數 chainId/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: " , " }), /至少要列出一條/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "421614", CROSSCHAIN_SOURCE_421614_CONFIRMATIONS: "0" }), /確認數至少為 1/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "421614", CROSSCHAIN_SOURCE_421614_START_BLOCK: "1.5" }), /必須為整數/);
});

test("錯誤：domain 等於目標鏈的 domain、兩條來源鏈的 domain 重複", () => {
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "421614", CROSSCHAIN_SOURCE_421614_DOMAIN: "6" }), /與目標鏈的 domain 相同/);
  assert.throws(() => parse({}, { xManifest: { ...X, source: { domain: 6, tokenMessenger: TM } } }), /與目標鏈的 domain 相同/);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "11155111,421614", CROSSCHAIN_SOURCE_421614_DOMAIN: "0" }), /domain 0 與來源鏈 11155111 重複/);
});

test("錯誤：SourceRouter manifest 與該來源鏈或本部署不一致", () => {
  const env = (file) => ({ CROSSCHAIN_SOURCES: "11155111", CROSSCHAIN_SOURCE_11155111_USDC: SEPOLIA_USDC, CROSSCHAIN_SOURCE_11155111_ROUTER_MANIFEST: file });
  assert.throws(() => parse(env("sr.json"), { files: { "sr.json": router({ chainId: 421614 }) } }), /chainId \(421614\) 與來源鏈 11155111 不一致/);
  assert.throws(() => parse(env("sr.json"), { files: { "sr.json": router({ destinationSolver: "0x00000000000000000000000000000000000000bb" }) } }), /destinationSolver/);
  assert.throws(() => parse(env("sr.json"), { files: { "sr.json": router({ destinationDomain: 3 }) } }), /destinationDomain/);
  assert.throws(() => parse(env("sr.json"), { files: { "sr.json": router({ usdc: ARB_USDC }) } }), /USDC/);
  assert.throws(() => parse(env("sr.json"), { files: { "sr.json": router({ tokenMessenger: "0x00000000000000000000000000000000000000cc" }) } }), /TokenMessenger/);
  const missingField = router();
  delete missingField.destinationSolver;
  assert.throws(() => parse(env("sr.json"), { files: { "sr.json": missingField } }), /缺少欄位: destinationSolver/);
  assert.throws(() => parse(env("nope.json")), /無法讀取/);
});

test("未啟用跨鏈（沒有 CROSSCHAIN_MANIFEST）：清單為空；設定了來源鏈相關設定時拒絕", () => {
  assert.deepEqual(parse({}, { xManifest: null }).sources, []);
  assert.throws(() => parse({ CROSSCHAIN_SOURCES: "11155111" }, { xManifest: null }), /需要同時設定 CROSSCHAIN_MANIFEST/);
  assert.throws(() => parse({ SOURCE_ROUTER_MANIFEST: "x.json" }, { xManifest: null }), /需要同時設定 CROSSCHAIN_MANIFEST/);
});
