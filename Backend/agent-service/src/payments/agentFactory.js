// src/payments/agentFactory.js
// 託管的 Agent 實例（規劃 §6.4）：每個請求一個，綁定到 (擁有者, 授權家族)。
//
//   new Agent({ payer: 擁有者, provider: 唯讀 RPC, fetch: Gateway 用（有快取）, providerFetch: safeFetch,
//               store: 資料庫 store, clientId: familyId, policy: { exact: { enabled: false }, topUp: { mode: "none" } } })
//
// 沒有 signer：任何需要擁有者簽名的路徑都會拋 signer_required。呼叫端另外每次都傳 allowNewSession: false。
// 三條自動付款路徑（開新憑證、exact 自動簽、自動補充餘額）由 SDK 的既有設定關閉，不需要新增開關。
//
// 初始化（init）會讀 RPC（getNetwork、Vault.getUSDCAddress）與 Gateway 的 /meta；每個請求都做一次太浪費，
// 所以第一次成功之後把結果（meta、ctx、usdc、registry、USDC 的 EIP-712 domain）在行程內共用一段時間，
// 之後的 Agent 直接沿用。這依賴 SDK 的這幾個欄位（meta、ctx、usdc、registry、_domain）；sdk-adopt.test.js 以同樣方式預填它們。

"use strict";

const { Agent } = require("../../../sdk/agent");
const { createSessionStore, slotClientId } = require("./sessionStore");

const SHARED_INIT_TTL_MS = 10 * 60_000;

/**
 * @param {{
 *   config: object, payRepo: object, keyring: object, locks: object,
 *   gatewayFetch: typeof fetch, providerFetch: typeof fetch, rpc?: any,
 *   now?: () => Date,
 *   prepareAgent?: (agent: Agent) => Promise<void>,   測試注入：略過真的 init（預填 meta、ctx、usdc…）
 * }} deps
 */
function createAgentFactory({ config, payRepo, keyring, locks, gatewayFetch, providerFetch, rpc = null, now = () => new Date(), prepareAgent }) {
  let shared = null;
  let sharing = null;

  async function ensureInit(agent) {
    if (shared && Date.now() - shared.at < SHARED_INIT_TTL_MS) {
      agent.meta = shared.meta;
      agent.ctx = shared.ctx;
      agent.usdc = shared.usdc;
      agent.registry = shared.registry;
      if (shared.domain) agent._domain = shared.domain;
      return;
    }
    if (!sharing) {
      sharing = (async () => {
        await agent.init();
        shared = { at: Date.now(), meta: agent.meta, ctx: agent.ctx, usdc: agent.usdc, registry: agent.registry, domain: agent._domain || null };
      })().finally(() => {
        sharing = null;
      });
      return sharing;
    }
    await sharing;
    return ensureInit(agent);
  }

  const pc = config.payments;

  return {
    /**
     * @param {{ ownerAddress: string, familyId: string, requestId?: string, strict?: boolean }} ctx
     *   requestId 與 strict：為某個待簽請求的執行而建。有 requestId 的 Agent 用請求專屬的 clientId 槽位（見 sessionStore.slotClientId），strict 只決定會話的嚴格旗標
     * @param {{ init?: boolean }} [o]  init:false：只用 Gateway 的讀取（餘額），不需要 RPC
     */
    async forContext(ctx, { init = true } = {}) {
      const strict = !!(ctx.strict && ctx.requestId);
      const store = createSessionStore({ payRepo, keyring, locks, ctx: { ownerAddress: ctx.ownerAddress, familyId: ctx.familyId, requestId: ctx.requestId, strict }, now });
      const agent = new Agent({
        payer: ctx.ownerAddress,
        provider: rpc || undefined,
        fetch: gatewayFetch,
        providerFetch,
        store,
        clientId: ctx.requestId ? slotClientId(ctx.familyId, ctx.requestId) : ctx.familyId,
        gatewayUrl: config.gatewayUrl,
        deployment: { vault: config.vaultAddress, registry: config.registryAddress },
        policy: {
          maxPricePerCall: pc.maxPricePerCall,
          callsPerSession: pc.callsPerSession,
          maxCapPerSession: pc.maxCapPerSession,
          minProviderStake: pc.minProviderStake,
          ttlSeconds: 1200, // 憑證有效期（規劃 §3.4）；實際的 prepare 由主控台發起
          exact: { enabled: false, maxAmount: pc.maxExactAmount },
          topUp: { mode: "none" },
        },
      });
      if (init) await (prepareAgent ? prepareAgent(agent) : ensureInit(agent));
      return agent;
    },

    /** 沒有綁定客戶端的 Agent：只用於啟動時的 recoverInFlight（不會用到 payer 與網路） */
    recoveryAgent(store) {
      return new Agent({
        payer: "0x000000000000000000000000000000000000dEaD",
        fetch: gatewayFetch,
        providerFetch,
        store,
        gatewayUrl: config.gatewayUrl,
        deployment: { vault: config.vaultAddress || "0x" + "00".repeat(19) + "01", registry: config.registryAddress || "0x" + "00".repeat(19) + "02" },
      });
    },

    /** exact 讀過鏈上的 USDC domain 之後，記下來給之後的 Agent 共用 */
    remember(agent) {
      if (shared && agent._domain && !shared.domain) shared.domain = agent._domain;
    },
  };
}

module.exports = { createAgentFactory };
