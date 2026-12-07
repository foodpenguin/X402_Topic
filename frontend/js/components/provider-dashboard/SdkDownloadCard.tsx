'use client'
import { t } from '@/libs/i18n'

/**
 * 付款中介層下載：已註冊的供應商用錢包簽名後，從 Gateway 取得 npm 套件（settle402-provider 的 .tgz）。
 * 簽名只用於這一次查詢（AuthQuery，資源 ID 為 "sdk"），不授權任何資金操作；沿用結算證據匯出的簽名流程。
 * 檔案在瀏覽器本機產生下載，不經過任何第三方。
 */
import { useRef, useState } from 'react'
import { Download } from 'lucide-react'
import Notice from '@/js/components/status/Notice'
import { useActionGate } from '@/js/components/tx/ActionGate'
import { describeSdkDownloadError, fetchProviderSdk, PROVIDER_SDK_SCOPE_ID, type SdkDownloadProblem } from '@/libs/api/provider-sdk'
import { useAuthQuery } from '@/libs/hooks/useAuthQuery'
import { useConsole } from '@/libs/hooks/useConsole'

type Phase = 'idle' | 'signing' | 'downloading' | 'done'

/** 把 Blob 存成檔案（在瀏覽器本機產生，不經過任何伺服器）。 */
function saveBlobFile(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

export default function SdkDownloadCard() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const signQuery = useAuthQuery(c.env)
  const [phase, setPhase] = useState<Phase>('idle')
  const [problem, setProblem] = useState<SdkDownloadProblem | null>(null)
  const [savedAs, setSavedAs] = useState<string | null>(null)
  const running = useRef(false)

  const busy = phase === 'signing' || phase === 'downloading'

  const download = async () => {
    // 同一時間只做一次：重複按下不會多簽一次
    if (running.current) return
    const address = c.account.mode === 'wallet' ? c.address : null
    if (!address) return
    running.current = true
    setProblem(null)
    setSavedAs(null)
    try {
      setPhase('signing')
      const auth = await signQuery(PROVIDER_SDK_SCOPE_ID)
      setPhase('downloading')
      const file = await fetchProviderSdk(address, auth)
      saveBlobFile(file.filename, file.blob)
      setSavedAs(file.filename)
      setPhase('done')
    } catch (error) {
      setProblem(describeSdkDownloadError(error))
      setPhase('idle')
    } finally {
      running.current = false
    }
  }

  return (
    <section className="card" aria-labelledby="sdk-download">
      <div className="card-header">
        <h2 id="sdk-download" className="card-title">
          {t("付款中介層")}</h2>
      </div>
      <div className="card-body space-y-4">
        <p className="text-sm text-text-secondary">
          {t("付款中介層是掛在你的服務前面的程式套件：驗證使用者的付款憑證、計費、回報用量、保存結算證據。只有已註冊的供應商可以下載，需要用供應商錢包簽名確認身分。")}</p>
        <p className="text-xs text-text-muted">
          {t("簽名只用來證明你是這個供應商，不會轉出任何資金。下載後用 npm install ./下載的檔案 安裝；需要 Node.js 22 以上。")}</p>
        {gate.notice}
        <button type="button" className="btn-primary" onClick={() => void download()} disabled={!gate.ok || busy}>
          <Download size={16} aria-hidden />
          {phase === 'signing' ? t("請在錢包中簽名…") : phase === 'downloading' ? t("下載中…") : t("下載付款中介層")}
        </button>
        {phase === 'done' && savedAs && (
          <Notice tone="info" title={t("下載完成")}>
            <p>{t("已存成 {0}。", savedAs)}</p>
          </Notice>
        )}
        {problem && problem.kind === 'cancelled' && <Notice tone="info">{problem.message}</Notice>}
        {problem && problem.kind !== 'cancelled' && (
          <Notice tone={problem.kind === 'error' ? 'error' : 'warning'} title={t("無法下載")}>
            <p>{problem.message}</p>
          </Notice>
        )}
      </div>
    </section>
  )
}
