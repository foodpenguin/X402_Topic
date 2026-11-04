'use client'
import { t } from '@/libs/i18n'

/**
 * 環境狀態提示（TASK-FE-A1）：設定錯誤、meta 無法取得、鏈不一致、部署不符時說明原因並提供重試。
 * 環境不是 ready 時，業務資料查詢不會送出，卡片只顯示佔位符號。
 * 有釘選位址時，Gateway 停機（offline）或不可信（部署不符、鏈不一致、內容無效）都說明哪些鏈上操作仍可使用。
 * 沒有釘選位址時，ready 狀態下揭露「合約位址信任 /meta」這個前提（FP-2）。
 */
import Notice, { TextButton } from '@/js/components/status/Notice'
import { envText } from '@/lang/app'
import { describeApiError } from '@/libs/api/errors'
import { chainDisplayName } from '@/libs/chains'
import { appConfig } from '@/libs/config'
import type { EnvironmentResult } from '@/libs/hooks/useEnvironment'

function ConfigWarnings() {
  const warnings = appConfig.issues.filter(
    (issue) => issue.level === 'warning' && (issue.key === 'NEXT_PUBLIC_API_BASE_URL' || issue.key === 'NEXT_PUBLIC_DEPLOYMENT')
  )
  if (warnings.length === 0 && !appConfig.apiBaseUrlIsDefault) return null
  return (
    <Notice tone="warning">
      {appConfig.apiBaseUrlIsDefault && appConfig.apiBaseUrl && <p>{envText.usingDefaultApi(appConfig.apiBaseUrl)}</p>}
      {warnings.map((issue) => (
        <p key={issue.message}>{issue.message}</p>
      ))}
    </Notice>
  )
}

export default function EnvironmentNotice({ result }: { result: EnvironmentResult }) {
  const { environment, retry, isFetching } = result
  const retryButton = (
    <TextButton onClick={retry} disabled={isFetching}>
      {isFetching ? envText.retrying : envText.retry}
    </TextButton>
  )

  switch (environment.status) {
    case 'ready':
      return (
        <>
          <ConfigWarnings />
          {!environment.pinned && <p className="text-2xs text-text-muted">{envText.unpinnedDisclosure}</p>}
        </>
      )

    case 'offline':
      return (
        <>
          <ConfigWarnings />
          <Notice tone="warning" title={envText.offlineTitle} action={retryButton}>
            <p>{envText.offlineDetail}</p>
            <p className="text-xs opacity-80">
              {describeApiError(environment.error)}
              {appConfig.apiBaseUrl ? t("（{0}）", appConfig.apiBaseUrl) : ''}
            </p>
          </Notice>
        </>
      )

    case 'deployment-mismatch':
      return (
        <Notice tone="error" title={envText.deploymentMismatchTitle} action={retryButton}>
          {environment.problems.map((problem) => (
            <p key={problem} className="break-all">
              {problem}
            </p>
          ))}
          <p className="text-xs opacity-80">{envText.deploymentMismatchDetail}</p>
          <p className="text-xs">{envText.pinnedFallback}</p>
        </Notice>
      )

    case 'loading':
      return (
        <>
          <ConfigWarnings />
          <Notice tone="info">
            <p>{envText.loading}</p>
          </Notice>
        </>
      )

    case 'config-error':
      return (
        <Notice tone="error" title={envText.configErrorTitle}>
          {environment.issues.map((issue) => (
            <p key={issue.message}>{issue.message}</p>
          ))}
        </Notice>
      )

    case 'unavailable':
      return (
        <>
          <ConfigWarnings />
          <Notice tone="error" title={envText.unavailableTitle} action={retryButton}>
            <p>
              {describeApiError(environment.error)}
              {appConfig.apiBaseUrl ? t("（{0}）", appConfig.apiBaseUrl) : ''}
            </p>
            {environment.error.requestId && (
              <p className="text-xs opacity-80">{envText.requestId(environment.error.requestId)}</p>
            )}
          </Notice>
        </>
      )

    case 'chain-mismatch':
      return (
        <Notice tone="error" title={envText.chainMismatchTitle} action={retryButton}>
          <p>
            {envText.chainMismatchDetail(
              chainDisplayName(environment.expectedChainId),
              environment.expectedChainId,
              chainDisplayName(environment.gatewayChainId),
              environment.gatewayChainId
            )}
          </p>
          {environment.pinned && <p className="text-xs">{envText.pinnedFallback}</p>}
        </Notice>
      )

    case 'invalid-meta':
      return (
        <Notice tone="error" title={envText.invalidMetaTitle} action={retryButton}>
          <p>{environment.reason}</p>
          {environment.pinned && <p className="text-xs">{envText.pinnedFallback}</p>}
        </Notice>
      )
  }
}
