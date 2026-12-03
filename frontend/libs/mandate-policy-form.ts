/**
 * 政策表單（AGENT_MANDATE_PLAN_2026-12 第 7 節第 3 點）：輸入 → 送出內容的純函式。
 * 表單只有三組欄位：允許的供應商（地址）、每小時簽發張數、代理區塊（單次價格上限、每日呼叫次數、單張憑證的圈存上限）。
 * 代理區塊的 exactHosts 不在表單內：沿用現行政策的值（沒有政策時為空 = 不允許 exact）。
 */
import { getAddress, isAddress } from 'viem'
import type { AllowlistEntry } from '@/libs/agent-allowlist'
import { POLICY_DEFAULTS, POLICY_LIMITS, type PolicyDocument } from '@/libs/agent-policy'
import type { PolicyInput } from '@/libs/mandate-flow'
import { parseMandateAmount } from '@/libs/mandate'

export interface PolicyFormValues {
  /** 已選的供應商地址（任意大小寫；送出時正規化） */
  providers: string[]
  maxIssuedPerHour: string
  maxIssuedPerProviderPerHour: string
  /** USDC（最多 6 位小數） */
  maxPricePerCallUsdc: string
  maxCallsPerDay: string
  maxCapPerCredentialUsdc: string
}

export type PolicyFormProblem =
  | 'provider_invalid'
  | 'provider_zero'
  | 'too_many_providers'
  | 'per_hour'
  | 'per_provider_hour'
  | 'max_price'
  | 'max_calls'
  | 'max_cap'

export type PolicyFormResult = { ok: true; input: PolicyInput } | { ok: false; problem: PolicyFormProblem; index?: number }

const ZERO = '0x0000000000000000000000000000000000000000'

/** USDC 最小單位字串 → 表單輸入（去掉小數尾端的 0） */
export function usdcInputOf(minUnits: string): string {
  const n = BigInt(minUnits)
  const whole = n / BigInt(1_000_000)
  const frac = (n % BigInt(1_000_000)).toString().padStart(6, '0').replace(/0+$/, '')
  return frac === '' ? whole.toString() : `${whole}.${frac}`
}

function minOf(a: string, b: string): string {
  return BigInt(a) <= BigInt(b) ? a : b
}

/**
 * 預設值：沿用計畫的預設政策（一律保守），但單次價格與單張圈存上限不超過委託的單張上限
 * （超過的部分在鏈上也用不到，只會讓畫面顯示一個做不到的上限）。
 * 有現行政策時以現行政策為起點（改設定不用全部重填）。
 */
export function defaultPolicyForm(args: { maxPerLock: string; current?: PolicyDocument | null }): PolicyFormValues {
  const cur = args.current
  if (cur) {
    return {
      providers: [...cur.allowedProviders],
      maxIssuedPerHour: String(cur.maxIssuedPerHour),
      maxIssuedPerProviderPerHour: String(cur.maxIssuedPerProviderPerHour),
      maxPricePerCallUsdc: usdcInputOf(cur.agent.maxPricePerCall),
      maxCallsPerDay: String(cur.agent.maxCallsPerDay),
      maxCapPerCredentialUsdc: usdcInputOf(cur.agent.threshold.maxCapPerCredential),
    }
  }
  return {
    providers: [],
    maxIssuedPerHour: String(POLICY_DEFAULTS.maxIssuedPerHour),
    maxIssuedPerProviderPerHour: String(POLICY_DEFAULTS.maxIssuedPerProviderPerHour),
    maxPricePerCallUsdc: usdcInputOf(minOf(POLICY_DEFAULTS.agent.maxPricePerCall, args.maxPerLock)),
    maxCallsPerDay: String(POLICY_DEFAULTS.agent.maxCallsPerDay),
    maxCapPerCredentialUsdc: usdcInputOf(minOf(POLICY_DEFAULTS.agent.threshold.maxCapPerCredential, args.maxPerLock)),
  }
}

function intIn(text: string, min: number, max: number): number | null {
  const v = text.trim()
  if (!/^\d{1,10}$/.test(v)) return null
  const n = Number(v)
  return n >= min && n <= max ? n : null
}

/** 表單 → 送出的政策內容（版本與時間由流程填入）；第一個不合法的欄位以 problem 回報 */
export function buildPolicyInput(values: PolicyFormValues, args: { exactHosts?: string[] } = {}): PolicyFormResult {
  const seen = new Map<string, string>()
  for (let i = 0; i < values.providers.length; i++) {
    const raw = values.providers[i].trim()
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw) || !isAddress(raw, { strict: false })) return { ok: false, problem: 'provider_invalid', index: i }
    if (raw.toLowerCase() === ZERO) return { ok: false, problem: 'provider_zero', index: i }
    seen.set(raw.toLowerCase(), getAddress(raw))
  }
  if (seen.size > POLICY_LIMITS.maxAllowedProviders) return { ok: false, problem: 'too_many_providers' }
  const perHour = intIn(values.maxIssuedPerHour, 0, 4294967295)
  if (perHour === null) return { ok: false, problem: 'per_hour' }
  const perProvider = intIn(values.maxIssuedPerProviderPerHour, 0, 4294967295)
  if (perProvider === null) return { ok: false, problem: 'per_provider_hour' }
  const price = parseMandateAmount(values.maxPricePerCallUsdc)
  if (price === null) return { ok: false, problem: 'max_price' }
  const calls = intIn(values.maxCallsPerDay, 1, POLICY_LIMITS.maxCallsPerDay)
  if (calls === null) return { ok: false, problem: 'max_calls' }
  const cap = parseMandateAmount(values.maxCapPerCredentialUsdc)
  if (cap === null) return { ok: false, problem: 'max_cap' }
  return {
    ok: true,
    input: {
      allowedProviders: Array.from(seen.values()),
      maxIssuedPerHour: perHour,
      maxIssuedPerProviderPerHour: perProvider,
      agent: { maxPricePerCall: price.toString(), exactHosts: args.exactHosts ?? [], maxCallsPerDay: calls, threshold: { maxCapPerCredential: cap.toString() } },
    },
  }
}

/** 白名單裡的「地址」項目（供應商快速選取）；網址項目不是供應商地址，略過 */
export function providerQuickPicks(entries: readonly AllowlistEntry[]): { address: string; label: string }[] {
  const out: { address: string; label: string }[] = []
  const seen = new Set<string>()
  for (const e of entries) {
    if (e.kind !== 'address' || !isAddress(e.value, { strict: false })) continue
    const key = e.value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ address: getAddress(e.value), label: e.label })
  }
  return out
}
