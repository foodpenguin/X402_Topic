// 啟動設定、金鑰與政策檔的載入；啟動失敗時的訊息不含金鑰、密碼與完整的 RPC 網址

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { ethers } = require("ethers");
const cfg = require("../config");
const { stateDirFor } = cfg;
const { tmpDir, VAULT, PROVIDER } = require("./helpers");

const CLI = path.join(__dirname, "..", "cli.js");
const REGISTRY = "0x5FC8d32690cc91D4c39d9d3abcBD16989F875707";
const BASE = { GATEWAY_URL: "http://localhost:3001/v1", RPC_URL: "http://127.0.0.1:8545", VAULT, REGISTRY };
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const throwsConfig = (fn, re) => assert.throws(fn, (e) => e instanceof cfg.ConfigError && re.test(e.message), String(re));

let policyCounter = 0;
function policyFile(dir, o = {}) {
  const file = path.join(dir, `agent-policy-${++policyCounter}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, deployment: { chainId: 31337, vault: VAULT }, ...o }));
  return file;
}

test("設定：必填的環境變數、網址與位址的格式", () => {
  throwsConfig(() => cfg.loadConfig({}), /missing environment variables: RPC_URL, VAULT, GATEWAY_URL/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, GATEWAY_URL: "localhost:3001" }), /GATEWAY_URL/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, RPC_URL: "file:///etc/passwd" }), /RPC_URL must be an http/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, VAULT: "0x1234" }), /VAULT must be an address/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, VAULT: VAULT.toLowerCase().replace("0x5fbd", "0x5FBD") }), /VAULT must be an address/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, DEPOSIT_ROUTER: "nope" }), /DEPOSIT_ROUTER/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, RPC_BATCH_MAX_COUNT: "0" }), /RPC_BATCH_MAX_COUNT/);
  const ok = cfg.loadConfig({ ...BASE, GATEWAY_URL: "http://localhost:3001/v1/" });
  assert.equal(ok.gatewayUrl, "http://localhost:3001/v1");
  assert.equal(cfg.loadConfig({ RPC_URL: BASE.RPC_URL, VAULT }, { gateway: false }).gatewayUrl, null);
});

test("設定：serve 需要 REGISTRY 與 AGENT_POLICY；金鑰擇一；明文私鑰在 NODE_ENV=production 拒絕；keystore 要有密碼", () => {
  throwsConfig(() => cfg.loadConfig({ ...BASE, REGISTRY: undefined, AGENT_POLICY: "p" }, { policy: true }), /REGISTRY/);
  throwsConfig(() => cfg.loadConfig(BASE, { policy: true }), /AGENT_POLICY/);
  throwsConfig(() => cfg.loadConfig(BASE, { key: true }), /missing key/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, AGENT_KEY: KEY, AGENT_KEYSTORE: "k.json" }, { key: true }), /either AGENT_KEYSTORE or AGENT_KEY/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, AGENT_KEY: KEY, NODE_ENV: "production" }, { key: true }), /refused when NODE_ENV=production/);
  throwsConfig(() => cfg.loadConfig({ ...BASE, AGENT_KEYSTORE: "k.json" }, { key: true }), /AGENT_KEYSTORE_PASSWORD/);
  assert.ok(cfg.loadConfig({ ...BASE, AGENT_KEYSTORE: "k.json" }, { key: true, password: false }));
  assert.equal(cfg.loadConfig({ ...BASE, AGENT_KEY: KEY }, { key: true }).plainKey, KEY);
  assert.ok(cfg.loadConfig({ ...BASE, AGENT_KEYSTORE: "k.json", AGENT_KEYSTORE_PASSWORD: "pw", NODE_ENV: "production" }, { key: true }), "a keystore is fine in production");
});

test("hostOf：只留主機名，不含路徑、查詢字串與 API key", () => {
  assert.equal(cfg.hostOf("https://base-sepolia.g.alchemy.com/v2/SECRET-API-KEY?x=1"), "base-sepolia.g.alchemy.com");
  assert.equal(cfg.hostOf("http://127.0.0.1:8545"), "127.0.0.1:8545");
  assert.equal(cfg.hostOf("not a url"), "(invalid url)");
});

test("keystore：載入、讀地址不需要密碼；密碼錯誤的訊息不含密碼與私鑰；AGENT_KEY 會在 stderr 警告", async () => {
  const dir = tmpDir();
  const wallet = ethers.Wallet.createRandom();
  const file = path.join(dir, "k.json");
  fs.writeFileSync(file, await ethers.encryptKeystoreJson({ address: wallet.address, privateKey: wallet.privateKey }, "right password", { scrypt: { N: 1024 } }));
  const base = { ...BASE, AGENT_KEYSTORE: file };
  assert.equal(await cfg.readAddress(cfg.loadConfig(base, { key: true, password: false })), wallet.address);
  const loaded = await cfg.loadWallet(cfg.loadConfig({ ...base, AGENT_KEYSTORE_PASSWORD: "right password" }, { key: true }));
  assert.equal(loaded.address, wallet.address);

  let failure;
  try {
    await cfg.loadWallet(cfg.loadConfig({ ...base, AGENT_KEYSTORE_PASSWORD: "wrong password 123" }, { key: true }));
  } catch (e) {
    failure = e;
  }
  assert.ok(failure instanceof cfg.ConfigError);
  assert.match(failure.message, /cannot decrypt the keystore/);
  assert.ok(!failure.message.includes("wrong password 123") && !failure.message.includes(wallet.privateKey));
  throwsConfig(() => {
    throw new cfg.ConfigError("x");
  }, /x/);
  await assert.rejects(cfg.loadWallet(cfg.loadConfig({ ...BASE, AGENT_KEYSTORE: path.join(dir, "missing.json"), AGENT_KEYSTORE_PASSWORD: "x" }, { key: true })), /cannot read the keystore file/);
  fs.writeFileSync(path.join(dir, "junk.json"), "{}");
  await assert.rejects(cfg.readAddress(cfg.loadConfig({ ...BASE, AGENT_KEYSTORE: path.join(dir, "junk.json") }, { key: true, password: false })), /no address/);

  const warnings = [];
  const w = await cfg.loadWallet(cfg.loadConfig({ ...BASE, AGENT_KEY: KEY }, { key: true }), { warn: (m) => warnings.push(m) });
  assert.equal(w.privateKey, KEY);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /plaintext private key.*local development/);
  assert.ok(!warnings[0].includes(KEY));
  assert.equal(await cfg.readAddress(cfg.loadConfig({ ...BASE, AGENT_KEY: KEY }, { key: true })), new ethers.Wallet(KEY).address);
  await assert.rejects(cfg.loadWallet(cfg.loadConfig({ ...BASE, AGENT_KEY: "0x1234" }, { key: true })), (e) => e instanceof cfg.ConfigError && !e.message.includes("1234"));
});

test("政策檔：讀不到、不合法（列出欄位）、deployment.vault 與 VAULT 不同都拒絕", () => {
  const dir = tmpDir();
  const base = cfg.loadConfig({ ...BASE, AGENT_POLICY: policyFile(dir) }, { policy: true });
  assert.equal(cfg.loadPolicyFile(base).deployment.chainId, 31337);
  throwsConfig(() => cfg.loadPolicyFile({ ...base, policyPath: path.join(dir, "missing.json") }), /cannot read the policy file/);
  throwsConfig(() => cfg.loadPolicyFile({ ...base, policyPath: policyFile(dir, { perCall: { maxPrice: "-1" }, extra: 1 }) }), /invalid policy file: extra: unknown_field; perCall\.maxPrice: invalid_amount/);
  throwsConfig(() => cfg.loadPolicyFile({ ...base, vault: ethers.getAddress(PROVIDER) }), /different Vault/);
  fs.writeFileSync(path.join(dir, "bad.json"), "not json");
  throwsConfig(() => cfg.loadPolicyFile({ ...base, policyPath: path.join(dir, "bad.json") }), /invalid_json/);
});

test("補充餘額需要的部署資訊：缺少時拒絕啟動", async () => {
  const dir = tmpDir();
  const policyOf = (topUp) => {
    const c = cfg.loadConfig({ ...BASE, AGENT_POLICY: policyFile(dir, { topUp }) }, { policy: true });
    return { c, p: cfg.loadPolicyFile(c) };
  };
  for (const topUp of [{ mode: "gasless-deposit", amount: "1000000" }, { mode: "zap-deposit", ethAmount: "1", minUsdcOut: "1" }]) {
    const { c, p } = policyOf(topUp);
    await assert.rejects(cfg.prepareTopUp(BASE, c, p), /DEPOSIT_ROUTER is required/);
    c.depositRouter = REGISTRY;
    assert.equal(await cfg.prepareTopUp(BASE, c, p), null);
  }
  const burn = policyOf({ mode: "gasless-burn" });
  await assert.rejects(cfg.prepareTopUp(BASE, burn.c, burn.p), /SOURCE_CHAIN_ID, SOURCE_RPC_URL, SOURCE_ROUTER, SOURCE_USDC/);
  const none = policyOf({ mode: "none" });
  assert.equal(await cfg.prepareTopUp(BASE, none.c, none.p), null);
});

test("連不上 RPC：訊息只有主機名，不含路徑中的 API key", async () => {
  const c = cfg.loadConfig({ ...BASE, RPC_URL: "http://127.0.0.1:1/v2/SECRET-API-KEY" });
  const provider = cfg.connect(c);
  try {
    await assert.rejects(cfg.chainIdOf(provider, c), (e) => e instanceof cfg.ConfigError && e.message === "cannot reach the RPC host 127.0.0.1:1");
  } finally {
    provider.destroy();
  }
});

test("狀態目錄：AGENT_STATE_DIR 優先；預設依鏈、Vault 與代理地址分開", () => {
  const home = "/h";
  const c = cfg.loadConfig({ ...BASE, AGENT_STATE_DIR: "/custom/dir" });
  assert.equal(stateDirFor(c, { chainId: 1, address: PROVIDER }), "/custom/dir");
  const d = stateDirFor(cfg.loadConfig(BASE), { chainId: 84532, address: PROVIDER });
  assert.ok(d.endsWith(path.join(".settle402-agent", "84532-0x5fbdb231-0x70997970")), d);
  assert.ok(home);
});

// ── 命令列：啟動失敗時結束碼非 0，stdout 沒有任何輸出（stdout 是 MCP 的通道），stderr 不含金鑰與完整的 RPC 網址 ──

function run(args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("命令列：沒有或不認得的子命令、缺少參數都以非 0 結束並說明用法", () => {
  assert.equal(run([], {}).code, 2);
  assert.match(run(["nope"], {}).err, /usage: node cli\.js/);
  const bad = run(["withdraw", "--bogus"], BASE);
  assert.equal(bad.code, 2);
  assert.match(run(["withdraw"], BASE).err, /requires --amount/);
  assert.match(run(["sweep"], BASE).err, /requires --to/);
  assert.match(run(["init"], BASE).err, /requires --keystore/);
});

test("serve：設定不齊、政策檔不合法、明文私鑰在 production、RPC 連不上，都以非 0 結束，stdout 沒有任何輸出，stderr 沒有金鑰與完整網址", () => {
  const dir = tmpDir();
  const env = { ...BASE, RPC_URL: "http://127.0.0.1:1/v2/SECRET-API-KEY", AGENT_KEY: KEY, AGENT_POLICY: policyFile(dir) };
  const cases = [
    [{ ...env, GATEWAY_URL: undefined }, /missing environment variables: GATEWAY_URL/],
    [{ ...env, AGENT_POLICY: undefined }, /AGENT_POLICY/],
    [{ ...env, AGENT_POLICY: policyFile(dir, { perCall: { maxPrice: 5 } }) }, /invalid policy file: perCall\.maxPrice: wrong_type/],
    [{ ...env, NODE_ENV: "production" }, /refused when NODE_ENV=production/],
    [{ ...env, VAULT: ethers.getAddress(PROVIDER) }, /different Vault/],
    [env, /cannot reach the RPC host 127\.0\.0\.1:1/],
  ];
  for (const [e, re] of cases) {
    const r = run(["serve"], Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)));
    assert.equal(r.code, 1, r.err);
    assert.equal(r.out, "", "nothing may be written to stdout");
    assert.match(r.err, re);
    assert.ok(!r.err.includes(KEY) && !r.err.includes(KEY.slice(2)) && !r.err.includes("SECRET-API-KEY") && !r.err.includes("/v2/"), r.err);
  }
});

test("serve 以 AGENT_KEY 啟動時在 stderr 警告（連得上之前就警告，且不含私鑰）", () => {
  const dir = tmpDir();
  const r = run(["serve"], { ...BASE, RPC_URL: "http://127.0.0.1:1", AGENT_KEY: KEY, AGENT_POLICY: policyFile(dir) });
  assert.match(r.err, /plaintext private key/);
  assert.ok(!r.err.includes(KEY.slice(2)));
});
