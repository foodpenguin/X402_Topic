import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ApiError, buildHttpError } from '../api/errors.ts'
import { fetchProviderMerchantProfile, postProviderProfile } from '../api/provider-profile.ts'
import { fetchProviders } from '../api/endpoints.ts'
import { parseMerchantProfile, parseProviderList, parseProviderMerchantProfile, parseProviderProfile } from '../api/validate.ts'
import { PENDING_TTL_MS } from '../pending-store.ts'
import {
  ProfileVersionLookupError,
  classifySubmitError,
  clearDraft,
  draftKey,
  draftSurvives,
  loadDraft,
  resolveNextVersion,
  sameProfileContent,
  saveDraft,
  submitDraft,
} from '../provider-profile-submit.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const VECTORS = JSON.parse(readFileSync(path.resolve(here, '../../../Backend/test/fixtures/provider-profile-vectors.json'), 'utf8'))
const C = VECTORS.vectors.chinese
const CHAIN = C.domain.chainId
const ADDRESS = VECTORS.testKey.address
const BASE = 'http://gateway.test/v1'

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  }
}

const FIELDS = { ...C.message, version: 1, issuedAt: 1780000000 }
const DRAFT = () => ({ chainId: CHAIN, address: ADDRESS, fields: FIELDS, signature: C.signature })

const headers = { get: () => null }
const httpError = (status, body) => buildHttpError(status, body, headers)

// ── 草稿 ────────────────────────────────────────────────────────────────────

test('草稿：存入後讀回同一份；鍵含 chainId 與小寫位址', () => {
  const storage = memoryStorage()
  saveDraft(DRAFT(), { storage, now: () => 1000 })
  assert.deepEqual([...storage.map.keys()], [draftKey(CHAIN, ADDRESS)])
  assert.equal(draftKey(CHAIN, ADDRESS), `settle402:provider-profile-draft:84532:${ADDRESS.toLowerCase()}`)
  const back = loadDraft(CHAIN, ADDRESS, { storage, now: () => 2000 })
  assert.deepEqual(back, DRAFT())
  // 位址大小寫不同也是同一份；別的鏈或別的位址讀不到
  assert.deepEqual(loadDraft(CHAIN, ADDRESS.toLowerCase(), { storage, now: () => 2000 }), DRAFT())
  assert.equal(loadDraft(1, ADDRESS, { storage, now: () => 2000 }), null)
  assert.equal(loadDraft(CHAIN, '0x' + '2'.repeat(40), { storage, now: () => 2000 }), null)
  clearDraft(CHAIN, ADDRESS, { storage })
  assert.equal(storage.map.size, 0)
  assert.equal(loadDraft(CHAIN, ADDRESS, { storage, now: () => 2000 }), null)
})

test('草稿：超過 7 天、內容被改成不合規、簽名格式不對、位址對不上，一律丟掉並移除', () => {
  const storage = memoryStorage()
  const key = draftKey(CHAIN, ADDRESS)
  const put = (draft, now = 0) => {
    storage.map.set(key, JSON.stringify({ v: 1, savedAt: now, value: draft }))
  }
  put(DRAFT())
  assert.ok(loadDraft(CHAIN, ADDRESS, { storage, now: () => PENDING_TTL_MS }))
  put(DRAFT())
  assert.equal(loadDraft(CHAIN, ADDRESS, { storage, now: () => PENDING_TTL_MS + 1 }), null)
  assert.equal(storage.map.has(key), false)

  for (const bad of [
    { ...DRAFT(), fields: { ...FIELDS, name: ' 前後空白 ' } },
    { ...DRAFT(), fields: { ...FIELDS, refPrice: '0' } },
    { ...DRAFT(), signature: '0x1234' },
    { ...DRAFT(), signature: 5 },
    { ...DRAFT(), address: '0x' + '2'.repeat(40) },
    { ...DRAFT(), fields: { ...FIELDS, provider: '0x' + '2'.repeat(40) } },
    { ...DRAFT(), chainId: 1 },
    null,
  ]) {
    put(bad)
    assert.equal(loadDraft(CHAIN, ADDRESS, { storage, now: () => 10 }), null)
    assert.equal(storage.map.has(key), false)
  }
  storage.map.set(key, '{不是 JSON')
  assert.equal(loadDraft(CHAIN, ADDRESS, { storage, now: () => 10 }), null)
})

test('草稿：儲存空間不能用或會拋錯時退回記憶體，不拋出', () => {
  const broken = {
    getItem() {
      throw new Error('denied')
    },
    setItem() {
      throw new Error('quota')
    },
    removeItem() {
      throw new Error('denied')
    },
  }
  const other = '0x' + '3'.repeat(40)
  const draft = { ...DRAFT(), address: other, fields: { ...FIELDS, provider: other } }
  assert.doesNotThrow(() => saveDraft(draft, { storage: broken }))
  assert.deepEqual(loadDraft(CHAIN, other, { storage: broken }), draft)
  assert.doesNotThrow(() => saveDraft(draft, { storage: null }))
  assert.deepEqual(loadDraft(CHAIN, other, { storage: null }), draft)
  assert.doesNotThrow(() => clearDraft(CHAIN, other, { storage: broken }))
  assert.equal(loadDraft(CHAIN, other, { storage: broken }), null)
})

// ── 分類 ────────────────────────────────────────────────────────────────────

test('分類：網路、逾時、429、5xx 與尚未看到註冊都是 retry（草稿保留）', () => {
  for (const e of [
    new ApiError({ kind: 'network' }),
    new ApiError({ kind: 'timeout' }),
    httpError(429, { code: 42901, message: 'slow' }),
    httpError(503, { code: 50301, message: 'chain' }),
    httpError(502, null),
    httpError(500, { code: 50000, message: 'x' }),
    httpError(404, { code: 40402, message: 'not registered' }),
    httpError(404, { message: '路徑錯了' }),
    new TypeError('Failed to fetch'),
  ]) {
    const f = classifySubmitError(e)
    assert.equal(f.kind, 'retry', String(e.message))
    assert.ok(f.message.length > 0)
    assert.equal(draftSurvives(f), true)
  }
})

test('分類：409 帶 expected 是 version，要重新簽名（草稿作廢）', () => {
  const f = classifySubmitError(httpError(409, { code: 40914, message: 'version_mismatch', expected: 4 }))
  assert.equal(f.kind, 'version')
  assert.equal(f.expected, 4)
  assert.match(f.message, /4/)
  assert.equal(draftSurvives(f), false)
  assert.equal(classifySubmitError(httpError(409, { code: 40914, message: 'x' })).expected, null)
})

test('分類：簽名無效、issuedAt 太晚是 resign；400 內容不合規帶出 path 與 reason', () => {
  assert.equal(classifySubmitError(httpError(400, { code: 40013, message: 'bad' })).kind, 'resign')
  assert.equal(classifySubmitError(httpError(400, { code: 40060, message: 'future' })).kind, 'resign')
  const f = classifySubmitError(httpError(400, { code: 40001, message: 'name: too long', error: 'invalid_profile', path: 'name', reason: 'too_long' }))
  assert.deepEqual({ kind: f.kind, path: f.path, reason: f.reason }, { kind: 'invalid', path: 'name', reason: 'too_long' })
  assert.equal(draftSurvives(f), false)
  // path 只接受固定格式的短字串
  const odd = classifySubmitError(httpError(400, { code: 40001, message: 'x', path: '<script>', reason: 'too_long' }))
  assert.equal(odd.path, '')
})

// ── 送出 ────────────────────────────────────────────────────────────────────

test('送出：成功時 POST 的本文就是簽名當下的欄位加簽名，版本與簽發時間是整數', async () => {
  const calls = []
  const result = await submitDraft({ post: async (a, b) => void calls.push([a, b]), fetchCurrent: async () => assert.fail('不該讀現行資料') }, DRAFT())
  assert.deepEqual(result, { ok: true, alreadyAccepted: false })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], ADDRESS)
  assert.deepEqual(calls[0][1], { ...FIELDS, signature: C.signature })
  assert.equal(typeof calls[0][1].version, 'number')
})

test('送出：網路失敗保留草稿；再按一次重新送出，用的是同一份簽好的資料（不需要重簽）', async () => {
  const bodies = []
  let attempt = 0
  const deps = {
    post: async (_a, body) => {
      bodies.push(body)
      if (++attempt === 1) throw new ApiError({ kind: 'network' })
    },
    fetchCurrent: async () => assert.fail('不該讀現行資料'),
  }
  const storage = memoryStorage()
  saveDraft(DRAFT(), { storage })
  const first = await submitDraft(deps, loadDraft(CHAIN, ADDRESS, { storage }))
  assert.equal(first.ok, false)
  assert.equal(first.failure.kind, 'retry')
  assert.equal(draftSurvives(first.failure), true)
  assert.ok(loadDraft(CHAIN, ADDRESS, { storage }), '失敗後草稿仍在')
  const second = await submitDraft(deps, loadDraft(CHAIN, ADDRESS, { storage }))
  assert.deepEqual(second, { ok: true, alreadyAccepted: false })
  assert.deepEqual(bodies[0], bodies[1])
  assert.equal(bodies[1].signature, C.signature)
})

/** Gateway 現行資料與草稿內容相同（簽名字串不在比對範圍內） */
const sameAsDraft = (over = {}) => ({ ...FIELDS, signature: '0x' + 'cd'.repeat(65), ...over })

/** 簽名的其他寫法：v = 0/1，或 64 bytes 的 EIP-2098（yParity 放在 s 的最高位） */
function signatureVariants(sig) {
  const hex = sig.slice(2)
  const r = hex.slice(0, 64)
  const sHex = hex.slice(64, 128)
  const v = parseInt(hex.slice(128, 130), 16)
  const yParity = v >= 27 ? v - 27 : v
  const compactS = (BigInt('0x' + sHex) | (BigInt(yParity) << BigInt(255))).toString(16).padStart(64, '0')
  return {
    v27or28: sig,
    v0or1: '0x' + r + sHex + yParity.toString(16).padStart(2, '0'),
    eip2098: '0x' + r + compactS,
    upper: sig.toUpperCase().replace('0X', '0x'),
  }
}

test('送出：409 後 Gateway 現行資料與草稿內容相同（前一次其實已被接受）視為成功，不論簽名寫法', async () => {
  for (const [name, signature] of Object.entries(signatureVariants(C.signature))) {
    const deps = {
      post: async () => {
        throw httpError(409, { code: 40914, message: 'version_mismatch', expected: 2 })
      },
      // Gateway 存的是正規化後的簽名；這裡刻意給不同字串，證明不比對簽名
      fetchCurrent: async () => sameAsDraft({ signature: C.signature }),
    }
    const draft = { ...DRAFT(), signature }
    assert.deepEqual(await submitDraft(deps, draft), { ok: true, alreadyAccepted: true }, name)
  }
})

test('送出：409 後內容有任何一個欄位不同（版本、簽發時間、名稱、說明、參考單價、計價說明、官網）都不算已接受', async () => {
  const different = {
    version: 2,
    issuedAt: FIELDS.issuedAt + 1,
    name: FIELDS.name + '2',
    description: FIELDS.description + '2',
    refPrice: FIELDS.refPrice + '0',
    priceNote: FIELDS.priceNote + 'x',
    website: 'https://other.example.com',
  }
  for (const [key, value] of Object.entries(different)) {
    const deps = {
      post: async () => {
        throw httpError(409, { code: 40914, message: 'version_mismatch', expected: 3 })
      },
      fetchCurrent: async () => sameAsDraft({ [key]: value }),
    }
    const r = await submitDraft(deps, DRAFT())
    assert.equal(r.ok, false, key)
    assert.equal(r.failure.kind, 'version', key)
  }
  assert.equal(sameProfileContent(FIELDS, sameAsDraft()), true)
  assert.equal(sameProfileContent(FIELDS, sameAsDraft({ website: '' })), FIELDS.website === '')
})

test('送出：409 且現行資料是別的簽名 → version，帶 expected 要求重新簽名', async () => {
  const other = '0x' + 'ab'.repeat(65)
  const deps = {
    post: async () => {
      throw httpError(409, { code: 40914, message: 'version_mismatch', expected: 3 })
    },
    fetchCurrent: async () => sameAsDraft({ version: 2, signature: other }),
  }
  const r = await submitDraft(deps, DRAFT())
  assert.equal(r.ok, false)
  assert.equal(r.failure.kind, 'version')
  assert.equal(r.failure.expected, 3)
  // 讀不到現行資料也照 409 回報
  const r2 = await submitDraft({ ...deps, fetchCurrent: async () => Promise.reject(new ApiError({ kind: 'network' })) }, DRAFT())
  assert.equal(r2.failure.kind, 'version')
  assert.equal(r2.failure.expected, 3)
  // 409 沒帶 expected 時用現行版本加 1
  const r3 = await submitDraft({ post: async () => { throw httpError(409, { code: 40914, message: 'x' }) }, fetchCurrent: async () => sameAsDraft({ version: 5, signature: null }) }, DRAFT())
  assert.equal(r3.failure.expected, 6)
})

test('送出：草稿的欄位不合規時不送出請求', async () => {
  let called = false
  const r = await submitDraft({ post: async () => void (called = true), fetchCurrent: async () => null }, { ...DRAFT(), fields: { ...FIELDS, name: '' } })
  assert.equal(called, false)
  assert.equal(r.ok, false)
  assert.equal(r.failure.kind, 'invalid')
})

// ── POST 端點 ───────────────────────────────────────────────────────────────

function jsonResponse(status, body, extra = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...extra } })
}

test('POST /providers/{address}/profile：路徑、本文與回應', async () => {
  let seen
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return jsonResponse(201, { address: ADDRESS, profile: { ...FIELDS, signature: C.signature } })
  }
  const body = { ...FIELDS, signature: C.signature }
  const profile = await postProviderProfile(ADDRESS, body, { baseUrl: BASE, fetchImpl })
  assert.equal(seen.url, `${BASE}/providers/${ADDRESS}/profile`)
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(seen.init.body), body)
  assert.equal(profile.version, 1)
  assert.equal(profile.name, FIELDS.name)
})

test('POST：回應不是預期格式時仍視為已接受（回 null），不會讓使用者誤以為失敗', async () => {
  const body = { ...FIELDS, signature: C.signature }
  assert.equal(await postProviderProfile(ADDRESS, body, { baseUrl: BASE, fetchImpl: async () => jsonResponse(201, { ok: true }) }), null)
  assert.equal(await postProviderProfile(ADDRESS, body, { baseUrl: BASE, fetchImpl: async () => new Response('', { status: 201 }) }), null)
})

test('POST：錯誤回應帶出 path、reason、expected；位址格式錯誤不送出', async () => {
  const body = { ...FIELDS, signature: C.signature }
  const reject = async (status, payload) => {
    try {
      await postProviderProfile(ADDRESS, body, { baseUrl: BASE, fetchImpl: async () => jsonResponse(status, payload) })
    } catch (e) {
      return e
    }
    assert.fail('預期拋出')
  }
  const e400 = await reject(400, { code: 40001, message: 'name: x', requestId: 'r1', error: 'invalid_profile', path: 'website', reason: 'not_https' })
  assert.equal(e400.status, 400)
  assert.equal(e400.path, 'website')
  assert.equal(e400.reason, 'not_https')
  const e409 = await reject(409, { code: 40914, message: 'version_mismatch', requestId: 'r2', expected: 7 })
  assert.equal(e409.expected, 7)
  assert.equal(classifySubmitError(e409).kind, 'version')
  let called = false
  await assert.rejects(postProviderProfile('0x12', body, { baseUrl: BASE, fetchImpl: async () => void (called = true) }), (e) => e.kind === 'config')
  assert.equal(called, false)
})

// ── GET 清單與搜尋 ──────────────────────────────────────────────────────────

const pagination = { page: 1, pageSize: 24, totalItems: 2, totalPages: 1 }
const providerRow = (extra = {}) => ({ address: ADDRESS, endpointUrl: 'https://api.example.com', pubKey: null, stakeAmount: '1000000', isActive: true, tags: [], supportedChains: [84532], cooldownEnd: null, ...extra })

test('GET /providers：q 有值才帶上，沒有或空字串時不帶；順序不重排', async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    return jsonResponse(200, { data: [providerRow({ address: '0x' + '2'.repeat(40) }), providerRow()], pagination })
  }
  const list = await fetchProviders(1, 24, { baseUrl: BASE, fetchImpl })
  await fetchProviders(1, 24, { baseUrl: BASE, fetchImpl }, '')
  await fetchProviders(1, 24, { baseUrl: BASE, fetchImpl }, '晨星 AI')
  assert.equal(urls[0], `${BASE}/providers?page=1&pageSize=24`)
  assert.equal(urls[1], urls[0])
  assert.equal(urls[2], `${BASE}/providers?page=1&pageSize=24&q=${encodeURIComponent('晨星')}+AI`) // 表單編碼的空白是 +
  assert.deepEqual(list.data.map((p) => p.address), ['0x' + '2'.repeat(40), ADDRESS])
})

test('商家資料的回應檢查：有資料、沒有資料（null 或缺漏）、格式不符都不會讓整份清單失效', () => {
  const profile = { name: '晨星', description: '說明\n第二行', refPrice: '2500', priceNote: '', website: 'https://example.com', version: 2, issuedAt: 1780000000 }
  const list = parseProviderList({
    data: [
      providerRow({ profile, profileStatus: 'complete' }),
      providerRow({ profile: null, profileStatus: 'missing' }),
      providerRow(),
      providerRow({ profile: { ...profile, name: 5 } }),
      providerRow({ profile: { ...profile, refPrice: 2500 } }),
      providerRow({ profile: 'text' }),
    ],
    pagination,
  })
  assert.deepEqual(list.data[0].profile, { ...profile, signature: null })
  assert.deepEqual(list.data.slice(1).map((p) => p.profile), [null, null, null, null, null])
})

test('商家資料的回應檢查：詳細頁含簽名；priceNote 與 website 缺漏視為空字串；文字不被改寫', () => {
  const detail = parseProviderProfile({
    ...providerRow({ profile: { name: '<b>名稱</b>', description: '  前後空白保留  ', refPrice: '1', version: 1, issuedAt: 5, signature: C.signature } }),
    registeredAt: 1,
    totalEarned: '0',
    activeDisputeCount: 0,
  })
  assert.equal(detail.profile.name, '<b>名稱</b>')
  assert.equal(detail.profile.description, '  前後空白保留  ')
  assert.equal(detail.profile.priceNote, '')
  assert.equal(detail.profile.website, '')
  assert.equal(detail.profile.signature, C.signature)
  assert.equal(parseMerchantProfile({ name: 'a', description: 'b', refPrice: '1', version: 0, issuedAt: 1 }), null)
  assert.equal(parseMerchantProfile({ name: 'a', description: 'b', refPrice: '-1', version: 1, issuedAt: 1 }), null)
  assert.equal(parseMerchantProfile({ name: 'a', description: 'b', refPrice: '1', version: 1, issuedAt: 1, signature: 'junk' }).signature, null)
})

// ── 簽名前查現行版本 ────────────────────────────────────────────────────────

test('下一份的版本：沒有現行資料為 1；有就是現行加 1（解質押後重新註冊也一樣）；不低於 409 回報的版本', async () => {
  assert.equal(await resolveNextVersion(async () => null, ADDRESS), 1)
  assert.equal(await resolveNextVersion(async () => ({ version: 1 }), ADDRESS), 2)
  assert.equal(await resolveNextVersion(async () => ({ version: 4 }), ADDRESS), 5)
  assert.equal(await resolveNextVersion(async () => ({ version: 4 }), ADDRESS, 9), 9)
  assert.equal(await resolveNextVersion(async () => null, ADDRESS, 3), 3)
  assert.equal(await resolveNextVersion(async () => ({ version: 4 }), ADDRESS, 2), 5)
})

test('下一份的版本：查詢失敗（網路、5xx、回應格式不符）就停止，不猜版本', async () => {
  for (const error of [new ApiError({ kind: 'network' }), httpError(503, { code: 50301, message: 'x' }), httpError(500, null), new ApiError({ kind: 'invalid_response' })]) {
    await assert.rejects(
      resolveNextVersion(async () => Promise.reject(error), ADDRESS, 3),
      (e) => e instanceof ProfileVersionLookupError && e.message.length > 0 && e.original === error
    )
  }
})

// ── GET /providers/{address}/profile ────────────────────────────────────────

test('GET /providers/{address}/profile：有資料時解析成現行資料', async () => {
  let seen
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return jsonResponse(200, { address: ADDRESS, profile: { ...FIELDS, version: 3, signature: C.signature } })
  }
  const res = await fetchProviderMerchantProfile(ADDRESS, { baseUrl: BASE, fetchImpl })
  assert.equal(seen.url, `${BASE}/providers/${ADDRESS}/profile`)
  assert.equal(res.address, ADDRESS)
  assert.equal(res.profile.version, 3)
  assert.equal(res.profile.name, FIELDS.name)
  assert.equal(res.profile.signature, C.signature)
})

test('GET /providers/{address}/profile：沒有資料（profile 為 null 或缺漏）是 null，不是錯誤', async () => {
  for (const body of [{ address: ADDRESS, profile: null }, { address: ADDRESS }]) {
    const res = await fetchProviderMerchantProfile(ADDRESS, { baseUrl: BASE, fetchImpl: async () => jsonResponse(200, body) })
    assert.deepEqual(res, { address: ADDRESS, profile: null })
  }
})

test('GET /providers/{address}/profile：5xx、網路錯誤、格式不符都拋錯（不能被當成「沒有資料」）；位址格式錯誤不送出', async () => {
  await assert.rejects(fetchProviderMerchantProfile(ADDRESS, { baseUrl: BASE, fetchImpl: async () => jsonResponse(503, { code: 50301, message: 'chain' }) }), (e) => e.kind === 'http' && e.status === 503)
  await assert.rejects(fetchProviderMerchantProfile(ADDRESS, { baseUrl: BASE, fetchImpl: async () => Promise.reject(new TypeError('Failed to fetch')) }), (e) => e.kind === 'network')
  // 有資料但內容不合格式：不能當成沒有，否則會簽出必定被拒絕的版本
  await assert.rejects(
    fetchProviderMerchantProfile(ADDRESS, { baseUrl: BASE, fetchImpl: async () => jsonResponse(200, { address: ADDRESS, profile: { ...FIELDS, refPrice: 5 } }) }),
    (e) => e.kind === 'invalid_response'
  )
  await assert.rejects(fetchProviderMerchantProfile(ADDRESS, { baseUrl: BASE, fetchImpl: async () => jsonResponse(200, { profile: null }) }), (e) => e.kind === 'invalid_response')
  await assert.rejects(fetchProviderMerchantProfile(ADDRESS, { baseUrl: BASE, fetchImpl: async () => jsonResponse(200, [1]) }), (e) => e.kind === 'invalid_response')
  let called = false
  await assert.rejects(fetchProviderMerchantProfile('0x12', { baseUrl: BASE, fetchImpl: async () => void (called = true) }), (e) => e.kind === 'config')
  assert.equal(called, false)
  assert.equal(parseProviderMerchantProfile({ address: ADDRESS, profile: null }).profile, null)
})
