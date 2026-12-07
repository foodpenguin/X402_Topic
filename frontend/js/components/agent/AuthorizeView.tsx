'use client'
import { t, tn } from '@/libs/i18n'

/**
 * OAuth 同意頁：代理服務的 `/oauth/authorize` 會把 Claude 的授權請求轉址到這裡（`?request=<id>`）。
 * 擁有者先以 SIWE 登入代理服務，看過請求內容後同意或拒絕；代理服務回傳 redirect_url，瀏覽器才前往。
 *
 * 安全重點：客戶端名稱不可信，可信的只有 redirect 主機；只有 claude.ai 或 loopback 才會前往
 * （libs/agent-service.ts 的 isAllowedRedirect／checkConsentRedirect）；同意與拒絕都要使用者自己按。
 */
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import AgentLoginCard, { AgentDisabledNotice } from '@/js/components/agent/AgentLoginCard'
import PageHeader from '@/js/components/PageHeader'
import Notice from '@/js/components/status/Notice'
import { AddressText } from '@/js/components/ui/primitives'
import { clientKind, describeAgentServiceError, isAllowedRedirect, SERVICE_ID_RE, type OAuthConsentRequest } from '@/libs/agent-service'
import { formatDateTime } from '@/libs/format'
import { useAgentLoad, useAgentService } from '@/libs/hooks/useAgentService'
import { useNowSec } from '@/libs/hooks/useNow'

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
      <dt className="text-xs font-medium text-text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-sm text-ink">{children}</dd>
    </div>
  )
}

function hostText(host: string): string {
  const kind = clientKind(host)
  if (kind === 'claude-web') return 'claude.ai'
  if (kind === 'loopback') return t("{0}（本機 Claude Code）", host)
  return host
}

export default function AuthorizeView() {
  const params = useSearchParams()
  const requestId = (params?.get('request') ?? '').trim()
  const valid = SERVICE_ID_RE.test(requestId)
  const svc = useAgentService()
  const nowSec = useNowSec(15_000)

  const signedIn = svc.state === 'signed-in' && svc.client !== null && svc.session !== null
  const client = svc.client
  const req = useAgentLoad<OAuthConsentRequest>(signedIn && client && valid ? () => client.getOAuthRequest(requestId) : null, `oauth:${requestId}:${svc.session?.address ?? ''}`)

  const [deciding, setDeciding] = useState<'approve' | 'deny' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ approved: boolean; url: string } | null>(null)
  // 允許自主付款（預設關閉）：只送出給「同意」；每個授權請求都重新選，不沿用上一個請求的選擇
  const [autonomous, setAutonomous] = useState(false)

  // 換了一個授權請求（?request= 變了）：上一個請求的決定中／已決定／錯誤狀態不能帶到新請求上。
  // requestRef 讓「上一個請求還在進行中的 consent」回來時，不會把結果寫到新請求的畫面
  const requestRef = useRef(requestId)
  useEffect(() => {
    requestRef.current = requestId
    setDeciding(null)
    setError(null)
    setDone(null)
    setAutonomous(false)
  }, [requestId])

  const decide = async (approve: boolean) => {
    if (!client || !req.data || deciding || done) return
    const decidingFor = requestId
    // 轉址不在允許範圍：不呼叫 consent（呼叫就會消耗這個請求）。按鈕在這種情況下本來就是停用的，這裡是第二道防線
    if (!isAllowedRedirect(req.data.redirectUri)) {
      setError(t("轉址不在允許範圍，沒有送出任何決定。"))
      return
    }
    setDeciding(approve ? 'approve' : 'deny')
    setError(null)
    try {
      const out = await client.consent(req.data, approve, { autonomous })
      if (requestRef.current !== decidingFor) return
      setDone({ approved: out.approved, url: out.redirectUrl })
      // client.consent 先用 GET 取得的 redirect_uri 做白名單檢查（通過才送出 consent），同意後再核對回傳的網址與它一致；
      // 兩關都通過才會走到這裡
      window.location.assign(out.redirectUrl)
    } catch (e) {
      if (requestRef.current !== decidingFor) return
      setError(describeAgentServiceError(e))
      setDeciding(null)
    }
  }

  const data = req.data
  const allowed = data ? isAllowedRedirect(data.redirectUri) : false
  const expired = data ? data.expiresAtMs <= nowSec * 1000 : false

  return (
    <>
      <PageHeader title={t("授權 Claude 連線")} />
      <div className="page space-y-6">
        {!svc.enabled ? (
          <AgentDisabledNotice />
        ) : !valid ? (
          <Notice tone="error" title={t("授權請求的連結不正確")}>
            <p>{t("請回到 Claude 重新連線。")}</p>
            <p>
              <Link className="underline underline-offset-4" href="/console">
                {t("回到主控台")}
              </Link>
            </p>
          </Notice>
        ) : (
          <>
            {!signedIn && <AgentLoginCard svc={svc} />}

            {signedIn && (req.status === 'idle' || req.status === 'loading') && !data && (
              <div className="card">
                <div className="card-body">
                  <div className="skeleton h-24 w-full" aria-busy="true">
                    <span className="sr-only">{t("載入中")}</span>
                  </div>
                </div>
              </div>
            )}

            {signedIn && req.status === 'error' && (
              <Notice tone="error" title={t("無法載入授權請求")} action={<button type="button" className="btn-secondary btn-sm" onClick={req.reload}>{t("重試")}</button>}>
                <p>{req.error}</p>
                <p className="text-xs">{t("請求只能用一次、10 分鐘內有效。")}</p>
              </Notice>
            )}

            {signedIn && data && (
              <section className="card" aria-labelledby="authorize-title">
                <div className="card-header">
                  <h2 id="authorize-title" className="card-title">
                    {t("這個客戶端要求連線")}
                  </h2>
                </div>
                <div className="card-body space-y-5">
                  <Notice tone="warning" title={t("客戶端名稱不可信")}>
                    <p>{t("名稱是對方自填的。不是你剛剛操作的，請按「拒絕」。")}</p>
                  </Notice>

                  {!allowed && (
                    <Notice tone="error" title={t("轉址主機不在允許範圍")}>
                      <p className="break-all">{t("只允許交給 claude.ai 或 localhost：{0}", data.redirectUri)}</p>
                    </Notice>
                  )}
                  {expired && (
                    <Notice tone="warning" title={t("授權請求已過期")}>
                      <p>{t("請回到 Claude 重新連線。")}</p>
                    </Notice>
                  )}

                  <dl className="space-y-3">
                    <Row label={t("轉址主機")}>
                      <span className="font-medium">{hostText(data.client.redirectHost)}</span>
                    </Row>
                    <Row label={t("客戶端自報的名稱")}>
                      {data.client.name ? (
                        <span>
                          {data.client.name} <span className="text-xs text-text-muted">{t("（自報，不可信）")}</span>
                        </span>
                      ) : (
                        <span className="text-text-muted">{t("沒有名稱")}</span>
                      )}
                    </Row>
                    <Row label={t("客戶端註冊時間")}>{formatDateTime(new Date(data.client.createdAtMs)) ?? '—'}</Row>
                    <Row label={t("授權碼會送到")}>
                      <span className="break-all font-mono text-xs">{data.redirectUri}</span>
                    </Row>
                    {data.resource && (
                      <Row label={t("存取的資源")}>
                        <span className="break-all font-mono text-xs">{data.resource}</span>
                      </Row>
                    )}
                    <Row label={t("授權給哪個帳戶")}>{svc.session && <AddressText address={svc.session.address} full />}</Row>
                    <Row label={t("請求有效到")}>{formatDateTime(new Date(data.expiresAtMs)) ?? '—'}</Row>
                  </dl>

                  <p className="text-sm text-text-secondary">{autonomous ? t("同意後它能在支出委託的額度內自行付款，其餘付款仍由你用錢包簽名。") : t("同意後它能提出付款請求；每筆付款仍由你用錢包簽名。")}</p>

                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" className="mt-0.5" checked={autonomous} disabled={deciding !== null || done !== null} onChange={(event) => setAutonomous(event.target.checked)} />
                    <span>
                      {t("允許自主付款")}
                      <span className="block text-xs text-text-muted">{t("在支出委託的額度內，不用逐筆核准。預設關閉。")}</span>
                    </span>
                  </label>

                  {error && (
                    <Notice tone="error" title={t("沒有完成")}>
                      <p>{error}</p>
                    </Notice>
                  )}
                  {done ? (
                    <Notice tone="info" title={done.approved ? t("已同意，正在返回 Claude…") : t("已拒絕，正在返回 Claude…")}>
                      <p>
                        {tn(
                          "沒有跳轉的話，{0}。",
                          <a key="continue" className="underline underline-offset-4" href={done.url}>
                            {t("請按這裡")}
                          </a>
                        )}
                      </p>
                    </Notice>
                  ) : (
                    <div className="flex flex-wrap gap-3">
                      <button type="button" className="btn-primary" onClick={() => void decide(true)} disabled={!allowed || expired || deciding !== null} aria-busy={deciding === 'approve' ? 'true' : undefined}>
                        {deciding === 'approve' ? t("處理中…") : t("同意")}
                      </button>
                      <button type="button" className="btn-secondary" onClick={() => void decide(false)} disabled={!allowed || deciding !== null} aria-busy={deciding === 'deny' ? 'true' : undefined}>
                        {deciding === 'deny' ? t("處理中…") : t("拒絕")}
                      </button>
                    </div>
                  )}
                </div>
              </section>
            )}

            <p className="text-xs text-text-muted">
              {tn(
                "要查看或撤銷已連線的客戶端，到{0}。",
                <Link key="agent-page" className="underline underline-offset-4" href="/agent">
                  {t("Claude 代理")}
                </Link>
              )}
            </p>
          </>
        )}
      </div>
    </>
  )
}
