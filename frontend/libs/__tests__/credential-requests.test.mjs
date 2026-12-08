import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalPageQuery, parseApprovalPage, parseApprovalView } from '../agent-approvals.ts'
import { isCredentiallessFinished, otherRequests, requestForCredential } from '../credential-requests.ts'

const PAYEE = '0x00000000000000000000000000000000000000a1'
const TX = `0x${'ab'.repeat(32)}`
const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'

// 代理服務 consoleView 的長相（與 agent-approvals.test.mjs 相同的欄位）
function raw(over = {}) {
  return {
    id: 'req_1',
    kind: 'settle402',
    status: 'DONE',
    clientId: 'client_1',
    provider: PAYEE,
    payTo: PAYEE,
    endpointUrl: 'https://api.provider.example/v1',
    endpointHost: 'api.provider.example',
    method: 'POST',
    path: '/chat',
    pricePerCall: '1000000',
    suggestedCap: '1000000',
    strict: true,
    reason: null,
    createdAt: '2026-12-02T10:00:00.000Z',
    expiresAt: '2026-12-02T10:15:00.000Z',
    secondsLeft: 0,
    lock: null,
    macaroonId: null,
    macaroonIdHash: null,
    previousMacaroonIds: [],
    sessionKeyAddress: null,
    exact: null,
    failure: null,
    result: null,
    resultAvailable: false,
    completedAt: null,
    ...over,
  }
}
const view = (over) => parseApprovalView(raw(over), 0)

test('憑證對應請求：靠請求的 macaroonId（憑證 UUID），不分大小寫', () => {
  const views = [view({ id: 'req_a', macaroonId: UUID_A }), view({ id: 'req_b', macaroonId: UUID_B })]
  assert.equal(requestForCredential(views, UUID_B)?.id, 'req_b')
  assert.equal(requestForCredential(views, UUID_A.toUpperCase())?.id, 'req_a')
  assert.equal(requestForCredential(views, '33333333-3333-4333-8333-333333333333'), null)
  assert.equal(requestForCredential([], UUID_A), null)
})

test('憑證對應請求：被取消的舊憑證（previousMacaroonIds）與 exact 請求不算；多筆時取最新的', () => {
  const views = [
    view({ id: 'req_old', macaroonId: null, previousMacaroonIds: [UUID_A] }),
    view({ id: 'req_exact', kind: 'exact', macaroonId: UUID_A }),
    view({ id: 'req_1', macaroonId: UUID_A, createdAt: '2026-12-01T10:00:00.000Z' }),
    view({ id: 'req_2', macaroonId: UUID_A, createdAt: '2026-12-03T10:00:00.000Z' }),
  ]
  assert.equal(requestForCredential(views, UUID_A)?.id, 'req_2')
  assert.equal(requestForCredential(views.slice(0, 2), UUID_A), null)
})

test('其他付款請求：列出已結束的 exact，與沒有憑證的 settle402；進行中的與有憑證的 settle402 不列，新的在前', () => {
  const views = [
    view({ id: 'a', kind: 'exact', status: 'DONE', createdAt: '2026-12-01T10:00:00.000Z' }),
    view({ id: 'b', kind: 'exact', status: 'PENDING', createdAt: '2026-12-02T10:00:00.000Z' }),
    view({ id: 'c', kind: 'settle402', status: 'DONE', macaroonId: UUID_A }),
    view({ id: 'd', kind: 'exact', status: 'FAILED', createdAt: '2026-12-03T10:00:00.000Z' }),
    view({ id: 'e', kind: 'exact', status: 'EXECUTING' }),
    view({ id: 'f', kind: 'exact', status: 'REJECTED', createdAt: '2026-12-02T12:00:00.000Z' }),
    view({ id: 'g', kind: 'exact', status: 'UNKNOWN', createdAt: '2026-11-30T10:00:00.000Z' }),
    view({ id: 'h', kind: 'exact', status: 'EXPIRED', createdAt: '2026-11-29T10:00:00.000Z' }),
  ]
  assert.deepEqual(
    otherRequests(views).map((r) => r.id),
    ['d', 'f', 'a', 'g', 'h']
  )
})

test('其他付款請求（exact）：金額與收款方優先用實際結果，其次授權，最後請求；交易雜湊格式不對就不顯示；時間優先用完成時間', () => {
  const done = view({
    id: 'done',
    kind: 'exact',
    status: 'DONE',
    payTo: '0x00000000000000000000000000000000000000b2',
    pricePerCall: '5',
    exact: { payTo: '0x00000000000000000000000000000000000000c3', amount: '7', validBefore: '1' },
    result: { http_status: 200, ok: true, transaction: TX, pay_to: PAYEE, amount: '9', payer: '0x00000000000000000000000000000000000000d4' },
    completedAt: '2026-12-02T10:05:00.000Z',
  })
  const [row] = otherRequests([done])
  assert.equal(row.payee, PAYEE)
  assert.equal(row.amount, '9')
  assert.equal(row.transaction, TX)
  assert.equal(row.atMs, Date.parse('2026-12-02T10:05:00.000Z'))

  const noResult = view({ id: 'x', kind: 'exact', status: 'FAILED', exact: { payTo: PAYEE, amount: '7', validBefore: '1' }, pricePerCall: '5', result: { transaction: 'not-a-hash', amount: 'abc' } })
  const [fallback] = otherRequests([noResult])
  assert.equal(fallback.amount, '7')
  assert.equal(fallback.transaction, null)
  assert.equal(fallback.atMs, Date.parse('2026-12-02T10:00:00.000Z'))

  const bare = view({ id: 'y', kind: 'exact', status: 'REJECTED', payTo: null, pricePerCall: '5' })
  const [last] = otherRequests([bare])
  assert.equal(last.payee, null)
  assert.equal(last.amount, '5')
})

test('沒有憑證的 settle402：被拒絕、過期、失敗、結果不明都列出；有憑證的、進行中的不列', () => {
  const views = [
    view({ id: 's_rej', kind: 'settle402', status: 'REJECTED', createdAt: '2026-12-01T10:00:00.000Z' }),
    view({ id: 's_exp', kind: 'settle402', status: 'EXPIRED', createdAt: '2026-12-02T10:00:00.000Z' }),
    view({ id: 's_fail', kind: 'settle402', status: 'FAILED', createdAt: '2026-12-03T10:00:00.000Z' }),
    view({ id: 's_unknown', kind: 'settle402', status: 'UNKNOWN', createdAt: '2026-11-30T10:00:00.000Z' }),
    view({ id: 's_done_with_cred', kind: 'settle402', status: 'DONE', macaroonId: UUID_A }),
    view({ id: 's_fail_with_cred', kind: 'settle402', status: 'FAILED', macaroonId: UUID_B }),
    view({ id: 's_pending', kind: 'settle402', status: 'PENDING' }),
    view({ id: 's_issued', kind: 'settle402', status: 'CREDENTIAL_ISSUED' }),
    // 被取消的舊憑證（previousMacaroonIds）不算綁定的憑證：目前沒有憑證就列出
    view({ id: 's_prev', kind: 'settle402', status: 'FAILED', macaroonId: null, previousMacaroonIds: [UUID_A], createdAt: '2026-11-29T10:00:00.000Z' }),
  ]
  assert.deepEqual(
    otherRequests(views).map((r) => r.id),
    ['s_fail', 's_exp', 's_rej', 's_unknown', 's_prev']
  )
  assert.equal(isCredentiallessFinished(views[0]), true)
  assert.equal(isCredentiallessFinished(views[4]), false)
  assert.equal(isCredentiallessFinished(views[6]), false)
})

test('沒有憑證的 settle402 的一列：類型、供應商、單次價格、時間；沒有交易雜湊', () => {
  const [row] = otherRequests([
    view({
      id: 's1',
      kind: 'settle402',
      status: 'REJECTED',
      provider: PAYEE,
      payTo: '0x00000000000000000000000000000000000000b2',
      pricePerCall: '1500000',
      result: { transaction: TX, amount: '9' },
      completedAt: '2026-12-02T10:05:00.000Z',
    }),
  ])
  assert.equal(row.kind, 'settle402')
  assert.equal(row.payee, PAYEE)
  assert.equal(row.amount, '1500000')
  assert.equal(row.transaction, null)
  assert.equal(row.atMs, Date.parse('2026-12-02T10:05:00.000Z'))
  // 沒有 provider 時退回 payTo；都沒有就是 null
  assert.equal(otherRequests([view({ id: 's2', kind: 'settle402', status: 'EXPIRED', provider: null })])[0].payee, PAYEE)
  assert.equal(otherRequests([view({ id: 's3', kind: 'settle402', status: 'EXPIRED', provider: null, payTo: null })])[0].payee, null)
})

test('approvalPageQuery：組出分頁與依憑證查詢的參數；不合法的值不送出', () => {
  assert.equal(approvalPageQuery({ scope: 'all' }), 'scope=all')
  assert.equal(approvalPageQuery({ scope: 'all', limit: 50, before: 'abc_-1', macaroonId: UUID_A }), `scope=all&limit=50&before=abc_-1&macaroonId=${UUID_A}`)
  assert.equal(approvalPageQuery({ scope: 'open', before: null }), 'scope=open')
  assert.throws(() => approvalPageQuery({ scope: 'all', limit: 0 }))
  assert.throws(() => approvalPageQuery({ scope: 'all', limit: 101 }))
  assert.throws(() => approvalPageQuery({ scope: 'all', before: 'a&scope=open' }))
  assert.throws(() => approvalPageQuery({ scope: 'all', macaroonId: 'not-a-uuid' }))
})

test('parseApprovalPage：讀出請求與 nextCursor；舊伺服器沒有 nextCursor、或游標格式不對時視為沒有下一頁', () => {
  const page = parseApprovalPage({ requests: [raw()], nextCursor: 'eyJ4IjoxfQ' }, 1_000)
  assert.equal(page.views.length, 1)
  assert.equal(page.nextCursor, 'eyJ4IjoxfQ')
  assert.equal(parseApprovalPage({ requests: [] }).nextCursor, null)
  assert.equal(parseApprovalPage({ requests: [], nextCursor: 'bad cursor' }).nextCursor, null)
  assert.throws(() => parseApprovalPage({ nextCursor: 'x' }))
})
