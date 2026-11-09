import { checksumAddress } from 'viem'
import { t } from '@/libs/i18n'
/**
 * 代理錢包頁（/agents）的純函式：代理清單（只存在這個瀏覽器）、代理設定檔與備份的解析、
 * 政策檔（agent-policy.json）的驗證與產生、等待 Gateway 帳本反映。
 *
 * 政策檔的驗證規則與 Backend/examples/agent-mcp/policy.js 相同，錯誤的 path、代碼與順序也要一致；
 * libs/__tests__/agents.test.mjs 讀 Backend/examples/agent-mcp/fixtures/policy/ 的同一組範例，確認兩邊的判斷一致。
 * 改規則時兩邊與範例要一起改。
 *
 * 協議沒有「擁有者 → 代理」的鏈上關係：這裡的清單只是這個瀏覽器記得的地址，不是授權，也不是控制。
 * 這個檔案不處理任何私鑰（不產生、不匯入、不顯示）。
 */
import { formatUnitsExact, USDC_DECIMALS } from '@/libs/format'
import type { DeploymentScope } from '@/libs/query-keys'

// ── 政策檔 ─────────────────────────────────────────────────────────────────

export const TOP_UP_MODES = ['none', 'gasless-deposit', 'zap-deposit', 'gasless-burn'] as const
export type TopUpMode = (typeof TOP_UP_MODES)[number]

export interface AgentPolicy {
  version: 1
  deployment: { chainId: number; vault: string }
  perCall: { maxPrice: string }
  session: { callsPerSession: number; maxCap: string; ttlSeconds: number }
  daily: { maxSpend: string; maxTopUp: string; maxPaidCalls: number }
  providers: { minStake: string; allow: string[] }
  topUp: { mode: TopUpMode; amount: string; maxAmount: string; maxFee: string; ethAmount: string; minUsdcOut: string; slippageBps: number }
  response: { maxBytes: number }
  rate: { maxPaidCallsPerMinute: number }
}

export interface PolicyIssue {
  path: string
  code: string
}

export type PolicyResult = { ok: true; policy: AgentPolicy } | { ok: false; errors: PolicyIssue[] }

const MAX_AMOUNT_DIGITS = 30
const MAX_ALLOW = 100
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const AMOUNT_RE = /^(0|[1-9][0-9]*)$/
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const BIG0 = BigInt(0)
const BIG1 = BigInt(1)

type Field =
  | { key: string; type: 'amount'; def: string; min?: bigint }
  | { key: string; type: 'int'; def: number; min?: number; max?: number }
  | { key: string; type: 'enum'; def: string; values: readonly string[] }
  | { key: string; type: 'addresses'; def: string[] }

/** 欄位表（順序與預設值同 policy.js 的 SECTIONS） */
const SECTIONS: [string, Field[]][] = [
  ['perCall', [{ key: 'maxPrice', type: 'amount', def: '1000000', min: BIG1 }]],
  [
    'session',
    [
      { key: 'callsPerSession', type: 'int', def: 10, min: 1, max: 10000 },
      { key: 'maxCap', type: 'amount', def: '5000000', min: BIG1 },
      { key: 'ttlSeconds', type: 'int', def: 600, min: 60, max: 3600 },
    ],
  ],
  [
    'daily',
    [
      { key: 'maxSpend', type: 'amount', def: '20000000' },
      { key: 'maxTopUp', type: 'amount', def: '10000000' },
      { key: 'maxPaidCalls', type: 'int', def: 500, min: 0, max: 1000000 },
    ],
  ],
  [
    'providers',
    [
      { key: 'minStake', type: 'amount', def: '0' },
      { key: 'allow', type: 'addresses', def: [] },
    ],
  ],
  [
    'topUp',
    [
      { key: 'mode', type: 'enum', def: 'none', values: TOP_UP_MODES },
      { key: 'amount', type: 'amount', def: '0' },
      { key: 'maxAmount', type: 'amount', def: '10000000' },
      { key: 'maxFee', type: 'amount', def: '100000' },
      { key: 'ethAmount', type: 'amount', def: '0' },
      { key: 'minUsdcOut', type: 'amount', def: '0' },
      { key: 'slippageBps', type: 'int', def: 100, min: 0, max: 10000 },
    ],
  ],
  ['response', [{ key: 'maxBytes', type: 'int', def: 65536, min: 1, max: 1048576 }]],
  ['rate', [{ key: 'maxPaidCallsPerMinute', type: 'int', def: 30, min: 0, max: 10000 }]],
]
const TOP_LEVEL = ['version', 'deployment', ...SECTIONS.map(([name]) => name)]

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const has = (o: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(o, key)

function checkAmount(v: unknown, min?: bigint): string | null {
  if (typeof v !== 'string') return 'wrong_type'
  if (!AMOUNT_RE.test(v)) return 'invalid_amount'
  if (v.length > MAX_AMOUNT_DIGITS) return 'out_of_range'
  if (min !== undefined && BigInt(v) < min) return 'out_of_range'
  return null
}

function checkInt(v: unknown, min?: number, max?: number): string | null {
  if (typeof v !== 'number') return 'wrong_type'
  if (!Number.isInteger(v)) return 'invalid_integer'
  if ((min !== undefined && v < min) || (max !== undefined && v > max)) return 'out_of_range'
  return null
}

/**
 * 位址：0x 加 40 個十六進位字元；大小寫混用時必須是 EIP-55 checksum（全小寫或全大寫的字母不檢查）；不得是零位址。
 * 與後端的 ethers.isAddress 判斷相同。通過時回傳 checksum 位址。
 */
export function checksumOrNull(v: unknown): string | null {
  if (typeof v !== 'string' || !ADDRESS_RE.test(v)) return null
  const letters = v.slice(2)
  const mixed = /[a-f]/.test(letters) && /[A-F]/.test(letters)
  const sum = checksumAddress(v as `0x${string}`)
  if (mixed && sum !== v) return null
  return sum.toLowerCase() === ZERO_ADDRESS ? null : sum
}

export function validatePolicy(value: unknown): PolicyResult {
  const errors: PolicyIssue[] = []
  const err = (path: string, code: string) => errors.push({ path, code })
  if (!isObject(value)) return { ok: false, errors: [{ path: '', code: 'wrong_type' }] }

  for (const k of Object.keys(value)) if (!TOP_LEVEL.includes(k)) err(k, 'unknown_field')

  const out: Record<string, unknown> = {}
  if (!has(value, 'version')) err('version', 'missing')
  else if (typeof value.version !== 'number') err('version', 'wrong_type')
  else if (value.version !== 1) err('version', 'unsupported_version')
  else out.version = 1

  if (!has(value, 'deployment')) err('deployment', 'missing')
  else if (!isObject(value.deployment)) err('deployment', 'wrong_type')
  else {
    const d = value.deployment
    for (const k of Object.keys(d)) if (k !== 'chainId' && k !== 'vault') err(`deployment.${k}`, 'unknown_field')
    const dep: Record<string, unknown> = {}
    if (!has(d, 'chainId')) err('deployment.chainId', 'missing')
    else {
      const c = checkInt(d.chainId, 1, Number.MAX_SAFE_INTEGER)
      if (c) err('deployment.chainId', c)
      else dep.chainId = d.chainId
    }
    if (!has(d, 'vault')) err('deployment.vault', 'missing')
    else {
      const a = checksumOrNull(d.vault)
      if (!a) err('deployment.vault', typeof d.vault === 'string' ? 'invalid_address' : 'wrong_type')
      else dep.vault = a
    }
    out.deployment = dep
  }

  for (const [name, fields] of SECTIONS) {
    const section: Record<string, unknown> = {}
    out[name] = section
    const raw = has(value, name) ? value[name] : {}
    if (!isObject(raw)) {
      err(name, 'wrong_type')
      continue
    }
    for (const k of Object.keys(raw)) if (!fields.some((f) => f.key === k)) err(`${name}.${k}`, 'unknown_field')
    for (const f of fields) {
      const path = `${name}.${f.key}`
      if (!has(raw, f.key)) {
        section[f.key] = Array.isArray(f.def) ? [...f.def] : f.def
        continue
      }
      const v = raw[f.key]
      let code: string | null = null
      if (f.type === 'amount') code = checkAmount(v, f.min)
      else if (f.type === 'int') code = checkInt(v, f.min, f.max)
      else if (f.type === 'enum') code = typeof v !== 'string' ? 'wrong_type' : f.values.includes(v) ? null : 'invalid_value'
      else if (f.type === 'addresses') {
        if (!Array.isArray(v)) code = 'wrong_type'
        else if (v.length > MAX_ALLOW) code = 'out_of_range'
        else {
          const list: string[] = []
          v.forEach((item, i) => {
            const a = checksumOrNull(item)
            if (!a) err(`${path}[${i}]`, typeof item === 'string' ? 'invalid_address' : 'wrong_type')
            else if (!list.includes(a)) list.push(a)
          })
          section[f.key] = list
          continue
        }
      }
      if (code) err(path, code)
      else section[f.key] = v
    }
  }

  if (errors.length === 0) {
    const p = out as unknown as AgentPolicy
    const big = (s: string) => BigInt(s)
    if (big(p.session.maxCap) < big(p.perCall.maxPrice)) err('session.maxCap', 'inconsistent')
    const tu = p.topUp
    if (tu.mode === 'zap-deposit') {
      if (big(tu.ethAmount) === BIG0) err('topUp.ethAmount', 'required_for_mode')
      if (big(tu.minUsdcOut) === BIG0) err('topUp.minUsdcOut', 'required_for_mode')
    }
    if (tu.mode === 'gasless-deposit' || tu.mode === 'gasless-burn') {
      if (big(tu.amount) > big(tu.maxAmount)) err('topUp.amount', 'inconsistent')
    }
    if (tu.mode !== 'none' && big(tu.maxAmount) > big(p.daily.maxTopUp)) err('topUp.maxAmount', 'inconsistent')
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, policy: out as unknown as AgentPolicy }
}

/** 文字形式的政策檔（JSON 解析失敗時是 invalid_json） */
export function parsePolicyText(text: string): PolicyResult {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, errors: [{ path: '', code: 'invalid_json' }] }
  }
  return validatePolicy(value)
}

/** 產出 agent-policy.json 的內容 */
export function serializePolicy(policy: AgentPolicy): string {
  return `${JSON.stringify(policy, null, 2)}\n`
}

const POLICY_FIELD_LABELS: [string, () => string][] = [
  ['deployment.chainId', () => t("鏈")],
  ['deployment.vault', () => 'Vault'],
  ['perCall.maxPrice', () => t("單次呼叫價格上限")],
  ['session.callsPerSession', () => t("每張憑證的呼叫次數")],
  ['session.maxCap', () => t("單張憑證的圈存上限")],
  ['session.ttlSeconds', () => t("憑證有效秒數")],
  ['daily.maxSpend', () => t("每日圈存總額上限")],
  ['daily.maxTopUp', () => t("每日補充上限")],
  ['daily.maxPaidCalls', () => t("每日付費呼叫次數")],
  ['providers.minStake', () => t("供應商最低質押")],
  ['providers.allow', () => t("供應商允許清單")],
  ['topUp.mode', () => t("補充方式")],
  ['topUp.amount', () => t("每次補充金額")],
  ['topUp.maxAmount', () => t("單次補充上限")],
  ['topUp.maxFee', () => t("代送手續費上限")],
  ['topUp.ethAmount', () => t("Zap 投入的 ETH")],
  ['topUp.minUsdcOut', () => t("Zap 至少換到的 USDC")],
  ['topUp.slippageBps', () => t("滑價（bps）")],
  ['response.maxBytes', () => t("回應大小上限（位元組）")],
  ['rate.maxPaidCallsPerMinute', () => t("每分鐘付費呼叫次數")],
]

export function policyFieldLabel(path: string): string {
  const base = path.replace(/\[\d+\]$/, '')
  const found = POLICY_FIELD_LABELS.find(([p]) => p === base)
  return found ? found[1]() : path
}

export function policyIssueMessage(issue: PolicyIssue): string {
  const field = policyFieldLabel(issue.path)
  switch (issue.code) {
    case 'invalid_json':
      return t("不是合法的 JSON。")
    case 'unknown_field':
      return t("不認得的欄位：{0}", issue.path)
    case 'missing':
      return t("缺少必填欄位：{0}", issue.path)
    case 'wrong_type':
      return t("{0}：型別不對。", field)
    case 'unsupported_version':
      return t("version 必須是 1。")
    case 'invalid_amount':
      return t("{0}：請輸入非負的金額，小數最多 6 位。", field)
    case 'invalid_integer':
      return t("{0}：請輸入整數。", field)
    case 'out_of_range':
      return t("{0}：超出允許的範圍。", field)
    case 'invalid_address':
      return t("{0}：不是正確的位址（大小寫混用時 checksum 必須正確，也不能是零位址）。", field)
    case 'invalid_value':
      return t("{0}：不是允許的值。", field)
    case 'required_for_mode':
      return t("{0}：這個補充方式必須大於 0。", field)
    case 'inconsistent':
      if (issue.path === 'session.maxCap') return t("單張憑證的圈存上限不得小於單次呼叫價格上限。")
      if (issue.path === 'topUp.amount') return t("每次補充金額不得大於單次補充上限。")
      if (issue.path === 'topUp.maxAmount') return t("開啟補充時，單次補充上限不得大於每日補充上限。")
      return t("{0}：與其他欄位不一致。", field)
    default:
      return `${field}: ${issue.code}`
  }
}

// ── 政策表單：USDC 小數輸入 → 最小單位字串 ──────────────────────────────

export interface PolicyForm {
  maxPrice: string
  callsPerSession: string
  maxCap: string
  ttlSeconds: string
  maxSpend: string
  maxTopUp: string
  maxPaidCalls: string
  minStake: string
  allow: string
  mode: TopUpMode
  topUpAmount: string
  topUpMaxAmount: string
  maxFee: string
  ethAmount: string
  minUsdcOut: string
  slippageBps: string
  maxBytes: string
  maxPaidCallsPerMinute: string
}

/** 預設值與 sdk/agent 的 DEFAULT_POLICY 相同（金額以 USDC 表示） */
export function defaultPolicyForm(): PolicyForm {
  return {
    maxPrice: '1',
    callsPerSession: '10',
    maxCap: '5',
    ttlSeconds: '600',
    maxSpend: '20',
    maxTopUp: '10',
    maxPaidCalls: '500',
    minStake: '0',
    allow: '',
    mode: 'none',
    topUpAmount: '0',
    topUpMaxAmount: '10',
    maxFee: '0.1',
    ethAmount: '0',
    minUsdcOut: '0',
    slippageBps: '100',
    maxBytes: '65536',
    maxPaidCallsPerMinute: '30',
  }
}

/** USDC 小數 → 最小單位字串；格式不對回傳 null（最多 6 位小數，整數部分最多 15 位） */
export function usdcToUnits(text: string): string | null {
  const value = text.trim()
  if (!/^\d{1,15}(\.\d{0,6})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  return BigInt(`${whole}${fraction.padEnd(USDC_DECIMALS, '0')}`).toString()
}

/** ETH 小數 → wei 字串（最多 18 位小數） */
export function ethToWei(text: string): string | null {
  const value = text.trim()
  if (!/^\d{1,12}(\.\d{0,18})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  return BigInt(`${whole}${fraction.padEnd(18, '0')}`).toString()
}

function wholeNumber(text: string): number | string {
  const value = text.trim()
  if (!/^\d{1,15}$/.test(value)) return text
  return Number(value)
}

/** 表單 → 政策檔。欄位格式錯誤時回傳對應欄位的 issue；格式都對才套用與後端相同的驗證 */
export function buildPolicy(form: PolicyForm, deployment: { chainId: number; vault: string }): PolicyResult {
  const issues: PolicyIssue[] = []
  const usdc = (text: string, path: string): string => {
    const v = usdcToUnits(text)
    if (v === null) issues.push({ path, code: 'invalid_amount' })
    return v ?? '0'
  }
  const eth = (text: string, path: string): string => {
    const v = ethToWei(text)
    if (v === null) issues.push({ path, code: 'invalid_amount' })
    return v ?? '0'
  }
  const whole = (text: string, path: string): number => {
    const v = wholeNumber(text)
    if (typeof v !== 'number') {
      issues.push({ path, code: 'invalid_integer' })
      return 0
    }
    return v
  }
  const allow = form.allow
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
  const candidate = {
    version: 1,
    deployment: { chainId: deployment.chainId, vault: deployment.vault },
    perCall: { maxPrice: usdc(form.maxPrice, 'perCall.maxPrice') },
    session: {
      callsPerSession: whole(form.callsPerSession, 'session.callsPerSession'),
      maxCap: usdc(form.maxCap, 'session.maxCap'),
      ttlSeconds: whole(form.ttlSeconds, 'session.ttlSeconds'),
    },
    daily: {
      maxSpend: usdc(form.maxSpend, 'daily.maxSpend'),
      maxTopUp: usdc(form.maxTopUp, 'daily.maxTopUp'),
      maxPaidCalls: whole(form.maxPaidCalls, 'daily.maxPaidCalls'),
    },
    providers: { minStake: usdc(form.minStake, 'providers.minStake'), allow },
    topUp: {
      mode: form.mode,
      amount: usdc(form.topUpAmount, 'topUp.amount'),
      maxAmount: usdc(form.topUpMaxAmount, 'topUp.maxAmount'),
      maxFee: usdc(form.maxFee, 'topUp.maxFee'),
      ethAmount: eth(form.ethAmount, 'topUp.ethAmount'),
      minUsdcOut: usdc(form.minUsdcOut, 'topUp.minUsdcOut'),
      slippageBps: whole(form.slippageBps, 'topUp.slippageBps'),
    },
    response: { maxBytes: whole(form.maxBytes, 'response.maxBytes') },
    rate: { maxPaidCallsPerMinute: whole(form.maxPaidCallsPerMinute, 'rate.maxPaidCallsPerMinute') },
  }
  if (issues.length > 0) return { ok: false, errors: issues }
  return validatePolicy(candidate)
}

/** 政策 → 表單（編輯已附的政策） */
export function policyToForm(p: AgentPolicy): PolicyForm {
  const usdc = (v: string) => formatUnitsExact(BigInt(v), USDC_DECIMALS, { group: false })
  return {
    maxPrice: usdc(p.perCall.maxPrice),
    callsPerSession: String(p.session.callsPerSession),
    maxCap: usdc(p.session.maxCap),
    ttlSeconds: String(p.session.ttlSeconds),
    maxSpend: usdc(p.daily.maxSpend),
    maxTopUp: usdc(p.daily.maxTopUp),
    maxPaidCalls: String(p.daily.maxPaidCalls),
    minStake: usdc(p.providers.minStake),
    allow: p.providers.allow.join('\n'),
    mode: p.topUp.mode,
    topUpAmount: usdc(p.topUp.amount),
    topUpMaxAmount: usdc(p.topUp.maxAmount),
    maxFee: usdc(p.topUp.maxFee),
    ethAmount: formatUnitsExact(BigInt(p.topUp.ethAmount), 18, { group: false }),
    minUsdcOut: usdc(p.topUp.minUsdcOut),
    slippageBps: String(p.topUp.slippageBps),
    maxBytes: String(p.response.maxBytes),
    maxPaidCallsPerMinute: String(p.rate.maxPaidCallsPerMinute),
  }
}

export interface PolicyLine {
  label: string
  value: string
}

/** 政策摘要（代理卡片上顯示） */
export function policySummary(p: AgentPolicy): PolicyLine[] {
  const usdc = (v: string) => `${formatUnitsExact(BigInt(v), USDC_DECIMALS)} USDC`
  const lines: PolicyLine[] = [
    { label: t("單次呼叫價格上限"), value: usdc(p.perCall.maxPrice) },
    { label: t("每日圈存總額上限"), value: usdc(p.daily.maxSpend) },
    { label: t("每日付費呼叫次數"), value: String(p.daily.maxPaidCalls) },
    { label: t("每分鐘付費呼叫次數"), value: String(p.rate.maxPaidCallsPerMinute) },
    { label: t("單張憑證"), value: t("最多 {0} 次呼叫、圈存上限 {1}", p.session.callsPerSession, usdc(p.session.maxCap)) },
    { label: t("供應商"), value: p.providers.allow.length > 0 ? t("只允許 {0} 個地址", p.providers.allow.length) : t("不限（最低質押 {0}）", usdc(p.providers.minStake)) },
    {
      label: t("自動補充"),
      value: p.topUp.mode === 'none' ? t("關閉") : t("{0}，單次最多 {1}，每日最多 {2}", p.topUp.mode, usdc(p.topUp.maxAmount), usdc(p.daily.maxTopUp)),
    },
  ]
  return lines
}

// ── 代理清單（只存在這個瀏覽器）────────────────────────────────────────

export const MAX_LABEL = 40
export const MAX_AGENTS = 50

export interface AgentEntry {
  /** checksum 位址 */
  address: string
  label: string
  addedAt: number
  policy?: AgentPolicy
}

/** 去掉控制字元、修剪空白，最多 40 個字（以字元計，不切斷代理對） */
export function sanitizeLabel(text: unknown): string {
  if (typeof text !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim()
  return Array.from(cleaned).slice(0, MAX_LABEL).join('').trim()
}

export function agentsStorageKey(scope: DeploymentScope): string {
  return `x402:agents:${scope.chainId}:${scope.vault.toLowerCase()}`
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

/** 瀏覽器的 localStorage；不能用（隱私模式、被封鎖）時回傳 null */
export function browserStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function normalizeEntry(raw: unknown, scope: DeploymentScope | null): AgentEntry | null {
  if (!isObject(raw)) return null
  const address = checksumOrNull(raw.address)
  if (!address) return null
  const entry: AgentEntry = {
    address,
    label: sanitizeLabel(raw.label) || t("代理"),
    addedAt: typeof raw.addedAt === 'number' && Number.isFinite(raw.addedAt) ? raw.addedAt : 0,
  }
  if (raw.policy !== undefined) {
    // 政策壞掉或屬於另一個部署時只丟掉政策，代理本身仍保留（政策可以重新產生）
    const r = validatePolicy(raw.policy)
    if (r.ok && (!scope || (r.policy.deployment.chainId === scope.chainId && r.policy.deployment.vault.toLowerCase() === scope.vault.toLowerCase()))) entry.policy = r.policy
  }
  return entry
}

/** 讀出清單。讀不到或內容壞掉時回傳空清單（loaded=false 表示儲存空間不可用） */
export function readAgents(storage: StorageLike | null, scope: DeploymentScope): { agents: AgentEntry[]; available: boolean } {
  if (!storage) return { agents: [], available: false }
  try {
    const text = storage.getItem(agentsStorageKey(scope))
    if (!text) return { agents: [], available: true }
    const value: unknown = JSON.parse(text)
    if (!Array.isArray(value)) return { agents: [], available: true }
    const agents: AgentEntry[] = []
    for (const raw of value) {
      const e = normalizeEntry(raw, scope)
      if (e && !agents.some((a) => a.address.toLowerCase() === e.address.toLowerCase())) agents.push(e)
    }
    return { agents: agents.slice(0, MAX_AGENTS), available: true }
  } catch {
    return { agents: [], available: false }
  }
}

/** 寫入清單；失敗（空間不可用或已滿）回傳 false，頁面照常顯示，只是不記得 */
export function writeAgents(storage: StorageLike | null, scope: DeploymentScope, agents: AgentEntry[]): boolean {
  if (!storage) return false
  try {
    storage.setItem(agentsStorageKey(scope), JSON.stringify(agents))
    return true
  } catch {
    return false
  }
}

export type AgentImportReason =
  | 'invalid_json'
  | 'not_object'
  | 'bad_version'
  | 'bad_address'
  | 'wrong_chain'
  | 'wrong_vault'
  | 'bad_policy'
  | 'policy_deployment'
  | 'bad_label'
  | 'empty'
  | 'duplicate'
  | 'full'

export type AgentParse<T> = ({ ok: true } & T) | { ok: false; reason: AgentImportReason; detail?: string }

export function agentImportMessage(reason: AgentImportReason, detail?: string): string {
  switch (reason) {
    case 'invalid_json':
      return t("不是合法的 JSON 檔案。")
    case 'not_object':
      return t("檔案內容不是代理設定檔。")
    case 'bad_version':
      return t("不支援這個版本的檔案（version 必須是 1）。")
    case 'bad_address':
      return t("代理地址不正確（大小寫混用時 checksum 必須正確，也不能是零位址）。")
    case 'wrong_chain':
      return t("這份檔案是為另一條鏈（chainId {0}）產生的，目前的部署是 {1}，沒有加入。", detail?.split(',')[0] ?? '?', detail?.split(',')[1] ?? '?')
    case 'wrong_vault':
      return t("這份檔案是為另一個 Vault 部署產生的，與目前的部署不同，沒有加入。")
    case 'bad_policy':
      return t("檔案裡的政策不合法，沒有加入。")
    case 'policy_deployment':
      return t("檔案裡的政策是為另一個部署寫的，沒有加入。")
    case 'bad_label':
      return t("名稱格式不正確。")
    case 'empty':
      return t("檔案裡沒有可以加入的代理。")
    case 'duplicate':
      return t("這個地址已經在清單裡。")
    case 'full':
      return t("清單已滿（最多 {0} 個代理）。", MAX_AGENTS)
  }
}

/** 貼上地址（checksum 驗證） */
export function parseAgentAddress(text: string): AgentParse<{ address: string }> {
  const address = checksumOrNull(text.trim())
  return address ? { ok: true, address } : { ok: false, reason: 'bad_address' }
}

function sameDeployment(chainId: unknown, vault: unknown, scope: DeploymentScope): AgentImportReason | null {
  if (chainId !== scope.chainId) return 'wrong_chain'
  const v = checksumOrNull(vault)
  if (!v || v.toLowerCase() !== scope.vault.toLowerCase()) return 'wrong_vault'
  return null
}

/**
 * 匯入 `cli.js init`／`profile` 印出的代理設定檔 `{ version: 1, address, chainId, vault, label }`。
 * chainId 與 vault 必須等於目前的部署，否則拒絕。可以附 `policy`（同政策檔的格式；不合法或屬於另一個部署就拒絕）。
 */
export function parseAgentProfile(text: string, scope: DeploymentScope): AgentParse<{ entry: Omit<AgentEntry, 'addedAt'> }> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid_json' }
  }
  if (!isObject(value)) return { ok: false, reason: 'not_object' }
  if (value.version !== 1) return { ok: false, reason: 'bad_version' }
  const address = checksumOrNull(value.address)
  if (!address) return { ok: false, reason: 'bad_address' }
  if (value.chainId !== scope.chainId) return { ok: false, reason: 'wrong_chain', detail: `${String(value.chainId)},${scope.chainId}` }
  const mismatch = sameDeployment(value.chainId, value.vault, scope)
  if (mismatch) return { ok: false, reason: mismatch }
  const entry: Omit<AgentEntry, 'addedAt'> = { address, label: sanitizeLabel(value.label) || t("代理") }
  if (value.policy !== undefined) {
    const r = validatePolicy(value.policy)
    if (!r.ok) return { ok: false, reason: 'bad_policy' }
    if (r.policy.deployment.chainId !== scope.chainId || r.policy.deployment.vault.toLowerCase() !== scope.vault.toLowerCase()) return { ok: false, reason: 'policy_deployment' }
    entry.policy = r.policy
  }
  return { ok: true, entry }
}

export function addAgent(list: AgentEntry[], entry: AgentEntry): AgentParse<{ list: AgentEntry[] }> {
  if (list.some((a) => a.address.toLowerCase() === entry.address.toLowerCase())) return { ok: false, reason: 'duplicate' }
  if (list.length >= MAX_AGENTS) return { ok: false, reason: 'full' }
  return { ok: true, list: [...list, entry] }
}

export function removeAgent(list: AgentEntry[], address: string): AgentEntry[] {
  return list.filter((a) => a.address.toLowerCase() !== address.toLowerCase())
}

/** 替清單中的代理附上（或移除）政策 */
export function attachPolicy(list: AgentEntry[], address: string, policy: AgentPolicy | null): AgentEntry[] {
  return list.map((a) => {
    if (a.address.toLowerCase() !== address.toLowerCase()) return a
    const { policy: _old, ...rest } = a
    return policy ? { ...rest, policy } : rest
  })
}

/** 整份清單的備份（JSON） */
export function exportAgents(list: AgentEntry[], scope: DeploymentScope): string {
  return `${JSON.stringify({ version: 1, kind: 'settle402-agents', chainId: scope.chainId, vault: scope.vault, agents: list }, null, 2)}\n`
}

/** 匯入整份清單的備份：鏈與 Vault 必須相同；壞掉的項目略過並回報筆數 */
export function parseAgentBackup(text: string, scope: DeploymentScope): AgentParse<{ agents: AgentEntry[]; skipped: number }> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'invalid_json' }
  }
  if (!isObject(value) || value.kind !== 'settle402-agents' || !Array.isArray(value.agents)) return { ok: false, reason: 'not_object' }
  if (value.version !== 1) return { ok: false, reason: 'bad_version' }
  if (value.chainId !== scope.chainId) return { ok: false, reason: 'wrong_chain', detail: `${String(value.chainId)},${scope.chainId}` }
  const mismatch = sameDeployment(value.chainId, value.vault, scope)
  if (mismatch) return { ok: false, reason: mismatch }
  const agents: AgentEntry[] = []
  let skipped = 0
  for (const raw of value.agents) {
    const e = normalizeEntry(raw, scope)
    if (!e || agents.some((a) => a.address.toLowerCase() === e.address.toLowerCase())) skipped++
    else agents.push(e)
  }
  if (agents.length === 0) return { ok: false, reason: 'empty' }
  return { ok: true, agents, skipped }
}

/** 把備份併入目前的清單：已經有的地址保留現有的；超過上限的不加入 */
export function mergeAgents(list: AgentEntry[], incoming: AgentEntry[]): { list: AgentEntry[]; added: number; duplicates: number; overflow: number } {
  const out = [...list]
  let added = 0
  let duplicates = 0
  let overflow = 0
  for (const e of incoming) {
    if (out.some((a) => a.address.toLowerCase() === e.address.toLowerCase())) duplicates++
    else if (out.length >= MAX_AGENTS) overflow++
    else {
      out.push(e)
      added++
    }
  }
  return { list: out, added, duplicates, overflow }
}

// ── 等待 Gateway 帳本反映 ─────────────────────────────────────────────────

/** GET /user/{address}/transactions 的一筆（只用到這幾個欄位） */
export interface ChainTxLike {
  txHash: string | null
  type: string
  status: string
  userAddress: string | null
}

/**
 * 這筆 depositFor 的交易，Indexer 已經套用到代理的帳本了嗎。
 * 依據是代理的鏈上活動裡出現同一個交易雜湊（不分大小寫）、類型是入金、受益人是這個代理、狀態是 SUCCESS
 * （Indexer 在套用入金事件的同一個資料庫交易裡寫入這一列）。不拿餘額的增減來判斷：代理可能同時有結算或出金，
 * 總額會被抵銷或減少。
 */
export function depositApplied(list: readonly ChainTxLike[], txHash: string, agent: string): boolean {
  const hash = txHash.toLowerCase()
  const who = agent.toLowerCase()
  return list.some((tx) => tx.txHash?.toLowerCase() === hash && tx.type === 'DEPOSIT' && tx.userAddress?.toLowerCase() === who && tx.status === 'SUCCESS')
}

/**
 * 輪詢代理的鏈上活動，直到找到這筆入金交易（Gateway 帳本已反映）。
 * 回傳 false 表示逾時：交易已在鏈上生效，只是 Gateway 尚未反映，不是失敗。讀取失敗當作還沒反映，繼續等。
 */
export async function waitForLedger(o: {
  read: () => Promise<readonly ChainTxLike[]>
  txHash: string
  agent: string
  timeoutMs?: number
  intervalMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}): Promise<boolean> {
  const now = o.now ?? Date.now
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const deadline = now() + (o.timeoutMs ?? 300_000)
  for (;;) {
    try {
      if (depositApplied(await o.read(), o.txHash, o.agent)) return true
    } catch {
      // Gateway 暫時無法連線：繼續等待到逾時
    }
    if (now() >= deadline) return false
    await sleep(o.intervalMs ?? 4_000)
  }
}
