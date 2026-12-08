import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeQuery, searchDocs } from '../docs-search.ts'

const entries = [
  { href: '/docs/guide', page: '使用者教學', section: null, text: '登入、入金、讓 Claude 幫你付費呼叫 API，以及怎麼取回你的錢。', order: 2000 },
  { href: '/docs/guide#exit', page: '使用者教學', section: 'Gateway 停擺時取回資金', text: 'Exit 讓你不經 Gateway 簽名就能取回資金：發起時申報金額，等待挑戰期後自行領取。', order: 2011 },
  { href: '/docs/guide#dispute', page: '使用者教學', section: '爭議', text: '只能對鏈上已存在的逐筆結算開爭議，時限為上鏈後 72 小時。保證金為 0.1 USDC 與爭議金額 10% 之中較大者。', order: 2010 },
  { href: '/docs/overview#testnet', page: '認識 Settle402', section: '目前是測試網', text: 'BASE_SEPOLIA 測試網上的 USDC 沒有實際價值。', order: 1007 },
  { href: '/docs/privacy#why', page: '隱私說明', section: '為什麼不加認證', text: '讀取端點維持公開是設計決定。', order: 6008 },
]

test('查詢以空白分詞、不分大小寫；空白查詢沒有結果', () => {
  assert.deepEqual(normalizeQuery('  Exit   爭議 '), ['exit', '爭議'])
  assert.deepEqual(searchDocs(entries, '   '), [])
})

test('段落標題命中排在只有內文命中之前', () => {
  const r = searchDocs(entries, '取回')
  assert.equal(r[0].entry.href, '/docs/guide#exit')
  // 頁首的說明也提到取回，但排在段落之後
  assert.ok(r.findIndex((x) => x.entry.href === '/docs/guide') > 0)
})

test('中文以子字串比對，不需斷詞', () => {
  const r = searchDocs(entries, '保證金')
  assert.equal(r.length, 1)
  assert.equal(r[0].entry.href, '/docs/guide#dispute')
  assert.equal(r[0].snippet.match, '保證金')
})

test('多個詞都要出現（AND）', () => {
  assert.equal(searchDocs(entries, '爭議 72').length, 1)
  assert.equal(searchDocs(entries, '爭議 不存在的詞').length, 0)
})

test('頁名也能命中；摘要標出內文中第一個命中的位置並保留原本的大小寫', () => {
  const r = searchDocs(entries, '隱私')
  assert.equal(r[0].entry.href, '/docs/privacy#why')
  const e = searchDocs(entries, 'base_sep')[0]
  assert.equal(e.snippet.match, 'BASE_SEP')
  assert.equal(e.snippet.before, '')
})

test('摘要過長時前後以省略號截斷', () => {
  const long = [{ href: '/x#a', page: 'P', section: 'S', text: 'a'.repeat(100) + '目標' + 'b'.repeat(100), order: 1 }]
  const s = searchDocs(long, '目標')[0].snippet
  assert.ok(s.before.startsWith('…'))
  assert.ok(s.after.endsWith('…'))
  assert.equal(s.match, '目標')
})

test('同分時依文件目錄的順序；結果數量有上限', () => {
  const same = [
    { href: '/b', page: 'P', section: 'X', text: '', order: 2 },
    { href: '/a', page: 'P', section: 'X', text: '', order: 1 },
  ]
  assert.deepEqual(searchDocs(same, 'x').map((r) => r.entry.href), ['/a', '/b'])
  const many = Array.from({ length: 50 }, (_, i) => ({ href: `/p${i}`, page: 'P', section: 'X', text: '', order: i }))
  assert.equal(searchDocs(many, 'x').length, 20)
  assert.equal(searchDocs(many, 'x', 5).length, 5)
})

test('錨點 id 命中（#exit）排在只有內文提到的段落之前', () => {
  const list = [
    { href: '/docs/guide#faq', page: '使用者教學', section: '常見問題', text: '什麼是 Exit？Exit 是不經 Gateway 取回資金的方式；Exit 需要等候。', order: 2012 },
    { href: '/docs/guide#exit', page: '使用者教學', section: 'Gateway 停擺時取回資金', text: '用 Exit 取回。', order: 2011 },
  ]
  const r = searchDocs(list, 'exit')
  assert.equal(r[0].entry.href, '/docs/guide#exit')
  assert.equal(r.length, 2)
})

test('標題命中勝過內文多次出現同一個詞；整句出現在標題時再加分', () => {
  const list = [
    { href: '/a', page: 'P', section: '其他', text: '出金 出金 出金 出金 出金', order: 1 },
    { href: '/b', page: 'P', section: '如何出金', text: '按下按鈕。', order: 2 },
    { href: '/c', page: 'P', section: '出金 憑證', text: '說明。', order: 3 },
  ]
  assert.deepEqual(searchDocs(list, '出金').map((r) => r.entry.href), ['/b', '/c', '/a'])
  assert.equal(searchDocs(list, '出金 憑證')[0].entry.href, '/c')
})

test('標題命中時摘要可以是 null；沒有命中時回傳空陣列（畫面據此顯示建議）', () => {
  const r = searchDocs(entries, '停擺')
  assert.equal(r[0].entry.href, '/docs/guide#exit')
  assert.equal(r[0].snippet, null)
  assert.deepEqual(searchDocs(entries, 'zzzz'), [])
})
