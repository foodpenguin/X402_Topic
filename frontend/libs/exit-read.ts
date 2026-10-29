/**
 * 讀取 Exit 的鏈上狀態（審查 R-9；第二輪審查 S-8；第三輪審查 T-7、T-8、T-10）。
 *
 * 同一個區塊（T-8）：getExit、getExitWindow、可用餘額、未釋放的挑戰上限、挑戰清單、MAX_RELEASE_ITEMS 與每個項目的狀態，
 * 全部以同一個 blockNumber 讀取；「是否已過結算期限」用的鏈上時間也取自這個區塊。不會出現「Exit 是新的、項目是舊的」這種混合的畫面。
 *
 * 節點落後（T-7）：公開 RPC 背後有多個節點，取得區塊高度的節點可能比回答讀取的節點新，讀取釘選的區塊時得到
 * 「header not found」（geth eth/api_backend.go）、「block not found: …」（reth rpc-eth-types）或「unknown block」（anvil）。
 * 這時整組改用往前 2 個區塊重讀一次；仍失敗就以 latest 讀取，並回報 consistent: false，畫面提示「資料可能不在同一個區塊」。
 *
 * 合併呼叫：每個項目需要兩個讀取（ExitManager.getChallengeInfo、Vault.isSettled）。項目可能有上百個，逐筆呼叫會被公開 RPC 限流，
 * 所以有 Multicall3（各鏈相同的位址）時以 aggregate3 合併成少數幾次 eth_call。某一批合併呼叫失敗時，只把那一批改成逐筆讀取；
 * 逐筆讀取時同時最多 FALLBACK_IN_FLIGHT 個 eth_call（T-10）。鏈上是否有 Multicall3 依 chainId 快取（讀不到時不快取，下次再查）。
 * 兩種方式讀到的是同樣的資料，Multicall3 只是唯讀的合併呼叫，不經手資金。
 */
import type { Address, Hex, PublicClient } from 'viem'
import { EXIT_MANAGER_ABI, VAULT_ABI } from './contracts'
import type { ExitChallengeItem } from './protocol'

/** Multicall3 的標準位址（Base、Base Sepolia、Ethereum 等皆相同） */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'
/** 每次合併呼叫的項目數（每個項目兩個子呼叫） */
export const MULTICALL_ITEMS = 100
/** 逐筆讀取時同時進行的 eth_call 上限（T-10） */
export const FALLBACK_IN_FLIGHT = 4
/** 節點還沒有釘選的區塊時，往前退幾個區塊重讀（T-7） */
export const BLOCK_FALLBACK_DEPTH = BigInt(2)

type Reader = Pick<PublicClient, 'readContract' | 'multicall' | 'getCode' | 'getBlockNumber' | 'getBlock'> & { chain?: { id: number } }

const multicallByChain = new Map<number, boolean>()

/** 測試用：清除「鏈上是否有 Multicall3」的快取 */
export function _resetMulticallCache(): void {
  multicallByChain.clear()
}

/** 讀取釘選的區塊時，節點還沒有那個區塊（落後的節點）。看錯誤本身與它的 cause 鏈上的訊息與 details */
export function isUnknownBlockError(error: unknown): boolean {
  const re = /unknown block|header not found|block not found|block \S+ not found/i
  let current: unknown = error
  for (let i = 0; i < 8 && current; i++) {
    const e = current as { message?: unknown; details?: unknown; shortMessage?: unknown; cause?: unknown }
    if ([e.message, e.details, e.shortMessage].some((t) => typeof t === 'string' && re.test(t))) return true
    current = e.cause
  }
  return false
}

/**
 * 以同一個區塊讀取一組資料（T-7、T-8）：先用 head；節點還沒有這個區塊時整組改用 head − 2 重讀一次；
 * 仍失敗則以 latest 讀取（read(null)），consistent 為 false。其他錯誤原樣拋出。
 */
export async function readAtSameBlock<T>(
  head: bigint,
  read: (blockNumber: bigint | null) => Promise<T>,
): Promise<{ value: T; blockNumber: bigint | null; consistent: boolean }> {
  try {
    return { value: await read(head), blockNumber: head, consistent: true }
  } catch (error) {
    if (!isUnknownBlockError(error)) throw error
  }
  const back = head > BLOCK_FALLBACK_DEPTH ? head - BLOCK_FALLBACK_DEPTH : BigInt(0)
  try {
    return { value: await read(back), blockNumber: back, consistent: true }
  } catch (error) {
    if (!isUnknownBlockError(error)) throw error
  }
  return { value: await read(null), blockNumber: null, consistent: false }
}

export interface ExitSnapshot {
  exitId: bigint
  amount: bigint
  claimable: bigint
  requestedAt: number
  claimableAt: number
  status: number
  window: number
  available: bigint
  /** 讀取的那個區塊的時間（秒） */
  blockTimestamp: number
  /** 新版 ExitManager（C-1／C-2）；舊部署沒有 getOutstandingChallenged 時為 false */
  v2: boolean
  /** v2：未釋放的挑戰上限；舊版：已挑戰總額 */
  outstanding: bigint
  items: ExitChallengeItem[]
  /** 挑戰項目超過一次讀取的上限 */
  itemsTruncated: boolean
  maxReleaseItems: number
  /** 讀取的區塊；null 表示節點一直沒有釘選的區塊，改以 latest 讀取 */
  blockNumber: bigint | null
  /** false：各項資料可能不是同一個區塊的狀態（畫面要提示） */
  consistent: boolean
}

/**
 * Exit 的完整狀態，全部來自同一個區塊（T-8；節點落後時見 readAtSameBlock）。
 * @param p.isMissingFunction  呼叫的函式在合約上不存在（舊版部署）；由呼叫端提供（libs/onchain 的 isMissingContractFunction）
 */
export async function readExitSnapshot(
  reader: Reader,
  p: { exitManager: Address; vault: Address; account: Address; maxItems: number; isMissingFunction: (error: unknown) => boolean },
): Promise<ExitSnapshot> {
  const head = await reader.getBlock()
  const r = await readAtSameBlock(head.number as bigint, async (blockNumber) => {
    const at = blockNumber === null ? {} : { blockNumber }
    const em = { address: p.exitManager, abi: EXIT_MANAGER_ABI } as const
    const [exit, window, available, block] = await Promise.all([
      reader.readContract({ ...em, functionName: 'getExit', args: [p.account], ...at }),
      reader.readContract({ ...em, functionName: 'getExitWindow', ...at }),
      reader.readContract({ address: p.vault, abi: VAULT_ABI, functionName: 'getAvailableBalance', args: [p.account], ...at }),
      blockNumber === null || blockNumber === head.number ? Promise.resolve(head) : reader.getBlock({ blockNumber }),
    ])
    const base = {
      exitId: exit.exitId,
      amount: exit.amount,
      claimable: exit.claimable,
      requestedAt: Number(exit.requestedAt),
      claimableAt: Number(exit.claimableAt),
      status: Number(exit.status),
      window: Number(window),
      available,
      blockTimestamp: Number(block.timestamp),
    }
    if (exit.exitId === BigInt(0)) return { ...base, v2: true, outstanding: BigInt(0), items: [], itemsTruncated: false, maxReleaseItems: p.maxItems }
    let outstanding: bigint
    try {
      outstanding = await reader.readContract({ ...em, functionName: 'getOutstandingChallenged', args: [exit.exitId], ...at })
    } catch (error) {
      if (!p.isMissingFunction(error)) throw error
      // 舊版部署：沿用已挑戰總額與 finalizeExit
      const total = await reader.readContract({ ...em, functionName: 'getChallengedTotal', args: [exit.exitId], ...at })
      return { ...base, v2: false, outstanding: total, items: [], itemsTruncated: false, maxReleaseItems: p.maxItems }
    }
    const [ids, max] = await Promise.all([
      reader.readContract({ ...em, functionName: 'getChallengedIds', args: [exit.exitId], ...at }),
      reader.readContract({ ...em, functionName: 'MAX_RELEASE_ITEMS', ...at }).catch((error: unknown) => {
        if (isUnknownBlockError(error)) throw error
        return BigInt(p.maxItems)
      }),
    ])
    const slice = ids.slice(0, p.maxItems)
    const items = await readChallengeItems(reader, { exitManager: p.exitManager, vault: p.vault, exitId: exit.exitId, ids: slice, blockNumber })
    const maxReleaseItems = Math.min(p.maxItems, Math.max(1, Number(max)))
    return { ...base, v2: true, outstanding, items, itemsTruncated: ids.length > slice.length, maxReleaseItems }
  })
  return { ...r.value, blockNumber: r.blockNumber, consistent: r.consistent }
}

/**
 * 被挑戰項目的狀態。
 * @param p.blockNumber  釘選的區塊；省略時先讀目前的區塊高度再釘選；null 表示以 latest 讀取（節點一直沒有釘選的區塊，T-7）
 */
export async function readChallengeItems(
  reader: Reader,
  p: { exitManager: Address; vault: Address; exitId: bigint; ids: readonly Hex[] | readonly string[]; blockNumber?: bigint | null },
): Promise<ExitChallengeItem[]> {
  const ids = p.ids as readonly Hex[]
  if (ids.length === 0) return []
  const blockNumber = p.blockNumber === undefined ? await reader.getBlockNumber() : p.blockNumber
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
    } catch (error) {
      if (isUnknownBlockError(error)) throw error // 節點沒有這個區塊：由 readAtSameBlock 整組重讀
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

const atBlock = (blockNumber: bigint | null) => (blockNumber === null ? {} : { blockNumber })

async function viaMulticall(
  reader: Reader,
  exitManager: Address,
  vault: Address,
  exitId: bigint,
  ids: readonly Hex[],
  start: number,
  end: number,
  items: ExitChallengeItem[],
  blockNumber: bigint | null,
): Promise<void> {
  const chunk = ids.slice(start, end)
  const contracts = chunk.flatMap((id) => [
    { address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengeInfo', args: [exitId, id] } as const,
    { address: vault, abi: VAULT_ABI, functionName: 'isSettled', args: [id] } as const,
  ])
  const results = (await reader.multicall({ contracts, allowFailure: false, multicallAddress: MULTICALL3, ...atBlock(blockNumber) })) as unknown[]
  chunk.forEach((id, i) => {
    const info = results[2 * i] as { cap: bigint; settleDeadline: bigint | number }
    items[start + i] = { macaroonId: id, cap: info.cap, settleDeadline: Number(info.settleDeadline), settled: results[2 * i + 1] as boolean }
  })
}

/** 逐筆讀取：每個項目兩個 eth_call，全部排成一列，同時最多 FALLBACK_IN_FLIGHT 個（T-10） */
async function oneByOne(
  reader: Reader,
  exitManager: Address,
  vault: Address,
  exitId: bigint,
  ids: readonly Hex[],
  start: number,
  end: number,
  items: ExitChallengeItem[],
  blockNumber: bigint | null,
): Promise<void> {
  const info = new Map<number, { cap: bigint; settleDeadline: bigint | number }>()
  const settled = new Map<number, boolean>()
  const calls: (() => Promise<void>)[] = []
  for (let i = start; i < end; i++) {
    const id = ids[i]
    calls.push(async () => {
      info.set(i, await reader.readContract({ address: exitManager, abi: EXIT_MANAGER_ABI, functionName: 'getChallengeInfo', args: [exitId, id], ...atBlock(blockNumber) }))
    })
    calls.push(async () => {
      settled.set(i, await reader.readContract({ address: vault, abi: VAULT_ABI, functionName: 'isSettled', args: [id], ...atBlock(blockNumber) }))
    })
  }
  let next = 0
  const worker = async () => {
    while (next < calls.length) await calls[next++]()
  }
  await Promise.all(Array.from({ length: Math.min(FALLBACK_IN_FLIGHT, calls.length) }, worker))
  for (let i = start; i < end; i++) {
    const it = info.get(i) as { cap: bigint; settleDeadline: bigint | number }
    items[i] = { macaroonId: ids[i], cap: it.cap, settleDeadline: Number(it.settleDeadline), settled: settled.get(i) as boolean }
  }
}
