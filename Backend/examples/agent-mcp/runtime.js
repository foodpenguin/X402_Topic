// examples/agent-mcp/runtime.js
// 啟動：設定齊全 → 政策檔合法 → 核對鏈 → agent.init()（核對鏈與 Gateway 的部署）→ 狀態目錄。
// 任一步失敗就拋出 ConfigError（呼叫端以非 0 結束）；訊息不含金鑰、密碼或完整的 RPC 網址。

"use strict";

const { ethers } = require("ethers");
const { redactUrls } = require("../../sdk/common/redact");
const cfgmod = require("./config");
const { ConfigError } = cfgmod;
const { StateDir } = require("./state");
const { createTools, ERC20_ABI } = require("./tools");
const { toToolError } = require("./errors");

/** 輸出文字前遮掉已知的秘密（私鑰、keystore 密碼、會話私鑰），不論大小寫、有沒有 0x */
function createScrubber() {
  const fixed = new Set();
  const sources = [];
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const secrets = () => {
    const all = new Set(fixed);
    for (const f of sources) for (const s of f()) if (s) all.add(String(s));
    for (const s of [...all]) if (s.startsWith("0x")) all.add(s.slice(2));
    return [...all].filter((s) => s.length >= 8);
  };
  return {
    add: (s) => s && fixed.add(String(s)),
    addSource: (f) => sources.push(f),
    scrub(text) {
      let out = String(text);
      for (const s of secrets()) out = out.replace(new RegExp(escape(s), "gi"), "<redacted>");
      return out;
    },
  };
}

/** 日誌一律寫到 stderr（stdout 是 MCP 的通道），經過 redact.js 與秘密遮蔽 */
function createLogger(scrubber, stream = process.stderr) {
  return (level, msg, extra = {}) => {
    const line = JSON.stringify({ level, msg, ...extra }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    stream.write(`${scrubber.scrub(redactUrls(line))}\n`);
  };
}

/**
 * @param {object} env    環境變數
 * @param {object} o
 * @param {boolean} [o.lock=true]  取得狀態目錄的鎖（serve 需要；status 只讀）
 */
async function createRuntime(env, { log, scrubber, lock = true } = {}) {
  scrubber = scrubber || createScrubber();
  log = log || createLogger(scrubber);
  const cfg = cfgmod.loadConfig(env, { policy: true, key: true });
  scrubber.add(cfg.keystorePassword);
  scrubber.add(cfg.plainKey);
  const policy = cfgmod.loadPolicyFile(cfg);
  const wallet0 = await cfgmod.loadWallet(cfg, { warn: (m) => log("warn", m) });
  scrubber.add(wallet0.privateKey);

  const provider = cfgmod.connect(cfg);
  let state = null;
  try {
    const chainId = await cfgmod.chainIdOf(provider, cfg);
    if (chainId !== policy.deployment.chainId) throw new ConfigError(`the policy file was written for chain ${policy.deployment.chainId}, but the RPC is chain ${chainId}`);
    const sourceDomain = await cfgmod.prepareTopUp(env, cfg, policy);
    const wallet = wallet0.connect(provider);
    const agent = await cfgmod.buildAgent({ cfg, wallet, policy, sourceDomain });
    scrubber.addSource(() => [...agent.sessions.values()].map((s) => s.sessionWallet.privateKey));
    try {
      await agent.init();
    } catch (e) {
      throw new ConfigError(`startup check failed: ${toToolError(e).message}`);
    }

    state = new StateDir(cfgmod.stateDirFor(cfg, { chainId, address: wallet.address }), { log }).init();
    if (lock) {
      try {
        state.acquireLock();
      } catch (e) {
        throw new ConfigError(e.message);
      }
    }

    const fetchMeta = async () => {
      const res = await fetch(`${cfg.gatewayUrl}/meta`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`GET /meta → ${res.status}`);
      return res.json();
    };
    const readWallet = async () => {
      const usdc = new ethers.Contract(agent.usdc, ERC20_ABI, provider);
      const [u, eth] = await Promise.all([usdc.balanceOf(wallet.address), provider.getBalance(wallet.address)]);
      return { usdc: u, eth };
    };
    const built = createTools({ agent, policy, state, fetchMeta, readWallet, log });
    const rt = {
      cfg,
      policy,
      wallet,
      agent,
      state,
      scrubber,
      log,
      tools: built.tools,
      drain: built.drain,
      async close() {
        await built.drain();
        state.releaseLock();
        provider.destroy();
      },
    };
    return rt;
  } catch (e) {
    if (state) state.releaseLock();
    provider.destroy();
    throw e;
  }
}

module.exports = { createRuntime, createScrubber, createLogger };
