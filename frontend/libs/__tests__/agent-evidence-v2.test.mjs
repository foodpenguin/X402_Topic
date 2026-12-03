import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { keccak256, toBytes } from 'viem'
import {
  AGENT_EVIDENCE_FIELDS,
  AGENT_EVIDENCE_FIELDS_V2,
  AGENT_EVIDENCE_VERSION,
  AGENT_EVIDENCE_VERSION_V2,
  evidenceBundleCanonical,
  evidenceBundleHash,
  evidenceFieldsFor,
  pickEvidenceBundle,
  verifyEvidenceBundleHash,
} from '../agent-evidence-hash.ts'
import { buildEvidenceRows, checkEvidence, createMemoryEvidenceStorage, evidenceEntryCount, mergeEvidence, verifiesBundleHash } from '../agent-evidence-store.ts'

// 證據包 v2（委託模式，規格 §15.2）。
// 這份測試依規格文字寫成：v2 = v1 的十六個欄位（version 改為 v2）加 `mandate` 與 `signer`，序列化與雜湊規則與 v1 相同。
// 前面幾個測試以不經過 pickEvidenceBundle 的手寫 JCS 文字與 keccak256 確認雜湊（只證明前端與規格文字一致）；
// 與代理服務逐位元組相同由最後的「共用向量」測試證明（Backend/agent-service/test/fixtures/agent-evidence-v2-vectors.json）。

const ID = '11111111-1111-4111-8111-111111111111'
const OWNER = '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'
const PROVIDER = '0x00000000000000000000000000000000000000c3'
const SIGNER = '0x9a3c0e5b8e4c1d3f6a7b2c1d0e9f8a7b6c5d4e3f'

const mandate = {
  owner: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
  delegate: '0x9a3C0E5b8e4c1D3f6A7b2C1d0E9F8a7B6c5D4E3F',
  maxPerLock: '1000000',
  totalCap: '5000000',
  validAfter: 1800000000,
  expiresAt: 1800604800,
  registerBy: 1800003600,
  salt: `0x${'ab'.repeat(32)}`,
  ownerSignature: `0x${'cd'.repeat(65)}`,
  delegateSignature: `0x${'ef'.repeat(65)}`,
  registerTxHash: `0x${'12'.repeat(32)}`,
  registerBlock: 123456,
}

function v2(over = {}) {
  return {
    version: AGENT_EVIDENCE_VERSION_V2,
    chainId: 84532,
    macaroonId: ID,
    macaroonIdHash: `0x${'34'.repeat(32)}`,
    owner: OWNER,
    provider: PROVIDER,
    maxCap: '1000000',
    price: '1000',
    expiresAt: '2027-01-01T00:00:00.000Z',
    credential: { x402Version: 2 },
    sessionKey: '0x0000000000000000000000000000000000000abc',
    sessionKeyGrant: { grant: { macaroonId: `0x${'34'.repeat(32)}` }, signature: `0x${'56'.repeat(65)}` },
    vouchers: [],
    receipts: [],
    invalidReceipts: [],
    events: [],
    mandate,
    signer: SIGNER,
    // 不參與雜湊的欄位
    generatedAt: '2026-12-03T00:00:00.000Z',
    state: 'active',
    calls: 0,
    ...over,
  }
}

test('欄位清單：v2 = v1 的十六個欄位加 mandate 與 signer；依 version 選用', () => {
  assert.equal(AGENT_EVIDENCE_FIELDS.length, 16)
  assert.deepEqual([...AGENT_EVIDENCE_FIELDS_V2], [...AGENT_EVIDENCE_FIELDS, 'mandate', 'signer'])
  assert.deepEqual([...evidenceFieldsFor({ version: AGENT_EVIDENCE_VERSION_V2 })], [...AGENT_EVIDENCE_FIELDS_V2])
  assert.deepEqual([...evidenceFieldsFor({ version: AGENT_EVIDENCE_VERSION })], [...AGENT_EVIDENCE_FIELDS])
  assert.deepEqual([...evidenceFieldsFor({})], [...AGENT_EVIDENCE_FIELDS])
})

test('v2 的證據包取出 18 個欄位，不含不屬於證據包的欄位', () => {
  const picked = pickEvidenceBundle(v2())
  assert.deepEqual(Object.keys(picked).sort(), [...AGENT_EVIDENCE_FIELDS_V2].sort())
  assert.ok(!('generatedAt' in picked) && !('state' in picked) && !('calls' in picked))
})

test('v1 的證據包即使帶了 mandate、signer 也不參與雜湊（歷史證據的雜湊不變）', () => {
  const v1 = v2({ version: AGENT_EVIDENCE_VERSION })
  const picked = pickEvidenceBundle(v1)
  assert.ok(!('mandate' in picked) && !('signer' in picked))
  assert.equal(evidenceBundleHash(v1), evidenceBundleHash({ ...v1, mandate: null, signer: null }))
})

test('雜湊 = keccak256(UTF-8(JCS(18 個欄位)))：與手寫的 JCS 文字相同（鍵名排序、金額是字串、整數是 JSON 數字）', () => {
  const doc = v2()
  const expectedText =
    '{' +
    [
      `"chainId":84532`,
      `"credential":{"x402Version":2}`,
      `"events":[]`,
      `"expiresAt":"2027-01-01T00:00:00.000Z"`,
      `"invalidReceipts":[]`,
      `"macaroonId":"${ID}"`,
      `"macaroonIdHash":"0x${'34'.repeat(32)}"`,
      `"mandate":{"delegate":"${mandate.delegate}","delegateSignature":"${mandate.delegateSignature}","expiresAt":1800604800,"maxPerLock":"1000000","owner":"${mandate.owner}","ownerSignature":"${mandate.ownerSignature}","registerBlock":123456,"registerBy":1800003600,"registerTxHash":"${mandate.registerTxHash}","salt":"${mandate.salt}","totalCap":"5000000","validAfter":1800000000}`,
      `"maxCap":"1000000"`,
      `"owner":"${OWNER}"`,
      `"price":"1000"`,
      `"provider":"${PROVIDER}"`,
      `"receipts":[]`,
      `"sessionKey":"0x0000000000000000000000000000000000000abc"`,
      `"sessionKeyGrant":{"grant":{"macaroonId":"0x${'34'.repeat(32)}"},"signature":"0x${'56'.repeat(65)}"}`,
      `"signer":"${SIGNER}"`,
      `"version":"settle402-agent-evidence-v2"`,
      `"vouchers":[]`,
    ].join(',') +
    '}'
  assert.equal(evidenceBundleCanonical(doc), expectedText)
  assert.equal(evidenceBundleHash(doc), keccak256(toBytes(expectedText)))
})

test('mandate 或 signer 任何一處不同，雜湊就不同；缺少與 null 也不同', () => {
  const h = evidenceBundleHash(v2())
  assert.notEqual(evidenceBundleHash(v2({ signer: '0x0000000000000000000000000000000000000001' })), h)
  assert.notEqual(evidenceBundleHash(v2({ mandate: { ...mandate, totalCap: '5000001' } })), h)
  assert.notEqual(evidenceBundleHash(v2({ mandate: { ...mandate, registerBlock: 123457 } })), h)
  assert.notEqual(evidenceBundleHash(v2({ mandate: { ...mandate, ownerSignature: `0x${'00'.repeat(65)}` } })), h)
  const without = v2()
  delete without.signer
  assert.notEqual(evidenceBundleHash(without), h)
  assert.notEqual(evidenceBundleHash(v2({ signer: null })), evidenceBundleHash(without))
})

test('verifyEvidenceBundleHash：以 v2 欄位重算的 bundleHash 通過；以 v1 欄位算的（漏掉 mandate、signer）不通過', () => {
  const doc = v2()
  const good = { ...doc, bundleHash: evidenceBundleHash(doc) }
  assert.equal(verifyEvidenceBundleHash(good), true)
  assert.equal(verifiesBundleHash(good), true)
  const v1Hash = keccak256(toBytes(JSON.stringify({})))
  assert.equal(verifyEvidenceBundleHash({ ...doc, bundleHash: v1Hash }), false)
  // 只用 v1 的欄位算出來的雜湊（把 version 當 v1 看待）與 v2 的不同
  assert.notEqual(evidenceBundleHash({ ...doc, version: AGENT_EVIDENCE_VERSION }), evidenceBundleHash(doc))
  // mandate 被竄改後原本的 bundleHash 不再相符
  assert.equal(verifyEvidenceBundleHash({ ...good, mandate: { ...mandate, totalCap: '9' } }), false)
})

test('checkEvidence：v1 與 v2 都收；其他版本拒絕；編號仍要對得上', () => {
  assert.doesNotThrow(() => checkEvidence(v2(), ID))
  assert.doesNotThrow(() => checkEvidence(v2({ version: AGENT_EVIDENCE_VERSION }), ID))
  assert.throws(() => checkEvidence(v2({ version: 'settle402-agent-evidence-v3' }), ID))
  assert.throws(() => checkEvidence(v2(), '22222222-2222-4222-8222-222222222222'))
})

test('條目數：v2 的委託也算一筆', () => {
  assert.equal(evidenceEntryCount(v2()), evidenceEntryCount(v2({ mandate: null })) + 1)
})

test('同步與合併：v2 證據原樣保存；之後 mandate 內容不同時保留本機的並記下衝突', async () => {
  const doc = v2()
  const withHash = { ...doc, bundleHash: evidenceBundleHash(doc) }
  const first = mergeEvidence(null, ID, withHash, 1000)
  assert.equal(first.outcome, 'created')
  assert.equal(first.next.integrity, 'verified')
  assert.equal(first.next.evidence.mandate.totalCap, '5000000')

  const changed = v2({ mandate: { ...mandate, totalCap: '6000000' } })
  const second = mergeEvidence(first.next, ID, { ...changed, bundleHash: evidenceBundleHash(changed) }, 2000)
  assert.equal(second.outcome, 'conflict')
  assert.ok(second.conflicts.some((c) => c.section === 'mandate' && c.kind === 'differs'))
  assert.equal(second.next.evidence.mandate.totalCap, '5000000', '保留本機的那一份')
})

test('清單列：委託簽發的憑證標示為 delegated（來自清單的 delegated 欄位，或本機證據是 v2）', async () => {
  const storage = createMemoryEvidenceStorage()
  const doc = v2()
  await storage.upsert(ID, () => ({ macaroonId: ID, owner: OWNER, entries: evidenceEntryCount(doc), firstSyncedAtMs: 1, syncedAtMs: 2, evidence: { ...doc, bundleHash: evidenceBundleHash(doc) } }))
  const records = await storage.list()
  const base = { macaroonId: ID, macaroonIdHash: null, provider: PROVIDER, state: 'active', reason: null, strict: false, pricePerCall: '1', maxLock: '1', spent: '0', calls: 0, expiresAtMs: null, requestId: null, keyDestroyedAtMs: null, deactivatedAtMs: null, mandateHash: null, signer: null }
  assert.equal(buildEvidenceRows([{ ...base, delegated: true }], []).find((r) => r.macaroonId === ID).delegated, true)
  assert.equal(buildEvidenceRows([{ ...base, delegated: false }], []).find((r) => r.macaroonId === ID).delegated, false)
  assert.equal(buildEvidenceRows(null, records)[0].delegated, true, '只有本機證據時看版本')
  assert.equal(buildEvidenceRows([{ ...base, delegated: false }], records).find((r) => r.macaroonId === ID).delegated, true)
})

// ── 與代理服務共用的固定向量 ─────────────────────────────────────────────────

const here = path.dirname(fileURLToPath(import.meta.url))
const SHARED = JSON.parse(readFileSync(path.resolve(here, '../../../Backend/agent-service/test/fixtures/agent-evidence-v2-vectors.json'), 'utf8'))

test('共用向量：版本與欄位清單與前端一致', () => {
  assert.equal(SHARED.version, AGENT_EVIDENCE_VERSION_V2)
  assert.deepEqual(SHARED.hashedFields, [...AGENT_EVIDENCE_FIELDS_V2])
})

test('共用向量：每個證據包的 canonical 與 bundleHash 逐位元組相同', () => {
  assert.ok(SHARED.bundles.length >= 5)
  for (const b of SHARED.bundles) {
    assert.equal(evidenceBundleCanonical(b.response), b.canonical, b.name)
    assert.equal(evidenceBundleHash(b.response), b.bundleHash, b.name)
    assert.equal(keccak256(toBytes(b.canonical)), b.bundleHash, b.name)
    if (b.response.bundleHash !== undefined) assert.equal(verifyEvidenceBundleHash(b.response), true, b.name)
  }
})
