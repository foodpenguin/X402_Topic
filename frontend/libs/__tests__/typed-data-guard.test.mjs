import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { hashTypedData } from 'viem'
import { FlowError } from '../onchain.ts'
import { setCurrentLang } from '../i18n.ts'
import { authQueryTypedData, receiveAuthorizationTypedData, withdrawRequestTypedData } from '../protocol.ts'
import { expectationFor, guardTypedData, typedDataProblemMessage } from '../typed-data-guard.ts'

after(() => setCurrentLang('zh-TW'))

const VAULT = '0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5'
const OTHER_VAULT = '0x36317f633D2c500c1cD0F2be7C3Cc3dD6c2916A3'
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
const ROUTER = '0x1a906F440041be6FeD7e388470cBe1A279B7a5Df'
const ACCOUNT = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
const CHAIN = 84532
const CJK = /[㐀-鿿]/

const PIN = { chainId: CHAIN, vault: VAULT, exitManager: ROUTER, registry: ROUTER, dispute: ROUTER, depositRouter: ROUTER, quoter: null, weth: null, crosschain: null }

const usdcDomain = (over = {}) => ({ name: 'USDC', version: '2', chainId: CHAIN, verifyingContract: USDC, ...over })
const receive = (over = {}) =>
  receiveAuthorizationTypedData({
    usdcDomain: usdcDomain(over),
    from: ACCOUNT,
    router: ROUTER,
    value: BigInt(1_000_000),
    validAfter: BigInt(0),
    validBefore: BigInt(2_000_000_000),
    nonce: `0x${'ab'.repeat(32)}`,
  })
const withdraw = (vault = VAULT, chainId = CHAIN) => withdrawRequestTypedData({ chainId, vault, account: ACCOUNT, amount: BigInt(5_000_000), timestamp: 1_790_000_000 })
const authQuery = (vault = VAULT) => authQueryTypedData({ chainId: CHAIN, vault, account: ACCOUNT, macaroonId: '*', timestamp: 1_790_000_000 })

test('既有的四個簽名呼叫點使用的型別資料都通過（有釘選）：內容原樣回傳，簽名摘要不變', () => {
  for (const [td, extra] of [
    [receive(), { usdc: USDC }],
    [withdraw(), {}],
    [authQuery(), {}],
  ]) {
    const digest = hashTypedData(td)
    assert.equal(guardTypedData(td, extra, PIN), td, '回傳同一個物件')
    assert.equal(hashTypedData(td), digest)
  }
})

test('沒有釘選時只檢查結構：Vault 與部署鏈不核對，但呼叫端給的 USDC（流程已核對過的值）仍核對', () => {
  assert.doesNotThrow(() => guardTypedData(withdraw(OTHER_VAULT), {}, null))
  assert.doesNotThrow(() => guardTypedData(withdraw(OTHER_VAULT, 1), {}, null))
  assert.doesNotThrow(() => guardTypedData(authQuery(OTHER_VAULT), {}, null))
  assert.doesNotThrow(() => guardTypedData(receive(), {}, null))
  assert.deepEqual(expectationFor({}, null), {})
  assert.deepEqual(expectationFor({ chainId: 1, usdc: USDC }, null), { chainId: 1, usdc: USDC })
  assert.deepEqual(expectationFor({}, PIN), { vault: VAULT, chainId: CHAIN })
  assert.deepEqual(expectationFor({ chainId: 11155111 }, PIN), { vault: VAULT, chainId: 11155111 }, '呼叫端明確給的 chainId（來源鏈）優先')
})

test('有釘選時 Vault 或鏈不同就拒絕（X402 domain）', () => {
  assert.throws(() => guardTypedData(withdraw(OTHER_VAULT), {}, PIN), (e) => e instanceof FlowError)
  assert.throws(() => guardTypedData(authQuery(OTHER_VAULT), {}, PIN), (e) => e instanceof FlowError)
  assert.throws(() => guardTypedData(withdraw(VAULT, 1), {}, PIN), FlowError)
})

test('chainId 與 USDC 位址不符就拒絕（USDC domain 不看 Vault 釘選）', () => {
  assert.throws(() => guardTypedData(receive({ chainId: 1 }), { usdc: USDC }, PIN), FlowError)
  assert.throws(() => guardTypedData(receive({ verifyingContract: ROUTER }), { usdc: USDC }, PIN), FlowError)
  assert.throws(() => guardTypedData(receive(), { usdc: ROUTER }, null), FlowError)
  // 跨鏈的免 gas 入金：簽的是來源鏈的 USDC 授權，鏈與 USDC 都是來源鏈的，不受目標鏈釘選的 Vault 影響
  const sourceUsdc = '0xf08A50178dfcDe18524640EA6618a1f965821715'
  assert.doesNotThrow(() => guardTypedData(receive({ chainId: 11155111, verifyingContract: sourceUsdc }), { chainId: 11155111, usdc: sourceUsdc }, PIN))
})

test('不在白名單內的型別（Permit 等）、夾帶型別、欄位被改都拒絕，而且不會呼叫到簽名', () => {
  const permit = {
    domain: usdcDomain(),
    types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] },
    primaryType: 'Permit',
    message: { owner: ACCOUNT, spender: ROUTER, value: BigInt(1), nonce: BigInt(0), deadline: BigInt(2_000_000_000) },
  }
  assert.throws(() => guardTypedData(permit, {}, PIN), (e) => e instanceof FlowError && /Permit/.test(e.message))
  const td = withdraw()
  assert.throws(() => guardTypedData({ ...td, types: { ...td.types, Extra: [{ name: 'a', type: 'address' }] } }, {}, PIN), FlowError)
  assert.throws(() => guardTypedData({ ...td, types: { WithdrawRequest: [...td.types.WithdrawRequest].reverse() } }, {}, PIN), FlowError)
  assert.throws(() => guardTypedData({ ...td, types: { WithdrawRequest: [...td.types.WithdrawRequest, { name: 'spender', type: 'address' }] } }, {}, PIN), FlowError)
  assert.throws(() => guardTypedData(null, {}, PIN), FlowError)
})

test('拒絕的說明：每個原因在繁中與英文介面都有文字（英文不含中文）', () => {
  for (const code of ['type_not_allowed', 'extra_type', 'fields_mismatch', 'domain_mismatch', 'malformed', 'unknown_code']) {
    setCurrentLang('zh-TW')
    assert.ok(typedDataProblemMessage(code, 'Permit').length > 0)
    setCurrentLang('en')
    const text = typedDataProblemMessage(code, 'Permit')
    assert.ok(!CJK.test(text), `${code}: ${text}`)
  }
  setCurrentLang('en')
  assert.equal(typedDataProblemMessage('type_not_allowed', 'Permit'), 'Signing Permit is not allowed: the console only requests signature types from a fixed list. Nothing was signed.')
  setCurrentLang('zh-TW')
})

// ── 接線：每個 signTypedData 呼叫都要經過 guardTypedData ─────────────────────

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name !== '__tests__' && name !== 'node_modules') sources(full, out)
    } else if (/\.tsx?$/.test(name)) out.push(full)
  }
  return out
}

test('接線：前端每個 walletClient.signTypedData 呼叫的參數都包在 guardTypedData() 裡', () => {
  const found = []
  for (const dir of ['app', 'index_html', 'js', 'libs']) {
    for (const file of sources(path.join(root, dir))) {
      const text = readFileSync(file, 'utf8')
      // 只看真正的呼叫（`.signTypedData(` 或 `.signTypedData<`），註解與說明文字裡的字樣不算
      const re = /\.signTypedData\s*\(/g
      let m
      while ((m = re.exec(text)) !== null) {
        const lineStart = text.lastIndexOf(String.fromCharCode(10), m.index) + 1
        if (/^\s*(\*|\/\/)/.test(text.slice(lineStart, m.index))) continue
        // 這個呼叫的括號內容（到對應的右括號）
        let depth = 0
        let end = m.index + m[0].length - 1
        for (; end < text.length; end++) {
          if (text[end] === '(') depth++
          else if (text[end] === ')' && --depth === 0) break
        }
        const call = text.slice(m.index, end + 1)
        found.push({ file: path.relative(root, file), guarded: /guardTypedData\(/.test(call) })
      }
    }
  }
  assert.ok(found.length >= 4, `只找到 ${found.length} 個 signTypedData 呼叫`)
  assert.deepEqual(found.filter((f) => !f.guarded).map((f) => f.file), [])
})
