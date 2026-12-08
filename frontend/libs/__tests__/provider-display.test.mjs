import assert from 'node:assert/strict'
import { test } from 'node:test'
import { needsClamp, providerTitle } from '../provider-display.ts'
import { queryKeys } from '../query-keys.ts'

const ADDRESS = '0x1a642f0E3c3aF545E7AcBD38b07251B3990914F1'
const SCOPE = { chainId: 84532, vault: '0x00000000000000000000000000000000000000A1' }

test('標題：有商家資料用商家名稱（不論端點是什麼）；沒有則用端點主機名，再不行用短位址', () => {
  const base = { address: ADDRESS, endpointUrl: 'https://api.example.com:8443/v1', profile: null }
  assert.equal(providerTitle({ ...base, profile: { name: '晨星 AI 翻譯' } }), '晨星 AI 翻譯')
  assert.equal(providerTitle(base), 'api.example.com:8443')
  assert.equal(providerTitle({ ...base, endpointUrl: 'not a url' }), '0x1a64…14F1')
  assert.equal(providerTitle({ ...base, endpointUrl: '' }), '0x1a64…14F1')
  // 商家名稱是不可信的文字：原樣回傳（由 React 當成純文字轉義），不解讀成 HTML
  assert.equal(providerTitle({ ...base, profile: { name: '<img src=x onerror=alert(1)>' } }), '<img src=x onerror=alert(1)>')
})

test('收合：換行多或字數多才需要「展開」', () => {
  assert.equal(needsClamp('短說明'), false)
  assert.equal(needsClamp('a\nb\nc\nd\ne\nf'), false)
  assert.equal(needsClamp('a\nb\nc\nd\ne\nf\ng'), true)
  assert.equal(needsClamp('字'.repeat(360)), false)
  assert.equal(needsClamp('字'.repeat(361)), true)
})

test('供應商清單的 query key：沒有搜尋時與原本相同，有搜尋時多一個 q；不同搜尋不同鍵', () => {
  const plain = queryKeys.providers(SCOPE, 1, 24)
  assert.deepEqual(plain, ['x402', 'public', 84532, SCOPE.vault.toLowerCase(), 'providers', 1, 24])
  assert.deepEqual(queryKeys.providers(SCOPE, 1, 24, ''), plain)
  assert.deepEqual(queryKeys.providers(SCOPE, 1, 24, '晨星'), [...plain, '晨星'])
  assert.notDeepEqual(queryKeys.providers(SCOPE, 1, 24, 'a'), queryKeys.providers(SCOPE, 1, 24, 'b'))
})
