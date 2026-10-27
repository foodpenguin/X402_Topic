// 結算證據整批匯出（FIX_PLAN FP-1、N-10、F-7、F-4、N-9）。
//
// 跨層 fixture：Backend/test/fixtures/evidence-page-v3.json 是 Gateway 的一頁真實回應（含真實簽名，
// 由 Backend/test/fixtures/gen-evidence-fixtures.js 產生）。這裡以前端的純函式組出匯出檔，與
// Backend/test/fixtures/evidence-export-v1.json 逐欄比對；後端的離線結算讀檔測試讀同一份檔案。
// 格式有意改變時以 UPDATE_FIXTURES=1 npm test 重新產生，並一起更新後端的讀檔邏輯。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ApiError } from '../api/errors.ts'
import { fetchProviderEvidence, parseEvidencePage } from '../api/funds.ts'
import {
  EVIDENCE_EXPORT_FORMAT,
  EVIDENCE_FILTERS,
  buildEvidenceExport,
  collectEvidence,
  evidenceExportFilename,
  onChainStatusParam,
} from '../evidence-export.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.resolve(here, '../../../Backend/test/fixtures')
const PAGE_FIXTURE = path.join(fixtures, 'evidence-page-v3.json')
const EXPORT_FIXTURE = path.join(fixtures, 'evidence-export-v1.json')
const FIXED_EXPORTED_AT = '2026-10-27T00:00:00.000Z'
const PROVIDER = '0x2222222222222222222222222222222222222222'

const fakeClock = () => {
  let t = 1_790_000_000_000
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms
    },
    advance: (ms) => {
      t += ms
    },
    sleeps: [],
  }
}

/** 一張假證據（只有 parseEvidencePage 會看的欄位） */
const row = (i) => ({
  macaroonId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  status: 'SETTLED',
  onChainStatus: i % 2 ? 'QUEUED' : 'SENDING',
  evidence: { version: 'x402-evidence-v3', n: i },
})

/**
 * 假的 Gateway：游標分頁（cursor = 下一筆的索引，依建立順序），或舊版（忽略 cursor、沒有 nextCursor、以頁碼分頁）。
 * hooks[k] 在第 k 個請求（從 0 起）時執行，可拋出錯誤或改變資料。
 */
function fakeGateway({ rows, pageSize = 2, legacy = false, hooks = {}, clock }) {
  const calls = []
  const fetchPage = async (query, auth) => {
    const index = calls.length
    calls.push({ query, auth, at: clock.now() })
    if (hooks[index]) await hooks[index]({ rows, calls })
    const total = rows.length
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    if (legacy) {
      const page = query.page ?? 1
      const body = { data: rows.slice((page - 1) * pageSize, page * pageSize), pagination: { page, pageSize, totalItems: total, totalPages } }
      return parseEvidencePage(body)
    }
    const start = query.cursor ? Number(query.cursor) : 0
    const data = rows.slice(start, start + pageSize)
    const next = start + pageSize < total ? String(start + pageSize) : null
    return parseEvidencePage({ data, pagination: { page: 1, pageSize, totalItems: total, totalPages }, nextCursor: next })
  }
  return { calls, fetchPage }
}

function signer(clock, { rejectOn = null } = {}) {
  let n = 0
  return {
    get count() {
      return n
    },
    sign: async () => {
      n += 1
      if (rejectOn !== null && n === rejectOn) {
        const error = new Error('User rejected the request.')
        error.code = 4001
        throw error
      }
      return { account: PROVIDER, timestamp: Math.floor(clock.now() / 1000), signature: `0xsig${n}` }
    },
  }
}

test('跨層 fixture：由 Gateway 的真實一頁組出 settle402-evidence-export-v1，與後端讀檔測試共用同一份檔案', async () => {
  const body = JSON.parse(readFileSync(PAGE_FIXTURE, 'utf8'))
  const page = parseEvidencePage(body)
  const clock = fakeClock()
  const collected = await collectEvidence({
    fetchPage: async () => page,
    sign: async () => ({ account: PROVIDER, timestamp: 0, signature: '0x' }),
    sleep: clock.sleep,
    now: clock.now,
  })
  assert.equal(collected.complete, true)
  assert.equal(collected.stopReason, 'done')

  const first = body.data[0].evidence
  const file = buildEvidenceExport({
    exportedAt: FIXED_EXPORTED_AT,
    provider: first.authorization.provider,
    chainId: 84532,
    vault: first.vault,
    filter: 'ALL',
    items: collected.items,
    totalItems: collected.totalItems,
    complete: collected.complete,
  })
  // 既有欄位不變，新增 totalItems 與 complete
  assert.deepEqual(Object.keys(file), ['format', 'exportedAt', 'provider', 'chainId', 'vault', 'filter', 'count', 'totalItems', 'complete', 'items'])
  assert.equal(file.format, EVIDENCE_EXPORT_FORMAT)
  assert.equal(file.count, body.data.length)
  assert.equal(file.totalItems, body.pagination.totalItems)
  assert.equal(file.complete, true)
  // 每筆 {macaroonId, status, onChainStatus, evidence}，證據包與 Gateway 回傳的完全相同
  file.items.forEach((item, i) => {
    assert.deepEqual(Object.keys(item), ['macaroonId', 'status', 'onChainStatus', 'evidence'])
    assert.deepEqual(item.evidence, body.data[i].evidence)
  })

  const text = JSON.stringify(file, null, 2) + '\n'
  if (process.env.UPDATE_FIXTURES === '1') {
    writeFileSync(EXPORT_FIXTURE, text)
  } else {
    assert.ok(existsSync(EXPORT_FIXTURE), `缺少 ${EXPORT_FIXTURE}；以 UPDATE_FIXTURES=1 npm test 產生`)
    assert.deepEqual(JSON.parse(readFileSync(EXPORT_FIXTURE, 'utf8')), JSON.parse(text))
  }
})

test('篩選「等待上鏈」同時要求 QUEUED 與 SENDING（F-7）', () => {
  assert.equal(onChainStatusParam('PENDING'), 'QUEUED,SENDING')
  assert.equal(onChainStatusParam('NONE'), 'NONE')
  assert.equal(onChainStatusParam('ALL'), undefined)
  assert.deepEqual(
    EVIDENCE_FILTERS.map((f) => f.value),
    ['ALL', 'PENDING', 'NONE']
  )
})

test('fetchProviderEvidence：游標模式送 cursor（空字串＝從頭）與 pageSize 200；省略 cursor 時用頁碼', async () => {
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push({ url: String(url), headers: init.headers })
    return new Response(JSON.stringify({ data: [], pagination: { page: 1, pageSize: 200, totalItems: 0, totalPages: 1 }, nextCursor: null }), { status: 200 })
  }
  const auth = { account: PROVIDER, timestamp: 1, signature: '0x' + 'ab'.repeat(65) }
  const options = { baseUrl: 'http://gateway.test/v1', fetchImpl }
  await fetchProviderEvidence(PROVIDER, { cursor: '', onChainStatus: 'QUEUED,SENDING' }, auth, options)
  await fetchProviderEvidence(PROVIDER, { cursor: '400', pageSize: 500 }, auth, options)
  await fetchProviderEvidence(PROVIDER, { page: 3 }, auth, options)
  const q = urls.map((u) => new URL(u.url).searchParams)
  assert.equal(q[0].get('cursor'), '')
  assert.equal(q[0].get('pageSize'), '200')
  assert.equal(q[0].get('onChainStatus'), 'QUEUED,SENDING')
  assert.equal(q[0].has('page'), false)
  assert.equal(q[1].get('cursor'), '400')
  assert.equal(q[1].get('pageSize'), '200')
  assert.equal(q[2].get('page'), '3')
  assert.equal(q[2].has('cursor'), false)
  assert.equal(urls[0].headers['X-Auth-Account'], PROVIDER)
  await assert.rejects(fetchProviderEvidence(PROVIDER, { cursor: 'bad cursor&x' }, auth, options), /游標/)
})

test('第 3 頁回 429、匯出途中新增一張：依 Retry-After 等待後重試同一頁，最後筆數正確且 complete（F-4）', async () => {
  const clock = fakeClock()
  const rows = Array.from({ length: 10 }, (_, i) => row(i))
  const sleeps = []
  const sleep = async (ms) => {
    sleeps.push(ms)
    await clock.sleep(ms)
  }
  const gw = fakeGateway({
    rows,
    clock,
    hooks: {
      // 第 2 頁回應之前，新增一張（建立時間最晚，排在最後）
      1: ({ rows }) => {
        rows.push(row(10))
      },
      // 第 3 頁第一次請求被限流
      2: () => {
        throw new ApiError({ kind: 'http', status: 429, retryAfterSec: 7 })
      },
    },
  })
  const s = signer(clock)
  const result = await collectEvidence({ fetchPage: gw.fetchPage, sign: s.sign, sleep, now: clock.now })
  assert.equal(result.complete, true)
  assert.equal(result.stopReason, 'done')
  assert.equal(result.items.length, 11)
  assert.equal(new Set(result.items.map((i) => i.macaroonId)).size, 11)
  assert.equal(result.totalItems, 11)
  assert.ok(sleeps.includes(7_000), '依 Retry-After 等待 7 秒')
  // 被限流的那一頁以同一個游標重試
  assert.equal(gw.calls[2].query.cursor, gw.calls[3].query.cursor)
  assert.equal(s.count, 1)
})

test('節流：任何 60 秒內最多 50 個請求', async () => {
  const clock = fakeClock()
  const rows = Array.from({ length: 120 }, (_, i) => row(i))
  const gw = fakeGateway({ rows, pageSize: 1, clock })
  const result = await collectEvidence({ fetchPage: gw.fetchPage, sign: signer(clock).sign, sleep: clock.sleep, now: clock.now })
  assert.equal(result.complete, true)
  assert.equal(gw.calls.length, 120)
  for (const call of gw.calls) {
    const inWindow = gw.calls.filter((c) => c.at >= call.at && c.at < call.at + 60_000).length
    assert.ok(inWindow <= 50, `60 秒內有 ${inWindow} 個請求`)
  }
})

test('簽名時間窗 300 秒：簽名滿 4 分鐘才重簽，每個請求使用的簽名都未過期（N-9）', async () => {
  const clock = fakeClock()
  const rows = Array.from({ length: 12 }, (_, i) => row(i))
  // 每頁回應要 70 秒（慢速網路）
  const hooks = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, () => clock.advance(70_000)]))
  const gw = fakeGateway({ rows, pageSize: 2, clock, hooks })
  const s = signer(clock)
  const result = await collectEvidence({ fetchPage: gw.fetchPage, sign: s.sign, sleep: clock.sleep, now: clock.now })
  assert.equal(result.complete, true)
  assert.equal(gw.calls.length, 6)
  // 6 頁 × 70 秒 = 7 分鐘：第一次簽名之外只再簽一次，不是每頁都簽
  assert.equal(s.count, 2)
  for (const call of gw.calls) assert.ok(call.at / 1000 - call.auth.timestamp < 300, '送出時簽名仍在時間窗內')
})

test('拒絕重新簽名：停止、保留已取得的資料、complete=false', async () => {
  const clock = fakeClock()
  const rows = Array.from({ length: 12 }, (_, i) => row(i))
  const hooks = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, () => clock.advance(100_000)]))
  const gw = fakeGateway({ rows, pageSize: 2, clock, hooks })
  const s = signer(clock, { rejectOn: 2 })
  const result = await collectEvidence({ fetchPage: gw.fetchPage, sign: s.sign, sleep: clock.sleep, now: clock.now })
  assert.equal(result.complete, false)
  assert.equal(result.stopReason, 'sign-rejected')
  assert.equal(result.error.code, 4001)
  assert.equal(result.items.length, gw.calls.length * 2)
  assert.ok(result.items.length > 0)
})

test('其他錯誤：網路錯誤或 5xx 先重試同一頁一次；再失敗才停止並保留已取得的部分；簽名過期（401）重簽一次後繼續', async () => {
  const clock = fakeClock()
  const flaky = fakeGateway({
    rows: Array.from({ length: 6 }, (_, i) => row(i)),
    clock,
    hooks: { 1: () => { throw new ApiError({ kind: 'network' }) } },
  })
  const recovered = await collectEvidence({ fetchPage: flaky.fetchPage, sign: signer(clock).sign, sleep: clock.sleep, now: clock.now })
  assert.equal(recovered.complete, true)
  assert.equal(recovered.items.length, 6)
  assert.equal(flaky.calls[1].query.cursor, flaky.calls[2].query.cursor)

  const failing = fakeGateway({
    rows: Array.from({ length: 6 }, (_, i) => row(i)),
    clock,
    hooks: {
      1: () => { throw new ApiError({ kind: 'http', status: 500 }) },
      2: () => { throw new ApiError({ kind: 'http', status: 502 }) },
    },
  })
  const failed = await collectEvidence({ fetchPage: failing.fetchPage, sign: signer(clock).sign, sleep: clock.sleep, now: clock.now })
  assert.equal(failed.complete, false)
  assert.equal(failed.stopReason, 'error')
  assert.equal(failed.items.length, 2)

  const s = signer(clock)
  const expired = fakeGateway({
    rows: Array.from({ length: 4 }, (_, i) => row(i)),
    clock,
    hooks: { 1: () => { throw new ApiError({ kind: 'http', status: 401, code: 40100 }) } },
  })
  const ok = await collectEvidence({ fetchPage: expired.fetchPage, sign: s.sign, sleep: clock.sleep, now: clock.now })
  assert.equal(ok.complete, true)
  assert.equal(ok.items.length, 4)
  assert.equal(s.count, 2)
})

test('安全上限：達到時停止並標示不完整，不再默默截斷', async () => {
  const clock = fakeClock()
  const gw = fakeGateway({ rows: Array.from({ length: 10 }, (_, i) => row(i)), clock })
  const result = await collectEvidence({ fetchPage: gw.fetchPage, sign: signer(clock).sign, sleep: clock.sleep, now: clock.now, maxPages: 3 })
  assert.equal(result.complete, false)
  assert.equal(result.stopReason, 'page-cap')
  assert.equal(result.items.length, 6)
  assert.equal(result.totalItems, 10)
})

test('舊版 Gateway（沒有 nextCursor）：改以頁碼逐頁取得；總數在途中變動時不標示為完整', async () => {
  const clock = fakeClock()
  const legacy = fakeGateway({ rows: Array.from({ length: 5 }, (_, i) => row(i)), clock, legacy: true })
  const result = await collectEvidence({ fetchPage: legacy.fetchPage, sign: signer(clock).sign, sleep: clock.sleep, now: clock.now })
  assert.equal(result.cursorMode, false)
  assert.equal(result.complete, true)
  assert.equal(result.items.length, 5)
  assert.deepEqual(legacy.calls.map((c) => c.query.page ?? 'cursor'), ['cursor', 2, 3])

  const changing = fakeGateway({
    rows: Array.from({ length: 5 }, (_, i) => row(i)),
    clock,
    legacy: true,
    hooks: { 1: ({ rows }) => { rows.shift() } },
  })
  const unsure = await collectEvidence({ fetchPage: changing.fetchPage, sign: signer(clock).sign, sleep: clock.sleep, now: clock.now })
  assert.equal(unsure.complete, false)
  assert.equal(unsure.stopReason, 'done')
})

test('匯出檔：不完整時檔名加上 -partial', () => {
  const at = new Date(FIXED_EXPORTED_AT)
  assert.equal(evidenceExportFilename(PROVIDER, at, true), 'settle402-evidence-0x22222222-2026-10-27-00-00-00.json')
  assert.equal(evidenceExportFilename(PROVIDER, at, false), 'settle402-evidence-0x22222222-2026-10-27-00-00-00-partial.json')
  const file = buildEvidenceExport({ exportedAt: at, provider: PROVIDER, chainId: 84532, vault: PROVIDER, filter: 'PENDING', items: [row(1)], totalItems: 3, complete: false })
  assert.equal(file.count, 1)
  assert.equal(file.totalItems, 3)
  assert.equal(file.complete, false)
})

test('簽名的年齡從簽名內的 timestamp 對校正後的伺服器時間起算：錢包確認花了 3 分鐘，送出時仍在 300 秒窗口內（N-9）', async () => {
  const clock = fakeClock()
  // 伺服器時鐘比本機慢 600 秒；簽名內的 timestamp 依伺服器時間產生（signatureTimestamp）
  const serverNowSec = () => Math.floor(clock.now() / 1000) - 600
  let n = 0
  const sign = async () => {
    n += 1
    const timestamp = serverNowSec()
    // 使用者在錢包裡考慮了 180 秒才按下確認
    clock.advance(180_000)
    return { account: PROVIDER, timestamp, signature: `0xsig${n}` }
  }
  const rows = Array.from({ length: 8 }, (_, i) => row(i))
  const hooks = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i, () => clock.advance(45_000)]))
  const gw = fakeGateway({ rows, pageSize: 2, clock, hooks })
  const result = await collectEvidence({ fetchPage: gw.fetchPage, sign, sleep: clock.sleep, now: clock.now, serverNowSec })
  assert.equal(result.complete, true)
  for (const call of gw.calls) {
    const age = Math.floor(call.at / 1000) - 600 - call.auth.timestamp
    assert.ok(age < 300, `送出時簽名已經 ${age} 秒`)
  }
  assert.ok(n >= 2)
})

test('重新簽名換成另一個帳戶：停止並保留第一個帳戶的資料，不混在同一個檔案', async () => {
  const clock = fakeClock()
  const rows = Array.from({ length: 12 }, (_, i) => row(i))
  const hooks = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i, () => clock.advance(100_000)]))
  const gw = fakeGateway({ rows, pageSize: 2, clock, hooks })
  let n = 0
  const sign = async () => {
    n += 1
    return { account: n === 1 ? PROVIDER : '0x3333333333333333333333333333333333333333', timestamp: Math.floor(clock.now() / 1000), signature: `0xsig${n}` }
  }
  const result = await collectEvidence({ fetchPage: gw.fetchPage, sign, sleep: clock.sleep, now: clock.now })
  assert.equal(result.complete, false)
  assert.equal(result.stopReason, 'account-changed')
  assert.ok(result.items.length > 0)
  assert.ok(gw.calls.every((call) => call.auth.account === PROVIDER))
})
