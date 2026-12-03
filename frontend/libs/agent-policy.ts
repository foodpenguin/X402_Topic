/**
 * 代理政策（AgentPolicy）：文件格式、驗證與正規化、policyHash、EIP-712 簽名
 * （AGENT_MANDATE_PLAN_2026-12 第 5.3 節；Backend/sdk/common/agentPolicy.js 的 TypeScript 移植）。
 * 純函式，不含 React 與網路請求。
 *
 * Gateway（驗證與保存）、代理服務（執行單次價格上限等）、主控台（組出與簽署）共用同一份規則；
 * 共用向量 Backend/test/fixtures/agent-policy-vectors.json，前端測試見 libs/__tests__/agent-policy.test.mjs。
 *
 *   policyHash = keccak256( UTF-8( JCS( 正規化後的完整政策文件 ) ) )   （JCS = RFC 8785，libs/agent-evidence-hash.ts）
 *
 * domain：{ name: "Settle402 Agent", version: "1", chainId, verifyingContract: Vault }（與 domain A 不同名，簽名不能互相冒用）。
 * Gateway 實際執行的三項（allowedProviders、兩個簽發上限）直接在 typed data 內，錢包看得到；
 * 其餘（agent 區塊）錢包只看得到 policyHash，所以主控台要把它們明列給擁有者（MandateCard 的政策摘要）。
 */
import { getAddress, hashTypedData, isAddress, type Hex } from 'viem'
import { jcsHash } from '@/libs/agent-evidence-hash'
import { t } from '@/libs/i18n'
import { UINT96_MAX, isBytes32 } from '@/libs/mandate'

export const POLICY_DOMAIN_NAME = 'Settle402 Agent'
export const POLICY_DOMAIN_VERSION = '1'

export const AGENT_POLICY_FIELDS = [
  { name: 'owner', type: 'address' },
  { name: 'mandateHash', type: 'bytes32' },
  { name: 'version', type: 'uint64' },
  { name: 'issuedAt', type: 'uint64' },
  { name: 'allowedProviders', type: 'address[]' },
  { name: 'maxIssuedPerHour', type: 'uint32' },
  { name: 'maxIssuedPerProviderPerHour', type: 'uint32' },
  { name: 'policyHash', type: 'bytes32' },
] as const

export const AGENT_POLICY_TYPES = { AgentPolicy: AGENT_POLICY_FIELDS } as const

const UINT32_MAX = 4294967295

export const POLICY_LIMITS = Object.freeze({ maxAllowedProviders: 100, maxExactHosts: 64, maxHostLength: 253, maxCallsPerDay: 1_000_000 })

export interface PolicyAgentBlock {
  /** 單次呼叫價格上限（USDC 6 位小數整數字串） */
  maxPricePerCall: string
  exactHosts: string[]
  maxCallsPerDay: number
  threshold: { maxCapPerCredential: string }
}

/** 正規化後的政策文件（欄位齊全） */
export interface PolicyDocument {
  owner: string
  mandateHash: string
  version: number
  issuedAt: number
  allowedProviders: string[]
  maxIssuedPerHour: number
  maxIssuedPerProviderPerHour: number
  agent: PolicyAgentBlock
}

/** 預設值（一律保守：沒有列出供應商就不允許任何供應商）。金額是 USDC 6 位小數的整數字串 */
export const POLICY_DEFAULTS = Object.freeze({
  allowedProviders: Object.freeze([]) as readonly string[],
  maxIssuedPerHour: 20,
  maxIssuedPerProviderPerHour: 5,
  agent: Object.freeze({
    maxPricePerCall: '1000000',
    exactHosts: Object.freeze([]) as readonly string[],
    maxCallsPerDay: 100,
    threshold: Object.freeze({ maxCapPerCredential: '5000000' }),
  }),
})

export class PolicyError extends Error {
  /** 出錯欄位，例如 "agent.maxPricePerCall"、"allowedProviders[2]" */
  readonly path: string
  /** 機器可讀的原因，例如 "unknown_field"、"invalid_address" */
  readonly code: string
  constructor(path: string, code: string, message: string) {
    super(`${path}: ${message}`)
    this.name = 'PolicyError'
    this.path = path
    this.code = code
  }
}

type Rec = Record<string, unknown>

function isPlainObject(v: unknown): v is Rec {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function expectObject(v: unknown, path: string): Rec {
  if (!isPlainObject(v)) throw new PolicyError(path, 'invalid_type', 'must be an object')
  return v
}

/** 只允許列出的欄位；缺少必填欄位也在這裡擋下 */
function checkKeys(obj: Rec, path: string, allowed: string[], required: string[] = []): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new PolicyError(path ? `${path}.${k}` : k, 'unknown_field', 'unknown field')
  }
  for (const k of required) {
    if (obj[k] === undefined) throw new PolicyError(path ? `${path}.${k}` : k, 'missing_field', 'required field is missing')
  }
}

const MIXED_CASE_RE = /([A-F].*[a-f])|([a-f].*[A-F])/

/** 與 ethers.getAddress 相同的規則：全小寫或全大寫接受；混合大小寫必須是正確的 EIP-55 校驗和 */
function parseAddress(v: unknown, path: string): string {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new PolicyError(path, 'invalid_address', 'must be a 0x-prefixed 20-byte hex address')
  const checksummed = getAddress(v)
  if (MIXED_CASE_RE.test(v) && checksummed !== v) throw new PolicyError(path, 'invalid_address', 'invalid EIP-55 checksum')
  if (/^0x0{40}$/.test(v)) throw new PolicyError(path, 'zero_address', 'must not be the zero address')
  return checksummed
}

function parseInteger(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new PolicyError(path, 'invalid_integer', 'must be an integer number')
  if (v < min || v > max) throw new PolicyError(path, 'out_of_range', `must be between ${min} and ${max}`)
  return v
}

/** USDC 最小單位的金額字串：十進位、不含前導 0、≥ 1、≤ uint96 */
function parseAmountString(v: unknown, path: string): string {
  if (typeof v !== 'string' || !/^[1-9][0-9]{0,28}$/.test(v)) throw new PolicyError(path, 'invalid_amount', 'must be a positive integer decimal string without leading zeros')
  if (BigInt(v) > UINT96_MAX) throw new PolicyError(path, 'invalid_amount', 'exceeds uint96')
  return v
}

/** 正規化的主機：小寫 ASCII 的 host 或 host:port；不含協定、路徑、帳密、萬用字元、尾端的點、預設連接埠 */
function parseHost(v: unknown, path: string): string {
  const bad = (msg: string) => new PolicyError(path, 'invalid_host', msg)
  if (typeof v !== 'string' || v.length === 0 || v.length > POLICY_LIMITS.maxHostLength + 6) throw bad('must be a non-empty host string')
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/.test(v)) {
    throw bad('must be lowercase ASCII host[:port] (no scheme, path, credentials, wildcard or trailing dot; IDN must be punycode)')
  }
  if (!v.includes('.') && !v.startsWith('localhost')) throw bad('must be a fully qualified host name')
  let u: URL
  try {
    u = new URL(`https://${v}`)
  } catch {
    throw bad('not a valid host')
  }
  // URL 會把主機正規化（去預設連接埠 :443、轉換 IP 的各種寫法、連接埠的前導 0）；輸入必須與正規化結果完全相同
  if (u.host !== v) throw bad(`not normalized (expected "${u.host}")`)
  return v
}

/**
 * 驗證並正規化政策文件；任何不符都拋 PolicyError。回傳新物件（不改動輸入），欄位齊全、陣列已去重排序。
 * 與 Backend/sdk/common/agentPolicy.js 的 normalizePolicy 逐項相同。
 */
export function normalizePolicy(doc: unknown): PolicyDocument {
  const d = expectObject(doc, 'policy')
  checkKeys(
    d,
    '',
    ['owner', 'mandateHash', 'version', 'issuedAt', 'allowedProviders', 'maxIssuedPerHour', 'maxIssuedPerProviderPerHour', 'agent'],
    ['owner', 'mandateHash', 'version', 'issuedAt']
  )

  const owner = parseAddress(d.owner, 'owner')
  if (!isBytes32(d.mandateHash)) throw new PolicyError('mandateHash', 'invalid_bytes32', 'must be a 0x-prefixed 32-byte hex string')
  const mandateHash = d.mandateHash.toLowerCase()
  const version = parseInteger(d.version, 'version', 1, Number.MAX_SAFE_INTEGER)
  const issuedAt = parseInteger(d.issuedAt, 'issuedAt', 1, Number.MAX_SAFE_INTEGER)

  const rawProviders = d.allowedProviders === undefined ? POLICY_DEFAULTS.allowedProviders : d.allowedProviders
  if (!Array.isArray(rawProviders)) throw new PolicyError('allowedProviders', 'invalid_type', 'must be an array')
  if (rawProviders.length > POLICY_LIMITS.maxAllowedProviders) throw new PolicyError('allowedProviders', 'too_many', `at most ${POLICY_LIMITS.maxAllowedProviders} providers`)
  const providerSet = new Map<string, string>() // 小寫位址 → EIP-55
  rawProviders.forEach((p, i) => {
    const a = parseAddress(p, `allowedProviders[${i}]`)
    providerSet.set(a.toLowerCase(), a)
  })
  const allowedProviders = Array.from(providerSet.keys()).sort().map((k) => providerSet.get(k) as string)

  const maxIssuedPerHour = d.maxIssuedPerHour === undefined ? POLICY_DEFAULTS.maxIssuedPerHour : parseInteger(d.maxIssuedPerHour, 'maxIssuedPerHour', 0, UINT32_MAX)
  const maxIssuedPerProviderPerHour =
    d.maxIssuedPerProviderPerHour === undefined
      ? POLICY_DEFAULTS.maxIssuedPerProviderPerHour
      : parseInteger(d.maxIssuedPerProviderPerHour, 'maxIssuedPerProviderPerHour', 0, UINT32_MAX)

  const a = d.agent === undefined ? {} : expectObject(d.agent, 'agent')
  checkKeys(a, 'agent', ['maxPricePerCall', 'exactHosts', 'maxCallsPerDay', 'threshold'])
  const maxPricePerCall = a.maxPricePerCall === undefined ? POLICY_DEFAULTS.agent.maxPricePerCall : parseAmountString(a.maxPricePerCall, 'agent.maxPricePerCall')
  const maxCallsPerDay = a.maxCallsPerDay === undefined ? POLICY_DEFAULTS.agent.maxCallsPerDay : parseInteger(a.maxCallsPerDay, 'agent.maxCallsPerDay', 1, POLICY_LIMITS.maxCallsPerDay)

  const rawHosts = a.exactHosts === undefined ? POLICY_DEFAULTS.agent.exactHosts : a.exactHosts
  if (!Array.isArray(rawHosts)) throw new PolicyError('agent.exactHosts', 'invalid_type', 'must be an array')
  if (rawHosts.length > POLICY_LIMITS.maxExactHosts) throw new PolicyError('agent.exactHosts', 'too_many', `at most ${POLICY_LIMITS.maxExactHosts} hosts`)
  const exactHosts = Array.from(new Set(rawHosts.map((h, i) => parseHost(h, `agent.exactHosts[${i}]`)))).sort()

  const th = a.threshold === undefined ? {} : expectObject(a.threshold, 'agent.threshold')
  checkKeys(th, 'agent.threshold', ['maxCapPerCredential'])
  const maxCapPerCredential =
    th.maxCapPerCredential === undefined ? POLICY_DEFAULTS.agent.threshold.maxCapPerCredential : parseAmountString(th.maxCapPerCredential, 'agent.threshold.maxCapPerCredential')

  return {
    owner,
    mandateHash,
    version,
    issuedAt,
    allowedProviders,
    maxIssuedPerHour,
    maxIssuedPerProviderPerHour,
    agent: { maxPricePerCall, exactHosts, maxCallsPerDay, threshold: { maxCapPerCredential } },
  }
}

/** 政策雜湊：keccak256(JCS(正規化後的完整文件)) */
export function policyHash(doc: unknown): Hex {
  return jcsHash(normalizePolicy(doc))
}

/** EIP-712 domain：釘選的 chainId 與 Vault */
export function policyDomain(chainId: number, vault: string) {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(t("chainId 必須是正整數"))
  if (typeof vault !== 'string' || !isAddress(vault, { strict: false })) throw new Error(t("vault 不是合法的地址"))
  return { name: POLICY_DOMAIN_NAME, version: POLICY_DOMAIN_VERSION, chainId, verifyingContract: getAddress(vault) }
}

/** typed data 的訊息（viem 的 uint64 要用 BigInt；allowedProviders 已排序、policyHash 涵蓋整份文件） */
export function policyMessage(doc: unknown) {
  const p = normalizePolicy(doc)
  return {
    owner: p.owner as `0x${string}`,
    mandateHash: p.mandateHash as Hex,
    version: BigInt(p.version),
    issuedAt: BigInt(p.issuedAt),
    allowedProviders: p.allowedProviders as `0x${string}`[],
    maxIssuedPerHour: p.maxIssuedPerHour,
    maxIssuedPerProviderPerHour: p.maxIssuedPerProviderPerHour,
    policyHash: jcsHash(p),
  }
}

/** 給錢包簽的完整 typed data；政策文件先驗證與正規化（簽名涵蓋的是正規化後的內容，Gateway 也以同一個函式重算） */
export function agentPolicyTypedData(chainId: number, vault: string, doc: unknown) {
  return { domain: policyDomain(chainId, vault), types: AGENT_POLICY_TYPES, primaryType: 'AgentPolicy' as const, message: policyMessage(doc) }
}

/** AgentPolicy 的 EIP-712 digest */
export function policyDigest(chainId: number, vault: string, doc: unknown): Hex {
  return hashTypedData(agentPolicyTypedData(chainId, vault, doc))
}

/**
 * 版本規則：新版本必須恰好等於現行版本加 1（沒有現行政策為 null，第一份是 1）；不接受跳號。
 * 主控台以「讀到的現行版本 + 1」作為要簽的版本（讀不到現行政策、回 404 時是 1）。
 */
export function nextPolicyVersion(currentVersion: number | null): number {
  return (currentVersion === null ? 0 : currentVersion) + 1
}

// ── 表單 → 政策文件 ──────────────────────────────────────────────────────────

/** 緊急停用的政策：允許清單清空，其餘沿用現行政策的設定 */
export function emergencyStopPolicy(base: PolicyDocument, args: { version: number; issuedAt: number }): PolicyDocument {
  return { ...base, version: args.version, issuedAt: args.issuedAt, allowedProviders: [] }
}

/** 政策的白話摘要列（畫面逐項列出；agent 區塊在錢包只看得到雜湊，所以一定要列） */
export interface PolicySummaryRow {
  key: 'providers' | 'perHour' | 'perProviderPerHour' | 'maxPrice' | 'maxCallsPerDay' | 'maxCapPerCredential' | 'exactHosts'
  /** 金額（USDC 最小單位字串）、次數或清單 */
  value: string | number | string[]
}

export function policySummaryRows(p: PolicyDocument): PolicySummaryRow[] {
  return [
    { key: 'providers', value: p.allowedProviders },
    { key: 'perHour', value: p.maxIssuedPerHour },
    { key: 'perProviderPerHour', value: p.maxIssuedPerProviderPerHour },
    { key: 'maxPrice', value: p.agent.maxPricePerCall },
    { key: 'maxCallsPerDay', value: p.agent.maxCallsPerDay },
    { key: 'maxCapPerCredential', value: p.agent.threshold.maxCapPerCredential },
    { key: 'exactHosts', value: p.agent.exactHosts },
  ]
}
