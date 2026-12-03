import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hashTypedData, recoverTypedDataAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import {
  AGENT_POLICY_FIELDS,
  AGENT_POLICY_TYPES,
  POLICY_DEFAULTS,
  PolicyError,
  agentPolicyTypedData,
  emergencyStopPolicy,
  nextPolicyVersion,
  normalizePolicy,
  policyDigest,
  policyDomain,
  policyHash,
  policySummaryRows,
} from '../agent-policy.ts'

// 與後端共用的固定向量（Backend/test/fixtures/agent-policy-vectors.json，由 gen-agent-policy-vectors.js 產生）。
// 後端的比對見 Backend/test/unit/agent-policy*.test.js；這裡驗證前端的 TypeScript 移植得到逐位元組相同的結果。
const here = path.dirname(fileURLToPath(import.meta.url))
const VECTORS = JSON.parse(readFileSync(path.resolve(here, '../../../Backend/test/fixtures/agent-policy-vectors.json'), 'utf8'))
const { chainId: CHAIN_ID, vault: VAULT } = VECTORS.domainParams

/** 向量的 typedData.message 是十進位字串；viem 的 uint 欄位要用 BigInt */
const toViem = (td) => ({ ...td, message: { ...td.message, version: BigInt(td.message.version), issuedAt: BigInt(td.message.issuedAt) } })

test('向量檔：型別字串、欄位順序與預設值與前端一致', () => {
  assert.equal(VECTORS.version, 1)
  assert.equal(`AgentPolicy(${AGENT_POLICY_FIELDS.map((f) => `${f.type} ${f.name}`).join(',')})`, VECTORS.typeString)
  assert.deepEqual(AGENT_POLICY_TYPES.AgentPolicy, VECTORS.types.AgentPolicy)
  assert.deepEqual(JSON.parse(JSON.stringify(POLICY_DEFAULTS)), VECTORS.defaults)
  assert.deepEqual(policyDomain(CHAIN_ID, VAULT), VECTORS.domain)
})

test('向量：正規化後的文件、JCS 與 policyHash 逐案相同', () => {
  assert.ok(VECTORS.cases.length >= 3)
  for (const c of VECTORS.cases) {
    assert.deepEqual(normalizePolicy(c.input), c.normalized, c.name)
    assert.equal(policyHash(c.input), c.policyHash, c.name)
    // 已正規化的文件再正規化結果不變（冪等）
    assert.deepEqual(normalizePolicy(c.normalized), c.normalized, c.name)
    assert.equal(policyHash(c.normalized), c.policyHash, c.name)
  }
})

test('向量：typed data（domain、types、message）、digest 與簽名還原的簽署者', async () => {
  for (const c of VECTORS.cases) {
    const td = agentPolicyTypedData(CHAIN_ID, VAULT, c.input)
    assert.equal(td.primaryType, 'AgentPolicy')
    assert.deepEqual(td.domain, c.typedData.domain, c.name)
    assert.deepEqual(td.types, c.typedData.types, c.name)
    // message：viem 用 BigInt，向量用十進位字串
    assert.deepEqual({ ...td.message, version: td.message.version.toString(), issuedAt: td.message.issuedAt.toString() }, c.typedData.message, c.name)
    assert.equal(td.message.policyHash, c.policyHash, c.name)
    assert.equal(hashTypedData(td), c.digest, c.name)
    assert.equal(policyDigest(CHAIN_ID, VAULT, c.input), c.digest, c.name)
    assert.equal(hashTypedData(toViem(c.typedData)), c.digest, c.name)
    const signer = await recoverTypedDataAddress({ ...td, signature: c.signature })
    assert.equal(signer, c.signer, c.name)
    assert.equal(signer, VECTORS.testKey.address)
  }
})

test('向量：不合法的輸入被拒絕，path 與 code 相同', () => {
  assert.ok(VECTORS.invalid.length >= 10)
  for (const c of VECTORS.invalid) {
    assert.throws(
      () => normalizePolicy(c.input),
      (e) => e instanceof PolicyError && e.path === c.path && e.code === c.code,
      `${c.name}（預期 ${c.path} ${c.code}）`
    )
  }
})

test('policyHash 涵蓋整份文件：任何欄位不同、版本不同、簽發時間不同，雜湊都不同', () => {
  const base = VECTORS.cases[1].normalized
  const h = policyHash(base)
  const variants = [
    { version: base.version + 1 },
    { issuedAt: base.issuedAt + 1 },
    { maxIssuedPerHour: base.maxIssuedPerHour + 1 },
    { maxIssuedPerProviderPerHour: base.maxIssuedPerProviderPerHour + 1 },
    { allowedProviders: base.allowedProviders.slice(1) },
    { agent: { ...base.agent, maxPricePerCall: '1' } },
    { agent: { ...base.agent, maxCallsPerDay: 1 } },
    { agent: { ...base.agent, exactHosts: [] } },
    { agent: { ...base.agent, threshold: { maxCapPerCredential: '1' } } },
  ]
  for (const v of variants) assert.notEqual(policyHash({ ...base, ...v }), h, JSON.stringify(v).slice(0, 60))
  // 省略欄位與明寫預設值的雜湊相同
  const minimal = { owner: base.owner, mandateHash: base.mandateHash, version: 1, issuedAt: 1700000000 }
  const explicit = { ...minimal, allowedProviders: [], maxIssuedPerHour: 20, maxIssuedPerProviderPerHour: 5, agent: { maxPricePerCall: '1000000', exactHosts: [], maxCallsPerDay: 100, threshold: { maxCapPerCredential: '5000000' } } }
  assert.equal(policyHash(minimal), policyHash(explicit))
})

test('位址規則與 ethers.getAddress 相同：全小寫與正確的混合大小寫接受，錯誤的混合大小寫拒絕，零位址拒絕', () => {
  const base = { owner: '0x00000000000000000000000000000000000000b2', mandateHash: `0x${'11'.repeat(32)}`, version: 1, issuedAt: 1700000000 }
  const ok = normalizePolicy({ ...base, allowedProviders: ['0xabcdef0123456789abcdef0123456789abcdef01'] })
  assert.equal(ok.allowedProviders[0], '0xabCDeF0123456789AbcdEf0123456789aBCDEF01')
  assert.doesNotThrow(() => normalizePolicy({ ...base, allowedProviders: ['0xabCDeF0123456789AbcdEf0123456789aBCDEF01'] }))
  assert.throws(() => normalizePolicy({ ...base, allowedProviders: ['0xABcDeF0123456789AbcdEf0123456789aBCDEF01'] }), (e) => e.code === 'invalid_address')
  assert.throws(() => normalizePolicy({ ...base, allowedProviders: ['0x0000000000000000000000000000000000000000'] }), (e) => e.code === 'zero_address')
  assert.throws(() => normalizePolicy({ ...base, allowedProviders: [`0x${'1'.repeat(39)}`] }), (e) => e.code === 'invalid_address')
})

test('一般的輸入錯誤：未知欄位、金額格式、數字型別、主機格式、上限數量', () => {
  const base = { owner: '0x00000000000000000000000000000000000000b2', mandateHash: `0x${'11'.repeat(32)}`, version: 1, issuedAt: 1700000000 }
  const bad = (patch, code) => assert.throws(() => normalizePolicy({ ...base, ...patch }), (e) => e instanceof PolicyError && e.code === code, JSON.stringify(patch))
  bad({ policyHash: '0x' }, 'unknown_field')
  bad({ version: 0 }, 'out_of_range')
  bad({ version: '1' }, 'invalid_integer')
  bad({ version: 1.5 }, 'invalid_integer')
  bad({ agent: { maxPricePerCall: '0' } }, 'invalid_amount')
  bad({ agent: { maxPricePerCall: '01' } }, 'invalid_amount')
  bad({ agent: { maxPricePerCall: 1000000 } }, 'invalid_amount')
  bad({ agent: { maxPricePerCall: '79228162514264337593543950336' } }, 'invalid_amount') // 2^96
  bad({ agent: { maxCallsPerDay: 0 } }, 'out_of_range')
  bad({ agent: { exactHosts: ['https://example.com'] } }, 'invalid_host')
  bad({ agent: { exactHosts: ['Example.com'] } }, 'invalid_host')
  bad({ agent: { exactHosts: ['example.com:443'] } }, 'invalid_host')
  bad({ maxIssuedPerHour: -1 }, 'out_of_range')
  bad({ allowedProviders: Array.from({ length: 101 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`) }, 'too_many')
  assert.throws(() => normalizePolicy(null), PolicyError)
  assert.throws(() => normalizePolicy([]), PolicyError)
})

test('版本規則：現行版本 + 1（沒有現行政策是 1）', () => {
  assert.equal(nextPolicyVersion(null), 1)
  assert.equal(nextPolicyVersion(1), 2)
  assert.equal(nextPolicyVersion(41), 42)
})

test('緊急停用：只清空允許清單，其餘沿用；版本與簽發時間取新的；雜湊與簽名內容都變', () => {
  const base = VECTORS.cases[1].normalized
  const stop = emergencyStopPolicy(base, { version: base.version + 1, issuedAt: base.issuedAt + 10 })
  assert.deepEqual(stop.allowedProviders, [])
  assert.equal(stop.version, base.version + 1)
  assert.equal(stop.maxIssuedPerHour, base.maxIssuedPerHour)
  assert.deepEqual(stop.agent, base.agent)
  const td = agentPolicyTypedData(CHAIN_ID, VAULT, stop)
  assert.deepEqual(td.message.allowedProviders, [])
  assert.notEqual(policyHash(stop), policyHash(base))
  // 向量裡也有一筆緊急停用的案例，允許清單為空
  const vectorStop = VECTORS.cases.find((c) => c.name === 'emergency-stop')
  assert.deepEqual(vectorStop.normalized.allowedProviders, [])
})

test('政策摘要列：agent 區塊的每個欄位都明列（錢包只看得到雜湊）', () => {
  const rows = policySummaryRows(normalizePolicy(VECTORS.cases[1].input))
  assert.deepEqual(
    rows.map((r) => r.key),
    ['providers', 'perHour', 'perProviderPerHour', 'maxPrice', 'maxCallsPerDay', 'maxCapPerCredential', 'exactHosts']
  )
  assert.equal(rows.find((r) => r.key === 'maxPrice').value, '250000')
  assert.equal(rows.find((r) => r.key === 'maxCallsPerDay').value, 500)
})

test('簽名與驗證：外部錢包簽出的 AgentPolicy 可以還原回擁有者；換 domain 或內容就還原出別人', async () => {
  const owner = privateKeyToAccount(generatePrivateKey())
  const doc = { owner: owner.address, mandateHash: `0x${'22'.repeat(32)}`, version: 1, issuedAt: 1800000000, allowedProviders: ['0x00000000000000000000000000000000000000C3'] }
  const td = agentPolicyTypedData(CHAIN_ID, VAULT, doc)
  const signature = await owner.signTypedData(td)
  assert.equal(await recoverTypedDataAddress({ ...td, signature }), owner.address)
  const other = agentPolicyTypedData(CHAIN_ID, '0x00000000000000000000000000000000000000ff', doc)
  assert.notEqual(await recoverTypedDataAddress({ ...other, signature }), owner.address)
  const changed = agentPolicyTypedData(CHAIN_ID, VAULT, { ...doc, allowedProviders: [] })
  assert.notEqual(await recoverTypedDataAddress({ ...changed, signature }), owner.address)
})
