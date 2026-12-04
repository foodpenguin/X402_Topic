import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hashTypedData, keccak256, stringToBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  EMPTY_PROFILE_FORM,
  PROFILE_LIMITS,
  PROVIDER_PROFILE_FIELDS,
  PROVIDER_PROFILE_TYPES,
  ProviderProfileError,
  REF_PRICE_MAX,
  assertProviderProfile,
  buildProfileBody,
  codePointLength,
  formFromProfile,
  nextProfileVersion,
  normalizeProfileForm,
  normalizeSearchQuery,
  parseRefPriceInput,
  profileProblemMessage,
  providerProfileDigest,
  providerProfileTypedData,
  recoverProviderProfileSigner,
  refPriceToInput,
  safeWebsite,
  validateProfileForm,
  validateProviderProfile,
  verifyProviderProfile,
} from '../provider-profile.ts'
import { ALLOWED_PRIMARY_TYPES, assertAllowedTypedData } from '../agent-typed-data.ts'

// 與後端共用的固定向量（Backend/test/fixtures/provider-profile-vectors.json，由 gen-provider-profile-vectors.js 產生）。
// 後端的比對見 Backend/test/unit/provider-profile.test.js；這裡驗證前端的 TypeScript 移植得到逐位元組相同的結果。
const here = path.dirname(fileURLToPath(import.meta.url))
const VECTORS = JSON.parse(readFileSync(path.resolve(here, '../../../Backend/test/fixtures/provider-profile-vectors.json'), 'utf8'))
const CASES = Object.entries(VECTORS.vectors)
const TEST_ACCOUNT = privateKeyToAccount(VECTORS.testKey.privateKey)

const caseArgs = (c) => ({ chainId: c.domain.chainId, vault: c.domain.verifyingContract, fields: c.message })

test('向量檔：型別字串、欄位順序與前端一致', () => {
  assert.equal(VECTORS.version, 1)
  assert.equal(CASES.length, 2)
  assert.equal(TEST_ACCOUNT.address, VECTORS.testKey.address)
  for (const [name, c] of CASES) {
    assert.equal(`ProviderProfile(${PROVIDER_PROFILE_FIELDS.map((f) => `${f.type} ${f.name}`).join(',')})`, c.typeString, name)
    assert.deepEqual(PROVIDER_PROFILE_TYPES.ProviderProfile, c.types.ProviderProfile, name)
    assert.equal(keccak256(stringToBytes(c.typeString)), c.typeHash, name)
  }
})

test('向量：typed data（domain、types、message）、digest 與簽名還原的簽署者', async () => {
  for (const [name, c] of CASES) {
    const td = providerProfileTypedData(caseArgs(c))
    assert.equal(td.primaryType, c.primaryType, name)
    assert.deepEqual(td.domain, c.domain, name)
    assert.deepEqual(td.types, c.types, name)
    // message：viem 用 BigInt，向量用十進位字串
    const asStrings = Object.fromEntries(Object.entries(td.message).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]))
    assert.deepEqual(asStrings, c.message, name)
    assert.equal(hashTypedData(td), c.digest, name)
    assert.equal(providerProfileDigest(caseArgs(c)), c.digest, name)
    const signer = await recoverProviderProfileSigner({ ...caseArgs(c), signature: c.signature })
    assert.equal(signer, c.signer, name)
    assert.equal(signer, VECTORS.testKey.address, name)
    assert.equal(await verifyProviderProfile({ ...caseArgs(c), signature: c.signature }), true, name)
  }
})

test('前端以同一把測試金鑰簽出的簽名與向量逐位元組相同（EIP-712 簽名是確定性的）', async () => {
  for (const [name, c] of CASES) {
    const signature = await TEST_ACCOUNT.signTypedData(providerProfileTypedData(caseArgs(c)))
    assert.equal(signature, c.signature, name)
  }
})

test('簽名驗證：內容、鏈、Vault 任一不同或簽名被改都不通過，且不拋錯', async () => {
  const c = VECTORS.vectors.chinese
  const ok = { ...caseArgs(c), signature: c.signature }
  assert.equal(await verifyProviderProfile(ok), true)
  assert.equal(await verifyProviderProfile({ ...ok, fields: { ...c.message, name: '晨星 AI 翻譯 ' } }), false) // 不合規（前後空白）
  assert.equal(await verifyProviderProfile({ ...ok, fields: { ...c.message, refPrice: '2501' } }), false)
  assert.equal(await verifyProviderProfile({ ...ok, fields: { ...c.message, version: '2' } }), false)
  assert.equal(await verifyProviderProfile({ ...ok, chainId: 1 }), false)
  assert.equal(await verifyProviderProfile({ ...ok, vault: '0x00000000000000000000000000000000000000A2' }), false)
  assert.equal(await verifyProviderProfile({ ...ok, signature: '0x1234' }), false)
  assert.equal(await verifyProviderProfile({ ...ok, signature: 'nope' }), false)
  // provider 與簽署者不同
  const other = '0x00000000000000000000000000000000000000B1'
  assert.equal(await verifyProviderProfile({ ...ok, fields: { ...c.message, provider: other } }), false)
})

test('typed data：不合規的欄位在簽名前就拋出 ProviderProfileError', () => {
  const c = VECTORS.vectors.chinese
  assert.throws(
    () => providerProfileTypedData({ ...caseArgs(c), fields: { ...c.message, name: ' x' } }),
    (e) => e instanceof ProviderProfileError && e.path === 'name' && e.reason === 'not_trimmed'
  )
  assert.throws(() => providerProfileTypedData({ ...caseArgs(c), chainId: 0 }), /chainId/)
  assert.throws(() => providerProfileTypedData({ ...caseArgs(c), vault: '0x12' }), /vault/)
})

test('白名單：ProviderProfile 是允許簽署的型別，欄位與 domain 通過檢查', () => {
  assert.ok(ALLOWED_PRIMARY_TYPES.includes('ProviderProfile'))
  for (const [name, c] of CASES) {
    const expect = { chainId: c.domain.chainId, vault: c.domain.verifyingContract }
    assert.doesNotThrow(() => assertAllowedTypedData(providerProfileTypedData(caseArgs(c)), expect), name)
    // 欄位順序被改就被擋下
    const reordered = providerProfileTypedData(caseArgs(c))
    const swapped = { ...reordered, types: { ProviderProfile: [...reordered.types.ProviderProfile].reverse() } }
    assert.throws(() => assertAllowedTypedData(swapped, expect), (e) => e.code === 'fields_mismatch', name)
    // domain 不是 X402 就被擋下
    const wrongDomain = { ...reordered, domain: { ...reordered.domain, name: 'Other' } }
    assert.throws(() => assertAllowedTypedData(wrongDomain, expect), (e) => e.code === 'domain_mismatch', name)
  }
})

// ── 欄位規則：與後端 validateProviderProfile 相同的原因碼 ─────────────────────

const GOOD = () => ({ ...VECTORS.vectors.chinese.message })
const reasonOf = (fields) => {
  const v = validateProviderProfile(fields)
  return v.ok ? null : `${v.path}:${v.reason}`
}

test('欄位規則：向量的兩份訊息通過，priceNote 與 website 可省略並補空字串', () => {
  for (const [name, c] of CASES) assert.equal(validateProviderProfile(c.message).ok, true, name)
  const { priceNote, website, ...rest } = GOOD()
  const v = validateProviderProfile(rest)
  assert.equal(v.ok, true)
  assert.equal(v.fields.priceNote, '')
  assert.equal(v.fields.website, '')
  assert.equal(v.fields.version, 1)
  assert.equal(typeof v.fields.issuedAt, 'number')
  assert.equal(assertProviderProfile(GOOD()).provider, VECTORS.testKey.address)
})

test('欄位規則：provider', () => {
  assert.equal(reasonOf({ ...GOOD(), provider: '0x123' }), 'provider:invalid_address')
  assert.equal(reasonOf({ ...GOOD(), provider: 5 }), 'provider:invalid_address')
  // 混合大小寫但校驗和錯誤
  assert.equal(reasonOf({ ...GOOD(), provider: '0x1a642f0E3c3aF545E7AcBD38b07251B3990914f1' }), 'provider:invalid_address')
  // 全小寫可以
  assert.equal(validateProviderProfile({ ...GOOD(), provider: VECTORS.testKey.address.toLowerCase() }).ok, true)
  assert.equal(reasonOf({ ...GOOD(), provider: '0x' + '0'.repeat(40) }), 'provider:zero_address')
})

test('欄位規則：未知欄位、缺少必填欄位', () => {
  assert.equal(reasonOf({ ...GOOD(), extra: 1 }), 'extra:unknown_field')
  assert.equal(reasonOf({ ...GOOD(), signature: '0x' }), 'signature:unknown_field')
  for (const k of ['provider', 'name', 'description', 'refPrice', 'version', 'issuedAt']) {
    const g = GOOD()
    delete g[k]
    assert.equal(reasonOf(g), `${k}:missing_field`, k)
  }
  assert.equal(reasonOf(null), ':invalid_type')
  assert.equal(reasonOf([]), ':invalid_type')
})

test('欄位規則：文字長度以 code point 計（emoji 算一個字、中文算一個字）', () => {
  const name60 = '字'.repeat(60)
  assert.equal(validateProviderProfile({ ...GOOD(), name: name60 }).ok, true)
  assert.equal(reasonOf({ ...GOOD(), name: name60 + '字' }), 'name:too_long')
  const emoji60 = '\u{1F680}'.repeat(60) // UTF-16 長度 120，code point 60
  assert.equal(codePointLength(emoji60), 60)
  assert.equal(validateProviderProfile({ ...GOOD(), name: emoji60 }).ok, true)
  assert.equal(reasonOf({ ...GOOD(), name: emoji60 + '\u{1F680}' }), 'name:too_long')
  assert.equal(validateProviderProfile({ ...GOOD(), description: 'd'.repeat(PROFILE_LIMITS.descriptionMax) }).ok, true)
  assert.equal(reasonOf({ ...GOOD(), description: 'd'.repeat(PROFILE_LIMITS.descriptionMax + 1) }), 'description:too_long')
  assert.equal(validateProviderProfile({ ...GOOD(), priceNote: 'n'.repeat(PROFILE_LIMITS.priceNoteMax) }).ok, true)
  assert.equal(reasonOf({ ...GOOD(), priceNote: 'n'.repeat(PROFILE_LIMITS.priceNoteMax + 1) }), 'priceNote:too_long')
})

test('欄位規則：必填、前後空白、控制字元與換行', () => {
  assert.equal(reasonOf({ ...GOOD(), name: '' }), 'name:empty')
  assert.equal(reasonOf({ ...GOOD(), name: '   ' }), 'name:empty')
  assert.equal(reasonOf({ ...GOOD(), description: '\n' }), 'description:empty')
  assert.equal(reasonOf({ ...GOOD(), name: ' a' }), 'name:not_trimmed')
  assert.equal(reasonOf({ ...GOOD(), name: 'a ' }), 'name:not_trimmed') // String.prototype.trim 會去掉的不斷行空白
  assert.equal(reasonOf({ ...GOOD(), description: 'a\n' }), 'description:not_trimmed')
  assert.equal(reasonOf({ ...GOOD(), priceNote: ' ' }), 'priceNote:not_trimmed')
  // 換行只允許在 description 與 priceNote
  assert.equal(reasonOf({ ...GOOD(), name: 'a\nb' }), 'name:control_character')
  assert.equal(validateProviderProfile({ ...GOOD(), description: 'a\nb' }).ok, true)
  assert.equal(validateProviderProfile({ ...GOOD(), priceNote: 'a\nb' }).ok, true)
  assert.equal(reasonOf({ ...GOOD(), description: 'a\r\nb' }), 'description:control_character')
  assert.equal(reasonOf({ ...GOOD(), description: 'a\tb' }), 'description:control_character')
  assert.equal(reasonOf({ ...GOOD(), name: 'a\u0000b' }), 'name:control_character')
  assert.equal(reasonOf({ ...GOOD(), name: 'a\u007Fb' }), 'name:control_character')
  assert.equal(reasonOf({ ...GOOD(), name: 'a\u0085b' }), 'name:control_character')
  assert.equal(reasonOf({ ...GOOD(), website: 'https://a.example\n' }), 'website:control_character')
  assert.equal(reasonOf({ ...GOOD(), name: 'a\uD800b' }), 'name:invalid_encoding')
  assert.equal(reasonOf({ ...GOOD(), name: 5 }), 'name:invalid_type')
})

test('欄位規則：website', () => {
  const site = (website) => reasonOf({ ...GOOD(), website })
  assert.equal(site(''), null)
  assert.equal(site('https://example.com'), null)
  assert.equal(site('https://example.com/a?b=1#c'), null)
  assert.equal(site('http://example.com'), 'website:not_https')
  assert.equal(site('HTTPS://example.com'), 'website:not_https')
  assert.equal(site('javascript:alert(1)'), 'website:not_https')
  assert.equal(site('ftp://example.com'), 'website:not_https')
  assert.equal(site('https://'), 'website:invalid_url')
  assert.equal(site('https://user:pw@example.com'), 'website:invalid_url')
  assert.equal(site('https://exa mple.com'), 'website:invalid_url')
  assert.equal(site('https://example.com/' + 'a'.repeat(PROFILE_LIMITS.websiteMax)), 'website:too_long')
  assert.equal(site(' https://example.com'), 'website:not_trimmed')
})

test('欄位規則：refPrice、version、issuedAt', () => {
  assert.equal(reasonOf({ ...GOOD(), refPrice: '1' }), null)
  assert.equal(reasonOf({ ...GOOD(), refPrice: REF_PRICE_MAX.toString() }), null)
  assert.equal(reasonOf({ ...GOOD(), refPrice: '1000000000001' }), 'refPrice:ref_price_too_large')
  assert.equal(reasonOf({ ...GOOD(), refPrice: '0' }), 'refPrice:invalid_amount')
  assert.equal(reasonOf({ ...GOOD(), refPrice: '007' }), 'refPrice:invalid_amount')
  assert.equal(reasonOf({ ...GOOD(), refPrice: '-5' }), 'refPrice:invalid_amount')
  assert.equal(reasonOf({ ...GOOD(), refPrice: '1.5' }), 'refPrice:invalid_amount')
  assert.equal(reasonOf({ ...GOOD(), refPrice: 2500 }), 'refPrice:invalid_amount') // 金額不接受 number
  assert.equal(reasonOf({ ...GOOD(), version: 0 }), 'version:invalid_version')
  assert.equal(reasonOf({ ...GOOD(), version: '01' }), 'version:invalid_version')
  assert.equal(reasonOf({ ...GOOD(), version: 1.5 }), 'version:invalid_version')
  assert.equal(validateProviderProfile({ ...GOOD(), version: 3 }).fields.version, 3)
  assert.equal(reasonOf({ ...GOOD(), issuedAt: 0 }), 'issuedAt:invalid_issued_at')
  assert.equal(reasonOf({ ...GOOD(), issuedAt: 'now' }), 'issuedAt:invalid_issued_at')
})

// ── 表單 ────────────────────────────────────────────────────────────────────

const FORM = () => ({ name: '晨星 AI 翻譯', description: '即時翻譯 API', refPriceText: '0.0025', priceNote: '', website: '' })

test('表單：修剪前後空白，CRLF 換成 LF，其餘一字不改', () => {
  const n = normalizeProfileForm({ name: '  A B  ', description: '\n 第一行\r\n第二行\r\n\n', refPriceText: ' 1.5 ', priceNote: '\t備註\t', website: ' https://example.com ' })
  assert.deepEqual(n, { name: 'A B', description: '第一行\n第二行', refPriceText: '1.5', priceNote: '備註', website: 'https://example.com' })
  // 內部的空白與換行保留
  assert.equal(normalizeProfileForm({ ...FORM(), description: 'a  b\n\nc' }).description, 'a  b\n\nc')
})

test('表單：通過驗證時回傳可直接簽名的內容（修剪後，參考單價轉成最小單位）', () => {
  const r = validateProfileForm({ ...FORM(), name: '  晨星 AI 翻譯  ', website: ' https://example.com ' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.content, { name: '晨星 AI 翻譯', description: '即時翻譯 API', refPrice: '2500', priceNote: '', website: 'https://example.com' })
  // 修剪後的內容通過與後端相同的規則
  assert.equal(validateProviderProfile({ provider: VECTORS.testKey.address, ...r.content, version: 1, issuedAt: 1780000000 }).ok, true)
})

test('表單：逐欄位回報錯誤，原因碼與後端相同，說明文字可讀', () => {
  const r = validateProfileForm({ name: '   ', description: '', refPriceText: '', priceNote: 'x'.repeat(201), website: 'http://a.example' })
  assert.equal(r.ok, false)
  assert.deepEqual(Object.keys(r.errors).sort(), ['description', 'name', 'priceNote', 'refPriceText', 'website'])
  assert.deepEqual(r.errors.name, { path: 'name', reason: 'empty' })
  assert.deepEqual(r.errors.refPriceText, { path: 'refPrice', reason: 'empty' })
  assert.deepEqual(r.errors.priceNote, { path: 'priceNote', reason: 'too_long' })
  assert.deepEqual(r.errors.website, { path: 'website', reason: 'not_https' })
  for (const problem of Object.values(r.errors)) {
    const message = profileProblemMessage(problem)
    assert.ok(message.length > 0 && !message.includes('{0}'), message)
  }
  assert.match(profileProblemMessage(r.errors.priceNote), /200/)
})

test('表單：參考單價的小數輸入', () => {
  const price = (refPriceText) => {
    const r = validateProfileForm({ ...FORM(), refPriceText })
    return r.ok ? r.content.refPrice : r.errors.refPriceText.reason
  }
  assert.equal(price('1'), '1000000')
  assert.equal(price('0.000001'), '1')
  assert.equal(price('1.'), '1000000')
  assert.equal(price('1000000'), REF_PRICE_MAX.toString())
  assert.equal(price('1000000.000001'), 'ref_price_too_large')
  assert.equal(price('0'), 'invalid_amount')
  assert.equal(price('0.000000'), 'invalid_amount')
  assert.equal(price('0.0000001'), 'invalid_amount') // 超過 6 位小數
  assert.equal(price('-1'), 'invalid_amount')
  assert.equal(price('1e3'), 'invalid_amount')
  assert.equal(price('abc'), 'invalid_amount')
  assert.equal(price(''), 'empty')
  assert.equal(price('9'.repeat(16)), 'invalid_amount')
  assert.equal(parseRefPriceInput('2.5'), BigInt(2500000))
  assert.equal(parseRefPriceInput(' 0.0025 '), BigInt(2500))
})

test('表單：預填值與送出值互為反運算', () => {
  assert.equal(refPriceToInput('2500'), '0.0025')
  assert.equal(refPriceToInput('1000000'), '1')
  assert.equal(refPriceToInput('1000000000000'), '1000000')
  assert.equal(refPriceToInput('x'), '')
  for (const [name, c] of CASES) {
    const form = formFromProfile(c.message)
    const r = validateProfileForm(form)
    assert.equal(r.ok, true, name)
    assert.deepEqual(r.content, { name: c.message.name, description: c.message.description, refPrice: c.message.refPrice, priceNote: c.message.priceNote, website: c.message.website }, name)
  }
  assert.deepEqual(validateProfileForm(EMPTY_PROFILE_FORM).ok, false)
})

test('版本：第一份為 1，之後恰為現行版本加 1', () => {
  assert.equal(nextProfileVersion(null), 1)
  assert.equal(nextProfileVersion(undefined), 1)
  assert.equal(nextProfileVersion(1), 2)
  assert.equal(nextProfileVersion(41), 42)
  assert.throws(() => nextProfileVersion(0))
  assert.throws(() => nextProfileVersion(1.5))
})

test('請求本文：欄位依規格，版本與簽發時間是 JSON 整數，簽名原樣帶上', () => {
  const c = VECTORS.vectors.chinese
  const body = buildProfileBody(c.message, c.signature)
  assert.deepEqual(body, { ...c.message, version: 1, issuedAt: 1780000000, signature: c.signature })
  assert.equal(typeof body.version, 'number')
  assert.equal(typeof body.refPrice, 'string')
  assert.throws(() => buildProfileBody({ ...c.message, name: '' }, c.signature), ProviderProfileError)
})

// ── 顯示 ────────────────────────────────────────────────────────────────────

test('官網連結：只有通過 https 驗證才回傳連結與主機名', () => {
  assert.deepEqual(safeWebsite('https://example.com/a?b=1'), { href: 'https://example.com/a?b=1', host: 'example.com' })
  assert.deepEqual(safeWebsite('https://api.example.com:8443/x'), { href: 'https://api.example.com:8443/x', host: 'api.example.com:8443' })
  for (const v of ['', null, undefined, 5, 'http://example.com', 'HTTPS://example.com', 'javascript:alert(1)', 'data:text/html,x', '//example.com', 'https://', 'https://u:p@example.com', 'https://a b.com', ' https://example.com', 'https://example.com/' + 'a'.repeat(200)]) {
    assert.equal(safeWebsite(v), null, String(v))
  }
})

test('搜尋字串：修剪、控制字元換成空白、最多 60 個 code point、丟掉不成對的代理碼位', () => {
  assert.equal(normalizeSearchQuery('  晨星  '), '晨星')
  assert.equal(normalizeSearchQuery('   '), '')
  assert.equal(normalizeSearchQuery('a\tb'), 'a b')
  assert.equal(normalizeSearchQuery('a\uD800b'), 'ab')
  assert.equal(codePointLength(normalizeSearchQuery('字'.repeat(80))), 60)
  const emoji = normalizeSearchQuery('\u{1F680}'.repeat(80))
  assert.equal(codePointLength(emoji), 60)
  assert.equal(emoji.length, 120) // 沒有把代理對切成兩半
})
