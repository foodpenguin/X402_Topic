'use client'
import { t } from '@/libs/i18n'

/**
 * 多步驟資金操作的共用流程（版面圖鑑 P09 步驟精靈）。
 *
 * - 每一步明確標示「等待中／進行中／完成／失敗／略過」，前一步完成不代表後一步完成：
 *   「錢包已簽名」「交易已確認」「Gateway 帳本已同步」是三件不同的事（AGENTS.md 前端規則）。
 * - 同一時間只執行一個流程；重複按下不會送出第二次。
 * - 錢包操作前確認：已連線、不是唯讀檢視、本階段只支援 EOA（D12）、錢包在正確的鏈上（必要時請錢包切換）。
 */
import { useCallback, useRef, useState } from 'react'
import { createPublicClient, createWalletClient, custom, type Chain, type PublicClient, type WalletClient } from 'viem'
import { getKnownChain, chainDisplayName } from '@/libs/chains'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { fetchMeta } from '@/libs/api/endpoints'
import { FlowError, flowErrorMessage } from '@/libs/onchain'
import { confirmEoa } from '@/libs/wallet-select'

export type FlowStepState = 'pending' | 'active' | 'done' | 'failed' | 'skipped'

export interface FlowStepDef {
  key: string
  label: string
}

export interface FlowStep extends FlowStepDef {
  state: FlowStepState
  detail: string | null
  txHash: string | null
}

export interface FlowContext {
  /** 執行一步：開始時標為進行中，成功標為完成，拋出錯誤時標為失敗。 */
  step: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  skip: (key: string, detail?: string) => void
  detail: (key: string, text: string | null) => void
  tx: (key: string, hash: string) => void
  /** 直接設定某一步的狀態（例如同步逾時：資金沒有問題，只是 Gateway 尚未反映，標為等待中而不是失敗）。 */
  mark: (key: string, state: FlowStepState, detail?: string | null) => void
}

export type FlowStatus = 'idle' | 'running' | 'done' | 'failed'

function initialSteps(defs: FlowStepDef[]): FlowStep[] {
  return defs.map((d) => ({ ...d, state: 'pending', detail: null, txHash: null }))
}

export function useTxFlow(defs: FlowStepDef[]) {
  const [steps, setSteps] = useState<FlowStep[]>(() => initialSteps(defs))
  const [status, setStatus] = useState<FlowStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const running = useRef(false)
  const defsRef = useRef(defs)
  defsRef.current = defs

  const update = useCallback((key: string, patch: Partial<FlowStep>) => {
    setSteps((list) => list.map((s) => (s.key === key ? { ...s, ...patch } : s)))
  }, [])

  const reset = useCallback(() => {
    if (running.current) return
    setSteps(initialSteps(defsRef.current))
    setStatus('idle')
    setError(null)
  }, [])

  const run = useCallback(
    async (fn: (ctx: FlowContext) => Promise<void>, stepDefs?: FlowStepDef[]): Promise<boolean> => {
      if (running.current) return false
      running.current = true
      // 同一個頁面有多種動作（例如 Exit 的發起／領取／取消）時，執行當下指定這次的步驟
      if (stepDefs) defsRef.current = stepDefs
      setSteps(initialSteps(defsRef.current))
      setStatus('running')
      setError(null)
      let current: string | null = null
      const ctx: FlowContext = {
        step: async (key, body) => {
          current = key
          update(key, { state: 'active' })
          const result = await body()
          update(key, { state: 'done' })
          current = null
          return result
        },
        skip: (key, detail) => update(key, { state: 'skipped', detail: detail ?? null }),
        detail: (key, text) => update(key, { detail: text }),
        tx: (key, hash) => update(key, { txHash: hash }),
        mark: (key, state, detail) => update(key, detail === undefined ? { state } : { state, detail }),
      }
      try {
        await fn(ctx)
        setStatus('done')
        return true
      } catch (err) {
        if (current) update(current, { state: 'failed' })
        setError(flowErrorMessage(err))
        setStatus('failed')
        return false
      } finally {
        running.current = false
      }
    },
    [update]
  )

  return { steps, status, error, run, reset, busy: status === 'running' }
}

type Address = `0x${string}`

export interface WalletSession {
  account: Address
  chain: Chain
  walletClient: WalletClient
  /** 經由錢包的 provider 讀鏈（與送出交易的節點一致，用於等待收據） */
  publicClient: PublicClient
}

/**
 * 取得可送交易的錢包。呼叫時才請錢包切換網路（使用者按下按鈕之後），不在載入頁面時打擾。
 * 切到目標鏈之後、任何簽名之前，在那條鏈上確認錢包是 EOA（D12、FP-10）：頁面上的 accountKind
 * 只在錢包已在預期鏈上時才查，切鏈前是 unknown；這裡不採信 unknown，查不到也不放行。
 */
export function useWalletSession() {
  const wallet = useActiveWallet()
  return useCallback(
    async (chainId: number): Promise<WalletSession> => {
      if (wallet.status !== 'connected' || !wallet.address) throw new FlowError(t("請先連接錢包。"))
      if (wallet.accountKind === 'contract') {
        throw new FlowError(t("此錢包是合約錢包。本階段只支援 EOA，不支援 ERC-1271 合約簽名（D12）。"))
      }
      const chain = getKnownChain(chainId)
      if (!chain) throw new FlowError(t("前端沒有 {0} 的鏈設定，無法送出交易。", chainDisplayName(chainId)))
      if (wallet.chainId !== chainId) await wallet.switchToChain(chainId)
      const provider = await wallet.getProvider()
      if (!provider) throw new FlowError(t("無法取得錢包的連線，請重新連接錢包。"))
      const transport = custom(provider)
      const account = wallet.address as Address
      const publicClient = createPublicClient({ chain, transport }) as PublicClient
      const actual = await publicClient.getChainId()
      if (actual !== chainId) {
        throw new FlowError(t("錢包目前在 {0}，需要切換到 {1} 後再試。", chainDisplayName(actual), chainDisplayName(chainId)))
      }
      if (!wallet.isEmbedded) {
        try {
          await confirmEoa((args) => provider.request(args), account)
        } catch (error) {
          throw new FlowError(error instanceof Error ? error.message : String(error))
        }
      }
      const walletClient = createWalletClient({ account, chain, transport })
      return { account, chain, walletClient, publicClient }
    },
    [wallet]
  )
}

/** 等待交易收據；revert 時拋出（收據狀態不是 success）。 */
export async function waitForSuccess(client: PublicClient, hash: `0x${string}`): Promise<{ blockNumber: bigint }> {
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 180_000 })
  if (receipt.status !== 'success') throw new FlowError(t("交易已上鏈但執行失敗（revert），資金沒有變動。"))
  return { blockNumber: receipt.blockNumber }
}

const SYNC_POLL_MS = 4_000

/**
 * 等待 Gateway 的 Indexer 連續套用到指定區塊（`/meta.indexer.appliedBlock`，規格 §10）。
 * 逾時回傳 false：交易已在鏈上生效，只是 Gateway 尚未反映，畫面之後會自動更新。
 */
export async function waitForIndexer(blockNumber: bigint, timeoutMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const meta = await fetchMeta()
      const applied = meta.indexer.appliedBlock
      if (applied !== null && BigInt(applied) >= blockNumber) return true
    } catch {
      // Gateway 暫時無法連線：繼續等待到逾時
    }
    await new Promise((resolve) => setTimeout(resolve, SYNC_POLL_MS))
  }
  return false
}
