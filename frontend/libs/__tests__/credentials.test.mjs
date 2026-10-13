import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  credentialPhase,
  describeTx,
  onChainStatusInfo,
  relativeTime,
  ticketStatusInfo,
  txStatusInfo,
  usagePercent,
} from '../credentials.ts'
import { parseChainTxList, parseTicketList } from '../api/validate.ts'

const USER = '0x1111111111111111111111111111111111111111'
const PROV = '0x2222222222222222222222222222222222222222'

// 樣本依 Backend/src/api/routes/index.js 的 _serializeTicket／_serializeTx
const ticketBody = (over = {}) => ({
  macaroonId: '5f0c0e2a-91b4-4c1e-9a3d-000000000000',
  macaroonIdHash: '0x' + 'ab'.repeat(32),
  userAddress: USER,
  providerAddress: PROV,
  maxCapAmount: '1000000',
  actualAmount: null,
  refundedAmount: null,
  feeAmount: '0',
  status: 'LOCKED',
  onChainStatus: 'NONE',
  onChainAmount: null,
  onChainTxHash: null,
  legacy: false,
  lastRejectReason: null,
  conflict: false,
  chainId: 84532,
  expiresAt: 1_000_000,
  settleDeadline: 1_014_400,
  settledAt: null,
  createdAt: '2026-10-03T12:00:00.000Z',
  ...over,
})
const page = { page: 1, pageSize: 10, totalItems: 1, totalPages: 1 }

test('憑證狀態：協議定義的值有對應文字，未知值顯示為未知', () => {
  assert.equal(ticketStatusInfo('LOCKED').label, '圈存中')
  assert.equal(ticketStatusInfo('SETTLED').tone, 'success')
  assert.equal(ticketStatusInfo('EXPIRED').label, '已釋放')
  assert.equal(ticketStatusInfo('VOID').tone, 'danger')
  assert.equal(ticketStatusInfo('SOMETHING_NEW').label, '未知')
})

test('上鏈狀態：0 元結算不上鏈（D15），未知值顯示為未知', () => {
  assert.equal(onChainStatusInfo({ status: 'SETTLED', onChainStatus: 'NONE', actualAmount: '0' }).label, '不需上鏈')
  assert.equal(onChainStatusInfo({ status: 'LOCKED', onChainStatus: 'NONE', actualAmount: null }).label, '尚未結算')
  assert.equal(onChainStatusInfo({ status: 'SETTLED', onChainStatus: 'QUEUED', actualAmount: '1' }).label, '等待上鏈')
  assert.equal(onChainStatusInfo({ status: 'SETTLED', onChainStatus: 'POSTED', actualAmount: '1' }).tone, 'success')
  assert.equal(onChainStatusInfo({ status: 'SETTLED', onChainStatus: 'X', actualAmount: '1' }).label, '未知')
})

test('使用比例：用量未知不是 0%，以 BigInt 計算', () => {
  assert.equal(usagePercent({ actualAmount: null, maxCapAmount: '1000000' }), null)
  assert.equal(usagePercent({ actualAmount: '0', maxCapAmount: '1000000' }), 0)
  assert.equal(usagePercent({ actualAmount: '420000', maxCapAmount: '1000000' }), 42)
  assert.equal(usagePercent({ actualAmount: '1000000', maxCapAmount: '1000000' }), 100)
  assert.equal(usagePercent({ actualAmount: '1', maxCapAmount: '0' }), null)
  // 超大金額不失精度
  assert.equal(usagePercent({ actualAmount: '123456789012345678901', maxCapAmount: '246913578024691357802' }), 50)
})

test('時間線（規格 §3）：到期前、回報寬限、結算期、超過期限', () => {
  const params = { reportGrace: 900, settlementGrace: 7200 }
  const t = { expiresAt: 1000, settleDeadline: 1000 + 14400 }
  assert.deepEqual(credentialPhase(t, params, 900), { key: 'active', until: 1000 })
  assert.deepEqual(credentialPhase(t, params, 1000), { key: 'active', until: 1000 })
  assert.deepEqual(credentialPhase(t, params, 1500), { key: 'report-grace', until: 1900 })
  assert.deepEqual(credentialPhase(t, params, 5000), { key: 'settling', until: 15400 })
  assert.deepEqual(credentialPhase(t, params, 15401), { key: 'closed' })
  assert.deepEqual(credentialPhase({ expiresAt: null, settleDeadline: null }, params, 1), { key: 'unknown' })
})

test('鏈上活動：同一筆結算，付款人看到扣款總額，供應商看到入帳淨額', () => {
  const tx = {
    id: '1', txHash: null, chainId: 84532, type: 'SETTLEMENT_ITEM', status: 'SUCCESS',
    userAddress: USER, providerAddress: PROV, grossAmount: '1000', netAmount: '990', feeAmount: '10',
    blockNumber: 1, logIndex: 0, createdAt: null,
  }
  assert.deepEqual(describeTx(tx, USER), { label: '結算扣款', direction: 'out', amount: '1000', counterparty: PROV })
  assert.deepEqual(describeTx(tx, PROV.toUpperCase().replace('0X', '0x')), { label: '結算入帳', direction: 'in', amount: '990', counterparty: USER })
  assert.equal(describeTx({ ...tx, type: 'DEPOSIT' }, USER).direction, 'in')
  assert.equal(describeTx({ ...tx, type: 'EXIT' }, USER).label, 'Exit 領回')
  assert.equal(describeTx({ ...tx, type: 'WHATEVER' }, USER).direction, 'none')
  assert.equal(txStatusInfo('REVERTED').tone, 'danger')
  assert.equal(txStatusInfo('???').label, '未知')
})

test('相對時間：七天內用相對描述，超過則交給日期', () => {
  assert.match(relativeTime(1060, 1000), /1/)
  assert.equal(relativeTime(1000 + 8 * 86400, 1000), null)
})

test('憑證清單回應檢查：金額必須是字串，未知狀態降為 UNKNOWN', () => {
  const list = parseTicketList({ data: [ticketBody({ status: 'lower-case?' })], pagination: page })
  assert.equal(list.data[0].status, 'UNKNOWN')
  assert.equal(list.data[0].actualAmount, null)
  assert.throws(() => parseTicketList({ data: [ticketBody({ maxCapAmount: 1000000 })], pagination: page }), /maxCapAmount/)
  assert.throws(() => parseTicketList({ data: [ticketBody({ userAddress: 'nope' })], pagination: page }), /userAddress/)
  assert.throws(() => parseTicketList({ data: {}, pagination: page }), /data/)
})

test('鏈上活動回應檢查：交易雜湊格式不符時視為未知', () => {
  const body = {
    data: [
      {
        id: 'x', txHash: 'not-a-hash', chainId: 84532, type: 'DEPOSIT', status: 'SUCCESS',
        userAddress: USER, providerAddress: null, grossAmount: '5', netAmount: '5', feeAmount: '0',
        blockNumber: 10, logIndex: 1, createdAt: '2026-10-03T12:00:00.000Z',
      },
    ],
    pagination: page,
  }
  const list = parseChainTxList(body)
  assert.equal(list.data[0].txHash, null)
  assert.equal(list.data[0].type, 'DEPOSIT')
  assert.throws(() => parseChainTxList({ ...body, data: [{ ...body.data[0], grossAmount: 5 }] }), /grossAmount/)
})
