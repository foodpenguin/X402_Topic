import { t } from '@/libs/i18n'
/**
 * 前端環境設定（TASK-FE-A1）。
 *
 * - 只讀取公開環境變數（NEXT_PUBLIC_*）；這些值會被打包進瀏覽器程式，不可放任何秘密。
 *   Privy App ID 屬於公開識別碼，不是金鑰；Privy App Secret 絕不可出現在前端。
 * - 合約地址不放環境變數，一律由 `GET /meta` 取得（見 libs/environment.ts）。
 * - 缺值或格式錯誤不拋例外，而是回傳 issues，由畫面顯示明確的設定錯誤。
 */

export const DEFAULT_API_BASE_URL = 'http://localhost:3001/v1'
/** D7：當前測試網為 Base Sepolia。本機驗收用 anvil 時以 NEXT_PUBLIC_CHAIN_ID=31337 覆寫。 */
export const DEFAULT_CHAIN_ID = 84532

export type ConfigIssueLevel = 'error' | 'warning'

export interface ConfigIssue {
  level: ConfigIssueLevel
  /** 對應的環境變數名稱 */
  key: string
  message: string
}

export interface RawEnv {
  apiBaseUrl?: string | undefined
  chainId?: string | undefined
  privyAppId?: string | undefined
}

export interface AppConfig {
  /** 不含結尾斜線；null 代表設定無效，所有 API 請求都不應送出。 */
  apiBaseUrl: string | null
  apiBaseUrlIsDefault: boolean
  /** 前端預期的鏈；null 代表設定無效。 */
  expectedChainId: number | null
  expectedChainIdIsDefault: boolean
  /** null 代表未設定，登入功能停用（公開資料仍可瀏覽）。 */
  privyAppId: string | null
  issues: ConfigIssue[]
}

function clean(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function parseAppConfig(raw: RawEnv, options: { isProduction: boolean }): AppConfig {
  const issues: ConfigIssue[] = []

  // ── API base URL ──────────────────────────────────────────────────────────
  let apiBaseUrl: string | null = null
  let apiBaseUrlIsDefault = false
  const rawApi = clean(raw.apiBaseUrl)
  if (rawApi === '') {
    if (options.isProduction) {
      // 正式建置不套用 localhost 預設值，避免部署後的網站去呼叫訪客自己的 localhost。
      issues.push({
        level: 'error',
        key: 'NEXT_PUBLIC_API_BASE_URL',
        message: t("未設定 NEXT_PUBLIC_API_BASE_URL（需包含 /v1，例如 {0}）。", DEFAULT_API_BASE_URL),
      })
    } else {
      apiBaseUrl = DEFAULT_API_BASE_URL
      apiBaseUrlIsDefault = true
    }
  } else {
    let parsed: URL | null = null
    try {
      parsed = new URL(rawApi)
    } catch {
      parsed = null
    }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      issues.push({
        level: 'error',
        key: 'NEXT_PUBLIC_API_BASE_URL',
        message: t("NEXT_PUBLIC_API_BASE_URL 不是合法的 http(s) 網址。"),
      })
    } else if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
      issues.push({
        level: 'error',
        key: 'NEXT_PUBLIC_API_BASE_URL',
        message: t("NEXT_PUBLIC_API_BASE_URL 不可包含帳號密碼、查詢字串或錨點。"),
      })
    } else {
      const path = parsed.pathname.replace(/\/+$/, '')
      apiBaseUrl = `${parsed.origin}${path}`
      if (!/\/v\d+$/.test(path)) {
        issues.push({
          level: 'warning',
          key: 'NEXT_PUBLIC_API_BASE_URL',
          message: t("NEXT_PUBLIC_API_BASE_URL（{0}）未以 /v1 結尾；Gateway 的讀取端點位於 /v1 之下，請求可能全部回傳 404。", apiBaseUrl),
        })
      }
    }
  }

  // ── 預期鏈 ────────────────────────────────────────────────────────────────
  let expectedChainId: number | null = null
  let expectedChainIdIsDefault = false
  const rawChain = clean(raw.chainId)
  if (rawChain === '') {
    expectedChainId = DEFAULT_CHAIN_ID
    expectedChainIdIsDefault = true
  } else if (/^[1-9]\d{0,15}$/.test(rawChain) && Number.isSafeInteger(Number(rawChain))) {
    expectedChainId = Number(rawChain)
  } else {
    issues.push({
      level: 'error',
      key: 'NEXT_PUBLIC_CHAIN_ID',
      message: t("NEXT_PUBLIC_CHAIN_ID（{0}）不是合法的十進位 chainId。", rawChain),
    })
  }

  // ── Privy App ID ─────────────────────────────────────────────────────────
  let privyAppId: string | null = null
  const rawPrivy = clean(raw.privyAppId)
  if (rawPrivy === '') {
    issues.push({
      level: 'warning',
      key: 'NEXT_PUBLIC_PRIVY_APP_ID',
      message: t("未設定 NEXT_PUBLIC_PRIVY_APP_ID，登入與錢包連線功能停用；公開資料仍可瀏覽。"),
    })
  } else if (/\s/.test(rawPrivy)) {
    issues.push({
      level: 'warning',
      key: 'NEXT_PUBLIC_PRIVY_APP_ID',
      message: t("NEXT_PUBLIC_PRIVY_APP_ID 含有空白字元，登入功能停用。"),
    })
  } else {
    privyAppId = rawPrivy
  }

  return { apiBaseUrl, apiBaseUrlIsDefault, expectedChainId, expectedChainIdIsDefault, privyAppId, issues }
}

export function blockingIssues(config: AppConfig): ConfigIssue[] {
  return config.issues.filter((issue) => issue.level === 'error')
}

/**
 * Next.js 只會對「靜態屬性存取」的 process.env.NEXT_PUBLIC_* 做建置期替換，
 * 所以這裡必須逐一寫出完整名稱，不能用動態 key。
 */
export const appConfig: AppConfig = parseAppConfig(
  {
    apiBaseUrl: process.env.NEXT_PUBLIC_API_BASE_URL,
    chainId: process.env.NEXT_PUBLIC_CHAIN_ID,
    privyAppId: process.env.NEXT_PUBLIC_PRIVY_APP_ID,
  },
  { isProduction: process.env.NODE_ENV === 'production' }
)
