// 本機沒有紀錄時從 Gateway 找回進行中的入金與代送（libs/resume.ts；MANUAL_TEST_CHECKLIST 2.5）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RESUME_WINDOW_SECONDS, decideAutoPick, duplicateGuard, isActiveRelay, pickActiveRelay, pickResumableDeposit, relayToResume } from '../resume.ts'

const NOW = 1_800_000_000
const ME = '0x63344D07aAaaAaAAAaAAaaaAAAAaaaAaAAaaaAaA'
const OTHER = '0x1111111111111111111111111111111111111111'

const deposit = (over = {}) => ({ id: 'd', phase: 'CREDITED_ON_CHAIN', createdAt: NOW - 60, ...over })
const relay = (over = {}) => ({
  id: 'r',
  kind: 'BURN',
  status: 'SENT',
  finalized: false,
  chainId: 11155111,
  account: ME,
  beneficiary: ME,
  createdAt: NOW - 60,
  credit: null,
  burn: null,
  ...over,
})

test('pickResumableDeposit：取 24 小時內最新一筆尚未到終態的入金', () => {
  const list = [
    deposit({ id: 'done', phase: 'COMPLETED', createdAt: NOW - 10 }),
    deposit({ id: 'newer', phase: 'SOURCE_PENDING', createdAt: NOW - 30 }),
    deposit({ id: 'older', phase: 'CREDITED', createdAt: NOW - 300 }),
  ]
  assert.equal(pickResumableDeposit(list, NOW)?.id, 'newer')
})

test('pickResumableDeposit：終態（COMPLETED／UNSUPPORTED／NEEDS_ATTENTION）、超過 24 小時、沒有建立時間的都不帶出', () => {
  assert.equal(pickResumableDeposit([deposit({ phase: 'COMPLETED' }), deposit({ phase: 'UNSUPPORTED' }), deposit({ phase: 'NEEDS_ATTENTION' })], NOW), null)
  assert.equal(pickResumableDeposit([deposit({ createdAt: NOW - RESUME_WINDOW_SECONDS - 1 })], NOW), null)
  assert.equal(pickResumableDeposit([deposit({ createdAt: NOW - RESUME_WINDOW_SECONDS })], NOW)?.id, 'd')
  assert.equal(pickResumableDeposit([deposit({ createdAt: null })], NOW), null)
  assert.equal(pickResumableDeposit([], NOW), null)
})

test('pickResumableDeposit：不認得的 phase（UNKNOWN）視為尚未完成，會帶出', () => {
  assert.equal(pickResumableDeposit([deposit({ phase: 'UNKNOWN' })], NOW)?.id, 'd')
})

test('pickResumableDeposit：CREDITED（Solver 已墊付、帳本已反映）對使用者已完成，不帶出；CREDITED_ON_CHAIN、REORGED 還在等，會帶出', () => {
  assert.equal(pickResumableDeposit([deposit({ phase: 'CREDITED' })], NOW), null)
  assert.equal(pickResumableDeposit([deposit({ phase: 'CREDITED_ON_CHAIN' })], NOW)?.id, 'd')
  assert.equal(pickResumableDeposit([deposit({ phase: 'REORGED' })], NOW)?.id, 'd')
  assert.equal(pickResumableDeposit([deposit({ phase: 'SOURCE_CONFIRMED' })], NOW)?.id, 'd')
})

test('decideAutoPick：追蹤中、本機有紀錄、送出中、清單未載入時先不決定；決定一次後不再改', () => {
  const base = { alreadyDecided: false, tracking: false, hasStoredPending: false, busy: false, deposits: [deposit({ id: 'x' })], nowSeconds: NOW }
  assert.deepEqual(decideAutoPick(base), { done: true, depositId: 'x' })
  for (const over of [{ alreadyDecided: true }, { tracking: true }, { hasStoredPending: true }, { busy: true }, { deposits: null }]) {
    assert.deepEqual(decideAutoPick({ ...base, ...over }), { done: false, depositId: null }, JSON.stringify(over))
  }
  // 清單裡沒有可帶出的：仍然算決定過（之後不會突然跳出舊的入金）
  assert.deepEqual(decideAutoPick({ ...base, deposits: [deposit({ phase: 'COMPLETED' })] }), { done: true, depositId: null })
})

test('isActiveRelay：QUEUED／SENT 進行中；FAILED／EXPIRED／CANCELLED 與不認得的狀態不是', () => {
  assert.equal(isActiveRelay(relay({ status: 'QUEUED' })), true)
  assert.equal(isActiveRelay(relay({ status: 'SENT' })), true)
  for (const status of ['FAILED', 'EXPIRED', 'CANCELLED', 'UNKNOWN']) assert.equal(isActiveRelay(relay({ status })), false, status)
})

test('isActiveRelay：DEPOSIT 已上鏈（CONFIRMED）就不算進行中，帳本還沒反映也一樣（入帳由帳戶總覽顯示，Indexer 落後時不會每次進頁面都重新等待）', () => {
  assert.equal(isActiveRelay(relay({ kind: 'DEPOSIT', status: 'QUEUED' })), true)
  assert.equal(isActiveRelay(relay({ kind: 'DEPOSIT', status: 'CONFIRMED', credit: { onChain: true, ledgerApplied: false } })), false)
  assert.equal(isActiveRelay(relay({ kind: 'DEPOSIT', status: 'CONFIRMED', credit: null })), false)
  assert.equal(isActiveRelay(relay({ kind: 'DEPOSIT', status: 'CONFIRMED', credit: { onChain: true, ledgerApplied: true } })), false)
})

test('isActiveRelay：BURN 已確認但還沒 finalized 或還沒對應到跨鏈入金時仍算進行中', () => {
  assert.equal(isActiveRelay(relay({ status: 'CONFIRMED', finalized: false, burn: { crossChainDepositId: 'x' } })), true)
  assert.equal(isActiveRelay(relay({ status: 'CONFIRMED', finalized: true, burn: { crossChainDepositId: null } })), true)
  assert.equal(isActiveRelay(relay({ status: 'CONFIRMED', finalized: true, burn: { crossChainDepositId: 'x' } })), false)
})

test('pickActiveRelay：只看自己付款、指定種類、24 小時內、進行中的最新一筆', () => {
  const list = [
    relay({ id: 'withdraw', kind: 'WITHDRAW', status: 'SENT', createdAt: NOW - 5 }),
    relay({ id: 'someone-else', account: OTHER, createdAt: NOW - 6 }),
    relay({ id: 'deposit', kind: 'DEPOSIT', status: 'QUEUED', createdAt: NOW - 7 }),
    relay({ id: 'burn-new', createdAt: NOW - 8 }),
    relay({ id: 'burn-old', createdAt: NOW - 100 }),
    relay({ id: 'burn-failed', status: 'FAILED', createdAt: NOW - 1 }),
  ]
  assert.equal(pickActiveRelay(list, 'BURN', ME, NOW)?.id, 'burn-new')
  assert.equal(pickActiveRelay(list, 'DEPOSIT', ME, NOW)?.id, 'deposit')
  // 地址大小寫不同也是同一個帳戶
  assert.equal(pickActiveRelay(list, 'BURN', ME.toLowerCase(), NOW)?.id, 'burn-new')
  // 別人付款、受益人是我：不接續（簽名的不是這個錢包）
  assert.equal(pickActiveRelay([relay({ account: OTHER, beneficiary: ME })], 'BURN', ME, NOW), null)
  assert.equal(pickActiveRelay([relay({ createdAt: NOW - RESUME_WINDOW_SECONDS - 1 })], 'BURN', ME, NOW), null)
})

test('relayToResume：本機紀錄優先，沒有時用 Gateway 找到的；已處理過、處理中、唯讀檢視都不接續', () => {
  const base = { canResume: true, busy: false, storedId: null, activeRelayId: 'g', handled: new Set() }
  assert.equal(relayToResume(base), 'g')
  assert.equal(relayToResume({ ...base, storedId: 'local' }), 'local')
  assert.equal(relayToResume({ ...base, handled: new Set(['g']) }), null, '這個表單自己送出或接續過的不再接續')
  assert.equal(relayToResume({ ...base, busy: true }), null)
  assert.equal(relayToResume({ ...base, canResume: false }), null, '唯讀檢視他人地址時不接續對方的代送')
  assert.equal(relayToResume({ ...base, activeRelayId: null }), null)
})

test('duplicateGuard：Gateway 上還沒上鏈、不是這個表單送出的代送才提醒；勾選確認後放行', () => {
  const base = { canResume: true, activeRelay: relay({ id: 'p', status: 'SENT' }), handled: new Set(), confirmedId: null }
  assert.deepEqual(duplicateGuard(base).needsConfirm, true)
  assert.equal(duplicateGuard(base).relay?.id, 'p')
  assert.equal(duplicateGuard({ ...base, confirmedId: 'p' }).needsConfirm, false, '確認過這一筆就放行')
  assert.equal(duplicateGuard({ ...base, confirmedId: 'other' }).needsConfirm, true, '確認的是另一筆時仍要確認')
})

test('duplicateGuard：自己剛送出或接續過的（清單最多 60 秒才更新，可能還顯示 SENT）、已上鏈、唯讀檢視都不提醒', () => {
  const base = { canResume: true, activeRelay: relay({ id: 'p', status: 'SENT' }), handled: new Set(), confirmedId: null }
  assert.deepEqual(duplicateGuard({ ...base, handled: new Set(['p']) }), { relay: null, needsConfirm: false })
  assert.deepEqual(duplicateGuard({ ...base, activeRelay: relay({ id: 'p', status: 'CONFIRMED' }) }), { relay: null, needsConfirm: false })
  assert.deepEqual(duplicateGuard({ ...base, canResume: false }), { relay: null, needsConfirm: false })
  assert.deepEqual(duplicateGuard({ ...base, activeRelay: null }), { relay: null, needsConfirm: false })
})
