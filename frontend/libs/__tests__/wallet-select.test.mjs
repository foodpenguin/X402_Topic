import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyAccountCode, confirmEoa, isUserRejection, ownedWallets, selectActiveWallet, walletSourceKey } from '../wallet-select.ts'

const A = '0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa'
const B = '0xBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbb'
const E = '0xEEEEeeeeEEEEeeeeEEEEeeeeEEEEeeeeEEEEeeee'

const metamask = (address, connectedAt, linked) => ({
  address,
  walletClientType: 'metamask',
  connectorType: 'injected',
  connectedAt,
  linked,
})
const embedded = (connectedAt) => ({
  address: E,
  walletClientType: 'privy',
  connectorType: 'embedded',
  connectedAt,
  linked: true,
})
const none = { preferredSourceKey: null, primaryAddress: null }

test('沒有任何錢包 → null', () => {
  assert.equal(selectActiveWallet([], none), null)
})

test('Email 登入者：瀏覽器裡較晚重連的 MetaMask 不會蓋過嵌入式錢包', () => {
  // Privy 的 wallets[0] 會是最近連線的 MetaMask；這裡不依賴陣列順序。
  const wallets = [metamask(B, 2000, false), embedded(1000)]
  const picked = selectActiveWallet(wallets, { preferredSourceKey: null, primaryAddress: E })
  assert.equal(picked.address, E)
  // 即使沒有 primaryAddress，已連結的錢包仍優先於未連結的
  assert.equal(selectActiveWallet(wallets, none).address, E)
})

test('Wallet 登入者：在錢包內切到另一個（未連結的）帳戶 → 跟著換過去', () => {
  // MetaMask connector 只回報目前選用的帳戶，所以切換後清單裡只剩 B。
  const wallets = [metamask(B, 3000, false)]
  assert.equal(selectActiveWallet(wallets, { preferredSourceKey: null, primaryAddress: A }).address, B)
})

test('主要錢包（user.wallet）已連線時優先，與連線先後無關', () => {
  const early = [embedded(1000), metamask(A, 2000, true)]
  const late = [embedded(3000), metamask(A, 2000, true)]
  assert.equal(selectActiveWallet(early, { preferredSourceKey: null, primaryAddress: A.toLowerCase() }).address, A)
  assert.equal(selectActiveWallet(late, { preferredSourceKey: null, primaryAddress: A.toLowerCase() }).address, A)
})

test('主要錢包必須已連結：地址相同但未連結不算', () => {
  const wallets = [metamask(A, 2000, false), embedded(1000)]
  assert.equal(selectActiveWallet(wallets, { preferredSourceKey: null, primaryAddress: A }).address, E)
})

test('使用者明確選擇的來源優先於一切，並跟隨該錢包內的帳戶切換', () => {
  const source = walletSourceKey({ walletClientType: 'metamask', connectorType: 'injected' })
  assert.equal(source, 'metamask:injected')
  const before = [embedded(3000), metamask(A, 1000, true)]
  assert.equal(selectActiveWallet(before, { preferredSourceKey: source, primaryAddress: E }).address, A)
  // 沒有其他已連結的錢包時（Wallet 登入者），在 MetaMask 內切到 B：來源不變，地址換成 B
  const after = [metamask(B, 4000, false)]
  assert.equal(selectActiveWallet(ownedWallets(after), { preferredSourceKey: source, primaryAddress: A }).address, B)
})

test('ownedWallets：Email 登入後，瀏覽器裡自動重連的 MetaMask（未連結）不列出、不能選', () => {
  const source = walletSourceKey({ walletClientType: 'metamask', connectorType: 'injected' })
  const wallets = [metamask(B, 4000, false), embedded(1000)]
  assert.deepEqual(ownedWallets(wallets).map((w) => w.address), [E])
  // 先前選過 MetaMask 這個來源（偏好存在 localStorage）也選不到
  assert.equal(selectActiveWallet(ownedWallets(wallets), { preferredSourceKey: source, primaryAddress: E }).address, E)
})

test('ownedWallets：已連結的外部錢包保留；同時連著的未連結錢包排除', () => {
  const coinbase = { address: B, walletClientType: 'coinbase_wallet', connectorType: 'coinbase_wallet', connectedAt: 5000, linked: false }
  // Wallet 登入者（MetaMask A 已連結），瀏覽器另外自動重連了未連結的 Coinbase
  assert.deepEqual(ownedWallets([metamask(A, 1000, true), coinbase]).map((w) => w.address), [A])
  // Email 登入者另外連結過 MetaMask A：兩個都保留
  assert.deepEqual(ownedWallets([embedded(1000), metamask(A, 2000, true)]).map((w) => w.address), [E, A])
})

test('ownedWallets：沒有任何已連結的錢包在線時全部保留（Wallet 登入後在錢包內切換帳戶）', () => {
  const wallets = [metamask(B, 3000, false)]
  assert.deepEqual(ownedWallets(wallets), wallets)
  assert.deepEqual(ownedWallets([]), [])
})

test('明確選擇的來源已不在 → 退回預設規則', () => {
  const wallets = [embedded(1000)]
  assert.equal(selectActiveWallet(wallets, { preferredSourceKey: 'metamask:injected', primaryAddress: null }).address, E)
})

test('同一層多個候選時取 connectedAt 最新者，不看陣列順序', () => {
  const coinbase = { address: B, walletClientType: 'coinbase_wallet', connectorType: 'coinbase_wallet', connectedAt: 5000, linked: false }
  assert.equal(selectActiveWallet([metamask(A, 1000, false), coinbase], none).address, B)
  assert.equal(selectActiveWallet([coinbase, metamask(A, 1000, false)], none).address, B)
})

test('isUserRejection：拒絕不是錯誤', () => {
  assert.equal(isUserRejection({ code: 4001, message: 'User rejected the request.' }), true)
  assert.equal(isUserRejection({ code: 'ACTION_REJECTED' }), true)
  assert.equal(isUserRejection(new Error('MetaMask Tx Signature: User denied transaction signature.')), true)
  assert.equal(isUserRejection({ code: 4902, message: 'Unrecognized chain ID' }), false)
  assert.equal(isUserRejection(new Error('Unsupported chainId: 31337')), false)
  assert.equal(isUserRejection(null), false)
  assert.equal(isUserRejection('rejected'), false)
})

test('classifyAccountCode：EOA、EIP-7702 委派、合約錢包、無法判讀', () => {
  assert.equal(classifyAccountCode('0x'), 'eoa')
  assert.equal(classifyAccountCode('0xef0100' + 'ab'.repeat(20)), 'eoa')
  assert.equal(classifyAccountCode('0x6080604052'), 'contract')
  // 長度不對的 0xef0100 前綴不是合法的委派標記
  assert.equal(classifyAccountCode('0xef0100abcd'), 'contract')
  assert.equal(classifyAccountCode(null), 'unknown')
  assert.equal(classifyAccountCode(undefined), 'unknown')
  assert.equal(classifyAccountCode('nonsense'), 'unknown')
})

test('confirmEoa：簽名前在目標鏈上確認；合約錢包與無法判讀（unknown）都不放行（FP-10）', async () => {
  const requests = []
  const rpc = (code) => async (args) => {
    requests.push(args)
    if (code instanceof Error) throw code
    return code
  }
  await confirmEoa(rpc('0x'), A)
  assert.deepEqual(requests[0], { method: 'eth_getCode', params: [A, 'latest'] })
  await confirmEoa(rpc('0xef0100' + 'ab'.repeat(20)), A)
  await assert.rejects(confirmEoa(rpc('0x6080604052'), A), /合約錢包/)
  await assert.rejects(confirmEoa(rpc(new Error('rpc down')), A), /無法確認/)
  await assert.rejects(confirmEoa(rpc(null), A), /無法確認/)
})
