// 代理錢包頁（/agents）的純函式：政策檔驗證（與 Backend/examples/agent-mcp 讀同一組範例）、
// 代理清單與匯入檢查、localStorage 不可用時不拋錯、等待帳本反映。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  MAX_AGENTS,
  MAX_LABEL,
  addAgent,
  agentImportMessage,
  agentsStorageKey,
  attachPolicy,
  browserStorage,
  buildPolicy,
  checksumOrNull,
  defaultPolicyForm,
  ethToWei,
  exportAgents,
  depositApplied,
  mergeAgents,
  parseAgentAddress,
  parseAgentBackup,
  parseAgentProfile,
  parsePolicyText,
  policyIssueMessage,
  policySummary,
  policyToForm,
  readAgents,
  removeAgent,
  sanitizeLabel,
  serializePolicy,
  usdcToUnits,
  validatePolicy,
  waitForLedger,
  writeAgents,
} from '../agents.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(here, '..', '..', '..', 'Backend', 'examples', 'agent-mcp', 'fixtures', 'policy')

const VAULT = '0x5FbDB2315678afecb367f032d93F642f64180aa3'
const SCOPE = { chainId: 84532, vault: VAULT.toLowerCase() }
const A1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const A2 = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
const A3 = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'

const readFixture = (f) => readFileSync(path.join(FIXTURES, f), 'utf8')
const manifest = () => JSON.parse(readFixture('manifest.json'))
const fixturePolicy = (f) => parsePolicyText(readFixture(f)).policy

// ── 政策檔：與後端共用的範例 ─────────────────────────────────────────────

test('共用的範例資料夾存在，manifest 與資料夾一致', () => {
  assert.ok(existsSync(FIXTURES), `missing ${FIXTURES}`)
  const m = manifest()
  const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json') && f !== 'manifest.json').sort()
  assert.deepEqual([...m.valid, ...Object.keys(m.invalid)].sort(), files)
  assert.ok(m.valid.length >= 7 && Object.keys(m.invalid).length >= 39)
})

test('合法的範例都接受；不合法的都拒絕，而且錯誤的 path、代碼與順序都與後端相同', () => {
  const m = manifest()
  for (const f of m.valid) {
    const r = parsePolicyText(readFixture(f))
    assert.equal(r.ok, true, `${f}: ${r.ok ? '' : JSON.stringify(r.errors)}`)
  }
  for (const [f, expected] of Object.entries(m.invalid)) {
    const r = parsePolicyText(readFixture(f))
    assert.equal(r.ok, false, `${f} must be rejected`)
    assert.deepEqual(r.errors, expected, f)
  }
})

test('補上預設值後的結果與後端相同（位址是 checksum、重複的位址只留一個）', () => {
  for (const [f, expected] of Object.entries(manifest().normalized)) assert.deepEqual(fixturePolicy(f), expected, f)
  assert.deepEqual(fixturePolicy('valid-full.json'), fixturePolicy('valid-minimal.json'))
})

test('JSON 本身不合法、不是物件、帶有 __proto__ 的檔案都拒絕；驗證不修改輸入', () => {
  assert.deepEqual(parsePolicyText('{not json').errors, [{ path: '', code: 'invalid_json' }])
  assert.deepEqual(parsePolicyText('').errors, [{ path: '', code: 'invalid_json' }])
  assert.deepEqual(parsePolicyText('null').errors, [{ path: '', code: 'wrong_type' }])
  assert.deepEqual(parsePolicyText('[]').errors, [{ path: '', code: 'wrong_type' }])
  const r = parsePolicyText(`{"version":1,"deployment":{"chainId":1,"vault":"${VAULT}"},"__proto__":{"polluted":true}}`)
  assert.deepEqual(r.errors, [{ path: '__proto__', code: 'unknown_field' }])
  assert.equal({}.polluted, undefined)
  const input = JSON.parse(readFixture('valid-allowlist.json'))
  const copy = JSON.parse(JSON.stringify(input))
  validatePolicy(input)
  assert.deepEqual(input, copy)
})

test('位址：大小寫混用時 checksum 必須正確；全小寫與全大寫的字母不檢查；零位址與格式不對都拒絕', () => {
  assert.equal(checksumOrNull(A1), A1)
  assert.equal(checksumOrNull(A1.toLowerCase()), A1)
  assert.equal(checksumOrNull(`0x${A1.slice(2).toUpperCase()}`), A1, 'all-uppercase letters are accepted, like ethers.isAddress')
  assert.equal(checksumOrNull('0x70997970c51812dc3A010C7d01b50e0d17dc79C8'), null, 'a wrong mixed-case checksum')
  for (const v of ['0x' + '0'.repeat(40), '0x1234', A1.slice(2), `${A1}00`, 5, null, undefined, 'XE7338O073KYGTWWZN0F2WZ0R8PX5ZPPZS', '0xZZ997970C51812dc3A010C7d01b50e0d17dc79C8']) {
    assert.equal(checksumOrNull(v), null, String(v))
  }
})

// ── 政策表單 ─────────────────────────────────────────────────────────────

const deployment = { chainId: 84532, vault: VAULT }

test('表單的預設值產出與預設政策檔相同的內容（USDC 小數存成最小單位字串）', () => {
  const r = buildPolicy(defaultPolicyForm(), deployment)
  assert.equal(r.ok, true, r.ok ? '' : JSON.stringify(r.errors))
  assert.deepEqual(r.policy, fixturePolicy('valid-full.json'))
  assert.equal(r.policy.perCall.maxPrice, '1000000')
  assert.equal(r.policy.topUp.maxFee, '100000')
  const text = serializePolicy(r.policy)
  assert.ok(text.endsWith('}\n'))
  assert.deepEqual(parsePolicyText(text).policy, r.policy)
})

test('表單：小數、位址清單、補充方式；格式錯誤時回報對應的欄位，不產出檔案', () => {
  const form = { ...defaultPolicyForm(), maxPrice: '0.05', maxCap: '0.5', callsPerSession: '10', maxSpend: '3.25', allow: `${A1.toLowerCase()}\n${A2}, ${A1}`, minStake: '100' }
  const r = buildPolicy(form, deployment)
  assert.equal(r.ok, true, r.ok ? '' : JSON.stringify(r.errors))
  assert.deepEqual([r.policy.perCall.maxPrice, r.policy.session.maxCap, r.policy.daily.maxSpend, r.policy.providers.minStake], ['50000', '500000', '3250000', '100000000'])
  assert.deepEqual(r.policy.providers.allow, [A1, A2])

  const zap = buildPolicy({ ...defaultPolicyForm(), mode: 'zap-deposit', ethAmount: '0.001', minUsdcOut: '1.9', slippageBps: '50' }, deployment)
  assert.equal(zap.ok, true)
  assert.deepEqual([zap.policy.topUp.ethAmount, zap.policy.topUp.minUsdcOut], ['1000000000000000', '1900000'])

  const bad = buildPolicy({ ...defaultPolicyForm(), maxPrice: '1.1234567', callsPerSession: '1.5', ttlSeconds: '', maxSpend: '-1', ethAmount: 'abc' }, deployment)
  assert.equal(bad.ok, false)
  assert.deepEqual(
    bad.errors.map((e) => e.path),
    ['perCall.maxPrice', 'session.callsPerSession', 'session.ttlSeconds', 'daily.maxSpend', 'topUp.ethAmount']
  )
  // 格式都對時才做一致性與範圍檢查（與後端相同的規則）
  const range = buildPolicy({ ...defaultPolicyForm(), ttlSeconds: '30', allow: 'nope' }, deployment)
  assert.deepEqual(range.errors, [{ path: 'session.ttlSeconds', code: 'out_of_range' }, { path: 'providers.allow[0]', code: 'invalid_address' }])
  assert.deepEqual(buildPolicy({ ...defaultPolicyForm(), maxPrice: '6' }, deployment).errors, [{ path: 'session.maxCap', code: 'inconsistent' }])
  assert.deepEqual(buildPolicy({ ...defaultPolicyForm(), mode: 'zap-deposit' }, deployment).errors.map((e) => e.path), ['topUp.ethAmount', 'topUp.minUsdcOut'])
  assert.deepEqual(buildPolicy({ ...defaultPolicyForm(), mode: 'gasless-deposit', topUpAmount: '11', topUpMaxAmount: '10' }, deployment).errors, [{ path: 'topUp.amount', code: 'inconsistent' }])
  assert.deepEqual(buildPolicy({ ...defaultPolicyForm(), mode: 'gasless-burn', topUpMaxAmount: '20' }, deployment).errors, [{ path: 'topUp.maxAmount', code: 'inconsistent' }])
  assert.deepEqual(buildPolicy(defaultPolicyForm(), { chainId: 0, vault: VAULT }).errors, [{ path: 'deployment.chainId', code: 'out_of_range' }])
})

test('金額與 ETH 的小數轉換：位數上限、格式與邊界', () => {
  assert.equal(usdcToUnits('1'), '1000000')
  assert.equal(usdcToUnits('0.000001'), '1')
  assert.equal(usdcToUnits('12.5'), '12500000')
  assert.equal(usdcToUnits('0'), '0')
  assert.equal(usdcToUnits(' 3 '), '3000000')
  assert.equal(usdcToUnits('1.'), '1000000')
  for (const v of ['', '.', '-1', '1e6', '1,5', '0.0000001', '1234567890123456', 'x']) assert.equal(usdcToUnits(v), null, v)
  assert.equal(ethToWei('1'), '1000000000000000000')
  assert.equal(ethToWei('0.000000000000000001'), '1')
  assert.equal(ethToWei('0.0000000000000000001'), null)
  assert.equal(ethToWei(''), null)
})

test('已附的政策能還原成表單，再產出同一份政策', () => {
  for (const f of ['valid-full.json', 'valid-allowlist.json', 'valid-gasless.json', 'valid-zap.json', 'valid-limits.json']) {
    const policy = fixturePolicy(f)
    const r = buildPolicy(policyToForm(policy), policy.deployment)
    assert.equal(r.ok, true, `${f}: ${r.ok ? '' : JSON.stringify(r.errors)}`)
    assert.deepEqual(r.policy, policy, f)
  }
})

test('錯誤訊息：每個代碼都有說明，不顯示原始代碼', () => {
  const codes = ['invalid_json', 'unknown_field', 'missing', 'wrong_type', 'unsupported_version', 'invalid_amount', 'invalid_integer', 'out_of_range', 'invalid_address', 'invalid_value', 'required_for_mode', 'inconsistent']
  for (const code of codes) {
    const text = policyIssueMessage({ path: 'daily.maxSpend', code })
    assert.ok(text.length > 4 && !text.includes(code), `${code}: ${text}`)
  }
  for (const issues of Object.values(manifest().invalid)) {
    for (const issue of issues) assert.ok(!policyIssueMessage(issue).includes(`: ${issue.code}`), JSON.stringify(issue))
  }
  assert.match(policyIssueMessage({ path: 'providers.allow[3]', code: 'invalid_address' }), /供應商允許清單/)
})

test('政策摘要', () => {
  const lines = policySummary(fixturePolicy('valid-gasless.json'))
  const by = Object.fromEntries(lines.map((l) => [l.label, l.value]))
  assert.equal(by['單次呼叫價格上限'], '0.5 USDC')
  assert.match(by['自動補充'], /gasless-deposit/)
  assert.equal(policySummary(fixturePolicy('valid-minimal.json')).find((l) => l.label === '自動補充').value, '關閉')
})

// ── 代理清單 ─────────────────────────────────────────────────────────────

test('名稱：去掉控制字元、修剪空白、最多 40 個字（不切斷代理對）', () => {
  assert.equal(sanitizeLabel('  my agent  '), 'my agent')
  assert.equal(sanitizeLabel('a\u0000b\nc\rd\te\u007ff\u2028g'), 'abcdefg')
  assert.equal(Array.from(sanitizeLabel('x'.repeat(100))).length, MAX_LABEL)
  const emoji = '😀'.repeat(60)
  assert.equal(Array.from(sanitizeLabel(emoji)).length, MAX_LABEL)
  assert.ok(!sanitizeLabel(emoji).includes('\uFFFD'))
  assert.equal(sanitizeLabel(undefined), '')
  assert.equal(sanitizeLabel(12), '')
})

test('貼上地址：checksum 驗證，回傳 checksum 位址', () => {
  assert.deepEqual(parseAgentAddress(` ${A1.toLowerCase()} `), { ok: true, address: A1 })
  assert.deepEqual(parseAgentAddress('0x70997970c51812dc3A010C7d01b50e0d17dc79C8'), { ok: false, reason: 'bad_address' })
  assert.deepEqual(parseAgentAddress('vitalik.eth'), { ok: false, reason: 'bad_address' })
  assert.deepEqual(parseAgentAddress(''), { ok: false, reason: 'bad_address' })
})

const profile = (o = {}) => JSON.stringify({ version: 1, address: A1, chainId: 84532, vault: VAULT, label: 'research bot', ...o })

test('匯入代理設定檔：chainId 與 vault 必須等於目前的部署；說明拒絕的原因', () => {
  assert.deepEqual(parseAgentProfile(profile(), SCOPE), { ok: true, entry: { address: A1, label: 'research bot' } })
  assert.equal(parseAgentProfile(profile({ address: A1.toLowerCase(), vault: VAULT.toLowerCase() }), SCOPE).entry.address, A1)

  const wrongChain = parseAgentProfile(profile({ chainId: 1 }), SCOPE)
  assert.deepEqual([wrongChain.ok, wrongChain.reason, wrongChain.detail], [false, 'wrong_chain', '1,84532'])
  assert.match(agentImportMessage(wrongChain.reason, wrongChain.detail), /chainId 1.*84532/)
  assert.equal(parseAgentProfile(profile({ chainId: '84532' }), SCOPE).reason, 'wrong_chain')
  assert.deepEqual(parseAgentProfile(profile({ vault: A2 }), SCOPE), { ok: false, reason: 'wrong_vault' })
  assert.deepEqual(parseAgentProfile(profile({ vault: undefined }), SCOPE), { ok: false, reason: 'wrong_vault' })
  assert.deepEqual(parseAgentProfile(profile({ address: '0x1234' }), SCOPE), { ok: false, reason: 'bad_address' })
  assert.deepEqual(parseAgentProfile(profile({ address: '0x70997970c51812dc3A010C7d01b50e0d17dc79C8' }), SCOPE), { ok: false, reason: 'bad_address' })
  assert.deepEqual(parseAgentProfile(profile({ version: 2 }), SCOPE), { ok: false, reason: 'bad_version' })
  assert.deepEqual(parseAgentProfile('not json', SCOPE), { ok: false, reason: 'invalid_json' })
  assert.deepEqual(parseAgentProfile('[]', SCOPE), { ok: false, reason: 'not_object' })
  assert.deepEqual(parseAgentProfile('null', SCOPE), { ok: false, reason: 'not_object' })
  for (const reason of ['invalid_json', 'not_object', 'bad_version', 'bad_address', 'wrong_vault', 'bad_policy', 'policy_deployment', 'bad_label', 'empty', 'duplicate', 'full']) {
    assert.ok(agentImportMessage(reason).length > 4 && !agentImportMessage(reason).includes(reason), reason)
  }
})

test('匯入設定檔：名稱超長或含控制字元時修剪；沒有名稱時用預設；多餘的欄位（包含私鑰）被丟棄，不保存', () => {
  const long = parseAgentProfile(profile({ label: `${'長'.repeat(100)}\u0000\n` }), SCOPE)
  assert.equal(Array.from(long.entry.label).length, MAX_LABEL)
  assert.ok(!/[\u0000-\u001f]/.test(long.entry.label))
  assert.equal(parseAgentProfile(profile({ label: undefined }), SCOPE).entry.label, '代理')
  assert.equal(parseAgentProfile(profile({ label: '   ' }), SCOPE).entry.label, '代理')
  const secret = parseAgentProfile(profile({ privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', note: 'x' }), SCOPE)
  assert.equal(secret.ok, true)
  assert.deepEqual(Object.keys(secret.entry).sort(), ['address', 'label'])
})

test('設定檔可以附政策：合法的保存；不合法或屬於另一個部署的拒絕', () => {
  const policy = fixturePolicy('valid-gasless.json')
  const withPolicy = parseAgentProfile(profile({ policy }), SCOPE)
  assert.equal(withPolicy.ok, true)
  assert.deepEqual(withPolicy.entry.policy, policy)
  assert.deepEqual(parseAgentProfile(profile({ policy: { ...policy, version: 2 } }), SCOPE), { ok: false, reason: 'bad_policy' })
  assert.deepEqual(parseAgentProfile(profile({ policy: { ...policy, deployment: { chainId: 84532, vault: A2 } } }), SCOPE), { ok: false, reason: 'policy_deployment' })
})

test('清單：新增、重複（大小寫不同也算）、上限、移除、附上與移除政策', () => {
  const entry = (address, label = 'x') => ({ address, label, addedAt: 1 })
  const r = addAgent([], entry(A1))
  assert.equal(r.ok, true)
  assert.deepEqual(addAgent(r.list, entry(A1.toLowerCase())), { ok: false, reason: 'duplicate' })
  const full = Array.from({ length: MAX_AGENTS }, (_, i) => entry(`0x${(i + 1).toString(16).padStart(40, '0')}`))
  assert.deepEqual(addAgent(full, entry(A2)), { ok: false, reason: 'full' })
  assert.deepEqual(removeAgent([entry(A1), entry(A2)], A1.toLowerCase()).map((a) => a.address), [A2])

  const policy = fixturePolicy('valid-minimal.json')
  const attached = attachPolicy([entry(A1), entry(A2)], A2, policy)
  assert.equal(attached[0].policy, undefined)
  assert.deepEqual(attached[1].policy, policy)
  assert.equal('policy' in attachPolicy(attached, A2, null)[1], false)
})

function memoryStorage(initial = {}) {
  const data = { ...initial }
  return { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => void (data[k] = String(v)), data }
}

test('localStorage：以部署為範圍的鍵；寫入後讀得回來；壞掉的內容與項目被略過', () => {
  const key = agentsStorageKey({ chainId: 84532, vault: VAULT })
  assert.equal(key, `x402:agents:84532:${VAULT.toLowerCase()}`)
  assert.notEqual(agentsStorageKey({ chainId: 31337, vault: VAULT }), key)
  assert.notEqual(agentsStorageKey({ chainId: 84532, vault: A2 }), key)

  const storage = memoryStorage()
  assert.deepEqual(readAgents(storage, SCOPE), { agents: [], available: true })
  const list = [{ address: A1, label: 'a', addedAt: 5 }, { address: A2, label: 'b', addedAt: 6 }]
  assert.equal(writeAgents(storage, SCOPE, list), true)
  assert.deepEqual(readAgents(storage, SCOPE).agents, list)
  assert.deepEqual(readAgents(storage, { chainId: 31337, vault: VAULT }).agents, [], 'another deployment has its own list')

  const policy = fixturePolicy('valid-minimal.json')
  const messy = memoryStorage({
    [key]: JSON.stringify([
      { address: A1.toLowerCase(), label: 'a\u0000'.repeat(30), addedAt: 'x' },
      { address: 'nope', label: 'bad' },
      { address: A1, label: 'duplicate' },
      null,
      { address: A3, label: 'with policy', addedAt: 1, policy },
      { address: A2, label: 'broken policy', addedAt: 1, policy: { version: 9 } },
    ]),
  })
  const read = readAgents(messy, SCOPE).agents
  assert.deepEqual(read.map((a) => a.address), [A1, A3, A2])
  assert.equal(read[0].addedAt, 0)
  assert.ok(!/[\u0000-\u001f]/.test(read[0].label) && Array.from(read[0].label).length <= MAX_LABEL)
  assert.deepEqual(read[1].policy, policy)
  assert.equal(read[2].policy, undefined, 'a broken policy is dropped, the agent stays')
  assert.equal(readAgents(memoryStorage({ [key]: '{not json' }), SCOPE).agents.length, 0)
  assert.equal(readAgents(memoryStorage({ [key]: '{"a":1}' }), SCOPE).agents.length, 0)
})

test('localStorage 不可用時不拋錯：讀回空清單並標示不可用，寫入回傳 false', () => {
  assert.equal(browserStorage(), null, 'no window in node')
  assert.deepEqual(readAgents(null, SCOPE), { agents: [], available: false })
  assert.equal(writeAgents(null, SCOPE, [{ address: A1, label: 'a', addedAt: 1 }]), false)
  const blocked = {
    getItem() {
      throw new Error('SecurityError: access denied')
    },
    setItem() {
      throw new Error('QuotaExceededError')
    },
  }
  assert.deepEqual(readAgents(blocked, SCOPE), { agents: [], available: false })
  assert.equal(writeAgents(blocked, SCOPE, [{ address: A1, label: 'a', addedAt: 1 }]), false)
})

test('備份：匯出再匯入得到同一份清單；鏈或 Vault 不同的備份拒絕；壞掉的項目略過並回報筆數', () => {
  const policy = fixturePolicy('valid-allowlist.json')
  const list = [{ address: A1, label: 'a', addedAt: 1, policy }, { address: A2, label: 'b', addedAt: 2 }]
  const text = exportAgents(list, SCOPE)
  const back = parseAgentBackup(text, SCOPE)
  assert.equal(back.ok, true)
  assert.deepEqual(back.agents, list)
  assert.equal(back.skipped, 0)
  assert.ok(!/private|secret|mnemonic/i.test(text))

  const other = parseAgentBackup(text, { chainId: 31337, vault: VAULT })
  assert.deepEqual([other.ok, other.reason], [false, 'wrong_chain'])
  assert.deepEqual(parseAgentBackup(text, { chainId: 84532, vault: A2 }), { ok: false, reason: 'wrong_vault' })
  assert.deepEqual(parseAgentBackup('x', SCOPE), { ok: false, reason: 'invalid_json' })
  assert.deepEqual(parseAgentBackup('{"agents":[]}', SCOPE), { ok: false, reason: 'not_object' })
  assert.deepEqual(parseAgentBackup(JSON.stringify({ version: 2, kind: 'settle402-agents', chainId: 84532, vault: VAULT, agents: [] }), SCOPE), { ok: false, reason: 'bad_version' })
  const messy = JSON.parse(text)
  messy.agents.push({ address: 'bad', label: 'x' }, { address: A1.toLowerCase(), label: 'dup' })
  const skipped = parseAgentBackup(JSON.stringify(messy), SCOPE)
  assert.deepEqual([skipped.ok, skipped.agents.length, skipped.skipped], [true, 2, 2])
  assert.deepEqual(parseAgentBackup(JSON.stringify({ ...messy, agents: [{ address: 'bad' }] }), SCOPE), { ok: false, reason: 'empty' })

  const merged = mergeAgents([{ address: A2, label: 'mine', addedAt: 9 }], back.agents)
  assert.deepEqual([merged.added, merged.duplicates, merged.overflow], [1, 1, 0])
  assert.equal(merged.list.find((a) => a.address === A2).label, 'mine', 'the existing entry wins')
  const crowded = Array.from({ length: MAX_AGENTS }, (_, i) => ({ address: `0x${(i + 1).toString(16).padStart(40, '0')}`, label: 'x', addedAt: 1 }))
  assert.equal(mergeAgents(crowded, back.agents).overflow, 2)
})

// ── 等待 Gateway 帳本反映（以代理的鏈上活動裡出現這筆入金的交易雜湊為準）──────────

function fakeClock() {
  const c = { t: 0 }
  return { now: () => c.t, sleep: async (ms) => void (c.t += ms), clock: c }
}

const HASH = '0x' + 'ab'.repeat(32)
const row = (o = {}) => ({ txHash: HASH, type: 'DEPOSIT', status: 'SUCCESS', userAddress: A1, ...o })

test('depositApplied：同一個交易雜湊（不分大小寫）、入金、受益人是這個代理、狀態 SUCCESS 才算已套用', () => {
  assert.equal(depositApplied([row()], HASH, A1), true)
  assert.equal(depositApplied([row({ txHash: HASH.toUpperCase().replace('0X', '0x') })], HASH, A1), true)
  assert.equal(depositApplied([row()], HASH.toUpperCase().replace('0X', '0x'), A1.toLowerCase()), true)
  for (const patch of [{ txHash: '0x' + 'cd'.repeat(32) }, { txHash: null }, { type: 'SETTLEMENT_ITEM' }, { type: 'USER_WITHDRAW' }, { status: 'PENDING' }, { status: 'CONFIRMING' }, { userAddress: A2 }, { userAddress: null }]) {
    assert.equal(depositApplied([row(patch)], HASH, A1), false, JSON.stringify(patch))
  }
  assert.equal(depositApplied([], HASH, A1), false)
})

test('代理同時有結算使總額減少時不影響判斷：只看這筆入金的交易雜湊，不看餘額', () => {
  // 入金 2 USDC 的同時，代理有一筆 1.25 USDC 的結算扣款與一筆出金：總額不增反減，但入金的那一列在，就是已反映
  const list = [
    { txHash: '0x' + '11'.repeat(32), type: 'SETTLEMENT_ITEM', status: 'SUCCESS', userAddress: A1 },
    { txHash: '0x' + '22'.repeat(32), type: 'USER_WITHDRAW', status: 'SUCCESS', userAddress: A1 },
    row(),
  ]
  assert.equal(depositApplied(list, HASH, A1), true)
  // 反過來：只有別的活動（餘額可能因別的入金而增加）、沒有這筆，就不算
  assert.equal(depositApplied([row({ txHash: '0x' + '33'.repeat(32) }), list[0]], HASH, A1), false)
})

test('等待帳本反映：找到入金的交易雜湊才算反映；先看到 PENDING 或別的活動不算；逾時回傳 false（不是失敗）；讀取失敗繼續等', async () => {
  let calls = 0
  const clock = fakeClock()
  const reflected = await waitForLedger({
    read: async () => {
      calls++
      if (calls === 1) return [{ txHash: '0x' + '11'.repeat(32), type: 'SETTLEMENT_ITEM', status: 'SUCCESS', userAddress: A1 }] // 別的活動
      if (calls === 2) throw new Error('Gateway down')
      if (calls === 3) return [row({ status: 'PENDING' })]
      return [row()]
    },
    txHash: HASH,
    agent: A1,
    now: clock.now,
    sleep: clock.sleep,
    intervalMs: 1000,
  })
  assert.deepEqual([reflected, calls, clock.clock.t], [true, 4, 3000])

  const slow = fakeClock()
  const never = await waitForLedger({ read: async () => [row({ txHash: '0x' + '44'.repeat(32) })], txHash: HASH, agent: A1, timeoutMs: 10_000, intervalMs: 4000, now: slow.now, sleep: slow.sleep })
  assert.equal(never, false)
  assert.ok(slow.clock.t >= 10_000 && slow.clock.t < 20_000)

  const fast = fakeClock()
  assert.equal(await waitForLedger({ read: async () => [row()], txHash: HASH, agent: A1, now: fast.now, sleep: fast.sleep }), true)
  assert.equal(fast.clock.t, 0)

  const down = fakeClock()
  const read = async () => {
    throw new Error('x')
  }
  assert.equal(await waitForLedger({ read, txHash: HASH, agent: A1, timeoutMs: 5000, intervalMs: 1000, now: down.now, sleep: down.sleep }), false)
})
