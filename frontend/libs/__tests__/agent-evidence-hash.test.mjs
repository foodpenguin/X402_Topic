import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { keccak256, toBytes } from 'viem'
import {
  AGENT_EVIDENCE_FIELDS,
  AGENT_EVIDENCE_VERSION,
  evidenceBundleCanonical,
  evidenceBundleHash,
  jcs,
  jcsBytes,
  jcsHash,
  pickEvidenceBundle,
  verifyEvidenceBundleHash,
} from '../agent-evidence-hash.ts'
import { evidenceHashOf } from '../protocol.ts'

// 與代理服務共用的固定向量（Backend/test/fixtures/agent-evidence-vectors.json，由 gen-agent-evidence-vectors.js 產生）。
// 代理服務端的比對見 Backend/agent-service/test/evidence-bundle.test.js。
const here = path.dirname(fileURLToPath(import.meta.url))
const VECTORS = JSON.parse(readFileSync(path.resolve(here, '../../../Backend/test/fixtures/agent-evidence-vectors.json'), 'utf8'))
const hashOfText = (text) => keccak256(toBytes(text))

test('向量檔的版本與欄位清單與前端一致', () => {
  assert.equal(VECTORS.version, AGENT_EVIDENCE_VERSION)
  assert.deepEqual(VECTORS.hashedFields, [...AGENT_EVIDENCE_FIELDS])
})

test('向量：JCS 案例的 canonical、UTF-8 位元組與雜湊', () => {
  assert.ok(VECTORS.jcs.length >= 15)
  for (const c of VECTORS.jcs) {
    assert.equal(jcs(c.input), c.canonical, c.name)
    assert.deepEqual([...jcsBytes(c.input)], [...Buffer.from(c.canonical, 'utf8')], c.name)
    assert.equal(jcsHash(c.input), c.hash, c.name)
    assert.equal(hashOfText(c.canonical), c.hash, c.name)
  }
})

test('向量：證據包的 canonical 與 bundleHash（不參與雜湊的欄位、欄位順序都不影響）', () => {
  assert.ok(VECTORS.bundles.length >= 5)
  for (const b of VECTORS.bundles) {
    assert.equal(evidenceBundleCanonical(b.response), b.canonical, b.name)
    assert.equal(evidenceBundleHash(b.response), b.bundleHash, b.name)
    assert.equal(hashOfText(b.canonical), b.bundleHash, b.name)
  }
  const full = VECTORS.bundles[0].response
  for (const k of ['generatedAt', 'note', 'state', 'calls', 'cumulative', 'keyDestroyedAt', 'requestId', 'strict', 'bundleHash']) {
    assert.ok(!AGENT_EVIDENCE_FIELDS.includes(k), k)
    assert.ok(!(k in pickEvidenceBundle(full)), k)
  }
})

test('verifyEvidenceBundleHash：回應的 bundleHash 與重算值相同才通過；竄改內容或雜湊都會失敗', () => {
  const resp = { ...VECTORS.bundles[0].response, bundleHash: VECTORS.bundles[0].bundleHash }
  assert.equal(verifyEvidenceBundleHash(resp), true)
  assert.equal(verifyEvidenceBundleHash({ ...resp, bundleHash: resp.bundleHash.toUpperCase().replace('0X', '0x') }), true, '大小寫不分')
  assert.equal(verifyEvidenceBundleHash({ ...resp, price: '1000001' }), false)
  assert.equal(verifyEvidenceBundleHash({ ...resp, vouchers: [] }), false)
  assert.equal(verifyEvidenceBundleHash({ ...resp, bundleHash: '0x' + '00'.repeat(32) }), false)
  const { bundleHash: _omit, ...without } = resp
  assert.equal(verifyEvidenceBundleHash(without), false, '沒有 bundleHash')
  // 不參與雜湊的欄位被改不影響
  assert.equal(verifyEvidenceBundleHash({ ...resp, generatedAt: '2030-01-01T00:00:00.000Z', state: 'expired', calls: 99 }), true)
})

test('JCS：bigint 一律轉成十進位字串；負零與整數浮點依 ES6 Number 序列化；undefined 同 JSON.stringify', () => {
  assert.equal(jcs({ a: 10n ** 30n, b: -5n, c: 0n }), '{"a":"1000000000000000000000000000000","b":"-5","c":"0"}')
  assert.equal(jcs(-0), '0')
  assert.equal(jcs([1e21, 1e-7, 100, 1.0, 0.5]), '[1e+21,1e-7,100,1,0.5]')
  assert.equal(jcs({ a: undefined, b: 1 }), '{"b":1}')
  assert.equal(jcs([undefined, 1]), '[null,1]')
})

test('JCS：不是 JSON 資料模型的值一律拒絕', () => {
  for (const bad of [NaN, Infinity, -Infinity, new Date(0), new Map(), new Set(), () => 1, Symbol('x'), new (class X {})(), { a: NaN }, [Infinity]]) {
    assert.throws(() => jcs(bad), TypeError, typeof bad)
  }
  assert.throws(() => jcs(undefined), TypeError)
})

test('缺少的欄位不補（缺少與 null 的雜湊不同）；未知欄位不進證據包', () => {
  const base = VECTORS.bundles[3].response
  const noCred = { ...base }
  delete noCred.credential
  assert.notEqual(evidenceBundleHash(noCred), evidenceBundleHash(base))
  assert.equal(evidenceBundleHash({ ...base, extra: 'x', bundleHash: '0x00' }), evidenceBundleHash(base))
  assert.notEqual(evidenceBundleHash({ ...base, chainId: 1 }), evidenceBundleHash(base))
})

test('與爭議頁的 evidenceHashOf 是兩件事：後者 NFC 正規化並去頭尾空白，bundleHash 逐位元組保留', () => {
  const nfd = 'é'
  const nfc = 'é'
  // evidenceHashOf：NFC 與 NFD 的同一段文字得到相同的雜湊
  assert.equal(evidenceHashOf(nfd), evidenceHashOf(nfc))
  assert.equal(evidenceHashOf(`  ${nfc}\n`), evidenceHashOf(nfc))
  // JCS：字串逐位元組保留，NFC 與 NFD 不同、前後空白也不同
  assert.notEqual(jcsHash({ s: nfd }), jcsHash({ s: nfc }))
  assert.notEqual(jcsHash({ s: ` ${nfc}` }), jcsHash({ s: nfc }))
  // 兩者的輸入不同：同一份 JCS 文字當作爭議證據原文時，evidenceHashOf 取的是「文字」的雜湊，與 bundleHash 只在文字已是 NFC 且無頭尾空白時相同
  const canonical = jcs({ s: 'x' })
  assert.equal(evidenceHashOf(canonical), jcsHash({ s: 'x' }))
})
