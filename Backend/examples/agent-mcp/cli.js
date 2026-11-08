#!/usr/bin/env node
// examples/agent-mcp/cli.js
// 命令列（給人用，不是 MCP 工具）：
//   init --keystore <路徑> [--label <名稱>]   產生新的代理金鑰，存成加密 keystore；印出代理設定檔（不含任何金鑰）
//   profile [--label <名稱>]                   依目前設定印出同一份代理設定檔
//   serve                                      以 stdio 啟動 MCP server（MCP 客戶端設定裡用這個）
//   status                                     與 wallet_status 相同的內容，給人看
//   withdraw --amount <最小單位>               代理簽 WithdrawRequest，向 Gateway 申請免費代送出金（款項只會付到代理自己的地址）
//   sweep --to <地址> [--usdc <n>] [--eth <wei>]  把代理錢包裡的 USDC／ETH 轉給擁有者（需要 ETH 付 gas；要輸入 yes 確認）
//
// withdraw 與 sweep 是擁有者收回資金的方式，只能從命令列執行，MCP 工具沒有對應的功能。
// 環境變數見 README.md。stdout 只輸出結果（JSON）；說明與提示寫到 stderr。

"use strict";

const fs = require("fs");
const readline = require("readline");
const { parseArgs } = require("util");
const { ethers } = require("ethers");
const t = require("../../sdk/common/types");
const { redactUrls } = require("../../sdk/common/redact");
const cfgmod = require("./config");
const { ConfigError } = cfgmod;
const inputs = require("./inputs");
const { toToolError } = require("./errors");

// 與 Backend/src/core/eip712.js 的 WITHDRAW_REQUEST_TYPES 完全相同（欄位與順序不得更動；
// Backend/test/unit/agent-mcp-withdraw.test.js 逐項比對，並驗證 Gateway 能還原出簽署者）
const WITHDRAW_REQUEST_TYPES = {
  WithdrawRequest: [
    { name: "account", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "timestamp", type: "uint256" },
  ],
};

const out = (obj) => process.stdout.write(`${JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
const info = (text) => process.stderr.write(`${text}\n`);
const fmtUsdc = (v) => `${ethers.formatUnits(BigInt(v), 6)} USDC`;

class UsageError extends Error {}

function label(v) {
  // eslint-disable-next-line no-control-regex
  const s = String(v ?? "agent").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, 40);
  return s || "agent";
}

/** 代理設定檔：{ version: 1, address, chainId, vault, label }，不含任何金鑰（前端匯入用） */
async function profileOf(cfg, address, name) {
  const provider = cfgmod.connect(cfg);
  try {
    const chainId = await cfgmod.chainIdOf(provider, cfg);
    return { version: 1, address, chainId, vault: cfg.vault, label: label(name) };
  } finally {
    provider.destroy();
  }
}

async function cmdInit(args, env) {
  if (!args.keystore) throw new UsageError("init requires --keystore <path>");
  const password = env.AGENT_KEYSTORE_PASSWORD;
  if (!password) throw new ConfigError("missing environment variables: AGENT_KEYSTORE_PASSWORD");
  const cfg = cfgmod.loadConfig(env, { gateway: false });
  if (fs.existsSync(args.keystore)) throw new ConfigError("refusing to overwrite an existing file");
  // 先確認連得上 RPC，再產生金鑰：失敗時不留下孤兒的 keystore
  const probe = cfgmod.connect(cfg);
  try {
    await cfgmod.chainIdOf(probe, cfg);
  } finally {
    probe.destroy();
  }
  const wallet = ethers.Wallet.createRandom();
  const json = await wallet.encrypt(password);
  fs.writeFileSync(args.keystore, json, { flag: "wx", mode: 0o600 });
  info(`Agent address: ${wallet.address}\nKeystore written to ${args.keystore} (encrypted; keep the password in AGENT_KEYSTORE_PASSWORD).\nImport the profile below into the console's "Agent wallet" page.`);
  out(await profileOf(cfg, wallet.address, args.label));
}

async function cmdProfile(args, env) {
  const cfg = cfgmod.loadConfig(env, { gateway: false, key: true, password: false });
  out(await profileOf(cfg, await cfgmod.readAddress(cfg), args.label));
}

async function cmdServe(_args, env) {
  await require("./server").serve(env);
}

async function cmdStatus(_args, env) {
  const { createRuntime } = require("./runtime");
  const rt = await createRuntime(env, { lock: false });
  try {
    const s = await rt.tools.find((x) => x.name === "wallet_status").handler({});
    info(`Agent ${s.address}\nChain ${s.chainId}   Vault ${s.vault}`);
    if (s.ledger.error) info(`Ledger: unavailable (${s.ledger.error.code}: ${s.ledger.error.message})`);
    else info(`Ledger: available ${fmtUsdc(s.ledger.availableBalance)}, locked ${fmtUsdc(s.ledger.lockedBalance)}, withdraw pending ${fmtUsdc(s.ledger.withdrawPending)}`);
    if (s.wallet.error) info(`Wallet: unavailable (${s.wallet.error.message})`);
    else info(`Wallet: ${fmtUsdc(s.wallet.usdc)}, ${ethers.formatEther(s.wallet.eth)} ETH`);
    if (s.gateway.error) info(`Gateway: unavailable (${s.gateway.error.message})`);
    else info(`Gateway indexer: ${s.gateway.indexer ? `${s.gateway.indexer.status}${s.gateway.indexer.reason ? ` (${s.gateway.indexer.reason})` : ""}` : "unknown"}`);
    const d = s.today;
    info(`Today (UTC ${d.utcDay}): credentials lock ${fmtUsdc(d.locked)} of the ${fmtUsdc(d.maxSpend)} limit (remaining ${fmtUsdc(d.remainingLock)}), paid ${fmtUsdc(d.spent)} in ${d.paidCalls}/${d.maxPaidCalls} calls, topped up ${fmtUsdc(d.toppedUp)} of ${fmtUsdc(d.maxTopUp)}`);
    out(s);
  } finally {
    await rt.close();
  }
}

async function gatewayJson(cfg, method, path, body) {
  const res = await fetch(`${cfg.gatewayUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, ok: res.ok, json };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cmdWithdraw(args, env) {
  if (!args.amount) throw new UsageError("withdraw requires --amount <USDC minimal units>");
  const amount = inputs.parseAmount(args.amount, "--amount");
  const cfg = cfgmod.loadConfig(env, { key: true });
  const wallet0 = await cfgmod.loadWallet(cfg, { warn: info });
  const provider = cfgmod.connect(cfg);
  try {
    const chainId = await cfgmod.chainIdOf(provider, cfg);
    const meta = await gatewayJson(cfg, "GET", "/meta");
    if (!meta.ok) throw new ConfigError(`the Gateway did not answer /meta (HTTP ${meta.status})`);
    const gw = meta.json.deployment && meta.json.deployment.contracts;
    if (Number(meta.json.chainId) !== chainId || !gw || ethers.getAddress(gw.vault) !== cfg.vault) {
      throw new ConfigError("the Gateway serves a different chain or Vault than the one configured; nothing was signed");
    }
    const account = wallet0.address;
    // Gateway 的時鐘為準（簽名時間戳不得晚於伺服器時間 + 240 秒）
    const timestamp = Number(meta.json.serverTime);
    if (!Number.isInteger(timestamp) || timestamp <= 0) throw new ConfigError("the Gateway did not report its time");
    const signature = await wallet0.signTypedData(t.domain(chainId, cfg.vault), WITHDRAW_REQUEST_TYPES, { account, amount, timestamp: BigInt(timestamp) });
    info(`Requesting a free relayed withdrawal of ${fmtUsdc(amount)} from ${account}; the funds are paid to that same address.`);
    const res = await gatewayJson(cfg, "POST", `/user/${account}/withdraw`, { amount: amount.toString(), timestamp, signature, relay: true });
    if (!res.ok) {
      const j = res.json || {};
      throw new ConfigError(`the Gateway refused the withdrawal (HTTP ${res.status}${j.code ? `, ${j.code}` : ""}${j.message ? `: ${j.message}` : ""})`);
    }
    let relay = res.json.relay || null;
    if (!relay) info("The Gateway issued the withdrawal but did not relay it (relay may be disabled on this deployment): execute the proof yourself or retry.");
    else {
      const end = Date.now() + 120_000;
      while (!["CONFIRMED", "FAILED", "EXPIRED", "CANCELLED"].includes(relay.status) && Date.now() < end) {
        await sleep(1000);
        const r = await gatewayJson(cfg, "GET", `/gasless/requests/${relay.requestId}`);
        if (r.ok && r.json) relay = { ...relay, status: r.json.status, txHash: r.json.txHash ?? relay.txHash };
      }
    }
    out({
      withdrawalId: res.json.withdrawalId,
      account,
      amount: amount.toString(),
      relay,
      note:
        relay && relay.status === "CONFIRMED"
          ? "relayed on-chain; the ledger shows the debit once the Gateway's indexer has applied the transaction"
          : "not confirmed yet: the proof stays valid until its deadline; check again with GET /gasless/requests/<requestId> or execute the proof yourself",
      proof: relay && relay.status === "CONFIRMED" ? undefined : res.json,
    });
  } finally {
    provider.destroy();
  }
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: false });
    let answered = false;
    rl.question(question, (a) => {
      answered = true;
      rl.close();
      resolve(a.trim());
    });
    rl.on("close", () => {
      if (!answered) resolve("");
    });
  });
}

async function cmdSweep(args, env) {
  if (!args.to) throw new UsageError("sweep requires --to <address>");
  if (!/^0x[0-9a-fA-F]{40}$/.test(args.to) || !ethers.isAddress(args.to)) throw new ConfigError("--to must be an address (valid checksum)");
  const to = ethers.getAddress(args.to);
  const cfg = cfgmod.loadConfig(env, { key: true, gateway: false });
  const wallet0 = await cfgmod.loadWallet(cfg, { warn: info });
  if (to === ethers.ZeroAddress || to === wallet0.address) throw new ConfigError("--to must be a different, non-zero address");
  const provider = cfgmod.connect(cfg);
  try {
    const chainId = await cfgmod.chainIdOf(provider, cfg);
    const wallet = wallet0.connect(provider);
    const usdcAddress = ethers.getAddress(await new ethers.Contract(cfg.vault, ["function getUSDCAddress() view returns (address)"], provider).getUSDCAddress());
    const usdc = new ethers.Contract(usdcAddress, ["function balanceOf(address) view returns (uint256)", "function transfer(address to, uint256 amount) returns (bool)"], wallet);
    const [usdcBalance, ethBalance] = await Promise.all([usdc.balanceOf(wallet.address), provider.getBalance(wallet.address)]);
    const wantsUsdc = args.usdc !== undefined || args.eth === undefined;
    const usdcAmount = !wantsUsdc ? 0n : args.usdc === undefined ? usdcBalance : inputs.parseAmount(args.usdc, "--usdc");
    const ethAmount = args.eth === undefined ? 0n : inputs.parseAmount(args.eth, "--eth");
    if (usdcAmount > usdcBalance) throw new ConfigError(`--usdc ${usdcAmount} is more than the wallet holds (${usdcBalance})`);
    if (ethAmount > ethBalance) throw new ConfigError(`--eth ${ethAmount} is more than the wallet holds (${ethBalance})`);
    if (usdcAmount === 0n && ethAmount === 0n) throw new ConfigError("nothing to send: the wallet holds no USDC and no --eth amount was given");

    info(
      [
        "About to send from the agent's wallet (these funds are NOT in the Vault; use `withdraw` first for the Vault balance):",
        `  chain   ${chainId} (RPC host ${cfgmod.hostOf(cfg.rpcUrl)})`,
        `  from    ${wallet.address}`,
        `  to      ${to}`,
        `  USDC    ${fmtUsdc(usdcAmount)}`,
        `  ETH     ${ethers.formatEther(ethAmount)} (the wallet needs ETH for gas)`,
      ].join("\n")
    );
    const answer = await ask('Type "yes" to continue: ');
    if (answer !== "yes") throw new ConfigError("not confirmed; nothing was sent");

    const txs = [];
    if (usdcAmount > 0n) {
      const tx = await usdc.transfer(to, usdcAmount);
      const r = await tx.wait();
      if (r.status !== 1) throw new ConfigError(`the USDC transfer reverted: ${tx.hash}`);
      txs.push({ asset: "USDC", amount: usdcAmount.toString(), txHash: tx.hash });
    }
    if (ethAmount > 0n) {
      const tx = await wallet.sendTransaction({ to, value: ethAmount });
      const r = await tx.wait();
      if (r.status !== 1) throw new ConfigError(`the ETH transfer reverted: ${tx.hash}`);
      txs.push({ asset: "ETH", amount: ethAmount.toString(), txHash: tx.hash });
    }
    out({ from: wallet.address, to, chainId, transactions: txs });
  } finally {
    provider.destroy();
  }
}

const COMMANDS = { init: cmdInit, profile: cmdProfile, serve: cmdServe, status: cmdStatus, withdraw: cmdWithdraw, sweep: cmdSweep };

const USAGE = `usage: node cli.js <command>

  init --keystore <path> [--label <name>]
  profile [--label <name>]
  serve
  status
  withdraw --amount <USDC minimal units>
  sweep --to <address> [--usdc <units>] [--eth <wei>]

Environment variables: see README.md`;

async function main(argv, env) {
  const [command, ...rest] = argv;
  if (!command || !COMMANDS[command]) throw new UsageError(USAGE);
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: {
        keystore: { type: "string" },
        label: { type: "string" },
        amount: { type: "string" },
        to: { type: "string" },
        usdc: { type: "string" },
        eth: { type: "string" },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (e) {
    throw new UsageError(e.message);
  }
  await COMMANDS[command](parsed.values, env);
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).then(
    () => {
      if (process.argv[2] !== "serve") process.exit(0);
    },
    (e) => {
      const message = e instanceof ConfigError || e instanceof UsageError ? redactUrls(e.message) : toToolError(e).message;
      process.stderr.write(`${e instanceof UsageError ? "" : "error: "}${message}\n`);
      process.exit(e instanceof UsageError ? 2 : 1);
    }
  );
}

module.exports = { main, WITHDRAW_REQUEST_TYPES, profileOf };
