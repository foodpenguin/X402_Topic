/**
 * chainId 對應的鏈定義與顯示名稱（TASK-FE-A1）。
 *
 * 前端不寫死「目前使用哪一條鏈」：預期鏈來自 NEXT_PUBLIC_CHAIN_ID，實際鏈來自 `GET /meta`。
 * 這裡只是「已知鏈」的對照表，用於顯示名稱以及提供 Privy 切鏈所需的鏈參數。
 * D7：部署目標限定 L2；31337 僅供本機 anvil 整合測試。
 */
import type { Chain } from 'viem'
import { base, baseSepolia, foundry } from 'viem/chains'

interface KnownChain {
  chain: Chain
  label: string
}

const KNOWN_CHAINS: Record<number, KnownChain> = {
  [baseSepolia.id]: { chain: baseSepolia, label: 'Base Sepolia' },
  [base.id]: { chain: base, label: 'Base' },
  [foundry.id]: { chain: foundry, label: '本機 Anvil' },
}

export function getKnownChain(chainId: number | null | undefined): Chain | null {
  if (typeof chainId !== 'number') return null
  return KNOWN_CHAINS[chainId]?.chain ?? null
}

export function isKnownChain(chainId: number | null | undefined): boolean {
  return getKnownChain(chainId) !== null
}

/** 未知的 chainId 不捏造名稱，直接顯示數字。 */
export function chainDisplayName(chainId: number | null | undefined): string {
  if (typeof chainId !== 'number' || !Number.isFinite(chainId)) return '未知網路'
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
