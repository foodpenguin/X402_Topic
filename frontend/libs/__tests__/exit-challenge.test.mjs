import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decodeFunctionData, encodeFunctionData } from 'viem'
import { EXIT_MANAGER_ABI } from '../contracts.ts'
import { accountsOf, challengeArgs, classifyChallenge, EXIT_STATUS_ACTIVE, groupByAccount, settleDeadlineOf } from '../exit-challenge.ts'
import { parseEvidenceFile } from '../self-settle.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')
const exportFile = JSON.parse(readFileSync(path.join(repo, 'Backend/test/fixtures/evidence-export-v1.json'), 'utf8'))

const CHAIN = 84532
const GRACE = BigInt(7200)
const WINDOW = BigInt(7200)
const parsed = parseEvidenceFile(exportFile)
const base = parsed.evidences[0]
const E = base.lock.auth.expiresAt
const DEADLINE = E + GRACE + WINDOW
const timing = (now) => ({ now: BigInt(now), grace: GRACE, selfWindow: WINDOW })
const exit = (over = {}) => ({ exitId: BigInt(7), status: EXIT_STATUS_ACTIVE, claimableAt: DEADLINE, amount: BigInt(5_000_000), ...over })
const withLock = (over) => ({ ...base, lock: { ...base.lock, auth: { ...base.lock.auth, ...over } } })
const state = (e, t, x, settled = false, challenged = false) => classifyChallenge(e, CHAIN, t, x, settled, challenged).state

test('證據檔的每一筆都解析出挑戰用的授權與簽名，沒有用量回報的也有', () => {
  assert.equal(parsed.evidences.length, exportFile.items.length)
  for (const e of parsed.evidences) {
    assert.ok(e.lock, `${e.macaroonId} 應有 lock`)
    assert.equal(e.lock.auth.macaroonId.toLowerCase(), e.macaroonId.toLowerCase())
    assert.equal(e.lock.userSig.length, 132)
    assert.equal(e.lock.lockAttestation.length, 132)
  }
  assert.ok(parsed.evidences.some((e) => e.item === null && e.lock !== null), '至少一筆沒有用量回報但可以挑戰')
})

test('簽名或授權格式有誤時 lock 為 null，判定為格式有誤', () => {
  const bad = structuredClone(exportFile)
  bad.items[0].evidence.userSignature = '0x1234'
  const e = parseEvidenceFile(bad).evidences[0]
  assert.equal(e.lock, null)
  assert.equal(state(e, timing(0), exit()), 'invalid')
})

test('結算期限與可領取時間的邊界和合約相同（期限 ≥ 可領取時間才能挑戰）', () => {
  assert.equal(settleDeadlineOf(base.lock, timing(0)), DEADLINE)
  assert.equal(state(base, timing(0), exit({ claimableAt: DEADLINE })), 'challengeable')
  assert.equal(state(base, timing(0), exit({ claimableAt: DEADLINE + BigInt(1) })), 'resolves-first')
  assert.equal(state(base, timing(0), exit({ claimableAt: DEADLINE - BigInt(1) })), 'challengeable')
})

test('挑戰期到可領取時間就結束（now ≥ claimableAt）', () => {
  assert.equal(state(base, timing(Number(DEADLINE) - 1), exit()), 'challengeable')
  assert.equal(state(base, timing(Number(DEADLINE)), exit()), 'period-ended')
})

test('沒有進行中的 Exit、已結算、已挑戰、上限為 0、其他鏈都不送', () => {
  for (const status of [0, 2, 3]) assert.equal(state(base, timing(0), exit({ status })), 'no-exit')
  assert.equal(state(base, timing(0), exit(), true), 'settled')
  assert.equal(state(base, timing(0), exit(), false, true), 'already')
  assert.equal(state(withLock({ maxCap: BigInt(0) }), timing(0), exit()), 'zero-cap')
  assert.equal(state(withLock({ chainId: BigInt(1) }), timing(0), exit()), 'wrong-chain')
})

test('expiresAt 超過 uint64 的授權不能挑戰（合約視為永遠無法結算）', () => {
  const huge = withLock({ expiresAt: BigInt('18446744073709551616') })
  assert.equal(settleDeadlineOf(huge.lock, timing(0)), null)
  assert.equal(state(huge, timing(0), exit()), 'resolves-first')
})

test('讀不到鏈上狀態時是「未知」，不是失敗也不是可挑戰', () => {
  assert.equal(state(base, null, exit()), 'unknown')
  assert.equal(state(base, timing(0), null), 'unknown')
  assert.equal(classifyChallenge(base, CHAIN, timing(0), exit(), null, false).state, 'unknown')
  assert.equal(classifyChallenge(base, CHAIN, timing(0), exit(), false, null).state, 'unknown')
})

test('依付款人分組、同一張憑證只留一筆、期限早的排前面', () => {
  const a = '0x00000000000000000000000000000000000000aa'
  const b = '0x00000000000000000000000000000000000000bB'
  const item = (user, id, expiresAt, maxCap) => ({ lock: { ...base.lock, auth: { ...base.lock.auth, user, macaroonId: id, expiresAt: BigInt(expiresAt), maxCap: BigInt(maxCap) } } })
  const id = (n) => '0x' + n.toString(16).padStart(64, '0')
  const groups = groupByAccount([item(a, id(1), 300, 1), item(b, id(2), 100, 2), item(a, id(3), 200, 4), item(a.toUpperCase().replace('0X', '0x'), id(1), 300, 1)])
  assert.equal(groups.length, 2)
  const ga = groups.find((g) => g.account.toLowerCase() === a)
  assert.deepEqual(ga.items.map((x) => x.lock.auth.macaroonId), [id(3), id(1)])
  assert.equal(ga.total, BigInt(5))
  assert.equal(accountsOf(parsed.evidences).length, new Set(exportFile.items.map((x) => x.evidence.authorization.user.toLowerCase())).size)
})

test('challenge 的參數以合約 ABI 編碼後可原樣解回', () => {
  const lock = base.lock
  const data = encodeFunctionData({ abi: EXIT_MANAGER_ABI, functionName: 'challenge', args: challengeArgs(lock.auth.user, [lock]) })
  const decoded = decodeFunctionData({ abi: EXIT_MANAGER_ABI, data })
  assert.equal(decoded.functionName, 'challenge')
  const [account, auths, userSigs, gatewaySigs] = decoded.args
  assert.equal(account.toLowerCase(), lock.auth.user.toLowerCase())
  assert.equal(auths[0].macaroonId, lock.auth.macaroonId)
  assert.equal(auths[0].maxCap, lock.auth.maxCap)
  assert.equal(userSigs[0], lock.userSig)
  assert.equal(gatewaySigs[0], lock.lockAttestation)
  // 函式選擇器與合約 challenge(address,(address,address,bytes32,uint256,uint256,uint256,uint256)[],bytes[],bytes[]) 相同
  assert.equal(data.slice(0, 10), encodeFunctionData({ abi: EXIT_MANAGER_ABI, functionName: 'challenge', args: [lock.auth.user, [], [], []] }).slice(0, 10))
})
