import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { encodeFunctionData } from 'viem'
import { VAULT_ABI } from '../contracts.ts'
import {
  byExpiry,
  classifyEvidence,
  isReady,
  mapLimit,
  normalizeSignature,
  parseEvidenceFile,
  planBatches,
  rejectReasonText,
  toSettlementItem,
} from '../self-settle.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')
const readJson = (p) => JSON.parse(readFileSync(path.join(repo, p), 'utf8'))
const exportFile = readJson('Backend/test/fixtures/evidence-export-v1.json')
const pageFile = readJson('Backend/test/fixtures/evidence-page-v3.json')

const VAULT = exportFile.vault
const bundle = () => structuredClone(exportFile.items.find((x) => x.evidence.report).evidence)

const E = BigInt(1_000_000)
const GRACE = BigInt(7200)
const WINDOW = BigInt(7200)
const timing = (now) => ({ now: BigInt(now), grace: GRACE, selfWindow: WINDOW })
const evidence = (over = {}) => ({
  macaroonId: '0x' + 'ab'.repeat(32),
  chainId: 84532,
  vault: VAULT,
  user: null,
  provider: null,
  expiresAt: E,
  amount: BigInt(5),
  hasAttestation: false,
  item: {},
  problem: null,
  ...over,
})

test('證據檔：接受與 SDK 相同的五種形狀', () => {
  const one = bundle()
  assert.equal(parseEvidenceFile(one).evidences.length, 1)
  assert.equal(parseEvidenceFile([one, { evidence: one }]).evidences.length, 2)
  assert.equal(parseEvidenceFile({ ticket: {}, evidence: one }).evidences.length, 1)
  const whole = parseEvidenceFile(exportFile)
  assert.equal(whole.evidences.length, exportFile.items.length)
  assert.equal(whole.chainId, exportFile.chainId)
  assert.equal(whole.complete, exportFile.complete)
  assert.equal(parseEvidenceFile(pageFile).evidences.length, pageFile.data.length)
})

test('證據檔：不接受不同鏈、不同 Vault、錯誤版本與不認得的格式', () => {
  const one = bundle()
  assert.throws(() => parseEvidenceFile({ nothing: true }))
  assert.throws(() => parseEvidenceFile([]))
  assert.throws(() => parseEvidenceFile(null))
  assert.throws(() => parseEvidenceFile({ ...one, version: 'x402-evidence-v2' }))
  assert.throws(() => parseEvidenceFile([one, { ...one, chainId: 1 }]))
  assert.throws(() => parseEvidenceFile([one, { ...one, vault: '0x' + '11'.repeat(20) }]))
  assert.throws(() => parseEvidenceFile({ ...exportFile, format: 'other' }))
  assert.throws(() => parseEvidenceFile({ ...exportFile, chainId: 1 }))
  assert.throws(() => parseEvidenceFile({ ...exportFile, vault: '0x' + '11'.repeat(20) }))
})

test('證據檔：單筆簽名壞掉只標示那一筆，不讓整個檔案失敗', () => {
  const good = bundle()
  const bad = { ...bundle(), macaroonId: '0x' + 'cd'.repeat(32), userSignature: '0x1234' }
  const { evidences } = parseEvidenceFile([good, bad])
  assert.equal(evidences[0].problem, null)
  assert.ok(evidences[0].item)
  assert.ok(evidences[1].problem)
  assert.equal(evidences[1].item, null)
  assert.equal(classifyEvidence(evidences[1], timing(0), false).state, 'invalid')
})

test('toSettlementItem：沒有已簽名的回報時回傳 null；回報的憑證編號不同時拋出', () => {
  assert.equal(toSettlementItem({ ...bundle(), report: null }), null)
  assert.equal(toSettlementItem({ ...bundle(), providerSignature: null }), null)
  const other = bundle()
  other.report = { ...other.report, macaroonId: '0x' + 'ee'.repeat(32) }
  assert.throws(() => toSettlementItem(other))
})

test('normalizeSignature：v 0／1 轉 27／28，接受 compact，拒絕其他長度', () => {
  const r = 'aa'.repeat(32)
  const s = '11'.repeat(32)
  assert.equal(normalizeSignature(`0x${r}${s}00`), `0x${r}${s}1b`)
  assert.equal(normalizeSignature(`0x${r}${s}1c`), `0x${r}${s}1c`)
  assert.equal(normalizeSignature(`0x${r}${s}`), `0x${r}${s}1b`)
  assert.throws(() => normalizeSignature('0x1234'))
  assert.throws(() => normalizeSignature(null))
})

test('期限與階段：邊界與合約相同（等於 E＋GRACE 仍是階段一，等於期限仍可結算）', () => {
  const phase2At = E + GRACE
  const deadline = phase2At + WINDOW
  const state = (now, over, settled = false) => classifyEvidence(evidence(over), timing(now), settled).state
  assert.equal(state(E - BigInt(1), { hasAttestation: true }), 'ready-phase1')
  assert.equal(state(phase2At, { hasAttestation: true }), 'ready-phase1')
  assert.equal(state(phase2At), 'waiting')
  assert.equal(state(phase2At + BigInt(1)), 'ready-phase2')
  assert.equal(state(deadline), 'ready-phase2')
  assert.equal(state(deadline + BigInt(1)), 'deadline-passed')
  assert.equal(state(deadline + BigInt(1), { hasAttestation: true }), 'deadline-passed')
  const status = classifyEvidence(evidence(), timing(0), false)
  assert.equal(status.phase2At, phase2At)
  assert.equal(status.deadline, deadline)
})

test('期限與階段：已結算、用量 0、沒有回報、讀不到鏈上狀態都不能送出', () => {
  const state = (over, settled, t = timing(0)) => classifyEvidence(evidence(over), t, settled).state
  assert.equal(state({ hasAttestation: true }, true), 'settled')
  assert.equal(state({ amount: BigInt(0) }, false), 'zero')
  assert.equal(state({ item: null, amount: null }, false), 'no-report')
  // 讀不到不等於未結算（AGENTS：未知不可當成確定的結果）
  assert.equal(state({ hasAttestation: true }, null), 'unknown')
  assert.equal(state({ hasAttestation: true }, false, null), 'unknown')
  for (const s of ['settled', 'zero', 'no-report', 'unknown', 'invalid', 'waiting', 'deadline-passed']) assert.equal(isReady(s), false)
  assert.equal(isReady('ready-phase1'), true)
  assert.equal(isReady('ready-phase2'), true)
})

test('分批：不超過位元組上限，順序不變；單筆超過上限時仍自成一批', () => {
  const size = (x) => x
  assert.deepEqual(planBatches([40, 40, 40, 40], size, 100), [[40, 40], [40, 40]])
  assert.deepEqual(planBatches([150, 10], size, 100), [[150], [10]])
  assert.deepEqual(planBatches([], size, 100), [])
  const sorted = [{ expiresAt: BigInt(3) }, { expiresAt: BigInt(1) }, { expiresAt: BigInt(2) }].sort(byExpiry)
  assert.deepEqual(sorted.map((x) => x.expiresAt), [BigInt(1), BigInt(2), BigInt(3)])
})

test('mapLimit：同時數量不超過上限，單項失敗為 null', async () => {
  let active = 0
  let peak = 0
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (x) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 2))
    active -= 1
    if (x === 3) throw new Error('rpc')
    return x * 2
  })
  assert.deepEqual(out, [2, 4, null, 8, 10, 12])
  assert.ok(peak <= 2)
})

test('ABI：postSettlement 與事件的欄位順序和合約產生的 ABI 相同', () => {
  const strip = (x) => (Array.isArray(x) ? x.map(strip) : { name: x.name, type: x.type, ...(x.indexed !== undefined ? { indexed: x.indexed } : {}), ...(x.components ? { components: strip(x.components) } : {}) })
  const generated = readJson('Backend/src/chain/abis.generated.json').Vault
  for (const name of ['postSettlement', 'SettlementItemApplied', 'SettlementItemRejected']) {
    const a = VAULT_ABI.find((x) => x.name === name)
    const b = generated.find((x) => x.name === name)
    assert.deepEqual(strip(a.inputs).map((x) => ({ indexed: false, ...x })), strip(b.inputs).map((x) => ({ indexed: false, ...x })), name)
  }
})

test('拒絕原因：代碼與 Vault.sol 的 R_* 常數相同，每個都有專屬說明', () => {
  const source = readFileSync(path.join(repo, 'foundry/src/Vault.sol'), 'utf8')
  const codes = [...source.matchAll(/uint8 internal constant R_\w+ = (\d+);/g)].map((m) => Number(m[1]))
  assert.deepEqual(codes, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
  const texts = codes.map(rejectReasonText)
  assert.equal(new Set(texts).size, codes.length)
  assert.match(rejectReasonText(99), /99/)
})

const backendReady = existsSync(path.join(repo, 'Backend/node_modules/ethers'))
test('跨語言：同一份證據編碼出的 calldata 與 SDK（ethers）相同', { skip: backendReady ? false : '需要 Backend/node_modules' }, () => {
  const require = createRequire(path.join(repo, 'Backend/package.json'))
  const { ethers } = require('ethers')
  const sdk = require(path.join(repo, 'Backend/sdk/common/credential.js'))
  const generated = readJson('Backend/src/chain/abis.generated.json').Vault
  const iface = new ethers.Interface(generated)
  let compared = 0
  for (const row of exportFile.items) {
    if (!row.evidence.report || !row.evidence.providerSignature) continue
    const ours = encodeFunctionData({ abi: VAULT_ABI, functionName: 'postSettlement', args: [[toSettlementItem(row.evidence)]] })
    const theirs = iface.encodeFunctionData('postSettlement', [[sdk.toSettlementItem(row.evidence)]])
    assert.equal(ours, theirs)
    compared += 1
  }
  assert.ok(compared > 0)
})
