// src/payments/index.js
// 付款層的組裝：repository、金鑰環、鎖、Agent 工廠、服務，以及「授權家族被撤銷時停用會話」的掛鉤。

"use strict";

const { createCachedGatewayFetch, createGatewayReader } = require("./gateway");
const { createAgentFactory } = require("./agentFactory");
const { createPaymentsService } = require("./service");
const { createNoopNotifier } = require("./notifier");
const { createMandateManager } = require("./mandates");
const { createMemoryRateLimiter } = require("../http/rateLimit");

/**
 * 包裝身分層的 repository：撤銷授權家族時，立刻停用它綁定的會話、銷毀會話金鑰、取消它的待簽請求。
 * 掛鉤失敗不影響撤銷本身（撤銷一定要成功），定期對帳（service.reconcileFamilies）是後盾。
 */
function hookRevocations(repo, onRevoked, log = console.error) {
  const run = async (familyIds) => {
    try {
      if (familyIds.length) await onRevoked(familyIds);
    } catch (e) {
      log("[payments] 撤銷掛鉤失敗，等對帳處理：", e && e.message);
    }
  };
  return {
    ...repo,
    async revokeFamily(familyId, now) {
      const n = await repo.revokeFamily(familyId, now);
      await run([familyId]);
      return n;
    },
    async revokeClientOwnerTokens(clientId, ownerAddress, now) {
      const families = [...new Set((await repo.listRefreshTokensByOwner(ownerAddress)).filter((t) => t.clientId === clientId).map((t) => t.familyId))];
      const n = await repo.revokeClientOwnerTokens(clientId, ownerAddress, now);
      await run(families);
      return n;
    },
  };
}

/**
 * @param {{
 *   config: object, repo: object, payRepo: object, keyring: object, locks: object,
 *   gatewayFetch?: Function, providerFetch: Function, rpc?: any, notifier?: object,
 *   now?: () => Date, log?: Function, prepareAgent?: Function,
 *   readUsdcBalance?: (agent, owner) => Promise<bigint>,  測試注入：讀擁有者錢包的 USDC 餘額（預設以 agent.rpc 讀鏈上 balanceOf）
 * }} deps
 */
function createPayments(deps) {
  const { config, repo, payRepo, keyring, locks, providerFetch, rpc = null } = deps;
  const now = deps.now || (() => new Date());
  const pc = config.payments;
  const gatewayFetch =
    deps.gatewayFetch ||
    createCachedGatewayFetch({ ttl: { meta: pc.gatewayMetaTtlMs, balance: pc.gatewayBalanceTtlMs } });
  const agentFactory = createAgentFactory({ config, payRepo, keyring, locks, gatewayFetch, providerFetch, rpc, now, prepareAgent: deps.prepareAgent });
  const gatewayReader = createGatewayReader({ gatewayUrl: config.gatewayUrl, fetch: deps.gatewayReaderFetch || fetch, cacheTtlMs: pc.mandateCacheTtlMs, providerCacheTtlMs: pc.providerCacheTtlMs, now: () => now().getTime() });
  // 支出委託：管理（prepare、列表、退役、維護）與自主付款的資格檢查。停用會話的動作由服務提供（避免循環依賴，用閉包取用）
  let service;
  const mandates = createMandateManager({ config, payRepo, keyring, gatewayReader, now, log: deps.log, retireSessions: (hash, reason) => service.retireMandateSessions(hash, reason) });
  service = createPaymentsService({
    config,
    payRepo,
    keyring,
    locks,
    agentFactory,
    gatewayReader,
    mandates,
    familyStatus: (familyId) => repo.familyStatus(familyId, now()),
    notifier: deps.notifier || createNoopNotifier(),
    now,
    log: deps.log,
    // 供應商清單與資料的讀取：providers 是每個家族每分鐘的次數；providersGlobal 是全服務加總、只計快取未命中的次數
    // （Gateway 的限流桶是所有租戶共用的，搜尋字串又由代理決定，所以不能無限制，也不能讓一個家族用光所有人的額度）
    limiters: deps.limiters || {
      quote: createMemoryRateLimiter({ windowMs: 60_000, max: pc.quoteRatePerMinute }),
      providers: createMemoryRateLimiter({ windowMs: 60_000, max: pc.quoteRatePerMinute }),
      providersGlobal: createMemoryRateLimiter({ windowMs: 60_000, max: pc.providerGatewayRatePerMinute }),
    },
    identity: repo,
    readUsdcBalance: deps.readUsdcBalance,
  });
  /** OAuth 提供者用：每個 (擁有者, 客戶端) 是否可以自主付款（存在付款層的資料庫） */
  const modes = {
    set: (owner, clientId, enabled) => payRepo.setClientAutonomous(owner.toLowerCase(), clientId, !!enabled, now()),
    listAutonomous: (owner) => payRepo.listAutonomousClients(owner.toLowerCase()),
    clear: (owner, clientId) => payRepo.clearClientAutonomous(owner.toLowerCase(), clientId),
  };
  return {
    service,
    mandates,
    modes,
    gatewayReader,
    log: deps.log,
    gatewayFetch,
    agentFactory,
    /** 給 createApp 用：把 repo 包起來，撤銷時停用會話 */
    hookRepo: (r) => hookRevocations(r, (ids) => service.deactivateFamilies(ids), deps.log ? (...a) => deps.log("error", a.join(" ")) : undefined),
  };
}

module.exports = { createPayments, hookRevocations };
