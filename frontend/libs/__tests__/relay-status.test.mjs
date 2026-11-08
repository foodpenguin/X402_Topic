import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRelayRequestList } from '../api/funds.ts'
import { isRelayActive, relayNeedsReview, relayPhase, relayPhaseView } from '../relay-status.ts'

const USER = '0x1111111111111111111111111111111111111111'
const base = { kind: 'DEPOSIT', status: 'CONFIRMED', finalized: true, credit: null, withdrawal: null, burn: null }
const phase = (over) => relayPhase({ ...base, ...over })

test('代送交易本身的狀態：排隊、已送出、等待 finality', () => {
  assert.equal(phase({ status: 'QUEUED' }), 'queued')
  assert.equal(phase({ status: 'SENT' }), 'sent')
  // 1 個確認但尚未 finalized：仍可能因重組退回排隊，不能說完成
  assert.equal(phase({ status: 'CONFIRMED', finalized: false, credit: { onChain: true, ledgerApplied: true } }), 'confirming')
})

test('CONFIRMED 不等於完成：入金看帳本、燒毀看跨鏈入金、出金看出金紀錄', () => {
  assert.equal(phase({ kind: 'DEPOSIT', credit: { onChain: true, ledgerApplied: false } }), 'syncing')
  assert.equal(phase({ kind: 'DEPOSIT', credit: null }), 'syncing')
  assert.equal(phase({ kind: 'DEPOSIT', credit: { onChain: true, ledgerApplied: true } }), 'done')
  assert.equal(phase({ kind: 'BURN', burn: { crossChainDepositId: null } }), 'syncing')
  assert.equal(phase({ kind: 'BURN', burn: { crossChainDepositId: 'cc-1' } }), 'done')
  assert.equal(phase({ kind: 'WITHDRAW', withdrawal: { id: 'w', status: 'PENDING', txHash: null } }), 'syncing')
  assert.equal(phase({ kind: 'WITHDRAW', withdrawal: { id: 'w', status: 'USED', txHash: '0x' } }), 'done')
})

test('失敗、過期、取消是終態；不認得的狀態繼續追蹤，不當成完成', () => {
  for (const [status, expected] of [['FAILED', 'failed'], ['EXPIRED', 'expired'], ['CANCELLED', 'cancelled']]) {
    const p = phase({ status })
    assert.equal(p, expected)
    assert.equal(isRelayActive(p), false)
  }
  assert.equal(phase({ status: 'SOMETHING_NEW' }), 'unknown')
  assert.equal(isRelayActive('unknown'), true)
  for (const p of ['queued', 'sent', 'confirming', 'syncing']) assert.equal(isRelayActive(p), true)
  assert.equal(isRelayActive('done'), false)
})

test('每個階段都有說明；失敗類都標示資金沒有變動', () => {
  for (const p of ['queued', 'sent', 'confirming', 'syncing', 'done', 'failed', 'expired', 'cancelled', 'unknown']) {
    for (const kind of ['DEPOSIT', 'BURN', 'WITHDRAW']) {
      const v = relayPhaseView(p, kind)
      assert.ok(v.label.length > 0)
      assert.ok(['info', 'warning', 'success', 'danger', 'neutral'].includes(v.tone))
    }
  }
  for (const p of ['failed', 'expired', 'cancelled']) assert.match(relayPhaseView(p, 'DEPOSIT').label, /資金沒有變動/)
  assert.equal(relayNeedsReview({ withdrawal: { id: 'w', status: 'NEEDS_REVIEW', txHash: null } }), true)
  assert.equal(relayNeedsReview({ withdrawal: null }), false)
})

test('代送紀錄清單：逐筆解析；單筆格式錯誤時整頁視為無效', () => {
  const item = (over = {}) => ({
    id: '9b2f7d1e-0000-4000-8000-00000000000' + (over.n ?? 0),
    kind: 'BURN',
    status: 'SENT',
    finalized: false,
    chainId: 11155111,
    account: USER,
    beneficiary: USER,
    amount: '10000000',
    fee: '50000',
    netAmount: '9950000',
    txHash: null,
    burn: { crossChainDepositId: null },
    createdAt: 1_760_000_000,
    ...over,
  })
  const list = parseRelayRequestList({ data: [item({ n: 1 }), item({ n: 2, kind: 'WITHDRAW', withdrawal: { id: 'w-1', status: 'PENDING', txHash: null } })], pagination: { page: 1, pageSize: 10, totalItems: 2, totalPages: 1 } })
  assert.equal(list.data.length, 2)
  assert.equal(list.data[0].chainId, 11155111)
  assert.equal(list.data[1].withdrawal.id, 'w-1')
  assert.equal(list.pagination.totalItems, 2)
  assert.throws(() => parseRelayRequestList({ data: [item(), { id: '' }], pagination: { page: 1, pageSize: 10, totalItems: 2, totalPages: 1 } }))
  assert.throws(() => parseRelayRequestList({ data: 'nope', pagination: {} }))
})
