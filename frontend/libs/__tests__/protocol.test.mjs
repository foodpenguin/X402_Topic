import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hashTypedData, keccak256, stringToBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  DEPOSIT_TAG,
  usdcDomainMatches,
  authQueryTypedData,
  depositRouterNonce,
  disputableAmount,
  disputeBond,
  disputeTimeline,
  evidenceHashOf,
  exitPhase,
  exitProgress,
  exitWindowSec,
  parseDecimalInput,
  parsePubKeyInput,
  receiveAuthorizationTypedData,
  signatureTimestamp,
  splitSignature,
  validateEndpointInput,
  withdrawRequestTypedData,
} from '../protocol.ts'
import { fetchMeta } from '../api/endpoints.ts'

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

test('可爭議額 = 結算額 − 已因雙簽補償的金額（與 Dispute.openDispute 相同），不出現負值', () => {
  assert.equal(disputableAmount(BigInt(3_000_000), BigInt(0)), BigInt(3_000_000))
  assert.equal(disputableAmount(BigInt(3_000_000), BigInt(2_000_000)), BigInt(1_000_000))
  assert.equal(disputableAmount(BigInt(3_000_000), BigInt(3_000_000)), BigInt(0))
  assert.equal(disputableAmount(BigInt(3_000_000), BigInt(4_000_000)), BigInt(0))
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

test('Exit 進度只用這次 Exit 自己的發起與可領取時間：挑戰期在途中被調整，進度不變（F-8）', () => {
  // 發起於 1000、可領取於 1000 + 46800；之後 owner 把挑戰期改短，getExitWindow() 變成 10000，但這次 Exit 不受影響
  const requestedAt = 1000
  const claimableAt = 1000 + 46800
  assert.equal(exitProgress(requestedAt, claimableAt, 1000 + 23400), 50)
  assert.equal(exitProgress(requestedAt, claimableAt, 0), 0)
  assert.equal(exitProgress(requestedAt, claimableAt, claimableAt + 1), 100)
  assert.equal(exitProgress(500, 500, 400), 0)
  assert.equal(exitProgress(500, 500, 500), 100)
})

test('簽名時間戳以 /meta 的 serverTime 校正：本機時鐘快 600 秒時仍落在 Gateway 的 300 秒窗口內（F-3）', async () => {
  const skewSec = 600
  const serverNow = () => Math.floor(Date.now() / 1000) - skewSec
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        chainId: 84532,
        caip2: 'eip155:84532',
        deployment: { deployBlock: 1, contracts: { vault: VAULT } },
        usdcDecimals: 6,
        params: {},
        indexer: { status: 'synced' },
        serverTime: serverNow(),
      }),
      { status: 200 }
    )
  const meta = await fetchMeta({ baseUrl: 'http://gateway.test/v1', fetchImpl })
  assert.equal(typeof meta.fetchedAtMs, 'number')
  assert.ok(Math.abs(meta.fetchedAtMs - Date.now()) < 5_000)
  const timestamp = signatureTimestamp(meta, Date.now())
  assert.ok(Math.abs(timestamp - serverNow()) <= 300, `時間戳 ${timestamp} 與伺服器時間 ${serverNow()} 相差超過 300 秒`)
  // 未校正（舊行為）會差 600 秒，Gateway 拒絕
  assert.ok(Math.abs(Math.floor(Date.now() / 1000) - serverNow()) > 300)
  // 沒有 meta 或 serverTime 時退回本機時間
  assert.equal(signatureTimestamp(null, 1_790_000_000_500), 1_790_000_000)
})

test('前端手寫的 ABI（函式、事件、自訂錯誤）與後端由合約產生的 ABI 一致；合約新增的項目不影響', async () => {
  const generated = JSON.parse(readFileSync(path.resolve(here, '../../../Backend/src/chain/abis.generated.json'), 'utf8'))
  const { CONTRACT_ERRORS, DEPOSIT_ROUTER_ABI, DISPUTE_ABI, EXIT_MANAGER_ABI, REGISTRY_ABI, VAULT_ABI } = await import('../contracts.ts')
  const type = (x) => (x.type.startsWith('tuple') ? `(${x.components.map(type).join(',')})${x.type.slice(5)}` : x.type)
  const sig = (f) =>
    `${f.type} ${f.name}(${(f.inputs ?? []).map((i) => type(i) + (f.type === 'event' && i.indexed ? ' indexed' : '')).join(',')})` +
    `${f.outputs?.length ? `->(${f.outputs.map(type).join(',')})` : ''}${f.stateMutability ? ` ${f.stateMutability}` : ''}`
  const handwritten = { ExitManager: EXIT_MANAGER_ABI, Vault: VAULT_ABI, DepositRouter: DEPOSIT_ROUTER_ABI, Dispute: DISPUTE_ABI, Registry: REGISTRY_ABI }
  for (const [contract, abi] of Object.entries(handwritten)) {
    for (const entry of abi) {
      const match = generated[contract].find((g) => g.type === entry.type && g.name === entry.name && (g.inputs ?? []).length === (entry.inputs ?? []).length)
      assert.ok(match, `${contract}.${entry.name} 不在合約的 ABI 中`)
      assert.equal(sig(entry), sig(match), `${contract}.${entry.name}`)
    }
  }
  // Exit 新版（C-1／C-2）的函式與事件都在
  for (const name of ['releaseChallenges', 'finalizeExitWithRelease', 'getOutstandingChallenged', 'getChallengedIds', 'getChallengeInfo', 'MAX_RELEASE_ITEMS', 'ExitChallengeRecorded', 'ChallengeReleased']) {
    assert.ok(EXIT_MANAGER_ABI.some((f) => f.name === name), name)
  }
  const errors = new Set(Object.values(generated).flat().filter((x) => x.type === 'error').map((x) => `${x.name}(${x.inputs.map(type).join(',')})`))
  for (const error of CONTRACT_ERRORS) assert.ok(errors.has(`${error.name}(${error.inputs.map(type).join(',')})`), error.name)
})

test('Exit 領取計畫（C-1／C-2）：挑戰不扣申報額；已結算或過期的挑戰釋放後才領取', async () => {
  const { exitClaimPlan, isChallengeReleasable } = await import('../protocol.ts')
  const id = (n) => '0x' + String(n).padStart(64, '0')
  const usdc = (n) => BigInt(n) * BigInt(1_000_000)
  // C-1：餘額 100、requestExit(50)、挑戰 30（仍可能結算）→ 實付 50（舊版只付 20）
  const c1 = exitClaimPlan({ amount: usdc(50), available: usdc(100), outstanding: usdc(30), items: [{ macaroonId: id(1), cap: usdc(30), settleDeadline: 2000, settled: false }], chainNowSec: 1000, maxItems: 500 })
  assert.equal(c1.payout, usdc(50))
  assert.deepEqual(c1.chunks, [])
  // C-2：requestExit(100)、挑戰 30、領取前結算 30（餘額剩 70）→ 釋放後實付 70（舊版只付 40）
  const c2 = exitClaimPlan({ amount: usdc(100), available: usdc(70), outstanding: usdc(30), items: [{ macaroonId: id(1), cap: usdc(30), settleDeadline: 2000, settled: true }], chainNowSec: 1000, maxItems: 500 })
  assert.equal(c2.payout, usdc(70))
  assert.deepEqual(c2.chunks, [[id(1)]])
  // 過了結算期限未結算 → 釋放後全額；剛好等於期限時仍可能結算
  const item = { macaroonId: id(2), cap: usdc(30), settleDeadline: 1000, settled: false }
  assert.equal(isChallengeReleasable(item, 1000), false)
  assert.equal(isChallengeReleasable(item, 1001), true)
  assert.equal(exitClaimPlan({ amount: usdc(100), available: usdc(100), outstanding: usdc(30), items: [item], chainNowSec: 1001, maxItems: 500 }).payout, usdc(100))
  // 已釋放（cap 0）的略過；上限大於餘額時飽和為 0，不會出現負數
  const saturated = exitClaimPlan({ amount: usdc(10), available: usdc(5), outstanding: usdc(30), items: [{ ...item, cap: BigInt(0), settled: true }], chainNowSec: 5000, maxItems: 500 })
  assert.equal(saturated.payout, BigInt(0))
  assert.equal(saturated.releasable.length, 0)
  // 超過每批上限時分批
  const many = Array.from({ length: 7 }, (_, i) => ({ macaroonId: id(i + 10), cap: usdc(1), settleDeadline: 0, settled: false }))
  const chunked = exitClaimPlan({ amount: usdc(10), available: usdc(10), outstanding: usdc(7), items: many, chainNowSec: 1, maxItems: 3 })
  assert.deepEqual(chunked.chunks.map((c) => c.length), [3, 3, 1])
  assert.equal(chunked.outstandingAfter, BigInt(0))
})

test('舊版 ExitManager 偵測：合約 revert 或回傳空資料才算「沒有這個函式」，RPC 連線錯誤不算', async () => {
  const { ContractFunctionZeroDataError, ContractFunctionRevertedError, HttpRequestError } = await import('viem')
  const { isMissingContractFunction } = await import('../onchain.ts')
  assert.equal(isMissingContractFunction(new ContractFunctionZeroDataError({ functionName: 'getOutstandingChallenged' })), true)
  assert.equal(isMissingContractFunction(new ContractFunctionRevertedError({ abi: [], functionName: 'getOutstandingChallenged' })), true)
  assert.equal(isMissingContractFunction(new HttpRequestError({ url: 'http://rpc.invalid' })), false)
  assert.equal(isMissingContractFunction(new Error('boom')), false)
})

test('usdcDomainMatches：name 或 version 不對就無法重建 DOMAIN_SEPARATOR（Base Sepolia USDC 的鏈上值）', () => {
  // Base Sepolia 的 USDC 0x036CbD53842c5426634e7929541eC2318f3dCF7e：name USDC、version 2
  const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }
  const separator = '0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818'
  assert.equal(usdcDomainMatches(domain, separator), true)
  assert.equal(usdcDomainMatches(domain, separator.toUpperCase().replace('0X', '0x')), true)
  assert.equal(usdcDomainMatches({ ...domain, name: 'USD Coin' }, separator), false)
  assert.equal(usdcDomainMatches({ ...domain, version: '1' }, separator), false)
  assert.equal(usdcDomainMatches({ ...domain, chainId: 1 }, separator), false)
})
