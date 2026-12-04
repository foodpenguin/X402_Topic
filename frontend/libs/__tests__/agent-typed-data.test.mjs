import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { domainSeparator, hashTypedData, recoverTypedDataAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  ALLOWED_PRIMARY_TYPES,
  TypedDataNotAllowedError,
  agentSigningContext,
  assertAllowedTypedData,
  checkLockAuthorization,
  checkSessionKeyGrant,
  lockAuthorizationTypedData,
  macaroonIdToBytes32,
  sessionKeyTypedData,
  transferWithAuthorizationTypedData,
} from '../agent-typed-data.ts'
import { authQueryTypedData, receiveAuthorizationTypedData, withdrawRequestTypedData } from '../protocol.ts'

// ── 與後端、SDK、Solidity 共用的固定向量（Backend/test/fixtures/agent-typed-data-vectors.json）──
// 後端與 SDK 的比對見 Backend/test/unit/agent-typed-data-vector.test.js；Solidity 端的 LockAuthorization digest
// 就是 foundry/test/X402TypesVector.t.sol 的 EXPECTED_LOCK_AUTH_DIGEST（後端測試會解析該檔核對）。
const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(readFileSync(path.resolve(here, '../../../Backend/test/fixtures/agent-typed-data-vectors.json'), 'utf8'))
const { LockAuthorization: LOCK, SessionKey: SESSION, TransferWithAuthorization: TRANSFER } = FIXTURE.vectors

// 向量檔裡的金鑰是公開的測試值（0x01 重複 32 次），沒有任何價值
assert.equal(FIXTURE.testKey.privateKey, '0x' + '01'.repeat(32))
const account = privateKeyToAccount(FIXTURE.testKey.privateKey)

const ctx = { chainId: LOCK.domain.chainId, vault: LOCK.domain.verifyingContract }
const lockArgs = {
  ...ctx,
  user: LOCK.message.user,
  provider: LOCK.message.provider,
  macaroonId: LOCK.message.macaroonId,
  maxCap: LOCK.message.maxCap,
  expiresAt: LOCK.message.expiresAt,
  nonce: LOCK.message.nonce,
}
const sessionArgs = { ...ctx, macaroonId: SESSION.message.macaroonId, sessionKey: SESSION.message.sessionKey, expiresAt: SESSION.message.expiresAt }
const transferArgs = {
  usdcDomain: TRANSFER.domain,
  from: TRANSFER.message.from,
  to: TRANSFER.message.to,
  value: TRANSFER.message.value,
  validAfter: TRANSFER.message.validAfter,
  validBefore: TRANSFER.message.validBefore,
  nonce: TRANSFER.message.nonce,
}

test('向量檔：欄位齊全，且是公開測試金鑰', () => {
  assert.equal(account.address, FIXTURE.testKey.address)
  for (const name of ['LockAuthorization', 'SessionKey', 'TransferWithAuthorization']) {
    const v = FIXTURE.vectors[name]
    assert.equal(v.primaryType, name)
    for (const key of ['domain', 'types', 'message', 'digest', 'signature', 'signer', 'typeString', 'domainSeparator']) assert.ok(v[key] !== undefined, `${name}.${key}`)
  }
})

// ── 與向量逐項比對 ────────────────────────────────────────────────────────────

for (const [name, vector, build, args] of [
  ['LockAuthorization', LOCK, lockAuthorizationTypedData, lockArgs],
  ['SessionKey', SESSION, sessionKeyTypedData, sessionArgs],
  ['TransferWithAuthorization', TRANSFER, transferWithAuthorizationTypedData, transferArgs],
]) {
  test(`${name}：domain、型別（欄位順序）、digest 與簽名都和共用向量相同`, async () => {
    const typed = build(args)
    assert.equal(typed.primaryType, name)
    assert.deepEqual(typed.domain, vector.domain)
    assert.deepEqual(JSON.parse(JSON.stringify(typed.types)), vector.types)
    assert.equal(domainSeparator({ domain: typed.domain }), vector.domainSeparator)
    assert.equal(hashTypedData(typed), vector.digest)
    // 確定性簽名（RFC 6979）：前端的簽名位元組與 ethers 產生的向量相同
    assert.equal(await account.signTypedData(typed), vector.signature)
    assert.equal(await recoverTypedDataAddress({ ...typed, signature: vector.signature }), vector.signer)
  })
}

test('TransferWithAuthorization 的型別雜湊等於 USDC 的公開常數；與 ReceiveWithAuthorization 不同', () => {
  const receive = receiveAuthorizationTypedData({
    usdcDomain: TRANSFER.domain,
    from: transferArgs.from,
    router: transferArgs.to,
    value: BigInt(transferArgs.value),
    validAfter: BigInt(transferArgs.validAfter),
    validBefore: BigInt(transferArgs.validBefore),
    nonce: transferArgs.nonce,
  })
  assert.notEqual(hashTypedData(receive), TRANSFER.digest, '簽名不能互相冒用')
  assert.equal(TRANSFER.typeHash, TRANSFER.canonicalTypeHash)
})

test('SessionKey 與 LockAuthorization 共用 domain、型別名稱不同：簽名不能互相冒用', () => {
  assert.deepEqual(SESSION.domain, LOCK.domain)
  assert.notEqual(SESSION.digest, LOCK.digest)
  assert.notEqual(SESSION.typeHash, LOCK.typeHash)
})

test('macaroonId 映射與向量相同：keccak256(utf8(小寫 uuid))', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000'
  assert.equal(macaroonIdToBytes32(uuid), LOCK.message.macaroonId)
  assert.equal(macaroonIdToBytes32(uuid.toUpperCase()), LOCK.message.macaroonId)
})

test('建構函式拒絕不合法的輸入：地址、bytes32、負數、小數、超出 uint256', () => {
  assert.throws(() => lockAuthorizationTypedData({ ...lockArgs, user: '0x1234' }))
  assert.throws(() => lockAuthorizationTypedData({ ...lockArgs, macaroonId: '0x1234' }))
  assert.throws(() => lockAuthorizationTypedData({ ...lockArgs, maxCap: '-1' }))
  assert.throws(() => lockAuthorizationTypedData({ ...lockArgs, maxCap: '1.5' }))
  assert.throws(() => lockAuthorizationTypedData({ ...lockArgs, maxCap: '1e6' }))
  assert.throws(() => lockAuthorizationTypedData({ ...lockArgs, expiresAt: BigInt(2) ** BigInt(256) }))
  assert.throws(() => lockAuthorizationTypedData({ ...lockArgs, chainId: '11155111' }), /chainId/)
  assert.throws(() => lockAuthorizationTypedData({ ...lockArgs, vault: '0x12' }))
  assert.throws(() => sessionKeyTypedData({ ...sessionArgs, sessionKey: 'nope' }))
  assert.throws(() => transferWithAuthorizationTypedData({ ...transferArgs, nonce: '0x00' }))
  assert.throws(() => transferWithAuthorizationTypedData({ ...transferArgs, value: -1 }))
})

test('agentSigningContext：只取自釘選值；沒有釘選就沒有簽名用的設定', () => {
  assert.deepEqual(agentSigningContext({ chainId: 84532, vault: LOCK.domain.verifyingContract }), { chainId: 84532, vault: LOCK.domain.verifyingContract })
  assert.equal(agentSigningContext(null), null)
  assert.equal(agentSigningContext(undefined), null)
  assert.equal(agentSigningContext({ chainId: 0, vault: LOCK.domain.verifyingContract }), null)
  assert.equal(agentSigningContext({ chainId: 84532, vault: '0x12' }), null)
})

// ── checkLockAuthorization ────────────────────────────────────────────────────

const NOW = 1_800_000_000
const TTL = 1200
const UUID = '5b0f6a52-0f1e-4c39-9d4d-7d0e2b7f0a01'
const returnedLock = (o = {}) => ({
  user: LOCK.message.user,
  provider: LOCK.message.provider,
  macaroonId: macaroonIdToBytes32(UUID),
  maxCap: '500000',
  chainId: String(LOCK.domain.chainId),
  expiresAt: String(NOW + TTL),
  nonce: '42',
  ...o,
})
const expectedLock = (o = {}) => ({
  user: LOCK.message.user,
  provider: LOCK.message.provider,
  maxCap: BigInt(500000),
  chainId: LOCK.domain.chainId,
  ttlSeconds: TTL,
  macaroonUuid: UUID,
  ...o,
})

test('checkLockAuthorization：一致的授權通過（含 prepare 到抵達之間過了一段時間）', () => {
  assert.deepEqual(checkLockAuthorization(returnedLock(), expectedLock(), NOW), { ok: true })
  // 伺服器時間已晚於 prepare 當下 60 秒：expiresAt 比「現在 + ttl」早 60 秒，仍在允許範圍
  assert.equal(checkLockAuthorization(returnedLock({ expiresAt: String(NOW + TTL - 60) }), expectedLock(), NOW).ok, true)
  // 地址大小寫不影響
  assert.equal(checkLockAuthorization(returnedLock({ user: LOCK.message.user.toLowerCase() }), expectedLock(), NOW).ok, true)
  // 數值以數字或 BigInt 傳入也行
  assert.equal(checkLockAuthorization(returnedLock({ maxCap: BigInt(500000), chainId: LOCK.domain.chainId, expiresAt: NOW + TTL }), expectedLock(), NOW).ok, true)
})

test('checkLockAuthorization：使用者、供應商、金額、鏈、macaroonId 不一致時回傳具體原因', () => {
  const other = '0x00000000000000000000000000000000000000ff'
  const code = (returned, expected = expectedLock()) => {
    const r = checkLockAuthorization(returned, expected, NOW)
    assert.equal(r.ok, false)
    assert.ok(typeof r.reason === 'string' && r.reason.length > 0)
    return r.code
  }
  assert.equal(code(returnedLock({ user: other })), 'user_mismatch')
  assert.equal(code(returnedLock({ provider: other })), 'provider_mismatch')
  assert.equal(code(returnedLock({ maxCap: '500001' })), 'max_cap_mismatch')
  assert.equal(code(returnedLock({ maxCap: '1' })), 'max_cap_mismatch')
  assert.equal(code(returnedLock({ chainId: '1' })), 'chain_mismatch')
  assert.equal(code(returnedLock({ macaroonId: macaroonIdToBytes32('other-uuid') })), 'macaroon_id_mismatch')
  // 沒有 macaroonUuid 時不核對 ID 的綁定，只核對格式
  assert.equal(checkLockAuthorization(returnedLock({ macaroonId: macaroonIdToBytes32('other-uuid') }), expectedLock({ macaroonUuid: undefined }), NOW).ok, true)
})

test('checkLockAuthorization：expiresAt 的上下限以伺服器時間計算', () => {
  const code = (expiresAt, o = {}) => {
    const r = checkLockAuthorization(returnedLock({ expiresAt: String(expiresAt) }), expectedLock(o), NOW)
    return r.ok ? 'ok' : r.code
  }
  // 上限：serverNow + ttl + 15
  assert.equal(code(NOW + TTL + 15), 'ok')
  assert.equal(code(NOW + TTL + 16), 'expires_too_late')
  assert.equal(code(NOW + 3600), 'expires_too_late', '被改成最長的 3600 秒')
  // 下限：serverNow + ttl − 120 − 15
  assert.equal(code(NOW + TTL - 135), 'ok')
  assert.equal(code(NOW + TTL - 136), 'expires_too_early')
  assert.equal(code(NOW - 1), 'expires_too_early', '已經過期')
  // 錯誤訊息要說明差多少
  const late = checkLockAuthorization(returnedLock({ expiresAt: String(NOW + TTL + 100) }), expectedLock(), NOW)
  assert.match(late.reason, /85/)
  // 電腦時鐘偏差不影響：判斷只看傳入的伺服器時間
  assert.equal(checkLockAuthorization(returnedLock({ expiresAt: String(NOW + 5000 + TTL) }), expectedLock(), NOW + 5000).ok, true)
})

test('checkLockAuthorization：格式錯誤與不合法的預期', () => {
  const code = (returned, expected = expectedLock(), now = NOW) => {
    const r = checkLockAuthorization(returned, expected, now)
    return r.ok ? 'ok' : r.code
  }
  assert.equal(code(null), 'malformed')
  assert.equal(code('x'), 'malformed')
  assert.equal(code(returnedLock({ macaroonId: '0x12' })), 'malformed')
  assert.equal(code(returnedLock({ nonce: '-1' })), 'malformed')
  assert.equal(code(returnedLock({ nonce: undefined })), 'malformed')
  assert.equal(code(returnedLock({ expiresAt: 'soon' })), 'malformed')
  assert.equal(code(returnedLock({ maxCap: '5e5' })), 'malformed')
  assert.equal(code(returnedLock({ chainId: 'abc' })), 'malformed')
  assert.equal(code(returnedLock(), expectedLock({ ttlSeconds: 30 })), 'invalid_expectation')
  assert.equal(code(returnedLock(), expectedLock({ ttlSeconds: 3601 })), 'invalid_expectation')
  assert.equal(code(returnedLock(), expectedLock({ ttlSeconds: 1200.5 })), 'invalid_expectation')
  assert.equal(code(returnedLock(), expectedLock({ maxCap: BigInt(0) })), 'invalid_expectation')
  assert.equal(code(returnedLock(), expectedLock(), Number.NaN), 'invalid_expectation')
})

test('checkLockAuthorization 通過後，以釘選設定重建的 typed data 與 Gateway 回傳的欄位一致', () => {
  const returned = returnedLock()
  assert.equal(checkLockAuthorization(returned, expectedLock(), NOW).ok, true)
  const typed = lockAuthorizationTypedData({ ...returned, chainId: ctx.chainId, vault: ctx.vault })
  assert.equal(typed.message.maxCap, BigInt(500000))
  assert.equal(typed.message.chainId, BigInt(LOCK.domain.chainId))
  assert.equal(typed.message.macaroonId, returned.macaroonId)
  assert.doesNotThrow(() => assertAllowedTypedData(typed, ctx))
})

// ── checkSessionKeyGrant ──────────────────────────────────────────────────────

const credential = { macaroonId: SESSION.message.macaroonId, expiresAt: SESSION.message.expiresAt }
const grant = (o = {}) => ({ ...SESSION.message, ...o })

test('checkSessionKeyGrant：綁定這張憑證、期限不晚於憑證時通過', () => {
  assert.deepEqual(checkSessionKeyGrant(grant(), credential), { ok: true })
  assert.equal(checkSessionKeyGrant(grant({ expiresAt: String(Number(SESSION.message.expiresAt) - 1) }), credential).ok, true)
  assert.equal(checkSessionKeyGrant(grant({ macaroonId: SESSION.message.macaroonId.toUpperCase().replace('0X', '0x') }), credential).ok, true)
  assert.equal(checkSessionKeyGrant(grant(), credential, Number(SESSION.message.expiresAt) - 10).ok, true)
})

test('checkSessionKeyGrant：別張憑證、晚於憑證期限、過期、地址不合法一律拒絕', () => {
  const code = (g, c = credential, now) => {
    const r = checkSessionKeyGrant(g, c, now)
    assert.equal(r.ok, false)
    assert.ok(r.reason.length > 0)
    return r.code
  }
  assert.equal(code(grant({ macaroonId: macaroonIdToBytes32('another') })), 'wrong_credential')
  assert.equal(code(grant({ expiresAt: String(Number(SESSION.message.expiresAt) + 1) })), 'expires_after_credential')
  assert.equal(code(grant(), credential, Number(SESSION.message.expiresAt)), 'expired')
  assert.equal(code(grant({ sessionKey: '0x' + '0'.repeat(40) })), 'invalid_session_key')
  assert.equal(code(grant({ sessionKey: 'nope' })), 'invalid_session_key')
  assert.equal(code(grant({ macaroonId: '0x12' })), 'malformed')
  assert.equal(code(grant({ expiresAt: '-5' })), 'malformed')
  assert.equal(code(null), 'malformed')
  assert.equal(code(grant(), { macaroonId: 'x', expiresAt: 1 }), 'malformed')
  assert.equal(code(grant(), { macaroonId: SESSION.message.macaroonId, expiresAt: 'later' }), 'malformed')
})

// ── 簽名型別白名單 ────────────────────────────────────────────────────────────

test('白名單：清單內容固定（代理付款三種、既有頁面用到的型別，加上支出委託的三種與供應商商家資料）', () => {
  assert.deepEqual([...ALLOWED_PRIMARY_TYPES].sort(), [
    'AgentPolicy',
    'AuthQuery',
    'LockAuthorization',
    'ProviderProfile',
    'ReceiveWithAuthorization',
    'RevokeMandate',
    'SessionKey',
    'SpendingMandate',
    'TransferWithAuthorization',
    'WithdrawRequest',
  ])
  for (const banned of ['Permit', 'PermitSingle', 'PermitBatch', 'PermitTransferFrom', 'Order', 'Delegation', 'SafeTx', 'UsageReport', 'DelegateAcceptance']) {
    assert.ok(!ALLOWED_PRIMARY_TYPES.includes(banned), banned)
  }
})

test('白名單：本檔與既有頁面產生的型別資料都通過（含釘選的 domain 檢查）', () => {
  const usdc = TRANSFER.domain.verifyingContract
  const expect = { chainId: ctx.chainId, vault: ctx.vault }
  assert.doesNotThrow(() => assertAllowedTypedData(lockAuthorizationTypedData(lockArgs), expect))
  assert.doesNotThrow(() => assertAllowedTypedData(sessionKeyTypedData(sessionArgs), expect))
  assert.doesNotThrow(() => assertAllowedTypedData(withdrawRequestTypedData({ ...ctx, account: account.address, amount: BigInt(1_000_000), timestamp: NOW }), expect))
  assert.doesNotThrow(() => assertAllowedTypedData(authQueryTypedData({ ...ctx, account: account.address, macaroonId: '*', timestamp: NOW }), expect))
  // USDC domain 的型別：chainId 是 USDC 所在鏈（84532），位址對 usdc 核對
  const usdcExpect = { chainId: TRANSFER.domain.chainId, usdc }
  assert.doesNotThrow(() => assertAllowedTypedData(transferWithAuthorizationTypedData(transferArgs), usdcExpect))
  const receive = receiveAuthorizationTypedData({
    usdcDomain: TRANSFER.domain,
    from: account.address,
    router: transferArgs.to,
    value: BigInt(1),
    validAfter: BigInt(0),
    validBefore: BigInt(2),
    nonce: transferArgs.nonce,
  })
  assert.doesNotThrow(() => assertAllowedTypedData(receive, usdcExpect))
  // 沒有給預期時只檢查結構
  assert.doesNotThrow(() => assertAllowedTypedData(transferWithAuthorizationTypedData(transferArgs)))
  // 回傳型別資料本身，方便串接
  const typed = lockAuthorizationTypedData(lockArgs)
  assert.equal(assertAllowedTypedData(typed), typed)
})

const rejects = (td, expect, code) =>
  assert.throws(
    () => assertAllowedTypedData(td, expect),
    (e) => e instanceof TypedDataNotAllowedError && (code === undefined || e.code === code)
  )

test('白名單：Permit 與其他不在清單的型別一律拒絕', () => {
  const permit = {
    domain: { name: 'USD Coin', version: '2', chainId: 84532, verifyingContract: TRANSFER.domain.verifyingContract },
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'Permit',
    message: { owner: account.address, spender: account.address, value: BigInt(1), nonce: BigInt(0), deadline: BigInt(1) },
  }
  rejects(permit, undefined, 'type_not_allowed')
  rejects({ ...permit, primaryType: 'PermitSingle' }, undefined, 'type_not_allowed')
  rejects({ ...permit, primaryType: 'constructor' }, undefined, 'type_not_allowed')
  rejects({ ...permit, primaryType: '__proto__' }, undefined, 'type_not_allowed')
  rejects({ ...permit, primaryType: 'toString' }, undefined, 'type_not_allowed')
  rejects({ ...permit, primaryType: undefined }, undefined, 'type_not_allowed')
  rejects({ ...permit, primaryType: ['LockAuthorization'] }, undefined, 'type_not_allowed')
  rejects(null, undefined, 'malformed')
  rejects('LockAuthorization', undefined, 'malformed')
})

test('白名單：型別名稱在清單內，但欄位被改過、夾帶其他型別或 domain 不對時拒絕', () => {
  const good = lockAuthorizationTypedData(lockArgs)
  const fields = good.types.LockAuthorization
  // 欄位順序對調
  rejects({ ...good, types: { LockAuthorization: [fields[1], fields[0], ...fields.slice(2)] } }, undefined, 'fields_mismatch')
  // 少一個欄位、多一個欄位、型別改掉
  rejects({ ...good, types: { LockAuthorization: fields.slice(0, -1) } }, undefined, 'fields_mismatch')
  rejects({ ...good, types: { LockAuthorization: [...fields, { name: 'spender', type: 'address' }] } }, undefined, 'fields_mismatch')
  rejects({ ...good, types: { LockAuthorization: fields.map((f) => (f.name === 'maxCap' ? { ...f, type: 'uint128' } : f)) } }, undefined, 'fields_mismatch')
  rejects({ ...good, types: { LockAuthorization: fields.map((f) => (f.name === 'maxCap' ? { name: 'cap', type: 'uint256' } : f)) } }, undefined, 'fields_mismatch')
  // 夾帶其他型別（巢狀結構）；EIP712Domain 則允許
  rejects({ ...good, types: { ...good.types, Permit: [{ name: 'owner', type: 'address' }] } }, undefined, 'extra_type')
  assert.doesNotThrow(() => assertAllowedTypedData({ ...good, types: { EIP712Domain: [], ...good.types } }))
  rejects({ ...good, types: undefined }, undefined, 'malformed')
  rejects({ ...good, domain: undefined }, undefined, 'malformed')
  // domain：名稱、鏈、合約位址不符
  rejects({ ...good, domain: { ...good.domain, name: 'USD Coin' } }, undefined, 'domain_mismatch')
  rejects({ ...good, domain: { ...good.domain, verifyingContract: undefined } }, undefined, 'domain_mismatch')
  rejects(good, { chainId: 1 }, 'domain_mismatch')
  rejects(good, { vault: '0x00000000000000000000000000000000000000ff' }, 'domain_mismatch')
  // USDC 型別不得用 X402 domain；對 usdc 的釘選以 verifyingContract 核對
  const transfer = transferWithAuthorizationTypedData(transferArgs)
  rejects({ ...transfer, domain: { ...transfer.domain, name: 'X402' } }, undefined, 'domain_mismatch')
  rejects(transfer, { usdc: '0x00000000000000000000000000000000000000ff' }, 'domain_mismatch')
  // 釘選的是 Vault 時，USDC 型別不受 vault 的比對影響（兩者位址本來就不同）
  assert.doesNotThrow(() => assertAllowedTypedData(transfer, { vault: ctx.vault }))
})
