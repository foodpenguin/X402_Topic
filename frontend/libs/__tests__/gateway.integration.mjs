/**
 * 前端 API 層對**真實 Gateway**的整合檢查（TASK-FE-A1、A3～A7 的資料面）。
 *
 * 不是 `npm test` 的一部分（檔名不是 *.test.mjs）：需要先啟動本機完整環境。
 *   cd Backend && npm run test:env:up && node test/integration/dev-stack.js
 *   cd frontend && npm run test:gateway
 *
 * 使用前端實際的 client、驗證器與格式化函式，對真實的鏈上狀態、PostgreSQL 帳本與 Indexer 讀取；
 * 並以 dev-stack 的控制端點製造 Indexer 停止、事件缺口、RPC 中斷等狀態。
 * 這裡驗證的是「前端程式碼讀到並正確解讀真實回應」；不涵蓋 Privy 登入與瀏覽器畫面。
 *
 * 跨鏈入金的檢查需要以 DEV_STACK_CROSSCHAIN=1 啟動 dev-stack（另起來源鏈與模擬的 Circle 證明服務）；
 * 未啟用時只驗證「未啟用」的回應，其餘跨鏈檢查略過。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  fetchMeta,
  fetchProviderBalance,
  fetchProviderProfile,
  fetchProviders,
  fetchUserBalance,
  fetchUserMacaroonCount,
} from '../api/endpoints.ts'
import {
  fetchCrossChainConfig,
  fetchCrossChainDeposit,
  fetchCrossChainDeposits,
  fetchCrossChainQuote,
  registerCrossChainDeposit,
} from '../api/crosschain.ts'
import { isProviderNotRegistered, isRateLimited, toApiError } from '../api/errors.ts'
import { bpsOf, canSelfSettle, depositSteps, isTerminalPhase } from '../crosschain/index.ts'
import { fetchCircleProof } from '../crosschain/proof.ts'
import { addressToBytes32 } from '../crosschain/index.ts'
import { parseAppConfig } from '../config.ts'
import { deriveEnvironment } from '../environment.ts'
import { formatUsdc, hostnameFromEndpoint } from '../format.ts'

const baseUrl = process.env.GATEWAY_URL || 'http://127.0.0.1:3001/v1'
const ctrl = process.env.DEV_STACK_CTRL || 'http://127.0.0.1:3999'
const opts = { baseUrl }

async function control(method, path) {
  const res = await fetch(ctrl + path, { method })
  const body = await res.json()
  if (!res.ok) throw new Error(`control ${path}: ${JSON.stringify(body)}`)
  return body
}

async function until(fn, what, timeoutMs = 40000) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    last = await fn()
    if (last) return last
    await new Promise((r) => setTimeout(r, 1500))
  }
  assert.fail(`timeout waiting for ${what}`)
}

async function rejected(promise) {
  try {
    await promise
  } catch (e) {
    return toApiError(e)
  }
  assert.fail('expected rejection')
}

const state = await control('GET', '/state')
const { user, provider, provider2, other } = state.accounts

test('A1 /meta：鏈、合約地址與環境判定取自真實部署', async () => {
  const meta = await fetchMeta(opts)
  assert.equal(meta.chainId, 31337)
  assert.equal(meta.caip2, 'eip155:31337')
  assert.equal(meta.usdcDecimals, 6)
  assert.equal(meta.deployment.contracts.vault, state.contracts.vault)
  assert.equal(meta.deployment.contracts.usdc, state.contracts.usdc)

  const ok = parseAppConfig({ apiBaseUrl: baseUrl, chainId: '31337', privyAppId: 'x' }, { isProduction: false })
  assert.equal(deriveEnvironment(ok, { data: meta, error: null }).status, 'ready')
  // 前端預期 Base Sepolia、Gateway 實際在 anvil：鏈不一致，不得進入 ready
  const wrong = parseAppConfig({ apiBaseUrl: baseUrl, chainId: '84532', privyAppId: 'x' }, { isProduction: false })
  assert.equal(deriveEnvironment(wrong, { data: meta, error: null }).status, 'chain-mismatch')
})

test('A3 API 位址少了 /v1：404 不被當成「未註冊」', async () => {
  const e = await rejected(fetchProviderProfile(provider, { baseUrl: baseUrl.replace(/\/v1$/, '') }))
  assert.equal(e.status, 404)
  assert.equal(isProviderNotRegistered(e), false)
})

test('A4 使用者餘額：與 PostgreSQL 帳本及鏈上一致；金額為字串', async () => {
  const s = await control('GET', '/state')
  const b = await fetchUserBalance(user, opts)
  assert.equal(b.address, user)
  assert.equal(b.availableBalance, s.user.available)
  assert.equal(b.lockedBalance, s.user.locked)
  assert.equal(b.spentUnposted, s.user.spentUnposted)
  assert.equal(typeof b.availableBalance, 'string')
  // 鏈上餘額 = 可用 + 圈存 + 已消費未上鏈 + 待出金
  const sum = BigInt(b.availableBalance) + BigInt(b.lockedBalance) + BigInt(b.spentUnposted) + BigInt(b.withdrawPending)
  assert.equal(BigInt(b.onChainBalance), sum)
  assert.equal(b.deficit, false)
  assert.ok(b.activeMacaroons >= 1)
  assert.ok((await fetchUserMacaroonCount(user, opts)) >= 3)
  assert.match(formatUsdc(b.availableBalance), /^[0-9,]+(\.[0-9]+)?$/)

  // 從未出現過的地址：合法的 0，不是錯誤
  const empty = await fetchUserBalance(other, opts)
  assert.equal(empty.availableBalance, '0')
  assert.equal(empty.onChainBalance, '0')
  assert.equal(await fetchUserMacaroonCount(other, opts), 0)
})

test('A4 入金 → 簽發 → 回報：數值隨 Indexer 套用而更新', async () => {
  const before = await fetchUserBalance(user, opts)
  await control('POST', '/deposit?who=user&amount=2000000')
  const after = await until(async () => {
    const b = await fetchUserBalance(user, opts)
    return BigInt(b.availableBalance) === BigInt(before.availableBalance) + 2000000n ? b : null
  }, 'deposit to be applied')
  assert.ok(after.asOf.appliedBlock > before.asOf.appliedBlock)

  const t = await control('POST', '/issue?who=user&cap=500000')
  // 餘額端點讀取由 Outbox 非同步更新的投影：寫入後短暫延遲才反映
  const locked = await until(async () => {
    const b = await fetchUserBalance(user, opts)
    return BigInt(b.lockedBalance) === BigInt(after.lockedBalance) + 500000n ? b : null
  }, 'lock to be reflected')
  assert.equal(locked.activeMacaroons, after.activeMacaroons + 1)

  await control('POST', `/report?id=${t.macaroonId}&amount=200000`)
  const settled = await until(async () => {
    const b = await fetchUserBalance(user, opts)
    return b.lockedBalance === after.lockedBalance ? b : null
  }, 'report to be reflected')
  assert.equal(BigInt(settled.spentUnposted), BigInt(after.spentUnposted) + 200000n)
  assert.equal(BigInt(settled.availableBalance), BigInt(after.availableBalance) - 200000n)
})

test('A5 Provider 清單：來自鏈上註冊，依質押排序；endpoint 可解析', async () => {
  const list = await fetchProviders(1, 24, opts)
  assert.equal(list.pagination.totalItems, 2)
  assert.deepEqual(list.data.map((p) => p.address), [provider, provider2])
  assert.equal(list.data[0].stakeAmount, '500000000')
  assert.equal(list.data[0].isActive, true)
  assert.equal(hostnameFromEndpoint(list.data[0].endpointUrl), 'api.alpha-llm.example')
  assert.deepEqual(list.data[0].tags, [])
})

test('A6 Provider 頁：未註冊為 404＋40402；已註冊者的收益與可提領語意', async () => {
  const e = await rejected(fetchProviderProfile(user, opts))
  assert.equal(e.status, 404)
  assert.equal(e.code, 40402)
  assert.equal(isProviderNotRegistered(e), true)
  // 未註冊地址的餘額仍為合法的 0
  assert.equal((await fetchProviderBalance(user, opts)).totalEarned, '0')

  const profile = await fetchProviderProfile(provider, opts)
  assert.equal(profile.isActive, true)
  assert.ok(profile.registeredAt > 0)

  // 立即結算，等上鏈金額反映
  await control('POST', '/settle')
  const bal = await until(async () => {
    const b = await fetchProviderBalance(provider, opts)
    return b.awaitingSettlement === '0' ? b : null
  }, 'settlement to be posted and indexed')
  assert.equal(bal.pendingBalance, '0')
  assert.equal(bal.withdrawableBalance, bal.availableBalance)
  assert.equal(bal.onChainBalance, bal.availableBalance, 'posted earnings are on-chain')
  assert.equal(BigInt(bal.totalEarned), BigInt(bal.availableBalance))
  assert.equal(bal.isFrozen, false)
  assert.ok(bal.nextBatchEta > 0)

  // 尚未上鏈的收益不算可提領
  const t = await control('POST', '/issue?who=user&cap=400000')
  await control('POST', `/report?id=${t.macaroonId}&amount=300000`)
  const pending = await until(async () => {
    const b = await fetchProviderBalance(provider, opts)
    return b.awaitingSettlement === '300000' ? b : null
  }, 'unposted earnings to be reflected')
  assert.equal(pending.withdrawableBalance, bal.withdrawableBalance)
  assert.equal(BigInt(pending.totalEarned), BigInt(bal.totalEarned) + 300000n)
})

test('A5／A6 供應商發起解質押：自清單移除，個別頁顯示冷卻期限', async () => {
  await control('POST', '/unstake')
  await until(async () => (await fetchProviders(1, 24, opts)).pagination.totalItems === 1, 'unstake to be indexed')
  const p = await fetchProviderProfile(provider2, opts)
  assert.equal(p.isActive, false)
  assert.ok(p.cooldownEnd > Math.floor(Date.now() / 1000))
})

test('A7 Indexer 停止：狀態轉為 lagging，落後區塊數可見', async () => {
  await control('POST', '/indexer?run=0')
  try {
    const meta = await until(async () => {
      const m = await fetchMeta(opts)
      return m.indexer.status === 'lagging' ? m : null
    }, 'lagging status', 60000)
    assert.ok(meta.indexer.reason === null || typeof meta.indexer.reason === 'string')
    assert.notEqual(meta.indexer.status, 'synced')
  } finally {
    await control('POST', '/indexer?run=1')
  }
  await until(async () => (await fetchMeta(opts)).indexer.status === 'synced', 'synced again')
})

test('A7 事件缺口：degraded，appliedBlock 停在缺口前；修復後恢復', async () => {
  const before = await fetchUserBalance(user, opts)
  await control('POST', '/gap')
  const meta = await until(async () => {
    const m = await fetchMeta(opts)
    return m.indexer.status === 'degraded' ? m : null
  }, 'degraded status', 60000)
  assert.equal(meta.indexer.gaps.count, 1)
  assert.equal(meta.indexer.appliedBlock, meta.indexer.gaps.lowestBlock - 1)
  assert.ok(meta.indexer.scannedBlock > meta.indexer.appliedBlock)
  // 缺口期間的餘額不含未套用的入金，且 asOf 標示其反映到哪個區塊
  const during = await fetchUserBalance(user, opts)
  assert.equal(during.availableBalance, before.availableBalance)
  assert.equal(during.asOf.appliedBlock, meta.indexer.appliedBlock)

  await control('POST', '/gap/resolve')
  await until(async () => (await fetchMeta(opts)).indexer.status === 'synced', 'synced after repair')
  // 修復後入金只入帳一次（投影更新有短暫延遲）
  await until(async () => {
    const b = await fetchUserBalance(user, opts)
    return BigInt(b.availableBalance) === BigInt(before.availableBalance) + 1000000n
  }, 'repaired deposit to be reflected')
})

test('A7／A4 RPC 中斷：鏈上餘額為 null（不是 0）；同步狀態不回報 synced', async () => {
  await control('POST', '/rpc?down=1')
  try {
    const b = await fetchUserBalance(user, opts)
    assert.equal(b.onChainBalance, null)
    assert.notEqual(b.availableBalance, null)
    const meta = await until(async () => {
      const m = await fetchMeta(opts)
      return m.indexer.status !== 'synced' ? m : null
    }, 'non-synced status while RPC is down', 60000)
    assert.equal(meta.indexer.status, 'degraded')
    assert.equal(meta.indexer.safeBlock, null)
    assert.equal(meta.indexer.lagBlocks, null)
  } finally {
    await control('POST', '/rpc?down=0')
  }
  await until(async () => (await fetchMeta(opts)).indexer.status === 'synced', 'synced after RPC recovery')
})

test('A3 限流：真實的 429 帶 Retry-After，前端判定為可退避的限流錯誤', async () => {
  // 上限取自回應標頭（dev-stack 可用 RATE_LIMIT_MULTIPLIER 調整）
  const probe = await fetch(`${baseUrl}/user/${other}/balance`)
  const limit = Number(probe.headers.get('X-RateLimit-Limit'))
  assert.ok(limit > 0)
  let limited = null
  for (let i = 0; i < limit + 5 && !limited; i++) {
    try {
      await fetchUserBalance(other, opts)
    } catch (e) {
      limited = toApiError(e)
    }
  }
  assert.ok(limited, 'rate limit reached')
  assert.equal(limited.status, 429)
  assert.equal(isRateLimited(limited), true)
  assert.ok(limited.retryAfterSec > 0 && limited.retryAfterSec <= 60)
  // 限流以地址為鍵：其他地址不受影響
  assert.equal((await fetchUserBalance(provider, opts)).address, provider)
})

// ── 跨鏈入金（規格 v3 §12）──────────────────────────────────────────────────

const xcConfig = await fetchCrossChainConfig(opts)
const xcSkip = xcConfig.enabled ? false : 'dev-stack 未以 DEV_STACK_CROSSCHAIN=1 啟動'
const stepsOf = (d) => depositSteps(d).map((s) => `${s.key}:${s.state}`)

test('跨鏈未啟用時：設定回報 enabled=false，報價端點回 501', { skip: xcConfig.enabled && '此環境已啟用跨鏈' }, async () => {
  assert.deepEqual(xcConfig, { enabled: false })
  const e = await rejected(fetchCrossChainQuote('1000000', 'solver', opts))
  assert.equal(e.status, 501)
  assert.equal(e.code, 50003)
})

test('跨鏈設定與報價：合約位址、費率與 Solver 流動性取自真實部署', { skip: xcSkip }, async () => {
  const xs = await control('GET', '/xc/state')
  assert.equal(xcConfig.destination.chainId, 31337)
  assert.equal(xcConfig.destination.solver.toLowerCase(), xs.solver.toLowerCase())
  assert.equal(xcConfig.sources[0].chainId, xs.sourceChainId)
  assert.equal(xcConfig.sources[0].tokenMessenger.toLowerCase(), xs.source.tokenMessenger.toLowerCase())
  assert.equal(xcConfig.solver.available, true)
  assert.equal(xcConfig.solver.address, xs.referenceSolver)
  assert.equal(typeof xcConfig.solver.liquidity, 'string')

  const amount = 20_000000n
  const q = await fetchCrossChainQuote(amount.toString(), 'solver', opts)
  const platformFee = bpsOf(amount, xcConfig.fees.platformFeeBps)
  const spread = bpsOf(amount, xcConfig.fees.solverSpreadBps)
  assert.equal(q.maxFee, '0')
  assert.equal(q.minFinalityThreshold, 2000)
  assert.equal(q.fronted.available, true)
  assert.equal(BigInt(q.fronted.userAmount), amount - platformFee - spread)
  assert.equal(BigInt(q.direct.userAmount), amount - platformFee)

  const fast = await fetchCrossChainQuote(amount.toString(), 'fast', opts)
  assert.equal(fast.minFinalityThreshold, 1000)
  assert.equal(fast.fronted.available, false)
  assert.ok(BigInt(fast.maxFee) > 0n)
  const tiny = await rejected(fetchCrossChainQuote('1', 'fast', opts))
  assert.equal(tiny.status, 400)
})

test('Solver 墊付：鏈上入帳 → 帳本同步 → Solver 取回資金，各階段分開呈現', { skip: xcSkip }, async () => {
  await control('POST', '/xc/attest?hold=1') // 標準 finality：Circle 的證明還沒出來
  const before = await fetchUserBalance(user, opts)
  const amount = 20_000000n
  const expected = amount - bpsOf(amount, xcConfig.fees.platformFeeBps) - bpsOf(amount, xcConfig.fees.solverSpreadBps)
  const burn = await control('POST', `/xc/burn?who=user&amount=${amount}`)

  const reg = await until(async () => {
    const r = await registerCrossChainDeposit(burn.sourceChainId, burn.txHash, opts)
    return r.found && r.deposits.length === 1 ? r : null
  }, 'deposit registered')
  const id = reg.deposits[0].id
  assert.equal(reg.deposits[0].beneficiary, user)
  assert.equal(reg.deposits[0].amount, amount.toString())

  // 帳本已反映（Indexer 套用 Vault 的 Deposit 事件）；Solver 尚未取回資金
  const credited = await until(async () => {
    const d = await fetchCrossChainDeposit(id, opts)
    return d.credit.ledgerApplied ? d : null
  }, 'ledger applied')
  assert.equal(credited.phase, 'CREDITED')
  assert.equal(credited.path, 'SOLVER')
  assert.equal(credited.credit.userAmount, expected.toString())
  assert.deepEqual(stepsOf(credited), ['source:done', 'vault:done', 'ledger:done', 'reimburse:active'])
  assert.equal(isTerminalPhase(credited.phase), false)
  assert.equal(canSelfSettle(credited), true)
  const after = await fetchUserBalance(user, opts)
  assert.equal(BigInt(after.availableBalance) - BigInt(before.availableBalance), expected)

  await control('POST', '/xc/attest?hold=0')
  const done = await until(async () => {
    const d = await fetchCrossChainDeposit(id, opts)
    return d.phase === 'COMPLETED' ? d : null
  }, 'completed')
  assert.equal(done.settlement.outcome, 'REIMBURSED')
  assert.deepEqual(stepsOf(done), ['source:done', 'vault:done', 'ledger:done', 'reimburse:done'])
  assert.equal(canSelfSettle(done), false)
  // 報銷不會讓受益人再入帳一次
  assert.equal((await fetchUserBalance(user, opts)).availableBalance, after.availableBalance)

  const list = await fetchCrossChainDeposits(user, 1, 10, opts)
  assert.ok(list.data.some((d) => d.id === id && d.phase === 'COMPLETED'))
  assert.equal(list.data[0].attestation.message, null, 'list responses omit the proof')
})

test('Gateway 的跨鏈 worker 停止：以 Circle 的證明自行完成入帳；恢復後 Gateway 只結案', { skip: xcSkip }, async () => {
  await control('POST', '/xc/workers?run=0')
  let id
  try {
    const before = await fetchUserBalance(user, opts)
    const amount = 12_000000n
    const burn = await control('POST', `/xc/burn?who=user&amount=${amount}`)
    const reg = await until(async () => {
      const r = await registerCrossChainDeposit(burn.sourceChainId, burn.txHash, opts)
      return r.deposits.length === 1 ? r : null
    }, 'deposit registered without workers')
    id = reg.deposits[0].id
    assert.equal(canSelfSettle(reg.deposits[0]), true)

    // 前端直接向證明服務取得訊息與證明（不經 Gateway）
    const xs = await control('GET', '/xc/state')
    const proof = await until(
      () =>
        fetchCircleProof({
          attestationApi: xs.attestation.url,
          sourceDomain: xcConfig.sources[0].domain,
          txHash: burn.txHash,
          mintRecipient: addressToBytes32(xcConfig.destination.solver),
        }),
      'circle proof'
    )
    assert.match(proof.message, /^0x[0-9a-f]+$/i)
    const settled = await control('POST', `/xc/settle?tx=${burn.txHash}&who=user`)
    assert.equal(settled.settled, true)

    // 沒有 worker，帳本仍由 Indexer 套用 Vault 的 Deposit 事件而增加
    const expected = amount - bpsOf(amount, xcConfig.fees.platformFeeBps)
    await until(async () => {
      const b = await fetchUserBalance(user, opts)
      return BigInt(b.availableBalance) - BigInt(before.availableBalance) === expected
    }, 'ledger credited by the user-submitted settle')
  } finally {
    await control('POST', '/xc/workers?run=1')
  }
  const done = await until(async () => {
    const d = await fetchCrossChainDeposit(id, opts)
    return d.phase === 'COMPLETED' ? d : null
  }, 'gateway closes the deposit after resuming')
  assert.equal(done.path, 'DIRECT')
  assert.equal(done.settlement.outcome, 'DIRECT')
  assert.deepEqual(stepsOf(done), ['source:done', 'vault:done', 'ledger:done'])
})
