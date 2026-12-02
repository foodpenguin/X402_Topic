import { lazy, t } from '@/libs/i18n'
/**
 * 前端環境設定（TASK-FE-A1）。
 *
 * - 只讀取公開環境變數（NEXT_PUBLIC_*）；這些值會被打包進瀏覽器程式，不可放任何秘密。
 *   Privy App ID 屬於公開識別碼，不是金鑰；Privy App Secret 絕不可出現在前端。
 * - 合約地址可由部署者在建置時以 NEXT_PUBLIC_DEPLOYMENT 釘選（FIX_PLAN FP-2、F-2、N-11）。
 *   有釘選時，`GET /meta` 回報的地址必須與釘選值完全一致，否則停止所有寫入操作；Gateway 停機時，
 *   Exit、續送已保存的出金憑證與爭議的鏈上操作改用釘選位址與公開 RPC。
 *   沒有釘選時，合約地址信任 `GET /meta`（畫面會揭露這個前提，見 libs/environment.ts）。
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
  /** NEXT_PUBLIC_DEPLOYMENT（JSON） */
  deployment?: string | undefined
  /** NEXT_PUBLIC_AGENT_SERVICE_URL：代管的代理服務（Backend/agent-service）的 origin */
  agentServiceUrl?: string | undefined
}

/** 一條跨鏈入金來源鏈的釘選值；值取自 foundry/deployments/{來源鏈}.source-router.json 與 {chainId}.crosschain.json。 */
export interface PinnedSource {
  chainId: number
  /** 來源鏈的 CCTP domain（向 Circle 查詢證明時使用） */
  domain: number
  tokenMessenger: string
  /** 來源鏈的 SourceRouter（跨鏈 Gasless 與 Zap）：有釘選時 Gateway 回報的必須相同；沒有這個值就不提供這兩種方式 */
  router: string | null
  /** 來源鏈的 Uniswap QuoterV2：跨鏈 Zap 在瀏覽器獨立估價用；沒有時正式建置停用這條來源鏈的跨鏈 Zap */
  quoter: string | null
}

/**
 * 跨鏈入金（規格 v3 §12）的釘選值。
 *
 * 來源鏈有兩種寫法，解析後一律是 sources 清單（順序即釘選順序）：
 *   新格式  "sources": [{ "chainId", "domain", "tokenMessenger", "router"?, "quoter"? }, …]
 *   舊格式  sourceChainId、sourceDomain、sourceTokenMessenger、sourceRouter?、sourceQuoter?（只有一條來源鏈）
 * 兩種寫法同時出現時視為格式錯誤（阻擋性），不猜哪一份才對：兩份不一致時任選一份都可能放行錯的合約。
 */
export interface PinnedCrossChain {
  /** 目標鏈（＝ chainId）的 Solver 合約：燒毀的 mintRecipient 與自行入帳的 settle 對象 */
  solver: string
  /** 至少一條；chainId 與 domain 各不重複，也不可等於目標鏈 */
  sources: PinnedSource[]
  /** Circle 證明服務（Iris）；未設定為 null（Gateway 停機時改用指令列取得證明） */
  irisUrl: string | null
}

/** 釘選中這條來源鏈的值；沒有釘選或釘選中沒有這條來源鏈時回傳 null。 */
export function pinnedSource(pin: PinnedDeployment | null, chainId: number): PinnedSource | null {
  return pin?.crosschain?.sources.find((source) => source.chainId === chainId) ?? null
}

/** 建置時釘選的部署位址（NEXT_PUBLIC_DEPLOYMENT）。 */
export interface PinnedDeployment {
  chainId: number
  vault: string
  exitManager: string
  registry: string
  dispute: string
  /** DepositRouter（Gasless 與同鏈 Zap）；此部署沒有 Router 時為 null */
  depositRouter: string | null
  /** Uniswap QuoterV2：Zap 在瀏覽器獨立估價用；沒有時為 null（正式建置停用 Zap） */
  quoter: string | null
  /** WETH：Zap 路徑中段唯一允許的代幣；設定時必須等於釘選 Router 的 weth()（鏈上讀取）。未設定時以 Router 的 weth() 為準 */
  weth: string | null
  crosschain: PinnedCrossChain | null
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
  /** 建置時釘選的部署位址；未設定為 null（合約地址信任 `GET /meta`） */
  deployment: PinnedDeployment | null
  /** 代管的代理服務的 origin（不含結尾斜線）；未設定或無效為 null，代理頁面顯示「未啟用」 */
  agentServiceUrl: string | null
  issues: ConfigIssue[]
}

function clean(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const ZERO_ADDRESS_RE = /^0x0{40}$/
const DEPLOYMENT_KEY = 'NEXT_PUBLIC_DEPLOYMENT'
const DEPLOYMENT_FIELDS = [
  'chainId',
  'vault',
  'exitManager',
  'registry',
  'dispute',
  'depositRouter',
  'quoter',
  'weth',
  'solver',
  'sourceChainId',
  'sourceDomain',
  'sourceTokenMessenger',
  'sourceRouter',
  'sourceQuoter',
  'sources',
  'irisUrl',
]
/** 舊格式的單一來源鏈欄位（仍可讀；與 sources 同時出現時拒絕） */
const LEGACY_SOURCE_FIELDS = ['sourceChainId', 'sourceDomain', 'sourceTokenMessenger', 'sourceRouter', 'sourceQuoter']
const CROSSCHAIN_FIELDS = ['solver', 'sources', 'irisUrl', ...LEGACY_SOURCE_FIELDS]
const SOURCE_FIELDS = ['chainId', 'domain', 'tokenMessenger', 'router', 'quoter']
const present = (v: unknown): boolean => v !== undefined && v !== null

type AddressCheck = (value: unknown, label: string, mandatory: boolean) => string | null

/** 解析一條來源鏈（新格式的 sources[i]，或把舊格式的單一欄位改名後傳入）；有問題時記入 problems 並回傳 null。 */
function parseSource(
  entry: Record<string, unknown>,
  names: Record<'chainId' | 'domain' | 'tokenMessenger' | 'router' | 'quoter', string>,
  problems: string[],
  address: AddressCheck
): PinnedSource | null {
  const before = problems.length
  const chainId = entry.chainId
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) problems.push(t("{0} 必須是正整數", names.chainId))
  const domain = entry.domain
  if (typeof domain !== 'number' || !Number.isSafeInteger(domain) || domain < 0) problems.push(t("{0} 必須是非負整數", names.domain))
  const tokenMessenger = address(entry.tokenMessenger, names.tokenMessenger, true)
  const router = address(entry.router, names.router, false)
  const quoter = address(entry.quoter, names.quoter, false)
  if (problems.length > before || tokenMessenger === null) return null
  return { chainId: chainId as number, domain: domain as number, tokenMessenger, router, quoter }
}

/**
 * 解析 NEXT_PUBLIC_DEPLOYMENT。未設定回傳 null 且沒有 issue；格式錯誤回傳 null 與阻擋性錯誤
 * （釘選寫錯時不能默默退回「信任 /meta」）。
 */
export function parseDeploymentPin(
  text: string | undefined,
  expectedChainId: number | null
): { deployment: PinnedDeployment | null; issues: ConfigIssue[] } {
  const raw = clean(text)
  if (raw === '') return { deployment: null, issues: [] }
  const fail = (message: string) => ({
    deployment: null,
    issues: [{ level: 'error' as const, key: DEPLOYMENT_KEY, message: `${DEPLOYMENT_KEY} ${message}` }],
  })

  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return fail(t("不是合法的 JSON。"))
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return fail(t("必須是 JSON 物件。"))
  const rec = value as Record<string, unknown>

  const problems: string[] = []
  const chainId = rec.chainId
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) problems.push(t("chainId 必須是正整數"))
  else if (expectedChainId !== null && chainId !== expectedChainId) {
    problems.push(t("chainId（{0}）與 NEXT_PUBLIC_CHAIN_ID（{1}）不同", chainId, expectedChainId))
  }
  const required = (key: string): string => {
    const v = rec[key]
    if (typeof v !== 'string' || !ADDRESS_RE.test(v) || ZERO_ADDRESS_RE.test(v)) problems.push(t("{0} 必須是非零的合約地址", key))
    return typeof v === 'string' ? v : ''
  }
  const optional = (key: string): string | null => {
    const v = rec[key]
    if (v === undefined || v === null || v === '') return null
    if (typeof v !== 'string' || !ADDRESS_RE.test(v) || ZERO_ADDRESS_RE.test(v)) problems.push(t("{0} 必須是非零的合約地址或省略", key))
    return typeof v === 'string' ? v : null
  }
  const vault = required('vault')
  const exitManager = required('exitManager')
  const registry = required('registry')
  const dispute = required('dispute')
  const depositRouter = optional('depositRouter')
  const quoter = optional('quoter')
  const weth = optional('weth')

  let crosschain: PinnedCrossChain | null = null
  const unknownSourceFields: string[] = []
  if (CROSSCHAIN_FIELDS.some((key) => present(rec[key]))) {
    const solver = required('solver')
    const address: AddressCheck = (v, label, mandatory) => {
      if (!mandatory && (v === undefined || v === null || v === '')) return null
      if (typeof v !== 'string' || !ADDRESS_RE.test(v) || ZERO_ADDRESS_RE.test(v)) {
        problems.push(mandatory ? t("{0} 必須是非零的合約地址", label) : t("{0} 必須是非零的合約地址或省略", label))
        return null
      }
      return v
    }
    const sources: PinnedSource[] = []
    const legacy = LEGACY_SOURCE_FIELDS.filter((key) => present(rec[key]))
    if (present(rec.sources) && legacy.length > 0) {
      problems.push(t("sources 與舊的單一來源鏈欄位（{0}）不可同時設定，請只留 sources", legacy.join(t("、"))))
    } else if (present(rec.sources)) {
      if (!Array.isArray(rec.sources) || rec.sources.length === 0) problems.push(t("sources 必須是至少一筆的陣列"))
      else {
        ;(rec.sources as unknown[]).forEach((item, i) => {
          const label = `sources[${i}]`
          if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            problems.push(t("{0} 必須是 JSON 物件", label))
            return
          }
          const entry = item as Record<string, unknown>
          for (const key of Object.keys(entry)) if (!SOURCE_FIELDS.includes(key)) unknownSourceFields.push(`${label}.${key}`)
          const names = { chainId: `${label}.chainId`, domain: `${label}.domain`, tokenMessenger: `${label}.tokenMessenger`, router: `${label}.router`, quoter: `${label}.quoter` }
          const source = parseSource(entry, names, problems, address)
          if (source) sources.push(source)
        })
      }
    } else {
      // 舊格式：只有一條來源鏈
      const source = parseSource(
        { chainId: rec.sourceChainId, domain: rec.sourceDomain, tokenMessenger: rec.sourceTokenMessenger, router: rec.sourceRouter, quoter: rec.sourceQuoter },
        { chainId: 'sourceChainId', domain: 'sourceDomain', tokenMessenger: 'sourceTokenMessenger', router: 'sourceRouter', quoter: 'sourceQuoter' },
        problems,
        address
      )
      if (source) sources.push(source)
    }
    const chainIds = new Set<number>()
    const domains = new Set<number>()
    for (const source of sources) {
      if (chainIds.has(source.chainId)) problems.push(t("來源鏈 {0} 重複", source.chainId))
      if (domains.has(source.domain)) problems.push(t("來源鏈的 CCTP domain {0} 重複", source.domain))
      if (source.chainId === chainId) problems.push(t("來源鏈 {0} 不可與目標鏈相同", source.chainId))
      chainIds.add(source.chainId)
      domains.add(source.domain)
    }
    let irisUrl: string | null = null
    if (rec.irisUrl !== undefined && rec.irisUrl !== null && rec.irisUrl !== '') {
      let url: URL | null = null
      try {
        url = typeof rec.irisUrl === 'string' ? new URL(rec.irisUrl) : null
      } catch {
        url = null
      }
      const local = url !== null && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
      if (!url || !(url.protocol === 'https:' || (local && url.protocol === 'http:')) || url.search !== '' || url.username !== '') {
        problems.push(t("irisUrl 必須是 https 網址（不含查詢字串）"))
      } else {
        irisUrl = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
      }
    }
    crosschain = { solver, sources, irisUrl }
  }

  if (problems.length > 0) return fail(t("格式錯誤：{0}。", problems.join(t("；"))))
  const unknown = [...Object.keys(rec).filter((key) => !DEPLOYMENT_FIELDS.includes(key)), ...unknownSourceFields]
  const issues: ConfigIssue[] =
    unknown.length > 0
      ? [{ level: 'warning', key: DEPLOYMENT_KEY, message: t("{0} 有無法辨識的欄位（{1}），已忽略；請確認沒有拼錯。", DEPLOYMENT_KEY, unknown.join(t("、"))) }]
      : []
  return {
    deployment: { chainId: chainId as number, vault, exitManager, registry, dispute, depositRouter, quoter, weth, crosschain },
    issues,
  }
}

/**
 * 解析 NEXT_PUBLIC_AGENT_SERVICE_URL（代理服務的 origin，例如 https://agent.example.com）。
 * 未設定回傳 null 且沒有 issue（功能未啟用不是錯誤）；格式不合時回傳 null 與一則警告，不阻擋其他功能。
 * 只接受 https；http 只限 localhost／127.0.0.1（本機開發）。不可帶帳號密碼、查詢字串或錨點；結尾的斜線會去掉。
 * 路徑只允許空或 "/"：端點（/console/*、/mcp）都在 origin 之下，帶路徑代表設定寫錯。
 */
export function parseAgentServiceUrl(text: string | undefined): { url: string | null; issues: ConfigIssue[] } {
  const raw = clean(text)
  if (raw === '') return { url: null, issues: [] }
  const key = 'NEXT_PUBLIC_AGENT_SERVICE_URL'
  const bad = (message: string) => ({ url: null, issues: [{ level: 'warning' as const, key, message: `${key} ${message}` }] })
  let parsed: URL | null = null
  try {
    parsed = new URL(raw)
  } catch {
    parsed = null
  }
  if (!parsed) return bad(t("不是合法的網址，代理服務未啟用。"))
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
  if (!(parsed.protocol === 'https:' || (local && parsed.protocol === 'http:'))) {
    return bad(t("必須是 https 網址（只有 localhost 可以用 http），代理服務未啟用。"))
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '' || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    return bad(t("只能是 origin（例如 https://agent.example.com），不可含帳號密碼、路徑、查詢字串或錨點；代理服務未啟用。"))
  }
  return { url: parsed.origin, issues: [] }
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

  // ── 釘選的部署位址 ───────────────────────────────────────────────────────
  const pin = parseDeploymentPin(raw.deployment, expectedChainId)
  issues.push(...pin.issues)

  // ── 代理服務 ─────────────────────────────────────────────────────────────
  const agentService = parseAgentServiceUrl(raw.agentServiceUrl)
  issues.push(...agentService.issues)

  return {
    apiBaseUrl,
    apiBaseUrlIsDefault,
    expectedChainId,
    expectedChainIdIsDefault,
    privyAppId,
    deployment: pin.deployment,
    agentServiceUrl: agentService.url,
    issues,
  }
}

export function blockingIssues(config: AppConfig): ConfigIssue[] {
  return config.issues.filter((issue) => issue.level === 'error')
}

/**
 * Next.js 只會對「靜態屬性存取」的 process.env.NEXT_PUBLIC_* 做建置期替換，
 * 所以這裡必須逐一寫出完整名稱，不能用動態 key。
 */
// lazy：設定問題的說明文字要隨介面語言產生（解析結果本身不變）
export const appConfig: AppConfig = lazy(() =>
  parseAppConfig(
    {
      apiBaseUrl: process.env.NEXT_PUBLIC_API_BASE_URL,
      chainId: process.env.NEXT_PUBLIC_CHAIN_ID,
      privyAppId: process.env.NEXT_PUBLIC_PRIVY_APP_ID,
      deployment: process.env.NEXT_PUBLIC_DEPLOYMENT,
      agentServiceUrl: process.env.NEXT_PUBLIC_AGENT_SERVICE_URL,
    },
    { isProduction: process.env.NODE_ENV === 'production' }
  )
)
