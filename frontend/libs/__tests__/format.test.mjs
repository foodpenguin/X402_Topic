import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  dateFromIso,
  dateFromUnixSeconds,
  formatBlock,
  formatCount,
  formatUnitsExact,
  formatUsdc,
  hostnameFromEndpoint,
  isZeroAmount,
  parseAmount,
  shortAddress,
} from '../format.ts'

test('formatUsdc：基本換算與去除尾端 0', () => {
  assert.equal(formatUsdc('1500000'), '1.5')
  assert.equal(formatUsdc('1'), '0.000001')
  assert.equal(formatUsdc('1000000'), '1')
  assert.equal(formatUsdc('1240500000'), '1,240.5')
  assert.equal(formatUsdc('100000000'), '100')
  assert.equal(formatUsdc('400000'), '0.4')
  assert.equal(formatUsdc('1234567'), '1.234567')
})

test('formatUsdc：0 是合法的值，顯示為 0', () => {
  assert.equal(formatUsdc('0'), '0')
  assert.equal(formatUsdc('000'), '0')
})

test('formatUsdc：null／undefined／不合法一律是未知（null），不是 0', () => {
  assert.equal(formatUsdc(null), null)
  assert.equal(formatUsdc(undefined), null)
  assert.equal(formatUsdc(''), null)
  assert.equal(formatUsdc('1.5'), null)
  assert.equal(formatUsdc('1e6'), null)
  assert.equal(formatUsdc('abc'), null)
  assert.equal(formatUsdc(' 1'), null)
  // number 可能已是失去精度的浮點數，一律拒絕
  assert.equal(formatUsdc(1500000), null)
  assert.equal(formatUsdc(0), null)
})

test('formatUsdc：超大值不失精度', () => {
  assert.equal(formatUsdc('123456789012345678'), '123,456,789,012.345678')
  // 超過 Number.MAX_SAFE_INTEGER 的值逐位正確
  assert.equal(formatUsdc('9007199254740993'), '9,007,199,254.740993')
  // uint256 最大值
  const max = (2n ** 256n - 1n).toString()
  assert.equal(
    formatUsdc(max, { group: false }),
    '115792089237316195423570985008687907853269984665640564039457584007913129.639935'
  )
  // 超過 78 位數視為不合法
  assert.equal(formatUsdc('1'.repeat(79)), null)
})

test('formatUsdc：負值照實顯示，不截成 0', () => {
  assert.equal(formatUsdc('-1500000'), '-1.5')
  assert.equal(formatUsdc('-1'), '-0.000001')
})

test('formatUnitsExact：decimals 為 0 與不分組', () => {
  assert.equal(formatUnitsExact(1234567n, 0), '1,234,567')
  assert.equal(formatUnitsExact(1234567000000n, 6, { group: false }), '1234567')
})

test('parseAmount／isZeroAmount：未知不可當成 0', () => {
  assert.equal(parseAmount('42'), 42n)
  assert.equal(parseAmount(null), null)
  assert.equal(parseAmount(42), null)
  assert.equal(isZeroAmount('0'), true)
  assert.equal(isZeroAmount('1'), false)
  assert.equal(isZeroAmount(null), null)
  assert.equal(isZeroAmount(undefined), null)
})

test('formatCount／formatBlock', () => {
  assert.equal(formatCount(0), '0')
  assert.equal(formatCount(3842), '3,842')
  assert.equal(formatCount(null), null)
  assert.equal(formatCount(-1), null)
  assert.equal(formatCount(1.5), null)
  assert.equal(formatBlock(118), '#118')
  assert.equal(formatBlock(0), '#0')
  assert.equal(formatBlock(null), null)
})

test('hostnameFromEndpoint：合法 URL 取主機名稱', () => {
  assert.equal(hostnameFromEndpoint('https://api.example.com'), 'api.example.com')
  assert.equal(hostnameFromEndpoint('https://p1.example/path?x=1#y'), 'p1.example')
  assert.equal(hostnameFromEndpoint('http://localhost:8080/v1'), 'localhost:8080')
  assert.equal(hostnameFromEndpoint('  https://API.Example.com  '), 'api.example.com')
  // 帳號密碼不會出現在結果裡
  assert.equal(hostnameFromEndpoint('https://user:pass@api.example.com/'), 'api.example.com')
})

test('hostnameFromEndpoint：壞資料回傳 null，不拋例外', () => {
  for (const bad of [
    '',
    '   ',
    'not a url',
    'api.example.com',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'ftp://example.com',
    'http://',
    'https://',
    null,
    undefined,
    42,
    {},
    'https://' + 'a'.repeat(3000) + '.com',
  ]) {
    assert.doesNotThrow(() => hostnameFromEndpoint(bad))
    assert.equal(hostnameFromEndpoint(bad), null, `應為 null：${String(bad).slice(0, 40)}`)
  }
})

test('hostnameFromEndpoint：過長的主機名稱會被截斷', () => {
  const host = hostnameFromEndpoint('https://' + 'a'.repeat(63) + '.' + 'b'.repeat(63) + '.com')
  assert.ok(host !== null && host.length === 81 && host.endsWith('…'))
})

test('shortAddress', () => {
  assert.equal(shortAddress('0x1234567890abcdef1234567890ABCDEF12345678'), '0x1234…5678')
  assert.equal(shortAddress('0x1234'), null)
  assert.equal(shortAddress(null), null)
  assert.equal(shortAddress('<script>'), null)
})

test('時間解析：Unix 秒與 ISO 分開處理', () => {
  assert.equal(dateFromUnixSeconds(1790000000)?.getTime(), 1790000000000)
  assert.equal(dateFromUnixSeconds(null), null)
  assert.equal(dateFromUnixSeconds(Number.NaN), null)
  assert.equal(dateFromUnixSeconds(-1), null)
  assert.equal(dateFromIso('2026-10-03T12:00:00.000Z')?.getTime(), Date.UTC(2026, 9, 3, 12, 0, 0))
  assert.equal(dateFromIso('not a date'), null)
  assert.equal(dateFromIso(null), null)
})
