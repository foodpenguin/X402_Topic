/**
 * 讀取 Exit 被挑戰項目的鏈上狀態（審查 R-9；第二輪審查 S-8）。
 *
 * 每個項目需要兩個讀取（ExitManager.getChallengeInfo、Vault.isSettled）。項目可能有上百個，逐筆呼叫會被公開 RPC 限流，
 * 所以有 Multicall3（各鏈相同的位址）時以 aggregate3 合併成少數幾次 eth_call。
 *   - 所有批次（含逐筆補讀）都以同一個 blockNumber 讀取，不會混到不同區塊的狀態。
 *   - 某一批合併呼叫失敗時，只把那一批改成逐筆讀取，其他批次的結果保留。
 *   - 逐筆讀取時每個項目的兩個呼叫並行，同時處理 FALLBACK_CONCURRENCY 個項目（與改用 Multicall3 之前相同）。
 *   - 鏈上是否有 Multicall3 依 chainId 快取（讀不到時不快取，下次再查）。
 * 兩種方式讀到的是同樣的資料，Multicall3 只是唯讀的合併呼叫，不經手資金。
 */
import type { Address, Hex, PublicClient } from 'viem'
import { EXIT_MANAGER_ABI, VAULT_ABI } from './contracts'
import type { ExitChallengeItem } from './protocol'

/** Multicall3 的標準位址（Base、Base Sepolia、Ethereum 等皆相同） */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'
/** 每次合併呼叫的項目數（每個項目兩個子呼叫） */
export const MULTICALL_ITEMS = 100
/** 逐筆讀取時同時處理的項目數（每個項目兩個呼叫並行） */
export const FALLBACK_CONCURRENCY = 10

type Reader = Pick<PublicClient, 'readContract' | 'multicall' | 'getCode' | 'getBlockNumber'> & { chain?: { id: number } }

const multicallByChain = new Map<number, boolean>()

/** 測試用：清除「鏈上是否有 Multicall3」的快取 */
export function _resetMulticallCache(): void {
  multicallByChain.clear()
}

export async function readChallengeItems(
  reader: Reader,
  p: { exitManager: Address; vault: Address; exitId: bigint; ids: readonly Hex[] | readonly string[]; blockNumber?: bigint },
): Promise<ExitChallengeItem[]> {
  const ids = p.ids as readonly Hex[]
  if (ids.length === 0) return []
  const blockNumber = p.blockNumber ?? (await reader.getBlockNumber())
  const items: ExitChallengeItem[] = new Array(ids.length)
  if (!(await hasMulticall(reader))) {
    await oneByOne(reader, p.exitManager, p.vault, p.exitId, ids, 0, ids.length, items, blockNumber)
    return items
  }
  const failed: number[] = []
  for (let start = 0; start < ids.length; start += MULTICALL_ITEMS) {
    const end = Math.min(start + MULTICALL_ITEMS, ids.length)
    try {
      await viaMulticall(reader, p.exitManager, p.vault, p.exitId, ids, start, end, items, blockNumber)
    } catch {
      failed.push(start) // 節點不支援、回應過大或其他錯誤：只把這一批改成逐筆讀取
    }
  }
  for (const start of failed) {
    await oneByOne(reader, p.exitManager, p.vault, p.exitId, ids, start, Math.min(start + MULTICALL_ITEMS, ids.length), items, blockNumber)
  }
  return items
}

async function hasMulticall(reader: Reader): Promise<boolean> {
  const chainId = reader.chain?.id
  if (chainId !== undefined && multicallByChain.has(chainId)) return multicallByChain.get(chainId) as boolean
  let found: boolean
  try {
    const code = await reader.getCode({ address: MULTICALL3 })
    found = !!code && code !== '0x'
  } catch {
    return false // 讀不到：這次逐筆讀取，不快取
  }
  if (chainId !== undefined) multicallByChain.set(chainId, found)
  return found
}

async function viaMulticall(
  reader: Reader,
  exitManager: Address,
  vault: Address,
  exitId: bigint,
  ids: readonly Hex[],
  start: number,
  end: number,
  items: ExitChallengeItem[],
  blockNumber: bigint,
): Promise<void> {
  const chunk = ids.slice(start, end)
  const contracts = chunk.flatMap((id) => [
    { address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengeInfo', args: [exitId, id] } as const,
    { address: vault, abi: VAULT_ABI, functionName: 'isSettled', args: [id] } as const,
  ])
  const results = (await reader.multicall({ contracts, allowFailure: false, multicallAddress: MULTICALL3, blockNumber })) as unknown[]
  chunk.forEach((id, i) => {
    const info = results[2 * i] as { cap: bigint; settleDeadline: bigint | number }
    items[start + i] = { macaroonId: id, cap: info.cap, settleDeadline: Number(info.settleDeadline), settled: results[2 * i + 1] as boolean }
  })
}

async function oneByOne(
  reader: Reader,
  exitManager: Address,
  vault: Address,
  exitId: bigint,
  ids: readonly Hex[],
  start: number,
  end: number,
  items: ExitChallengeItem[],
  blockNumber: bigint,
): Promise<void> {
  let next = start
  const worker = async () => {
    while (next < end) {
      const i = next++
      const id = ids[i]
      const [info, settled] = await Promise.all([
        reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengeInfo', args: [exitId, id], blockNumber }),
        reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'isSettled', args: [id], blockNumber }),
      ])
      items[i] = { macaroonId: id, cap: info.cap, settleDeadline: Number(info.settleDeadline), settled }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FALLBACK_CONCURRENCY, end - start) }, worker))
}
