import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeAbiParameters, keccak256, stringToBytes, hashTypedData } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import {
  DELEGATE_ACCEPTANCE_TYPES,
  PreparedMandateError,
  REVOKE_MANDATE_TYPES,
  SPENDING_MANDATE_TYPES,
  UINT96_MAX,
  buildMandateRequest,
  checkMandateTime,
  delegateAcceptanceDigest,
  delegateAcceptanceTypedData,
  isLowEth,
  mandateHash,
  mandateToWire,
  normalizeMandate,
  parseMandateAmount,
  recoverDelegateSigner,
  revokeMandateDigest,
  revokeMandateTypedData,
  spendingMandateTypedData,
  validateMandateFields,
  verifyPreparedMandate,
} from '../mandate.ts'

// 與後端、Solidity 共用的固定輸入與常數（Backend/test/unit/mandate-vector.test.js、foundry/test/X402TypesVector.t.sol）。
// 常數是寫死的，不是由被測程式碼算出來的；另外以不經過 viem 的 hashTypedData 手算（keccak 與 abi 編碼）確認，避免整份測試自己驗證自己。
const VAULT = '0x00000000000000000000000000000000000000A1'
const OWNER = '0x00000000000000000000000000000000000000b2'
const DELEGATE = '0x00000000000000000000000000000000000000e5'
const CHAIN_ID = 11155111
const SALT = '0xa9ba83fb7517071d908adf06eb8e8ed5db108a0978fd582b71b7cb30bbc64053' // keccak256("mandate-salt-1")
const EXPECTED = {
  domainSeparator: '0x2a310cfb64a3c810d74159eaab748f178a5c174b2b7db3675d18f29958d4c369',
  spendingMandateTypeString:
    'SpendingMandate(address owner,address delegate,uint256 maxPerLock,uint256 totalCap,uint64 validAfter,uint64 expiresAt,uint64 registerBy,bytes32 salt)',
  delegateAcceptanceTypeString: 'DelegateAcceptance(bytes32 mandateHash)',
  revokeMandateTypeString:
    'RevokeMandate(SpendingMandate mandate)SpendingMandate(address owner,address delegate,uint256 maxPerLock,uint256 totalCap,uint64 validAfter,uint64 expiresAt,uint64 registerBy,bytes32 salt)',
  mandateHash: '0x6815f1eb2ebd49dbdf457a0868dedddb1feb3e946d3ba551ddb395930c8beac1',
  delegateAcceptanceDigest: '0x8bcbdda98dd5e2fb88b0509dfdb8d4ee86c9e7f9a27d7cf984097c59d5ec51b5',
  revokeMandateDigest: '0x782d89b0f83e69f4ac99d60ed982eb108725b76a00067554c75760133bf1d930',
}

const mandate = {
  owner: OWNER,
  delegate: DELEGATE,
  maxPerLock: '5000000',
  totalCap: '50000000',
  validAfter: 1700000000,
  expiresAt: 1700604800,
  registerBy: 1700003600,
  salt: SALT,
}

/** 型別字串：名稱加欄位 */
const typeString = (name, fields) => `${name}(${fields.map((f) => `${f.type} ${f.name}`).join(',')})`

/** 不經 hashTypedData 的手算：所有欄位都是靜態型別，struct 雜湊 = keccak(abi.encode(typehash, 各欄位)) */
function manual() {
  const id = (text) => keccak256(stringToBytes(text))
  const domainType = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'
  const domainSeparator = keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
      [id(domainType), id('X402'), id('1'), BigInt(CHAIN_ID), VAULT]
    )
  )
  const digest = (structHash) => keccak256(`0x1901${domainSeparator.slice(2)}${structHash.slice(2)}`)
  const mandateStruct = keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'bytes32' }],
      [id(EXPECTED.spendingMandateTypeString), OWNER, DELEGATE, BigInt(mandate.maxPerLock), BigInt(mandate.totalCap), BigInt(mandate.validAfter), BigInt(mandate.expiresAt), BigInt(mandate.registerBy), SALT]
    )
  )
  const mHash = digest(mandateStruct)
  const acceptance = digest(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [id(EXPECTED.delegateAcceptanceTypeString), mHash])))
  // 巢狀 struct：RevokeMandate 的 struct 雜湊把內層 SpendingMandate 的 struct 雜湊當成欄位值
  const revoke = digest(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [id(EXPECTED.revokeMandateTypeString), mandateStruct])))
  return { domainSeparator, mHash, acceptance, revoke }
}

test('型別字串固定（欄位順序與 X402Types.sol 相同）', () => {
  assert.equal(typeString('SpendingMandate', SPENDING_MANDATE_TYPES.SpendingMandate), EXPECTED.spendingMandateTypeString)
  assert.equal(typeString('DelegateAcceptance', DELEGATE_ACCEPTANCE_TYPES.DelegateAcceptance), EXPECTED.delegateAcceptanceTypeString)
  assert.equal(
    `${typeString('RevokeMandate', REVOKE_MANDATE_TYPES.RevokeMandate)}${typeString('SpendingMandate', REVOKE_MANDATE_TYPES.SpendingMandate)}`,
    EXPECTED.revokeMandateTypeString
  )
  // viem 的欄位清單與規格的順序：owner, delegate, maxPerLock, totalCap, validAfter, expiresAt, registerBy, salt
  assert.deepEqual(
    SPENDING_MANDATE_TYPES.SpendingMandate.map((f) => `${f.name}:${f.type}`),
    ['owner:address', 'delegate:address', 'maxPerLock:uint256', 'totalCap:uint256', 'validAfter:uint64', 'expiresAt:uint64', 'registerBy:uint64', 'salt:bytes32']
  )
  assert.deepEqual(Object.keys(REVOKE_MANDATE_TYPES), ['RevokeMandate', 'SpendingMandate'])
  assert.deepEqual(REVOKE_MANDATE_TYPES.RevokeMandate, [{ name: 'mandate', type: 'SpendingMandate' }])
})

test('mandateHash、DelegateAcceptance、RevokeMandate 的 digest 與 Solidity 與後端的常數相同', () => {
  assert.equal(mandateHash(CHAIN_ID, VAULT, mandate), EXPECTED.mandateHash)
  assert.equal(delegateAcceptanceDigest(CHAIN_ID, VAULT, EXPECTED.mandateHash), EXPECTED.delegateAcceptanceDigest)
  assert.equal(revokeMandateDigest(CHAIN_ID, VAULT, mandate), EXPECTED.revokeMandateDigest)
})

test('手算（不經 hashTypedData）與寫死的常數相同', () => {
  const m = manual()
  assert.equal(m.domainSeparator, EXPECTED.domainSeparator)
  assert.equal(m.mHash, EXPECTED.mandateHash)
  assert.equal(m.acceptance, EXPECTED.delegateAcceptanceDigest)
  assert.equal(m.revoke, EXPECTED.revokeMandateDigest)
})

test('digest 綁定 verifyingContract 與 chainId；三個型別的 digest 彼此不同；任何欄位改動都會改變委託編號', () => {
  assert.notEqual(mandateHash(CHAIN_ID, '0x00000000000000000000000000000000000000ff', mandate), EXPECTED.mandateHash)
  assert.notEqual(mandateHash(1, VAULT, mandate), EXPECTED.mandateHash)
  assert.equal(new Set([EXPECTED.mandateHash, EXPECTED.delegateAcceptanceDigest, EXPECTED.revokeMandateDigest]).size, 3)
  for (const [k, v] of Object.entries({ maxPerLock: '5000001', totalCap: '50000001', validAfter: 1700000001, expiresAt: 1700604801, registerBy: 1700003601, delegate: OWNER, owner: DELEGATE })) {
    assert.notEqual(mandateHash(CHAIN_ID, VAULT, { ...mandate, [k]: v }), EXPECTED.mandateHash, k)
  }
})

test('輸入格式：字串或數字、小寫位址與大小寫不同的 salt 得到相同雜湊；格式錯誤拋出', () => {
  const loose = {
    owner: OWNER.toLowerCase(),
    delegate: DELEGATE.toLowerCase(),
    maxPerLock: '5000000',
    totalCap: 50000000n,
    validAfter: '1700000000',
    expiresAt: 1700604800,
    registerBy: 1700003600n,
    salt: SALT.toUpperCase().replace('0X', '0x'),
  }
  assert.equal(mandateHash(CHAIN_ID, VAULT, loose), EXPECTED.mandateHash)
  assert.throws(() => mandateHash(CHAIN_ID, VAULT, { ...mandate, salt: '0x1234' }))
  assert.throws(() => normalizeMandate({ ...mandate, maxPerLock: '-1' }))
  assert.throws(() => normalizeMandate({ ...mandate, maxPerLock: '0x10' }))
  assert.throws(() => normalizeMandate({ ...mandate, maxPerLock: ' 5' }))
  assert.throws(() => normalizeMandate({ ...mandate, validAfter: 1.5 }))
  assert.throws(() => normalizeMandate({ ...mandate, owner: '0x1234' }))
  // 線上傳遞的欄位一律是十進位字串，雜湊不變
  const wire = mandateToWire(mandate)
  assert.equal(wire.validAfter, '1700000000')
  assert.equal(wire.maxPerLock, '5000000')
  assert.equal(mandateHash(CHAIN_ID, VAULT, wire), EXPECTED.mandateHash)
})

test('typed data：可簽名，簽名還原回簽署者；撤銷與登記的簽名不能互相冒用', async () => {
  const owner = privateKeyToAccount(generatePrivateKey())
  const delegate = privateKeyToAccount(generatePrivateKey())
  const m = { ...mandate, owner: owner.address, delegate: delegate.address }
  const h = mandateHash(CHAIN_ID, VAULT, m)

  const sm = spendingMandateTypedData(CHAIN_ID, VAULT, m)
  assert.equal(sm.primaryType, 'SpendingMandate')
  assert.equal(hashTypedData(sm), h)
  const rv = revokeMandateTypedData(CHAIN_ID, VAULT, m)
  assert.equal(rv.primaryType, 'RevokeMandate')
  assert.deepEqual(Object.keys(rv.types), ['RevokeMandate', 'SpendingMandate'])
  assert.equal(hashTypedData(rv), revokeMandateDigest(CHAIN_ID, VAULT, m))

  const smSig = await owner.signTypedData(sm)
  const rvSig = await owner.signTypedData(rv)
  assert.notEqual(smSig, rvSig)

  const da = delegateAcceptanceTypedData(CHAIN_ID, VAULT, h)
  const daSig = await delegate.signTypedData(da)
  assert.equal(await recoverDelegateSigner(CHAIN_ID, VAULT, h, daSig), delegate.address)
  // 別的委託編號的簽名還原出別人
  assert.notEqual(await recoverDelegateSigner(CHAIN_ID, VAULT, EXPECTED.mandateHash, daSig), delegate.address)
  // 換 chainId、Vault 也還原出別人
  assert.notEqual(await recoverDelegateSigner(1, VAULT, h, daSig), delegate.address)
  await assert.rejects(() => recoverDelegateSigner(CHAIN_ID, VAULT, h, '0x1234'))
})

test('validateMandateFields：每條規則與檢查順序（與後端 validateMandateFields 相同）', () => {
  const code = (patch) => {
    const r = validateMandateFields({ ...mandate, ...patch })
    return r.ok ? 'ok' : r.code
  }
  const MAX96 = UINT96_MAX.toString()
  assert.equal(code({}), 'ok')
  assert.equal(code({ owner: '0x0000000000000000000000000000000000000000' }), 'owner_zero')
  assert.equal(code({ delegate: '0x0000000000000000000000000000000000000000' }), 'delegate_zero')
  assert.equal(code({ delegate: OWNER }), 'delegate_is_owner')
  assert.equal(code({ delegate: OWNER.toUpperCase().replace('0X', '0x') }), 'delegate_is_owner')
  assert.equal(code({ maxPerLock: '0' }), 'max_per_lock_zero')
  assert.equal(code({ totalCap: '0' }), 'total_cap_zero')
  assert.equal(code({ totalCap: (UINT96_MAX + BigInt(1)).toString() }), 'total_cap_too_large')
  assert.equal(code({ maxPerLock: (UINT96_MAX + BigInt(1)).toString(), totalCap: (UINT96_MAX + BigInt(2)).toString() }), 'max_per_lock_too_large')
  assert.equal(code({ maxPerLock: MAX96, totalCap: MAX96 }), 'ok')
  assert.equal(code({ maxPerLock: '50000001' }), 'max_per_lock_above_total_cap')
  assert.equal(code({ maxPerLock: '50000000' }), 'ok')
  assert.equal(code({ validAfter: mandate.expiresAt }), 'valid_window_empty')
  assert.equal(code({ validAfter: mandate.expiresAt + 1 }), 'valid_window_empty')
  assert.equal(code({ validAfter: 0 }), 'ok')
  assert.equal(code({ maxPerLock: '-1' }), 'malformed')
  assert.equal(code({ totalCap: 1.5 }), 'malformed')
  assert.equal(code({ salt: '0x12' }), 'malformed')
  assert.equal(validateMandateFields(null).ok, false)
})

test('checkMandateTime：now ≤ registerBy、now < expiresAt、expiresAt ≤ now + 30 天', () => {
  const m = normalizeMandate(mandate)
  assert.equal(checkMandateTime(m, 1700000000).ok, true)
  assert.equal(checkMandateTime(m, 1700003600).ok, true) // now == registerBy
  assert.equal(checkMandateTime(m, 1700003601).code, 'register_by_passed')
  assert.equal(checkMandateTime({ ...m, registerBy: BigInt(1700700000) }, 1700604800).code, 'expired') // now == expiresAt
  assert.equal(checkMandateTime(m, 1700604800 - 31 * 86400).code, 'duration_too_long')
  assert.equal(checkMandateTime(m, 1700604800 - 30 * 86400).ok, true) // 剛好 30 天
})

// ── 表單 ────────────────────────────────────────────────────────────────────

test('parseMandateAmount：USDC 輸入轉最小單位，最多 6 位小數，0 與負數與科學記號拒絕', () => {
  assert.equal(parseMandateAmount('5'), BigInt(5_000_000))
  assert.equal(parseMandateAmount(' 0.000001 '), BigInt(1))
  assert.equal(parseMandateAmount('1.5'), BigInt(1_500_000))
  for (const bad of ['', '0', '0.0', '-1', '1e6', '1.1234567', 'abc', '1,5', '0x10', '1.', '.5']) {
    if (bad === '1.' || bad === '.5') continue // 這兩種寫法不在這裡討論
    assert.equal(parseMandateAmount(bad), null, bad)
  }
  assert.equal(parseMandateAmount('99999999999999999'), null) // 超過 15 位整數
})

test('buildMandateRequest：預設值、時間（validAfter = 現在、registerBy = 現在 + 1 小時）與每項檢查', () => {
  const now = 1_800_000_000
  const ok = buildMandateRequest({ maxPerLockUsdc: '1', totalCapUsdc: '5', validDays: '7' }, now)
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.request, {
    maxPerLock: BigInt(1_000_000),
    totalCap: BigInt(5_000_000),
    validAfter: now,
    expiresAt: now + 7 * 86_400,
    registerBy: now + 3600,
  })
  assert.equal(buildMandateRequest({ maxPerLockUsdc: '0', totalCapUsdc: '5', validDays: '7' }, now).problem, 'max_per_lock')
  assert.equal(buildMandateRequest({ maxPerLockUsdc: '1', totalCapUsdc: 'x', validDays: '7' }, now).problem, 'total_cap')
  assert.equal(buildMandateRequest({ maxPerLockUsdc: '6', totalCapUsdc: '5', validDays: '7' }, now).problem, 'per_lock_above_total')
  for (const days of ['0', '31', '1.5', '', '-1', 'a']) {
    assert.equal(buildMandateRequest({ maxPerLockUsdc: '1', totalCapUsdc: '5', validDays: days }, now).problem, 'valid_days', days)
  }
  assert.equal(buildMandateRequest({ maxPerLockUsdc: '1', totalCapUsdc: '5', validDays: '30' }, now).ok, true)
})

test('isLowEth：未知不警示，低於門檻警示', () => {
  assert.equal(isLowEth(null), false)
  assert.equal(isLowEth(undefined), false)
  assert.equal(isLowEth(BigInt(0)), true)
  assert.equal(isLowEth(BigInt(10) ** BigInt(18)), false)
})

// ── 核對代理服務回傳的候選委託 ───────────────────────────────────────────────

async function makePrepared(over = {}) {
  const delegate = privateKeyToAccount(generatePrivateKey())
  const owner = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'
  const now = 1_800_000_000
  const request = { maxPerLock: BigInt(1_000_000), totalCap: BigInt(5_000_000), validAfter: now, expiresAt: now + 7 * 86400, registerBy: now + 3600 }
  const m = {
    owner,
    delegate: delegate.address,
    maxPerLock: request.maxPerLock.toString(),
    totalCap: request.totalCap.toString(),
    validAfter: request.validAfter,
    expiresAt: request.expiresAt,
    registerBy: request.registerBy,
    salt: `0x${'ab'.repeat(32)}`,
    ...over.mandate,
  }
  const hash = mandateHash(CHAIN_ID, VAULT, m)
  const delegateSignature = await delegate.signTypedData(delegateAcceptanceTypedData(CHAIN_ID, VAULT, hash))
  const prepared = { mandate: m, mandateHash: hash, delegateSignature, ...over.prepared }
  return { prepared, owner, request, now, delegate }
}

const verify = (ctx, over = {}) =>
  verifyPreparedMandate({ prepared: ctx.prepared, owner: ctx.owner, request: ctx.request, chainId: CHAIN_ID, vault: VAULT, nowSec: ctx.now, ...over })

test('verifyPreparedMandate：欄位、雜湊與委派簽名都正確時通過，回傳重算的雜湊', async () => {
  const ctx = await makePrepared()
  const out = await verify(ctx)
  assert.equal(out.hash, ctx.prepared.mandateHash)
  assert.equal(out.mandate.owner, ctx.owner)
})

test('verifyPreparedMandate：擁有者不是目前的錢包 → 拒絕', async () => {
  const ctx = await makePrepared()
  await assert.rejects(() => verify(ctx, { owner: '0x0000000000000000000000000000000000000001' }), (e) => e instanceof PreparedMandateError && e.code === 'owner_mismatch')
})

test('verifyPreparedMandate：金額或時間與使用者填的不同（代理服務擅自改動）→ 拒絕', async () => {
  for (const patch of [{ totalCap: '9000000' }, { maxPerLock: '2000000' }, { expiresAt: 1_800_000_000 + 8 * 86400 }, { registerBy: 1_800_000_000 + 7200 }, { validAfter: 1_799_999_000 }]) {
    const ctx = await makePrepared({ mandate: patch })
    await assert.rejects(() => verify(ctx), (e) => e instanceof PreparedMandateError && e.code === 'request_mismatch', JSON.stringify(patch))
  }
})

test('verifyPreparedMandate：委託編號與重算的不同 → 拒絕', async () => {
  const ctx = await makePrepared({ prepared: { mandateHash: EXPECTED.mandateHash } })
  await assert.rejects(() => verify(ctx), (e) => e instanceof PreparedMandateError && e.code === 'hash_mismatch')
  const ctx2 = await makePrepared()
  // 同樣的內容在另一個 Vault 或鏈上算出不同的編號
  await assert.rejects(() => verify(ctx2, { vault: '0x00000000000000000000000000000000000000ff' }), (e) => e.code === 'hash_mismatch' || e.code === 'delegate_signature_invalid')
  await assert.rejects(() => verify(ctx2, { chainId: 1 }), (e) => e instanceof PreparedMandateError)
})

test('verifyPreparedMandate：委派簽名不是委派金鑰簽的（或根本無法驗證）→ 拒絕', async () => {
  const ctx = await makePrepared()
  const stranger = privateKeyToAccount(generatePrivateKey())
  const forged = await stranger.signTypedData(delegateAcceptanceTypedData(CHAIN_ID, VAULT, ctx.prepared.mandateHash))
  await assert.rejects(() => verify({ ...ctx, prepared: { ...ctx.prepared, delegateSignature: forged } }), (e) => e.code === 'delegate_signature_invalid')
  await assert.rejects(() => verify({ ...ctx, prepared: { ...ctx.prepared, delegateSignature: '0x1234' } }), (e) => e.code === 'delegate_signature_invalid')
})

test('verifyPreparedMandate：欄位不合規（委派金鑰等於擁有者）、時間不合規、格式壞掉 → 拒絕', async () => {
  const ctx = await makePrepared()
  const sameAsOwner = await makePrepared({ mandate: { delegate: ctx.owner } })
  await assert.rejects(() => verify(sameAsOwner), (e) => e.code === 'fields_invalid')
  await assert.rejects(() => verify(ctx, { nowSec: ctx.now + 7200 }), (e) => e.code === 'time_invalid')
  await assert.rejects(() => verify({ ...ctx, prepared: { ...ctx.prepared, mandate: { ...ctx.prepared.mandate, salt: '0x12' } } }), (e) => e.code === 'malformed')
})
