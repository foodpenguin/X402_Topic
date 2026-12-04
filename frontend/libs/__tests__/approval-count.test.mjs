import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COUNT_STALE_MS, OPEN_PAGE_SIZE, OpenCountStore, countBadgeText, openCountNeedsRefresh, openCountOf, visibleOpenCount } from '../approval-count.ts'

const exact = (count) => ({ count, atLeast: false })

const ALICE = '0xAbCdEf0000000000000000000000000000000001'
const BOB = '0x0000000000000000000000000000000000000002'

test('件數只給同一個擁有者看：沒登入或換帳戶時不顯示', () => {
  const store = new OpenCountStore()
  assert.equal(visibleOpenCount(store.get(), ALICE), null)
  store.set(ALICE, exact(3), 1000)
  assert.deepEqual(visibleOpenCount(store.get(), ALICE), exact(3))
  assert.deepEqual(visibleOpenCount(store.get(), ALICE.toLowerCase()), exact(3))
  assert.equal(visibleOpenCount(store.get(), BOB), null)
  assert.equal(visibleOpenCount(store.get(), null), null)
  // 0 件是有效的值（由畫面決定不顯示徽章），不是「未知」
  store.set(ALICE, exact(0), 2000)
  assert.deepEqual(visibleOpenCount(store.get(), ALICE), exact(0))
})

test('補取條件：沒有、屬於別人、超過一分鐘、時鐘倒退才補取', () => {
  const store = new OpenCountStore()
  assert.equal(openCountNeedsRefresh(store.get(), ALICE, 0), true)
  store.set(ALICE, exact(1), 10_000)
  assert.equal(openCountNeedsRefresh(store.get(), ALICE, 10_000 + COUNT_STALE_MS - 1), false)
  assert.equal(openCountNeedsRefresh(store.get(), ALICE, 10_000 + COUNT_STALE_MS), true)
  assert.equal(openCountNeedsRefresh(store.get(), BOB, 10_001), true)
  assert.equal(openCountNeedsRefresh(store.get(), ALICE, 5_000), true)
})

test('儲存：訂閱者在更新與清除時收到通知，取消訂閱後不再通知', () => {
  const store = new OpenCountStore()
  let calls = 0
  const off = store.subscribe(() => calls++)
  store.set(ALICE, exact(2), 1)
  store.clear()
  store.clear() // 已經是空的，不重複通知
  assert.equal(calls, 2)
  assert.equal(store.get(), null)
  off()
  store.set(ALICE, exact(2), 2)
  assert.equal(calls, 2)
})

test('件數：還有下一頁時只是下限（atLeast），沒有下一頁就是完整的件數', () => {
  assert.equal(OPEN_PAGE_SIZE, 100)
  assert.deepEqual(openCountOf(100, true), { count: 100, atLeast: true })
  assert.deepEqual(openCountOf(100, false), { count: 100, atLeast: false })
  assert.deepEqual(openCountOf(0, false), { count: 0, atLeast: false })
})

test('件數的「至少」旗標跟著擁有者與儲存一起保存，換帳戶看不到', () => {
  const store = new OpenCountStore()
  store.set(ALICE, openCountOf(100, true), 1)
  assert.deepEqual(visibleOpenCount(store.get(), ALICE), { count: 100, atLeast: true })
  assert.equal(visibleOpenCount(store.get(), BOB), null)
  // 更新後旗標隨新資料改變（處理掉一些之後不再有下一頁）
  store.set(ALICE, openCountOf(80, false), 2)
  assert.deepEqual(visibleOpenCount(store.get(), ALICE), { count: 80, atLeast: false })
})

test('徽章文字：完整的件數顯示數字（含 100 與以上）；只是下限時加 +，例如 100+', () => {
  assert.equal(countBadgeText(exact(1)), '1')
  assert.equal(countBadgeText(exact(99)), '99')
  assert.equal(countBadgeText(exact(100)), '100')
  assert.equal(countBadgeText({ count: 100, atLeast: true }), '100+')
  assert.equal(countBadgeText({ count: 150, atLeast: true }), '150+')
})
