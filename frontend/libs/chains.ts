import { t, lazy } from '@/libs/i18n'
/**
 * chainId 對應的鏈定義與顯示名稱（TASK-FE-A1）。
 *
 * 前端不寫死「目前使用哪一條鏈」：預期鏈來自 NEXT_PUBLIC_CHAIN_ID，實際鏈來自 `GET /meta`。
 * 這裡只是「已知鏈」的對照表，用於顯示名稱以及提供 Privy 切鏈所需的鏈參數。
 * D7：部署目標限定 L2；31337 僅供本機 anvil 整合測試。
 */
import { defineChain, type Chain } from 'viem'
import { arbitrumSepolia, base, baseSepolia, foundry, sepolia } from 'viem/chains'

interface KnownChain {
  chain: Chain
  label: string
}

/** 本機整合測試的來源鏈（第二個 anvil；見 Backend/test/integration/crosschain-harness.js）。 */
const localSource = defineChain({
  id: 31338,
  name: 'Anvil (source)',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1:8546'] } },
})

/** 本機雙來源測試的第二條來源鏈（第三個 anvil，CCTP domain 3）；埠號沿用 31338 的 8546 往後一號。 */
const localSource2 = defineChain({
  id: 31339,
  name: 'Anvil (source 2)',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1:8547'] } },
})

const KNOWN_CHAINS: Record<number, KnownChain> = lazy(() => ({
  [baseSepolia.id]: { chain: baseSepolia, label: 'Base Sepolia' },
  [base.id]: { chain: base, label: 'Base' },
  [foundry.id]: { chain: foundry, label: 'Anvil' },
  // 跨鏈入金的來源鏈：只用於在來源鏈送出燒毀交易，帳戶資料仍以預期鏈為準
  [sepolia.id]: { chain: sepolia, label: 'Ethereum Sepolia' },
  [arbitrumSepolia.id]: { chain: arbitrumSepolia, label: 'Arbitrum Sepolia' },
  [localSource.id]: { chain: localSource, label: t("Anvil（來源鏈）") },
  [localSource2.id]: { chain: localSource2, label: t("Anvil（第二條來源鏈）") },
}))

/**
 * 預期鏈對應的跨鏈入金來源鏈。錢包只能切換到登入元件已知的鏈，所以這份清單在建置時固定；
 * 實際可用的來源鏈、合約位址與費率仍以 `GET /crosschain/config` 為準（Gateway 回報了這裡沒有的鏈時，
 * 入金頁顯示「前端未內建」而不代為送出交易）。
 */
const SOURCE_CHAINS: Record<number, number[]> = {
  [baseSepolia.id]: [sepolia.id, arbitrumSepolia.id],
  [foundry.id]: [localSource.id, localSource2.id],
}

/**
 * Circle CCTP V2 在各鏈的合約與 USDC 位址（取自 Circle 文件；各測試網的 TokenMessengerV2 位址相同）。
 * 入金頁送出交易的對象（approve 的 spender、燒毀的合約與代幣）必須與這裡一致，
 * 不單憑 Gateway 的回應：Gateway 或其回應被竄改時，不能讓使用者對陌生的合約授權。
 * 本機測試鏈使用每次重新部署的模擬合約，沒有固定位址。
 */
export interface CctpPin {
  domain: number
  tokenMessenger: string
  usdc: string
}

const CCTP_PINS: Record<number, CctpPin> = {
  [sepolia.id]: {
    domain: 0,
    tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
    usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
  },
  [arbitrumSepolia.id]: {
    domain: 3,
    tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
    usdc: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
  },
  [baseSepolia.id]: {
    domain: 6,
    tokenMessenger: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
    usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  },
}

const LOCAL_CHAIN_IDS: readonly number[] = [foundry.id, localSource.id, localSource2.id]

export function cctpPin(chainId: number): CctpPin | null {
  return CCTP_PINS[chainId] ?? null
}

/** 本機測試鏈（anvil）：合約每次重新部署，無法也不需要與固定位址比對。 */
export function isLocalChain(chainId: number): boolean {
  return LOCAL_CHAIN_IDS.includes(chainId)
}

export function crossChainSourceChains(expectedChainId: number | null | undefined): Chain[] {
  if (typeof expectedChainId !== 'number') return []
  return (SOURCE_CHAINS[expectedChainId] ?? []).map((id) => KNOWN_CHAINS[id].chain)
}

export function getKnownChain(chainId: number | null | undefined): Chain | null {
  if (typeof chainId !== 'number') return null
  return KNOWN_CHAINS[chainId]?.chain ?? null
}

export function isKnownChain(chainId: number | null | undefined): boolean {
  return getKnownChain(chainId) !== null
}

/** 區塊瀏覽器網址（不含結尾斜線）；未知的鏈或本機鏈回傳 null。 */
export function explorerUrl(chainId: number | null | undefined): string | null {
  const url = getKnownChain(chainId)?.blockExplorers?.default?.url
  return url ? url.replace(/\/+$/, '') : null
}

/** 未知的 chainId 不捏造名稱，直接顯示數字。 */
export function chainDisplayName(chainId: number | null | undefined): string {
  if (typeof chainId !== 'number' || !Number.isFinite(chainId)) return t("未知網路")
  return KNOWN_CHAINS[chainId]?.label ?? `chainId ${chainId}`
}

/** 解析 CAIP-2（例如 `eip155:84532`）；格式不符回傳 null。 */
export function parseCaip2(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = /^eip155:([1-9]\d{0,15})$/.exec(value)
  if (!match) return null
  const id = Number(match[1])
  return Number.isSafeInteger(id) ? id : null
}

export function toCaip2(chainId: number): string {
  return `eip155:${chainId}`
}
