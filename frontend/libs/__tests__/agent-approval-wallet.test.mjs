import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasPasskeyMfa, signingBlockMessage, signingBlockReason } from '../agent-approval-wallet.ts'

const ready = {
  hasPin: true,
  environmentReady: true,
  viewMode: 'wallet',
  walletStatus: 'connected',
  accountKind: 'eoa',
  isEmbedded: false,
  walletChainId: 84532,
  expectedChainId: 84532,
  passkeyEnrolled: false,
}
const reason = (over) => signingBlockReason({ ...ready, ...over })

test('一般外部錢包（EOA）、在部署鏈上：可以簽', () => {
  assert.equal(reason({}), null)
})

test('唯讀檢視、沒有連線、合約錢包、連錯鏈、沒有釘選的部署位址都不能簽', () => {
  assert.equal(reason({ viewMode: 'watch' }), 'read_only')
  assert.equal(reason({ walletStatus: 'disconnected', viewMode: 'none' }), 'no_wallet')
  assert.equal(reason({ walletStatus: 'no-wallet', viewMode: 'none' }), 'no_wallet')
  assert.equal(reason({ walletStatus: 'loading' }), 'wallet_loading')
  assert.equal(reason({ walletStatus: 'unavailable' }), 'wallet_unavailable')
  assert.equal(reason({ accountKind: 'contract' }), 'contract_wallet')
  assert.equal(reason({ walletChainId: 1 }), 'wrong_chain')
  assert.equal(reason({ walletChainId: null }), 'wrong_chain')
  assert.equal(reason({ expectedChainId: null }), 'wrong_chain')
  assert.equal(reason({ hasPin: false }), 'no_pin')
  assert.equal(reason({ environmentReady: false }), 'environment')
})

test('外部錢包還沒確認不是合約錢包（unknown）：不放行', () => {
  assert.equal(reason({ accountKind: 'unknown' }), 'kind_unknown')
})

test('Email 錢包（Privy 內嵌）：沒有註冊 passkey MFA 就不能核准，註冊後才可以', () => {
  assert.equal(reason({ isEmbedded: true, accountKind: 'eoa', passkeyEnrolled: false }), 'mfa_required')
  assert.equal(reason({ isEmbedded: true, accountKind: 'eoa', passkeyEnrolled: true }), null)
  // 內嵌錢包必為 EOA，不需要等 accountKind 查完
  assert.equal(reason({ isEmbedded: true, accountKind: 'unknown', passkeyEnrolled: true }), null)
  // 錢包條件比 MFA 優先：連錯鏈時先請使用者切鏈
  assert.equal(reason({ isEmbedded: true, walletChainId: 1, passkeyEnrolled: false }), 'wrong_chain')
})

test('只有 passkey 算數：簡訊與 TOTP 不滿足條件', () => {
  assert.equal(hasPasskeyMfa(['passkey']), true)
  assert.equal(hasPasskeyMfa(['sms', 'passkey']), true)
  assert.equal(hasPasskeyMfa(['sms', 'totp']), false)
  assert.equal(hasPasskeyMfa([]), false)
  assert.equal(hasPasskeyMfa(undefined), false)
  assert.equal(hasPasskeyMfa(null), false)
})

test('每個原因都有說明', () => {
  for (const r of ['no_pin', 'environment', 'read_only', 'wallet_loading', 'wallet_unavailable', 'no_wallet', 'contract_wallet', 'kind_unknown', 'wrong_chain', 'mfa_required']) {
    assert.ok(signingBlockMessage(r).length > 5, r)
  }
})
