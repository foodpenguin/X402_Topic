'use client'
import { t } from '@/libs/i18n'

/**
 * 證據同步的 React 接線（代簽付款頁 /approvals 使用）：開啟瀏覽器本機的證據儲存、登入後自動同步、手動同步、匯出。
 * 同步與合併的規則在 libs/agent-evidence-store.ts（只增不刪、逐筆聯集；代理服務少給或改了本機已有的條目時保留本機的並回報）。
 *
 * 沒有登入也能看到並匯出「之前已同步到這個瀏覽器」的證據（以目前連線的錢包地址為擁有者）：
 * 代理服務不在線上或不配合時，本機的這一份就是退路。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  buildEvidenceRows,
  EvidenceFormatError,
  exportAll,
  exportOne,
  lastAttemptKey,
  lastSyncKey,
  listOwnerEvidence,
  openEvidenceStorage,
  syncEvidence,
  type EvidenceRecord,
  type EvidenceRow,
  type EvidenceStorage,
  type SyncResult,
} from '@/libs/agent-evidence-store'
import { describeAgentServiceError, type AgentCredentialInfo } from '@/libs/agent-service'
import type { AgentServiceState } from '@/libs/hooks/useAgentService'

export type ExportFile = { filename: string; text: string }

export interface AgentEvidenceState {
  /** 本機儲存開好了（開啟前是 false，此時畫面顯示載入中） */
  ready: boolean
  /** true：存在 IndexedDB，關閉分頁後仍在；false：IndexedDB 不可用，只在這個分頁的記憶體 */
  persistent: boolean
  rows: EvidenceRow[]
  lastSyncMs: number | null
  lastAttemptMs: number | null
  syncing: boolean
  progress: { done: number; total: number } | null
  /** 最近一輪同步的結果（含失敗的明細） */
  result: SyncResult | null
  /** 清單抓不到、儲存層寫入失敗等整體性的錯誤（已轉成說明） */
  error: string | null
  /** 單張失敗的說明（macaroonId → 說明） */
  failures: Record<string, string>
  signedIn: boolean
  sync: () => void
  /** 單張或全部匯出的檔案內容；由元件負責下載（沒有可匯出的東西時是 null） */
  exportOne: (macaroonId: string) => ExportFile | null
  exportAll: () => ExportFile | null
  /** 目前的擁有者（地址）；沒有連線錢包也沒有登入時是 null */
  owner: string | null
}

export function useAgentEvidence(svc: AgentServiceState, walletAddress: string | null): AgentEvidenceState {
  const session = svc.session
  const client = svc.client
  const owner = session?.address ?? walletAddress
  const signedIn = svc.state === 'signed-in' && session !== null && client !== null

  const [storage, setStorage] = useState<EvidenceStorage | null>(null)
  const [persistent, setPersistent] = useState(true)
  const [records, setRecords] = useState<EvidenceRecord[]>([])
  const [credentials, setCredentials] = useState<AgentCredentialInfo[] | null>(null)
  const [lastSyncMs, setLastSyncMs] = useState<number | null>(null)
  const [lastAttemptMs, setLastAttemptMs] = useState<number | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [progress, setProgress] = useState<AgentEvidenceState['progress']>(null)
  const [result, setResult] = useState<SyncResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [failures, setFailures] = useState<Record<string, string>>({})
  const alive = useRef(true)
  const running = useRef(false)
  const autoSyncedFor = useRef<string | null>(null)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 開啟本機儲存（IndexedDB；不可用就退回記憶體）
  // 卸載時關掉 IndexedDB 連線（開啟還沒完成就卸載的，完成後立刻關掉），不留著擋住別的分頁升級資料庫
  useEffect(() => {
    let cancelled = false
    let opened: EvidenceStorage | null = null
    void openEvidenceStorage().then((o) => {
      if (cancelled) {
        o.storage.close()
        return
      }
      opened = o.storage
      setStorage(o.storage)
      setPersistent(o.persistent)
    })
    return () => {
      cancelled = true
      opened?.close()
    }
  }, [])

  const reload = useCallback(async () => {
    if (!storage || !owner) {
      setRecords([])
      setLastSyncMs(null)
      setLastAttemptMs(null)
      return
    }
    try {
      const [list, sync, attempt] = await Promise.all([listOwnerEvidence(storage, owner), storage.getMeta(lastSyncKey(owner)), storage.getMeta(lastAttemptKey(owner))])
      if (!alive.current) return
      setRecords(list)
      setLastSyncMs(sync)
      setLastAttemptMs(attempt)
    } catch (e) {
      if (alive.current) setError(e instanceof Error && e.message ? t("讀取瀏覽器本機的證據失敗：{0}", e.message.slice(0, 120)) : t("讀取瀏覽器本機的證據失敗。"))
    }
  }, [storage, owner])

  useEffect(() => {
    void reload()
  }, [reload])

  const sync = useCallback(() => {
    if (!storage || !client || !session || running.current) return
    running.current = true
    setSyncing(true)
    setError(null)
    setProgress(null)
    const address = session.address
    void syncEvidence({
      owner: address,
      storage,
      listCredentials: async () => {
        const list = await client.listCredentials()
        if (alive.current) setCredentials(list)
        return list
      },
      fetchEvidence: (id) => client.getCredentialEvidence(id),
      cancelled: () => !alive.current,
      onProgress: (done, total) => {
        if (alive.current) setProgress({ done, total })
      },
    })
      .then((r) => {
        if (!alive.current) return
        setResult(r)
        setFailures(Object.fromEntries(r.failed.map((f) => [f.macaroonId, describeSyncFailure(f.error)])))
      })
      .catch((e: unknown) => {
        if (alive.current) setError(describeSyncFailure(e))
      })
      .finally(() => {
        running.current = false
        if (!alive.current) return
        setSyncing(false)
        setProgress(null)
        void reload()
      })
  }, [storage, client, session, reload])

  // 登入後（或換帳戶後）自動同步一次；之後要重新同步按按鈕
  useEffect(() => {
    if (!signedIn || !storage || !session) return
    if (autoSyncedFor.current === session.address) return
    autoSyncedFor.current = session.address
    sync()
  }, [signedIn, storage, session, sync])

  // 換帳戶：清掉上一個帳戶這一輪的畫面狀態（本機儲存的證據依擁有者分開顯示）
  useEffect(() => {
    setCredentials(null)
    setResult(null)
    setFailures({})
    setError(null)
  }, [owner])

  const failedIds = new Set(Object.keys(failures))
  const rows = buildEvidenceRows(signedIn ? credentials : null, records, failedIds)

  return {
    ready: storage !== null,
    persistent,
    rows,
    lastSyncMs,
    lastAttemptMs,
    syncing,
    progress,
    result,
    error,
    failures,
    signedIn,
    owner: owner ?? null,
    sync,
    exportOne: (macaroonId) => {
      const record = records.find((r) => r.macaroonId === macaroonId)
      return record ? exportOne(record) : null
    },
    exportAll: () => (owner && records.length > 0 ? exportAll(records, owner, Date.now()) : null),
  }
}

/** 同步失敗的說明：代理服務的錯誤用既有的說明，其餘（格式不對、無法寫入本機）用固定句子 */
function describeSyncFailure(error: unknown): string {
  if (error instanceof EvidenceFormatError) return t("代理服務回傳的證據格式不對或編號不符，沒有存入。")
  if (error instanceof Error && error.name !== 'AgentServiceError' && /quota|storage|indexeddb|transaction/i.test(`${error.name} ${error.message}`)) return t("無法寫入瀏覽器的儲存空間（可能是空間不足或私密模式）。")
  return describeAgentServiceError(error)
}

/**
 * 需要證據、但本機還沒有的憑證（例如剛完成的請求）：登入後的第一輪同步結束之後，補同步一次。
 * 同一組缺少的憑證編號只試一次，沒有證據的憑證不會反覆觸發同步。
 */
export function useEvidenceCatchUp(ev: AgentEvidenceState, ids: readonly string[]): void {
  const tried = useRef('')
  const stored = new Set(ev.rows.filter((r) => r.stored).map((r) => r.macaroonId))
  const key = ids.filter((id) => !stored.has(id)).sort().join(',')
  const firstRoundDone = ev.result !== null || ev.error !== null
  const { ready, signedIn, syncing, sync } = ev
  useEffect(() => {
    if (!ready || !signedIn || syncing || !firstRoundDone || key === '' || tried.current === key) return
    tried.current = key
    sync()
  }, [ready, signedIn, syncing, firstRoundDone, key, sync])
}
