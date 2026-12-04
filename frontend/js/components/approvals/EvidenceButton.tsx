'use client'
import { t } from '@/libs/i18n'

/**
 * 已結束的 settle402 請求上的「下載證據」：把這張憑證的證據包（SessionKey 授權、Voucher、供應商簽的 Receipt）存成 JSON 檔。
 * 證據的背景同步在頁面層（useAgentEvidence，登入後自動把證據抄一份到瀏覽器的 IndexedDB，只增不刪）；
 * 這裡優先用本機那一份，還沒有時先同步一次再下載。證據包的 JCS 雜湊與代理服務回報的不符時，在按鈕旁以一行提示。
 */
import { useEffect, useRef, useState } from 'react'
import { Download } from 'lucide-react'
import { saveTextFile } from '@/js/components/ui/download'
import { hasEvidenceBundle, type ApprovalView } from '@/libs/agent-approvals'
import type { AgentEvidenceState } from '@/libs/hooks/useAgentEvidence'

type Pending = 'idle' | 'waiting' | 'missing'

/** 只需要判斷有沒有證據包的欄位；支付憑證頁在沒有登入、只有本機證據時，也用同一個按鈕 */
export type EvidenceTarget = Pick<ApprovalView, 'kind' | 'status' | 'macaroonId'>

export default function EvidenceButton({ view, ev }: { view: EvidenceTarget; ev: AgentEvidenceState }) {
  const id = view.macaroonId
  const row = id ? ev.rows.find((r) => r.macaroonId === id) : undefined
  const stored = row?.stored === true
  const [pending, setPending] = useState<Pending>('idle')
  const sawSync = useRef(false)

  const save = () => {
    const file = id ? ev.exportOne(id) : null
    if (file) saveTextFile(file.filename, file.text)
    return file !== null
  }

  // 按下時本機還沒有：同步一次。同步完成後有了就下載，仍然沒有就說一聲
  useEffect(() => {
    if (pending !== 'waiting') return
    if (ev.syncing) sawSync.current = true
    if (stored) {
      setPending('idle')
      save()
    } else if (sawSync.current && !ev.syncing) {
      setPending('missing')
    }
    // save 只讀 ev 與 id，不需要列入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, stored, ev.syncing])

  if (!id || !hasEvidenceBundle(view)) return null

  const onClick = () => {
    if (stored) {
      save()
      return
    }
    sawSync.current = false
    setPending('waiting')
    ev.sync()
  }

  const waiting = pending === 'waiting'
  const disabled = !ev.ready || waiting || (!stored && !ev.signedIn)
  const failure = ev.failures[id]
  let note: { text: string; warn: boolean } | null = null
  if (waiting) note = { text: t("同步中…"), warn: false }
  else if (pending === 'missing' || failure) note = { text: t("還沒有可下載的證據，請稍後再試。"), warn: true }
  else if (row && row.conflicts > 0) note = { text: t("與代理服務的版本不一致，已保留本機的條目。"), warn: true }
  else if (row && row.integrity === 'unverified') note = { text: t("證據雜湊沒有通過驗證。"), warn: true }
  else if (stored && !ev.persistent) note = { text: t("只暫存在這個分頁，請先下載。"), warn: true }
  else if (stored) note = { text: t("已備份到這個瀏覽器。"), warn: false }
  else if (!ev.signedIn) note = { text: t("登入後才能下載。"), warn: false }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button type="button" className="btn-secondary btn-sm" onClick={onClick} disabled={disabled} aria-busy={waiting ? 'true' : undefined}>
        <Download size={14} aria-hidden />
        {t("下載證據")}
      </button>
      {row?.delegated && <span className="text-xs text-text-muted">{t("委託簽發（證據 v2）")}</span>}
      {note && <span className={`text-xs ${note.warn ? 'text-amber-800' : 'text-text-muted'}`}>{note.text}</span>}
    </div>
  )
}
