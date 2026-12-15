import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterChoices, findChoice, paidProviders, priceOverLimit, providerChoices } from '../mandate-providers.ts'
import { parseProviderDelegation } from '../api/validate.ts'
import { quotaShares } from '../mandate-view.ts'

const A = '0x03763bb61c8601A90b96FAB960125E7A5fBC40a2'
const B = '0x29D0D97083476E1083b5Db8666CA96d557318AdD'
const C = '0x00000000000000000000000000000000000000C3'

const provider = (address, over = {}) => ({
  address,
  endpointUrl: 'https://provider.example.com/api',
  pubKey: null,
  stakeAmount: '100000000',
  isActive: true,
  tags: [],
  supportedChains: [84532],
  cooldownEnd: null,
  profile: null,
  delegation: { status: 'unknown', declared: null, checkedAt: null, lastDelegatedPaymentAt: null },
  ...over,
})
const entry = (value, label, kind = 'address') => ({ id: value, kind, value, label, createdAt: '' })

test('可選清單：白名單在前、目錄其次、已選但兩邊都沒有的最後；同一地址只出現一次（大小寫不拘）', () => {
  const directory = [
    provider(B, { endpointUrl: 'https://api.b.example/x' }),
    provider(A, {
      profile: { name: 'Demo 圖片', description: '', refPrice: '1000', priceNote: '', website: '', version: 1, issuedAt: 1, signature: null },
      delegation: { status: 'supported', declared: true, checkedAt: 10, lastDelegatedPaymentAt: null },
    }),
  ]
  const allowlist = [entry(A.toLowerCase(), 'demo1'), entry('api.other.example', '網址項目', 'url'), entry('bad', '壞的')]
  const out = providerChoices({ directory, allowlist, selected: [C, A] })
  assert.deepEqual(
    out.map((c) => c.address),
    [A, B, C],
  )
  assert.deepEqual(out[0], { address: A, title: 'Demo 圖片', host: 'provider.example.com', nickname: 'demo1', listed: true, stake: '100000000', refPrice: '1000', delegation: { status: 'supported', declared: true, checkedAt: 10, lastDelegatedPaymentAt: null } })
  assert.equal(out[1].title, 'api.b.example', '沒有商家資料：以端點主機名當名稱')
  assert.equal(out[1].nickname, null)
  assert.deepEqual([out[2].listed, out[2].host, out[2].stake, out[2].delegation], [false, null, null, null], '目錄外的地址：沒有可核對的資料')
})

test('可選清單：白名單的地址不在目錄 → 以暱稱當名稱、標為不在目錄；暱稱空白 → 短地址', () => {
  const out = providerChoices({ directory: [], allowlist: [entry(B, '測試商'), entry(C, '')] })
  assert.deepEqual(
    out.map((c) => [c.title, c.listed, c.nickname]),
    [
      ['測試商', false, '測試商'],
      ['0x0000…00C3', false, ''],
    ],
  )
})

test('搜尋：名稱、主機名、暱稱不分大小寫；0x 開頭比對地址開頭；空白回傳全部', () => {
  const choices = providerChoices({ directory: [provider(A, { endpointUrl: 'https://Images.example/v1' }), provider(B)], allowlist: [entry(B, 'Demo1')] })
  assert.deepEqual(filterChoices(choices, 'images').map((c) => c.address), [A])
  assert.deepEqual(filterChoices(choices, 'demo1').map((c) => c.address), [B])
  assert.deepEqual(filterChoices(choices, '0x0376').map((c) => c.address), [A])
  assert.deepEqual(filterChoices(choices, '0x9999').map((c) => c.address), [])
  assert.equal(filterChoices(choices, '  ').length, 2)
  assert.equal(findChoice(choices, A.toLowerCase())?.address, A)
  assert.equal(findChoice(choices, C), null)
})

test('額度條：以總額為分母；超用時已用占滿、占用不再畫；未知或總額 0 為 null', () => {
  assert.deepEqual(quotaShares('50000000', '2000', '0'), { used: 0, held: 0 })
  assert.deepEqual(quotaShares('100', '25', '50'), { used: 25, held: 50 })
  assert.deepEqual(quotaShares('100', '80', '50'), { used: 80, held: 20 })
  assert.deepEqual(quotaShares('100', '120', '10'), { used: 100, held: 0 })
  assert.equal(quotaShares('100', null, '0'), null)
  assert.equal(quotaShares('0', '0', '0'), null)
})

test('來源：付過款的只列付款紀錄（依順序）；白名單只列白名單的地址項目；全部 = 白名單＋目錄＋已選', () => {
  const directory = [provider(A), provider(B)]
  const allowlist = [entry(B, '常用'), entry('api.other.example', '網址項目', 'url')]
  const paid = [C, A]
  assert.deepEqual(providerChoices({ directory, allowlist, paid, source: 'paid' }).map((c) => c.address), [C, A])
  assert.equal(providerChoices({ directory, allowlist, paid, source: 'paid' })[0].listed, false, '付款紀錄裡不在目錄的地址仍列出（畫面逐一查詢）')
  assert.deepEqual(providerChoices({ directory, allowlist, paid, source: 'allowlist' }).map((c) => [c.address, c.nickname]), [[B, '常用']])
  assert.deepEqual(providerChoices({ directory, allowlist, paid, selected: [C], source: 'all' }).map((c) => c.address), [B, A, C])
})

test('付過款的供應商：依憑證順序去重（大小寫不拘），略過壞地址', () => {
  const tickets = [{ providerAddress: A.toLowerCase() }, { providerAddress: B }, { providerAddress: A }, { providerAddress: 'bad' }]
  assert.deepEqual(paidProviders(tickets), [A, B])
  assert.deepEqual(paidProviders([]), [])
})

test('參考單價超過單次上限：兩者都知道時才判斷', () => {
  assert.equal(priceOverLimit('1001', 1000n), true)
  assert.equal(priceOverLimit('1000', 1000n), false)
  assert.equal(priceOverLimit(null, 1000n), false)
  assert.equal(priceOverLimit('1001', null), false)
  assert.equal(priceOverLimit('not a number', 1n), false)
})

test('Gateway 的 delegation：缺漏或格式不符一律 unknown，不讓清單失效', () => {
  const unknown = { status: 'unknown', declared: null, checkedAt: null, lastDelegatedPaymentAt: null }
  assert.deepEqual(parseProviderDelegation(undefined), unknown)
  assert.deepEqual(parseProviderDelegation({ status: 'maybe' }), unknown)
  assert.deepEqual(parseProviderDelegation([]), unknown)
  assert.deepEqual(parseProviderDelegation({ status: 'supported', declared: true, checkedAt: 5, lastDelegatedPaymentAt: 'x' }), { status: 'supported', declared: true, checkedAt: 5, lastDelegatedPaymentAt: null })
  assert.deepEqual(parseProviderDelegation({ status: 'unsupported', declared: 'no', checkedAt: -1 }), { status: 'unsupported', declared: null, checkedAt: null, lastDelegatedPaymentAt: null })
})
