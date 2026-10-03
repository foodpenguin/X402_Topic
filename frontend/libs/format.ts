/**
 * 金額、地址、時間與端點的顯示格式（TASK-FE-A3）。本檔不依賴任何套件，可直接以 node 測試。
 *
 * 金額規則：
 * - 輸入是 USDC 最小單位的十進位字串；只用 BigInt 與字串運算，不經過 Number／parseFloat。
 * - `null`／`undefined`／格式不合法 → 回傳 null，代表「未知」。呼叫端必須顯示「暫時無法取得」之類的文字，
 *   不可顯示為 0。
 * - 負值照實顯示（帶負號），不截成 0。
 */

export const USDC_DECIMALS = 6

const AMOUNT_RE = /^-?\d{1,78}$/

/** 解析最小單位金額字串；不合法或未知回傳 null。拒絕 number，避免浮點數混入。 */
export function parseAmount(value: unknown): bigint | null {
  if (typeof value !== 'string' || !AMOUNT_RE.test(value)) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** 把最小單位的 BigInt 轉成十進位字串，去除小數尾端的 0；整數部分加千分位。 */
export function formatUnitsExact(value: bigint, decimals: number, options: { group?: boolean } = {}): string {
  const negative = value < BigInt(0)
  const abs = negative ? -value : value
  const digits = abs.toString().padStart(decimals + 1, '0')
  const whole = decimals === 0 ? digits : digits.slice(0, digits.length - decimals)
  const fraction = decimals === 0 ? '' : digits.slice(digits.length - decimals).replace(/0+$/, '')
  const wholeText = options.group === false ? whole : groupThousands(whole)
  const text = fraction === '' ? wholeText : `${wholeText}.${fraction}`
  return negative ? `-${text}` : text
}

/**
 * USDC 金額顯示。例：`"1500000"` → `"1.5"`、`"1"` → `"0.000001"`、`"0"` → `"0"`。
 * 未知（null／undefined／不合法）回傳 null。
 */
export function formatUsdc(value: string | null | undefined, options: { group?: boolean } = {}): string | null {
  const amount = parseAmount(value)
  if (amount === null) return null
  return formatUnitsExact(amount, USDC_DECIMALS, options)
}

/** 金額是否為 0。未知回傳 null（不可當成 0）。 */
export function isZeroAmount(value: string | null | undefined): boolean | null {
  const amount = parseAmount(value)
  return amount === null ? null : amount === BigInt(0)
}

/** 筆數顯示（千分位）。未知回傳 null。 */
export function formatCount(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
  return groupThousands(String(value))
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

export function isAddressLike(value: unknown): value is string {
  return typeof value === 'string' && ADDRESS_RE.test(value)
}

/** `0x1234…abcd`；格式不合法時回傳 null（不顯示可疑字串）。 */
export function shortAddress(value: string | null | undefined): string | null {
  if (!isAddressLike(value)) return null
  return `${value.slice(0, 6)}…${value.slice(-4)}`
}

/** 地址比較一律轉小寫（後端回傳 EIP-55 checksum，錢包回傳的大小寫不一定一致）。 */
export function normalizeAddress(value: string): string {
  return value.toLowerCase()
}

const HOSTNAME_MAX_LENGTH = 80

/**
 * 從供應商自填的 endpointUrl 取出主機名稱（含非預設 port）。
 * 只接受 http／https；任何無法解析的輸入回傳 null，絕不拋例外（壞資料不可讓整頁崩潰）。
 */
export function hostnameFromEndpoint(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 2048) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const host = url.host
  if (host === '') return null
  return host.length > HOSTNAME_MAX_LENGTH ? `${host.slice(0, HOSTNAME_MAX_LENGTH)}…` : host
}

/** Unix 秒 → Date；不合法回傳 null。 */
export function dateFromUnixSeconds(value: number | null | undefined): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  const date = new Date(value * 1000)
  return Number.isNaN(date.getTime()) ? null : date
}

/** ISO-8601 字串 → Date；不合法回傳 null。 */
export function dateFromIso(value: string | null | undefined): Date | null {
  if (typeof value !== 'string' || value === '') return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 本地時區的 `YYYY-MM-DD HH:mm:ss`。 */
export function formatDateTime(date: Date | null): string | null {
  if (!date) return null
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  )
}

/** 本地時區的 `HH:mm:ss`。 */
export function formatTime(date: Date | null): string | null {
  if (!date) return null
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

export function formatBlock(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
  return `#${groupThousands(String(value))}`
}
