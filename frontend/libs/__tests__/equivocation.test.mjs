import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decodeFunctionData, encodeFunctionData } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { DISPUTE_ABI, VAULT_ABI } from '../contracts.ts'
import { findEquivocation, parseEvidenceResponse, reportFromSettlementInput, usageReportTypedData } from '../equivocation.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')
const exportFile = JSON.parse(readFileSync(path.join(repo, 'Backend/test/fixtures/evidence-export-v1.json'), 'utf8'))

// anvil 的公開測試金鑰（不是秘密）
const provider = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a')
const other = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6')
const CHAIN = 84532
const VAULT = exportFile.vault
const ID = '0x' + 'cd'.repeat(32)
const ctx = { chainId: CHAIN, vault: VAULT, macaroonId: ID, provider: provider.address }

async function signed(account, actualAmount, reportedAt, source = 'gateway', macaroonId = ID) {
  const report = { macaroonId, actualAmount: BigInt(actualAmount), reportedAt: BigInt(reportedAt) }
  const signature = await account.signTypedData(usageReportTypedData(CHAIN, VAULT, report))
  return { report, signature, source }
}

test('UsageReport 的 EIP-712 與後端一致：證據檔裡的供應商簽名都還原成供應商', async () => {
  const withReport = exportFile.items.map((x) => x.evidence).filter((e) => e.report)
  assert.ok(withReport.length > 0)
  for (const e of withReport) {
    const info = parseEvidenceResponse({ evidence: e, reports: [] })
    assert.equal(info.reports.length, 1)
    const pair = await findEquivocation([...info.reports, ...info.reports], { chainId: e.chainId, vault: e.vault, macaroonId: e.macaroonId, provider: e.authorization.provider })
    // 只有一份（重複的簽名去重）：不構成雙簽，但這一份必須通過簽署者核對才會被計入
    assert.equal(pair, null)
    const { recoverTypedDataAddress } = await import('viem')
    const signer = await recoverTypedDataAddress({
      ...usageReportTypedData(e.chainId, e.vault, { macaroonId: e.macaroonId, actualAmount: BigInt(e.report.actualAmount), reportedAt: BigInt(e.report.reportedAt) }),
      signature: e.providerSignature,
    })
    assert.equal(signer.toLowerCase(), e.authorization.provider.toLowerCase())
  }
})

test('挑出金額最低與最高的一對；金額相同只差時間的重試不算雙簽', async () => {
  const r1 = await signed(provider, 400_000, 100, 'accepted')
  const r2 = await signed(provider, 400_000, 200)
  assert.equal(await findEquivocation([r1, r2], ctx), null)
  const r3 = await signed(provider, 900_000, 300, 'on-chain')
  const r4 = await signed(provider, 250_000, 400)
  const pair = await findEquivocation([r1, r2, r3, r4], ctx)
  assert.equal(pair.a.report.actualAmount, BigInt(250_000))
  assert.equal(pair.b.report.actualAmount, BigInt(900_000))
  assert.equal(pair.lower, BigInt(250_000))
  assert.equal(pair.b.source, 'on-chain')
})

test('只採用供應商本人簽的回報；其他人、其他憑證、壞簽名都排除', async () => {
  const mine = await signed(provider, 400_000, 100)
  const forged = await signed(other, 1, 100)
  const otherId = await signed(provider, 1, 100, 'gateway', '0x' + 'ee'.repeat(32))
  const broken = { ...mine, report: { ...mine.report, actualAmount: BigInt(5) } }
  assert.equal(await findEquivocation([mine, forged, otherId, broken], ctx), null)
})

test('解析證據端點的回應：被接受的回報、Gateway 收到的回報與上鏈交易', async () => {
  const accepted = await signed(provider, 400_000, 100)
  const conflicting = await signed(provider, 700_000, 150)
  const body = {
    ticket: { onChainTxHash: '0x' + '12'.repeat(32) },
    evidence: {
      version: 'x402-evidence-v3', chainId: CHAIN, vault: VAULT, macaroonId: ID,
      authorization: { user: other.address, provider: provider.address, macaroonId: ID, maxCap: '1000000', chainId: String(CHAIN), expiresAt: '1', nonce: '1' },
      report: { macaroonId: ID, actualAmount: '400000', reportedAt: '100' },
      providerSignature: accepted.signature,
    },
    reports: [
      { actualAmount: '400000', reportedAt: '100', signature: accepted.signature, accepted: true },
      { actualAmount: '700000', reportedAt: '150', signature: conflicting.signature, accepted: false, rejectReason: 'CONFLICTING_REPORT' },
      { actualAmount: 'oops', reportedAt: '1', signature: '0x00' },
    ],
  }
  const info = parseEvidenceResponse(body)
  assert.equal(info.onChainTxHash, '0x' + '12'.repeat(32))
  assert.equal(info.reports.length, 3)
  const pair = await findEquivocation(info.reports, info)
  assert.deepEqual([pair.a.report.actualAmount, pair.b.report.actualAmount], [BigInt(400_000), BigInt(700_000)])
  assert.throws(() => parseEvidenceResponse({ evidence: { macaroonId: 'x' } }))
})

test('從 postSettlement 交易的 input 取出這張憑證的回報與簽名', async () => {
  const r = await signed(provider, 900_000, 300)
  const item = (macaroonId, report, providerSig) => ({
    auth: { user: other.address, provider: provider.address, macaroonId, maxCap: BigInt(1_000_000), chainId: BigInt(CHAIN), expiresAt: BigInt(1), nonce: BigInt(1) },
    userSig: '0x', lockAttestation: '0x', report, providerSig, settlementAttestation: '0x',
  })
  const filler = '0x' + 'ab'.repeat(32)
  const input = encodeFunctionData({ abi: VAULT_ABI, functionName: 'postSettlement', args: [[item(filler, { ...r.report, macaroonId: filler }, r.signature), item(ID, r.report, r.signature)]] })
  const got = reportFromSettlementInput(input, ID)
  assert.equal(got.source, 'on-chain')
  assert.equal(got.report.actualAmount, BigInt(900_000))
  assert.equal(got.signature, r.signature)
  assert.equal(reportFromSettlementInput(input, '0x' + '00'.repeat(32)), null)
  assert.equal(reportFromSettlementInput('0xdeadbeef', ID), null)
})

test('slashEquivocation 的參數以合約 ABI 編碼後可原樣解回', async () => {
  const a = await signed(provider, 1, 1)
  const b = await signed(provider, 2, 2)
  const data = encodeFunctionData({ abi: DISPUTE_ABI, functionName: 'slashEquivocation', args: [a.report, a.signature, b.report, b.signature] })
  const decoded = decodeFunctionData({ abi: DISPUTE_ABI, data })
  assert.equal(decoded.functionName, 'slashEquivocation')
  assert.equal(decoded.args[0].actualAmount, BigInt(1))
  assert.equal(decoded.args[3], b.signature)
})
