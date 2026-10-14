import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hashTypedData, keccak256, stringToBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  DEPOSIT_TAG,
  authQueryTypedData,
  depositRouterNonce,
  disputeBond,
  disputeTimeline,
  evidenceHashOf,
  exitPhase,
  exitWindowSec,
  parseDecimalInput,
  parsePubKeyInput,
  receiveAuthorizationTypedData,
  splitSignature,
  validateEndpointInput,
  withdrawRequestTypedData,
} from '../protocol.ts'

// ── 以後端的實作交叉核對（Backend/src/core/eip712.js，ethers v6）──────────────
// 需要先在 Backend/ 安裝套件（npm ci）；沒有安裝時，交叉核對的測試標為略過，其餘照常執行。
const here = path.dirname(fileURLToPath(import.meta.url))
process.env.X402_ENV_FILE = 'none'
const backendRequire = createRequire(path.resolve(here, '../../../Backend/package.json'))
let backend = null
let ethers = null
try {
  ethers = backendRequire('ethers').ethers
  backend = backendRequire('./src/core/eip712.js')
} catch {
  backend = null
}
const SKIP = backend === null ? '後端套件未安裝（在 Backend/ 執行 npm ci 後才能交叉核對）' : false

const CHAIN_ID = 84532
const VAULT = '0x0f2529d8C26F59D300DC619d1EAe2306C55C68f5'
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const account = privateKeyToAccount(KEY)

test('WithdrawRequest：前端的 digest 與後端相同，前端簽的名後端驗得過', { skip: SKIP }, async () => {
  const req = { account: account.address, amount: BigInt(1_234_567), timestamp: 1_760_000_000 }
  const typed = withdrawRequestTypedData({ chainId: CHAIN_ID, vault: VAULT, ...req })
  const ours = hashTypedData(typed)
  const theirs = backend.withdrawRequestDigest({ account: req.account, amount: req.amount, timestamp: BigInt(req.timestamp) }, { chainId: CHAIN_ID, vault: VAULT })
  assert.equal(ours, theirs)
  const signature = await account.signTypedData(typed)
  const recovered = backend.recoverWithdrawRequestSigner({ account: req.account, amount: req.amount, timestamp: BigInt(req.timestamp) }, signature, { chainId: CHAIN_ID, vault: VAULT })
  assert.equal(recovered, account.address)
})

test('AuthQuery：單張（UUID）與整批（"*"）的 digest 與後端相同，簽名可被後端還原', { skip: SKIP }, async () => {
  for (const macaroonId of ['5f0c0e2a-91b4-4c1e-9a3d-000000000000', '*']) {
    const typed = authQueryTypedData({ chainId: CHAIN_ID, vault: VAULT, account: account.address, macaroonId, timestamp: 1_760_000_123 })
    const theirs = ethers.TypedDataEncoder.hash(backend.domain(CHAIN_ID, VAULT), backend.AUTH_QUERY_TYPES, {
      account: account.address,
      macaroonId,
      timestamp: 1_760_000_123,
    })
    assert.equal(hashTypedData(typed), theirs)
    const signature = await account.signTypedData(typed)
    assert.equal(backend.recoverAuthQuerySigner({ account: account.address, macaroonId, timestamp: 1_760_000_123 }, signature, { chainId: CHAIN_ID, vault: VAULT }), account.address)
  }
})

test('Gasless nonce：標籤與 abi.encode 與獨立實作（ethers）一致', { skip: SKIP }, () => {
  assert.equal(DEPOSIT_TAG, ethers.id('x402.DepositRouter.depositWithAuthorization'))
  const args = {
    chainId: CHAIN_ID,
    router: '0x1a906F440041be6FeD7e388470cBe1A279B7a5Df',
    beneficiary: account.address,
    fee: BigInt(50_000),
    feeRecipient: '0x2222222222222222222222222222222222222222',
    salt: '0x' + 'ab'.repeat(32),
  }
  const expected = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'uint256', 'address', 'address', 'uint256', 'address', 'bytes32'],
      [DEPOSIT_TAG, args.chainId, args.router, args.beneficiary, args.fee, args.feeRecipient, args.salt]
    )
  )
  assert.equal(depositRouterNonce(args), expected)
  // 任一條件改變，nonce 就不同（代送者不能改受益人或手續費）
  assert.notEqual(depositRouterNonce({ ...args, fee: BigInt(50_001) }), expected)
  assert.notEqual(depositRouterNonce({ ...args, beneficiary: args.feeRecipient }), expected)
})

test('ReceiveWithAuthorization：digest 與 ethers 相同；簽名拆成 v／r／s 後可還原', { skip: SKIP }, async () => {
  const usdcDomain = { name: 'USDC', version: '2', chainId: CHAIN_ID, verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }
  const nonce = keccak256(stringToBytes('n'))
  const typed = receiveAuthorizationTypedData({
    usdcDomain,
    from: account.address,
    router: '0x1a906F440041be6FeD7e388470cBe1A279B7a5Df',
    value: BigInt(10_000_000),
    validAfter: BigInt(0),
    validBefore: BigInt(1_760_003_600),
    nonce,
  })
  const types = {
    ReceiveWithAuthorization: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' },
    ],
  }
  assert.equal(hashTypedData(typed), ethers.TypedDataEncoder.hash(usdcDomain, types, typed.message))
  const signature = await account.signTypedData(typed)
  const { v, r, s } = splitSignature(signature)
  assert.ok(v === 27 || v === 28)
  assert.equal(ethers.recoverAddress(hashTypedData(typed), { v, r, s }), account.address)
})

test('爭議保證金 = max(0.1 USDC, 金額 / 10)，整數除法', () => {
  assert.equal(disputeBond(BigInt(1)), BigInt(100_000))
  assert.equal(disputeBond(BigInt(1_000_000)), BigInt(100_000))
  assert.equal(disputeBond(BigInt(1_000_009)), BigInt(100_000))
  assert.equal(disputeBond(BigInt(5_000_000)), BigInt(500_000))
  assert.equal(disputeBond(BigInt(5_000_009)), BigInt(500_000))
})

test('證據雜湊：空白不產生雜湊；組合字與分解字視為同一段文字', () => {
  assert.equal(evidenceHashOf('   '), null)
  const composed = evidenceHashOf('é 服務未交付')
  const decomposed = evidenceHashOf('é 服務未交付')
  assert.ok(composed)
  assert.equal(composed, decomposed)
  assert.equal(composed, keccak256(stringToBytes('é 服務未交付')))
})

test('爭議期限：證據期滿可 autoResolve；再過 7 天可 resolveByTimeout', () => {
  assert.deepEqual(disputeTimeline(null), { evidenceDeadline: null, canAutoResolveAfter: null, canTimeoutAfter: null })
  const t = disputeTimeline(1000)
  assert.equal(t.canAutoResolveAfter, 1000)
  assert.equal(t.canTimeoutAfter, 1000 + 7 * 86400)
})

test('Exit：視窗 = 憑證最長效期 + 挑戰期；階段依鏈上狀態與時間判斷', () => {
  assert.equal(exitWindowSec({ maxMacaroonTtl: 3600, challengePeriod: 43200 }), 46800)
  assert.equal(exitWindowSec({ maxMacaroonTtl: 3600, challengePeriod: null }), null)
  assert.equal(exitPhase(0, 0, 10), 'none')
  assert.equal(exitPhase(1, 100, 99), 'waiting')
  assert.equal(exitPhase(1, 100, 100), 'claimable')
  assert.equal(exitPhase(2, 100, 200), 'finalized')
  assert.equal(exitPhase(3, 100, 200), 'cancelled')
  assert.equal(exitPhase(9, 100, 200), 'unknown')
  assert.equal(exitPhase(1, null, 200), 'unknown')
})

test('供應商註冊輸入：公鑰選填但必須 32 bytes；端點必須 https', () => {
  assert.deepEqual(parsePubKeyInput(''), { ok: true, value: '0x' })
  assert.equal(parsePubKeyInput('0x' + 'AB'.repeat(32)).ok, true)
  assert.equal(parsePubKeyInput('0x1234').ok, false)
  assert.equal(parsePubKeyInput('xyz').ok, false)
  assert.equal(validateEndpointInput('https://api.example.com/v1'), null)
  assert.equal(validateEndpointInput('http://localhost:8080'), null)
  assert.match(validateEndpointInput('http://api.example.com') ?? '', /https/)
  assert.match(validateEndpointInput('https://user:pw@example.com') ?? '', /帳號密碼/)
  assert.ok(validateEndpointInput('not a url'))
})

test('任意小數位的數量輸入：不經過浮點數', () => {
  assert.equal(parseDecimalInput('1.5', 18), BigInt('1500000000000000000'))
  assert.equal(parseDecimalInput('0.000000000000000001', 18), BigInt(1))
  assert.equal(parseDecimalInput('1.0000001', 6), null)
  assert.equal(parseDecimalInput('-1', 6), null)
  assert.equal(parseDecimalInput('1e3', 6), null)
  assert.equal(parseDecimalInput('7', 0), BigInt(7))
})
