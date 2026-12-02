import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EMPTY_LISTS,
  MAX_PAYEES,
  MAX_PROVIDERS,
  addPayee,
  addProvider,
  applyMerge,
  checkPayee,
  exportLists,
  findProvider,
  listEditMessage,
  listImportMessage,
  listsStorageKey,
  normalizeHost,
  parseListsBackup,
  payeeKey,
  planMerge,
  providerKey,
  readLists,
  removePayee,
  removeProvider,
  writeLists,
} from '../agent-local-lists.ts'
import { setCurrentLang } from '../i18n.ts'

const A = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' // EIP-55 的標準範例位址
const B = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359'
const C = '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB'
const D = '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb'
const CHAIN = 84532

function memoryStorage(initial = {}) {
  const data = { ...initial }
  return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => void (data[k] = String(v)) }
}

const lists = (over = {}) => ({ providers: [], payees: [], ...over })
const file = (over = {}) => JSON.stringify({ kind: 'settle402-agent-lists', version: 1, chainId: CHAIN, providers: [], payees: [], ...over })

// ── 主機的正規化 ────────────────────────────────────────────────────────────

test('normalizeHost：接受主機與完整網址，一律小寫、去掉結尾的點、非預設埠才保留', () => {
  assert.equal(normalizeHost('api.example.com'), 'api.example.com')
  assert.equal(normalizeHost('  API.Example.COM  '), 'api.example.com')
  assert.equal(normalizeHost('api.example.com.'), 'api.example.com')
  assert.equal(normalizeHost('https://api.example.com/v1/x?y=1#z'), 'api.example.com')
  assert.equal(normalizeHost('https://api.example.com:443/x'), 'api.example.com')
  assert.equal(normalizeHost('http://api.example.com:80/x'), 'api.example.com')
  assert.equal(normalizeHost('api.example.com:8443'), 'api.example.com:8443')
  assert.equal(normalizeHost('http://localhost:4021/paid'), 'localhost:4021')
  assert.equal(normalizeHost('https://bücher.example/x'), 'xn--bcher-kva.example', 'IDN 轉成 punycode')
})

test('normalizeHost：拒絕空字串、空白與控制字元、帳號密碼、非 http(s)、不是字串', () => {
  for (const bad of ['', '   ', 'a b.example.com', 'api.example\n.com', 'https://user:pw@api.example.com', 'https://user@api.example.com', 'ftp://api.example.com', 'javascript:alert(1)', 'https://', 'https://:8080', 'host:notaport', null, undefined, 42, {}]) {
    assert.equal(normalizeHost(bad), null, String(bad))
  }
})

// ── 讀寫與 localStorage 失敗 ────────────────────────────────────────────────

test('讀寫：寫入後讀回；依鏈分開；壞掉的項目略過', () => {
  const s = memoryStorage()
  const l = lists({ providers: [{ address: A, label: 'A', addedAt: 1 }], payees: [{ host: 'api.example.com', address: B, label: '', addedAt: 2 }] })
  assert.equal(writeLists(s, CHAIN, l), true)
  assert.deepEqual(readLists(s, CHAIN), { lists: l, available: true })
  assert.deepEqual(readLists(s, 1).lists, EMPTY_LISTS, '另一條鏈沒有資料')
  s.data[listsStorageKey(CHAIN)] = JSON.stringify({ version: 1, providers: [{ address: A, label: 'ok' }, { address: 'bad' }, { address: A, label: 'dup' }, null], payees: [{ host: 'API.example.com', address: B }, { host: '', address: B }, { host: 'x.example', address: '0x' + '0'.repeat(40) }] })
  const r = readLists(s, CHAIN)
  assert.deepEqual(r.lists.providers.map((p) => p.label), ['ok'])
  assert.deepEqual(r.lists.payees.map((p) => p.host), ['api.example.com'])
})

test('localStorage 不能用時頁面照常可用：讀寫都不拋出，available=false', () => {
  assert.deepEqual(readLists(null, CHAIN), { lists: EMPTY_LISTS, available: false })
  assert.equal(writeLists(null, CHAIN, EMPTY_LISTS), false)
  const throwing = {
    getItem() {
      throw new Error('SecurityError')
    },
    setItem() {
      throw new Error('QuotaExceededError')
    },
  }
  assert.deepEqual(readLists(throwing, CHAIN), { lists: EMPTY_LISTS, available: false })
  assert.equal(writeLists(throwing, CHAIN, EMPTY_LISTS), false)
  const corrupt = memoryStorage({ [listsStorageKey(CHAIN)]: '{not json' })
  assert.deepEqual(readLists(corrupt, CHAIN), { lists: EMPTY_LISTS, available: false })
  const notObject = memoryStorage({ [listsStorageKey(CHAIN)]: '[1,2]' })
  assert.deepEqual(readLists(notObject, CHAIN), { lists: EMPTY_LISTS, available: true })
})

// ── 編輯 ────────────────────────────────────────────────────────────────────

test('編輯：加入、重複、非法地址、非法主機、移除', () => {
  let l = EMPTY_LISTS
  const r1 = addProvider(l, { address: A.toLowerCase(), label: '  天氣 API\n' }, 5)
  assert.ok(r1.ok)
  l = r1.lists
  assert.deepEqual(l.providers, [{ address: A, label: '天氣 API', addedAt: 5 }])
  assert.deepEqual(addProvider(l, { address: A }, 6), { ok: false, reason: 'duplicate' })
  assert.deepEqual(addProvider(l, { address: '0x1234' }, 6), { ok: false, reason: 'bad_address' })
  assert.deepEqual(addProvider(l, { address: '0x' + '0'.repeat(40) }, 6), { ok: false, reason: 'bad_address' })
  assert.deepEqual(addProvider(l, { address: A.replace('5a', '5A') }, 6), { ok: false, reason: 'bad_address' }, '大小寫混用但 checksum 不對')
  assert.equal(findProvider(l, A.toLowerCase())?.label, '天氣 API')
  assert.equal(findProvider(l, B), null)
  assert.deepEqual(removeProvider(l, A.toLowerCase()).providers, [])

  const p1 = addPayee(l, { host: 'https://API.example.com/v1', address: B, label: 'x' }, 7)
  assert.ok(p1.ok)
  l = p1.lists
  assert.deepEqual(l.payees, [{ host: 'api.example.com', address: B, label: 'x', addedAt: 7 }])
  assert.deepEqual(addPayee(l, { host: 'api.example.com', address: C }, 8), { ok: false, reason: 'duplicate' }, '同一個主機不能不小心被覆蓋')
  assert.deepEqual(addPayee(l, { host: 'bad host', address: C }, 8), { ok: false, reason: 'bad_host' })
  assert.deepEqual(addPayee(l, { host: 'ok.example.com', address: 'nope' }, 8), { ok: false, reason: 'bad_address' })
  assert.deepEqual(removePayee(l, 'api.example.com').payees, [])

  // 上限
  let full = EMPTY_LISTS
  for (let i = 0; i < MAX_PAYEES; i++) {
    const r = addPayee(full, { host: `h${i}.example.com`, address: B }, i)
    assert.ok(r.ok)
    full = r.lists
  }
  assert.deepEqual(addPayee(full, { host: 'one-more.example.com', address: B }, 1), { ok: false, reason: 'full' })
  for (const reason of ['bad_address', 'bad_host', 'duplicate', 'full']) assert.ok(listEditMessage(reason).length > 0)
})

// ── 核對收款方 ──────────────────────────────────────────────────────────────

test('checkPayee：相符、不符、不在表中、網址無法解析', () => {
  const l = lists({ payees: [{ host: 'api.example.com', address: B, label: '', addedAt: 1 }, { host: 'localhost:4021', address: C, label: '', addedAt: 1 }] })
  assert.equal(checkPayee(l, 'https://api.example.com/paid?x=1', B.toLowerCase()).status, 'match')
  assert.equal(checkPayee(l, 'API.example.com', B).status, 'match')
  assert.equal(checkPayee(l, 'https://api.example.com/paid', C).status, 'mismatch')
  assert.equal(checkPayee(l, 'https://other.example.com/paid', B).status, 'unknown')
  assert.equal(checkPayee(l, 'https://api.example.com.evil.example/paid', B).status, 'unknown', '主機必須完全相符')
  assert.equal(checkPayee(l, 'https://api.example.com:8443/paid', B).status, 'unknown', '不同埠是不同的主機')
  assert.equal(checkPayee(l, 'http://localhost:4021/x', C).status, 'match')
  assert.deepEqual(checkPayee(l, '', B), { status: 'unknown', host: null })
  assert.deepEqual(checkPayee(l, 'https://other.example.com', B), { status: 'unknown', host: 'other.example.com' })
})

// ── 匯出與匯入 ──────────────────────────────────────────────────────────────

test('匯出再匯入：內容相同', () => {
  const l = lists({
    providers: [{ address: A, label: '天氣', addedAt: 1 }, { address: B, label: '', addedAt: 2 }],
    payees: [{ host: 'api.example.com', address: C, label: 'x', addedAt: 3 }],
  })
  const text = exportLists(l, CHAIN, new Date('2026-12-02T00:00:00Z'))
  const json = JSON.parse(text)
  assert.equal(json.kind, 'settle402-agent-lists')
  assert.equal(json.chainId, CHAIN)
  assert.equal(json.exportedAt, '2026-12-02T00:00:00.000Z')
  assert.deepEqual(parseListsBackup(text, CHAIN), { ok: true, lists: l })
})

test('匯入驗證：格式與地址都嚴格，任何一筆有問題整份拒絕', () => {
  const ok = { address: A, label: 'x', addedAt: 1 }
  const payee = { host: 'api.example.com', address: B, label: '', addedAt: 1 }
  const cases = [
    ['{not json', 'invalid_json'],
    ['[]', 'not_lists'],
    [JSON.stringify({ kind: 'other', version: 1 }), 'not_lists'],
    [file({ version: 2 }), 'bad_version'],
    [file({ chainId: 1, providers: [ok] }), 'wrong_chain'],
    [file({ extra: 1, providers: [ok] }), 'unknown_field'],
    [file({ providers: [{ ...ok, extra: 1 }] }), 'unknown_field'],
    [file({ payees: [{ ...payee, extra: 1 }] }), 'unknown_field'],
    [file({ providers: 'x' }), 'bad_entries'],
    [file({ providers: [42] }), 'bad_entries'],
    [file({ providers: [{ ...ok, address: '0x1234' }] }), 'bad_address'],
    [file({ providers: [{ ...ok, address: '0x' + '0'.repeat(40) }] }), 'bad_address'],
    [file({ providers: [{ ...ok, address: A.replace('5a', '5A') }] }), 'bad_address'],
    [file({ payees: [{ ...payee, address: 'nope' }] }), 'bad_address'],
    [file({ payees: [{ ...payee, host: '' }] }), 'bad_host'],
    [file({ payees: [{ ...payee, host: 'API.example.com' }] }), 'bad_host'],
    [file({ payees: [{ ...payee, host: 'https://api.example.com/path' }] }), 'bad_host'],
    [file({ payees: [{ ...payee, host: 5 }] }), 'bad_host'],
    [file({ providers: [{ ...ok, label: 5 }] }), 'bad_label'],
    [file({ providers: [{ ...ok, label: 'a\u0007b' }] }), 'bad_label'],
    [file({ providers: [{ ...ok, label: 'x'.repeat(41) }] }), 'bad_label'],
    [file({ providers: [{ ...ok, addedAt: -1 }] }), 'bad_time'],
    [file({ providers: [{ ...ok, addedAt: '1' }] }), 'bad_time'],
    [file({ exportedAt: 'yesterday', providers: [ok] }), 'bad_time'],
    [file({ providers: [ok, { ...ok, address: A.toLowerCase() }] }), 'duplicate'],
    [file({ payees: [payee, { ...payee, address: C }] }), 'duplicate'],
    [file({ providers: Array.from({ length: MAX_PROVIDERS + 1 }, () => ok) }), 'too_many'],
    [file(), 'empty'],
  ]
  for (const [text, reason] of cases) {
    const r = parseListsBackup(text, CHAIN)
    assert.equal(r.ok, false, text.slice(0, 80))
    assert.equal(r.reason, reason, text.slice(0, 120))
    assert.ok(listImportMessage(r.reason, r.detail).length > 0)
  }
  // 沒有 label、addedAt 的最小項目可以接受；全小寫的地址會轉成 checksum
  const minimal = parseListsBackup(file({ providers: [{ address: A.toLowerCase() }], payees: [{ host: 'api.example.com', address: B }] }), CHAIN)
  assert.ok(minimal.ok)
  assert.deepEqual(minimal.lists, { providers: [{ address: A, label: '', addedAt: 0 }], payees: [{ host: 'api.example.com', address: B, label: '', addedAt: 0 }] })
})

test('匯入錯誤的位置：detail 指出第幾筆', () => {
  const r = parseListsBackup(file({ providers: [{ address: A }, { address: 'bad' }] }), CHAIN)
  assert.deepEqual(r, { ok: false, reason: 'bad_address', detail: 'providers[1]' })
  setCurrentLang('en')
  assert.ok(!/[㐀-鿿]/.test(listImportMessage('bad_address', 'providers[1]')))
  setCurrentLang('zh-TW')
})

// ── 合併 ────────────────────────────────────────────────────────────────────

test('合併：新項目加入、相同的略過、有衝突的預設保留現有的', () => {
  const current = lists({
    providers: [{ address: A, label: '舊備註', addedAt: 1 }, { address: B, label: 'same', addedAt: 1 }],
    payees: [{ host: 'api.example.com', address: C, label: '', addedAt: 1 }],
  })
  const incoming = lists({
    providers: [{ address: A, label: '新備註', addedAt: 9 }, { address: B, label: 'same', addedAt: 9 }, { address: D, label: 'new', addedAt: 9 }],
    payees: [{ host: 'api.example.com', address: D, label: '', addedAt: 9 }, { host: 'new.example.com', address: B, label: '', addedAt: 9 }],
  })
  const plan = planMerge(current, incoming)
  assert.equal(plan.same, 1)
  assert.deepEqual(plan.addProviders.map((p) => p.address), [D])
  assert.deepEqual(plan.addPayees.map((p) => p.host), ['new.example.com'])
  assert.deepEqual(plan.conflicts.map((c) => c.key), [providerKey(A), payeeKey('api.example.com')])

  // 沒有選擇：保留現有的（收款地址不會被默默換掉）
  const kept = applyMerge(current, plan, {})
  assert.equal(kept.added, 2)
  assert.equal(kept.replaced, 0)
  assert.equal(kept.kept, 2)
  assert.equal(kept.lists.payees.find((p) => p.host === 'api.example.com').address, C)
  assert.equal(kept.lists.providers.find((p) => p.address === A).label, '舊備註')

  // 逐筆選擇
  const mixed = applyMerge(current, plan, { [payeeKey('api.example.com')]: 'replace', [providerKey(A)]: 'keep' })
  assert.equal(mixed.replaced, 1)
  assert.equal(mixed.kept, 1)
  assert.equal(mixed.lists.payees.find((p) => p.host === 'api.example.com').address, D)
  assert.equal(mixed.lists.providers.find((p) => p.address === A).label, '舊備註')
  const all = applyMerge(current, plan, { [payeeKey('api.example.com')]: 'replace', [providerKey(A)]: 'replace' })
  assert.equal(all.lists.providers.find((p) => p.address === A).label, '新備註')
  // 不會改動傳入的清單
  assert.equal(current.payees[0].address, C)
})

test('合併：超過上限的新項目不加入並計數', () => {
  let current = EMPTY_LISTS
  for (let i = 0; i < MAX_PAYEES - 1; i++) current = addPayee(current, { host: `h${i}.example.com`, address: B }, i).lists
  const incoming = lists({ payees: [{ host: 'x1.example.com', address: C, label: '', addedAt: 1 }, { host: 'x2.example.com', address: C, label: '', addedAt: 1 }] })
  const r = applyMerge(current, planMerge(current, incoming), {})
  assert.equal(r.added, 1)
  assert.equal(r.overflow, 1)
  assert.equal(r.lists.payees.length, MAX_PAYEES)
})
