/**
 * 讀取 Exit 被挑戰項目的鏈上狀態（審查 R-9）。
 *
 * 每個項目需要兩個讀取（ExitManager.getChallengeInfo、Vault.isSettled）。項目可能有上百個，逐筆呼叫會被公開 RPC 限流，
 * 所以有 Multicall3（各鏈相同的位址）時以 aggregate3 合併成少數幾次 eth_call；鏈上沒有它（例如本機 anvil）或合併呼叫失敗時，
 * 退回逐筆讀取並限制同時呼叫數。兩種方式讀到的是同樣的資料，Multicall3 只是唯讀的合併呼叫，不經手資金。
 */
import type { Address, Hex, PublicClient } from 'viem'
import { EXIT_MANAGER_ABI, VAULT_ABI } from './contracts'
import type { ExitChallengeItem } from './protocol'

/** Multicall3 的標準位址（Base、Base Sepolia、Ethereum 等皆相同） */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'
/** 每次合併呼叫的項目數（每個項目兩個子呼叫） */
export const MULTICALL_ITEMS = 100
/** 逐筆讀取時同時進行的呼叫數 */
export const FALLBACK_CONCURRENCY = 4

type Reader = Pick<PublicClient, 'readContract' | 'multicall' | 'getCode'>

export async function readChallengeItems(
  reader: Reader,
  p: { exitManager: Address; vault: Address; exitId: bigint; ids: readonly Hex[] | readonly string[] },
): Promise<ExitChallengeItem[]> {
  const ids = p.ids as readonly Hex[]
  if (ids.length === 0) return []
  if (await hasMulticall(reader)) {
    try {
      return await viaMulticall(reader, p.exitManager, p.vault, p.exitId, ids)
    } catch {
      // 節點不支援、回應過大或其他錯誤：改逐筆讀取
    }
  }
  return oneByOne(reader, p.exitManager, p.vault, p.exitId, ids)
}

async function hasMulticall(reader: Reader): Promise<boolean> {
  try {
    const code = await reader.getCode({ address: MULTICALL3 })
    return !!code && code !== '0x'
  } catch {
    return false
  }
}

async function viaMulticall(reader: Reader, exitManager: Address, vault: Address, exitId: bigint, ids: readonly Hex[]): Promise<ExitChallengeItem[]> {
  const out: ExitChallengeItem[] = []
  for (let start = 0; start < ids.length; start += MULTICALL_ITEMS) {
    const chunk = ids.slice(start, start + MULTICALL_ITEMS)
    const contracts = chunk.flatMap((id) => [
      { address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengeInfo', args: [exitId, id] } as const,
      { address: vault, abi: VAULT_ABI, functionName: 'isSettled', args: [id] } as const,
    ])
    const results = (await reader.multicall({ contracts, allowFailure: false, multicallAddress: MULTICALL3 })) as unknown[]
    chunk.forEach((id, i) => {
      const info = results[2 * i] as { cap: bigint; settleDeadline: bigint | number }
      out.push({ macaroonId: id, cap: info.cap, settleDeadline: Number(info.settleDeadline), settled: results[2 * i + 1] as boolean })
    })
  }
  return out
}

async function oneByOne(reader: Reader, exitManager: Address, vault: Address, exitId: bigint, ids: readonly Hex[]): Promise<ExitChallengeItem[]> {
  const items: ExitChallengeItem[] = new Array(ids.length)
  let next = 0
  const worker = async () => {
    while (next < ids.length) {
      const i = next++
      const id = ids[i]
      const info = await reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengeInfo', args: [exitId, id] })
      const settled = await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'isSettled', args: [id] })
      items[i] = { macaroonId: id, cap: info.cap, settleDeadline: Number(info.settleDeadline), settled }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FALLBACK_CONCURRENCY, ids.length) }, worker))
  return items
}
