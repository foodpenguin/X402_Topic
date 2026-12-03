import { t } from '@/libs/i18n'
/**
 * 支出委託的主控台流程（AGENT_MANDATE_PLAN_2026-12 第 7 節）。不含 React；代理服務、Gateway、錢包與時間都由 deps 注入，
 * 可直接以 node 測試。三個流程：
 *
 *   createMandate   prepare → 核對 → 錢包簽 SpendingMandate → Gateway 登記 → 等代送確認 → 等 Gateway 鏡像登記完成
 *   submitPolicy    讀現行版本 → 錢包簽 AgentPolicy（版本 = 現行 + 1）→ 上傳 → 讀回確認生效的雜湊
 *   revokeMandate   錢包簽 RevokeMandate → Gateway 代送（或擁有者自己送）→ 等確認與鏡像 → 銷毀委派金鑰
 *
 * 「請求已送出」「交易已確認」「Gateway 鏡像已同步」是三件不同的事，各有自己的步驟（步驟標示由 useTxFlow 的 FlowContext 提供）。
 * 要簽的內容一律由本檔以釘選的部署（chainId、Vault）自己組出；代理服務回傳的委託只當候選，核對通過才簽。
 * 簽名由 deps.sign 取得（接線處要先經 guardTypedData，並確認是外部錢包）；本檔不碰私鑰。
 */
import { describeAgentServiceError, AgentServiceError, type AgentServiceClient } from '@/libs/agent-service'
import type { PreparedMandate } from '@/libs/agent-mandates'
import { agentPolicyTypedData, emergencyStopPolicy, nextPolicyVersion, normalizePolicy, policyHash, PolicyError, type PolicyDocument } from '@/libs/agent-policy'
import type { RelayRequest } from '@/libs/api/funds'
import {
  isMandateNotFound,
  isPolicyNotFound,
  type GatewayMandateDetail,
  type GatewayPolicy,
  type MandateRelayResult,
  type MandateWire,
  type PolicyUploadResult,
} from '@/libs/api/mandates'
import {
  mandateHash,
  mandateToWire,
  PreparedMandateError,
  revokeMandateTypedData,
  spendingMandateTypedData,
  verifyPreparedMandate,
  type MandateFields,
  type MandateRequest,
} from '@/libs/mandate'
import { FlowError } from '@/libs/onchain'
import { pollRelay } from '@/libs/relay'

// ── 依賴 ────────────────────────────────────────────────────────────────────

/** 步驟標示（useTxFlow 的 FlowContext 的子集） */
export interface StepContext {
  step: <T>(key: string, fn: () => Promise<T>) => Promise<T>
  mark: (key: string, state: 'pending' | 'active' | 'done' | 'failed' | 'skipped', detail?: string | null) => void
  detail: (key: string, text: string | null) => void
  tx: (key: string, hash: string) => void
}

export interface MandateGatewayApi {
  registerMandate(body: { mandate: MandateWire; ownerSignature: string; delegateSignature: string }): Promise<MandateRelayResult>
  revokeMandate(body: { mandate: MandateWire; ownerSignature: string }): Promise<MandateRelayResult>
  fetchMandate(hash: string): Promise<GatewayMandateDetail>
  fetchPolicy(hash: string, version?: number): Promise<GatewayPolicy>
  uploadPolicy(body: { policy: unknown; signature: string }): Promise<PolicyUploadResult>
  fetchRelay(id: string): Promise<RelayRequest>
}

export interface MandateFlowDeps {
  /** 釘選的部署（簽名的 domain 只用這兩個值） */
  chainId: number
  vault: string
  /** 目前連線的外部錢包（擁有者） */
  owner: string
  agent: Pick<AgentServiceClient, 'prepareMandate' | 'retireMandate'>
  gateway: MandateGatewayApi
  /** 請錢包簽 typed data：接線處在這裡先經 guardTypedData；使用者拒絕時拋出 */
  sign: (typed: { primaryType: string; domain: unknown; types: unknown; message: unknown }) => Promise<string>
  /** 伺服器時間（Unix 秒）；取不到時由呼叫端退回本機時鐘 */
  nowSec: () => Promise<number>
  /** 測試用：等待與輪詢的時間 */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  pollMs?: number
  /** 等代送確認的上限（毫秒）；預設 10 分鐘 */
  relayTimeoutMs?: number
  /** 等鏡像同步的上限（毫秒）；預設 2 分鐘，逾時標為「等待中」而不是失敗 */
  syncTimeoutMs?: number
}

const DEFAULT_POLL_MS = 3_000
const DEFAULT_RELAY_TIMEOUT_MS = 10 * 60_000
const DEFAULT_SYNC_TIMEOUT_MS = 2 * 60_000

const wait = (deps: MandateFlowDeps, ms: number) => (deps.sleep ?? ((n: number) => new Promise<void>((r) => setTimeout(r, n))))(ms)

/** 代理服務的錯誤轉成可直接顯示的說明；其他錯誤原樣拋出（錢包取消、Gateway 的 ApiError 由呼叫端的 flowErrorMessage 處理） */
async function viaAgent<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof AgentServiceError) throw new FlowError(describeAgentServiceError(e))
    throw e
  }
}

// ── 等待 ────────────────────────────────────────────────────────────────────

/** 重複查詢直到 done 回傳 true 或逾時；查詢失敗（網路、404 以外的錯誤）這一輪當作沒查到，繼續等 */
async function pollUntil<T>(
  deps: MandateFlowDeps,
  fetchOnce: () => Promise<T | null>,
  done: (value: T) => boolean,
  timeoutMs: number
): Promise<{ done: boolean; value: T | null }> {
  const now = deps.now ?? Date.now
  const end = now() + timeoutMs
  let latest: T | null = null
  for (;;) {
    try {
      const value = await fetchOnce()
      if (value !== null) {
        latest = value
        if (done(value)) return { done: true, value }
      }
    } catch {
      // 這一輪沒查到：繼續等到逾時
    }
    if (now() >= end) return { done: false, value: latest }
    await wait(deps, deps.pollMs ?? DEFAULT_POLL_MS)
  }
}

/** 單一委託，Indexer 還沒有紀錄（40406）時是 null */
async function readMandate(deps: MandateFlowDeps, hash: string): Promise<GatewayMandateDetail | null> {
  try {
    return await deps.gateway.fetchMandate(hash)
  } catch (e) {
    if (isMandateNotFound(e)) return null
    throw e
  }
}

/** 等代送請求確認（CONFIRMED）；FAILED、EXPIRED、CANCELLED 拋出，逾時拋出（請求仍在 Gateway 排隊，畫面稍後會自己更新） */
async function awaitRelay(deps: MandateFlowDeps, ctx: StepContext, step: string, relayId: string): Promise<void> {
  const out = await pollRelay({
    fetch: () => deps.gateway.fetchRelay(relayId),
    onUpdate: (r) => {
      if (r.txHash) ctx.tx(step, r.txHash)
    },
    timeoutMs: deps.relayTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS,
    intervalMs: deps.pollMs ?? DEFAULT_POLL_MS,
    sleep: deps.sleep,
    now: deps.now,
  })
  if (out.kind === 'confirmed') return
  if (out.kind === 'failed') {
    throw new FlowError(t("Gateway 代送沒有成功（{0}）。沒有任何變動，可以再試一次。", out.request.lastError ?? out.request.status))
  }
  throw new FlowError(t("等不到鏈上確認。請求還在 Gateway 排隊，稍後重新整理看結果；不要重複送出。"))
}

// ── 建立 ────────────────────────────────────────────────────────────────────

export const CREATE_STEPS = ['prepare', 'sign', 'send', 'confirm', 'sync'] as const

export interface CreateResult {
  mandateHash: string
  /** Gateway 的鏡像已顯示登記完成；false 是還在等 Indexer（不是失敗） */
  synced: boolean
}

/**
 * 建立委託：向代理服務要候選委託 → 本機核對（擁有者、金額與時間、重算的雜湊、委派簽名）→ 錢包簽 SpendingMandate →
 * Gateway 代送登記 → 等代送確認 → 等鏡像 registered。任何一步失敗都沒有留下需要清理的東西：
 * 簽名前失敗時沒有簽名；簽名後送出前失敗時，簽名沒有送出就不會生效；候選委託在 registerBy 後自動作廢。
 */
export async function createMandate(deps: MandateFlowDeps, ctx: StepContext, request: MandateRequest): Promise<CreateResult> {
  const prepared: PreparedMandate = await ctx.step('prepare', async () => {
    const out = await viaAgent(() =>
      deps.agent.prepareMandate({ maxPerLock: request.maxPerLock, totalCap: request.totalCap, validAfter: request.validAfter, expiresAt: request.expiresAt, registerBy: request.registerBy })
    )
    // 核對：擁有者是目前的錢包、金額與時間等於填的、欄位合規、重算的雜湊相同、委派簽名驗得過；任何一項不符都不簽
    try {
      await verifyPreparedMandate({
        prepared: out as unknown as { mandate: Record<string, unknown>; mandateHash: string; delegateSignature: string },
        owner: deps.owner,
        request,
        chainId: deps.chainId,
        vault: deps.vault,
        nowSec: await deps.nowSec(),
      })
    } catch (e) {
      if (e instanceof PreparedMandateError) throw new FlowError(e.message)
      throw e
    }
    return out
  })

  const wire = mandateToWire(prepared.mandate as unknown as Record<string, unknown>)
  const ownerSignature = await ctx.step('sign', () => deps.sign(spendingMandateTypedData(deps.chainId, deps.vault, wire)))

  const result = await ctx.step('send', () => deps.gateway.registerMandate({ mandate: wire, ownerSignature, delegateSignature: prepared.delegateSignature }))

  if (result.relayId) {
    await ctx.step('confirm', () => awaitRelay(deps, ctx, 'confirm', result.relayId as string))
  } else {
    // 鏈上已登記（含擁有者自己送出的）：沒有代送，不需要等確認
    ctx.mark('confirm', 'skipped', t("鏈上已登記"))
  }

  // 鏡像：Indexer 套用登記事件之後 `registered` 才會是 true；逾時不是失敗（交易已在鏈上生效），標為等待中
  const sync = await pollUntil(deps, () => readMandate(deps, prepared.mandateHash), (m) => m.registered, deps.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS)
  if (sync.done) ctx.mark('sync', 'done')
  else ctx.mark('sync', 'pending', t("等待中：Gateway 還沒同步，稍後會自動更新"))
  return { mandateHash: prepared.mandateHash, synced: sync.done }
}

// ── 政策 ────────────────────────────────────────────────────────────────────

/** 表單輸入（金額是 USDC 最小單位字串） */
export interface PolicyInput {
  allowedProviders: string[]
  maxIssuedPerHour: number
  maxIssuedPerProviderPerHour: number
  agent: { maxPricePerCall: string; exactHosts?: string[]; maxCallsPerDay: number; threshold: { maxCapPerCredential: string } }
}

/** 政策步驟：讀版本與簽名合在 sign，上傳是 send，讀回確認是 verify */
export const POLICY_STEPS = ['sign', 'send', 'verify'] as const

export interface PolicyResult {
  version: number
  policyHash: string
  /** 讀回的政策雜湊與本機重算的相同 */
  verified: true
}

/** 現行政策的版本；沒有政策（404）是 null */
async function currentPolicy(deps: MandateFlowDeps, hash: string): Promise<GatewayPolicy | null> {
  try {
    return await deps.gateway.fetchPolicy(hash)
  } catch (e) {
    if (isPolicyNotFound(e)) return null
    throw e
  }
}

function policyProblem(e: unknown): never {
  if (e instanceof PolicyError) throw new FlowError(t("政策內容不合法：{0}", `${e.path} ${e.code}`))
  throw e
}

/**
 * 簽下一版政策並上傳：版本 = 現行版本 + 1（沒有現行政策為 1），issuedAt 用伺服器時間；
 * 上傳後讀回，確認生效的版本與 policyHash 就是剛簽的（讀不到或不符都拋出，不當成成功）。
 */
export async function submitPolicy(deps: MandateFlowDeps, ctx: StepContext, args: { mandateHash: string; input: PolicyInput }): Promise<PolicyResult> {
  let doc!: PolicyDocument
  let signature = ''
  await ctx.step('sign', async () => {
    const current = await currentPolicy(deps, args.mandateHash)
    const version = nextPolicyVersion(current ? current.version : null)
    const issuedAt = await deps.nowSec()
    try {
      doc = normalizePolicy({
        owner: deps.owner,
        mandateHash: args.mandateHash,
        version,
        issuedAt,
        allowedProviders: args.input.allowedProviders,
        maxIssuedPerHour: args.input.maxIssuedPerHour,
        maxIssuedPerProviderPerHour: args.input.maxIssuedPerProviderPerHour,
        agent: { ...args.input.agent, exactHosts: args.input.agent.exactHosts ?? [] },
      })
    } catch (e) {
      policyProblem(e)
    }
    signature = await deps.sign(agentPolicyTypedData(deps.chainId, deps.vault, doc))
  })

  const uploaded = await ctx.step('send', () => deps.gateway.uploadPolicy({ policy: doc, signature }))
  const expectedHash = policyHash(doc)

  await ctx.step('verify', async () => {
    const back = await deps.gateway.fetchPolicy(args.mandateHash)
    if (back.version !== doc.version || back.policyHash.toLowerCase() !== expectedHash.toLowerCase() || uploaded.policyHash.toLowerCase() !== expectedHash.toLowerCase()) {
      throw new FlowError(t("讀回的政策與剛簽的不一致（版本或雜湊不同）。先不要當成生效，請重新整理後再確認。"))
    }
  })
  return { version: doc.version, policyHash: expectedHash, verified: true }
}

/**
 * 緊急停用：把現行政策的允許清單清空，其餘設定沿用，簽下一版（不需要 gas、立即生效）。
 * 沒有現行政策時，委託本來就不能自主簽發，不需要停用（呼叫端不會提供這個入口）。
 */
export async function stopMandate(deps: MandateFlowDeps, ctx: StepContext, args: { mandateHash: string }): Promise<PolicyResult> {
  const current = await currentPolicy(deps, args.mandateHash)
  if (!current) throw new FlowError(t("這份委託還沒有政策，本來就不會自主付款。"))
  let base: PolicyDocument
  try {
    base = normalizePolicy(current.policy)
  } catch (e) {
    return policyProblem(e)
  }
  // 沿用現行設定：只換掉允許清單（版本與時間在 submitPolicy 內取新的）
  const stopped = emergencyStopPolicy(base, { version: base.version + 1, issuedAt: base.issuedAt })
  return submitPolicy(deps, ctx, {
    mandateHash: args.mandateHash,
    input: {
      allowedProviders: stopped.allowedProviders,
      maxIssuedPerHour: stopped.maxIssuedPerHour,
      maxIssuedPerProviderPerHour: stopped.maxIssuedPerProviderPerHour,
      agent: stopped.agent,
    },
  })
}

// ── 撤銷 ────────────────────────────────────────────────────────────────────

export const REVOKE_STEPS = ['sign', 'send', 'confirm', 'sync', 'retire'] as const

export interface RevokeResult {
  /** Gateway 的鏡像已顯示撤銷時間；false 是還在等 Indexer */
  synced: boolean
  /** 代理服務已銷毀委派金鑰 */
  retired: boolean
}

/** 擁有者自己送 `Vault.revokeMandate`（要有 ETH）：交易確認後回傳雜湊；錢包取消或交易失敗時拋出 */
export type OwnRevokeSender = (wire: MandateWire) => Promise<{ txHash: string }>

/**
 * 撤銷委託（已登記或尚未登記的都可以）：預設由錢包簽 RevokeMandate、Gateway 代送；
 * 給了 ownTx 就改由擁有者自己送交易（Gateway 或代理服務不可用時的退路）。
 * 鏈上撤銷後才銷毀代理服務的委派金鑰；順序不能反：先銷毀金鑰卻沒撤銷，委託仍在鏈上有效。
 * 撤銷前已簽發、仍在期限內的憑證仍可能結算（呼叫端要告知）。
 */
export async function revokeMandate(
  deps: MandateFlowDeps,
  ctx: StepContext,
  args: { mandate: MandateFields; mandateHash: string; ownTx?: OwnRevokeSender }
): Promise<RevokeResult> {
  const wire = mandateToWire(args.mandate as unknown as Record<string, unknown>)
  // 要撤銷的委託編號必須等於這份欄位重算的（欄位來自代理服務的清單，不能直接信）
  if (mandateHash(deps.chainId, deps.vault, wire) !== args.mandateHash.toLowerCase()) {
    throw new FlowError(t("委託的欄位與編號對不上，沒有簽名。請重新整理後再試。"))
  }
  if (wire.owner.toLowerCase() !== deps.owner.toLowerCase()) throw new FlowError(t("這份委託的擁有者不是目前的錢包。"))

  if (args.ownTx) {
    // 自己送：不需要簽 RevokeMandate（msg.sender 就是擁有者）
    ctx.mark('sign', 'skipped', t("自己送出，不需要另外簽名"))
    const sent = await ctx.step('send', () => (args.ownTx as OwnRevokeSender)(wire))
    ctx.tx('send', sent.txHash)
    ctx.mark('confirm', 'done')
  } else {
    const ownerSignature = await ctx.step('sign', () => deps.sign(revokeMandateTypedData(deps.chainId, deps.vault, wire)))
    const result = await ctx.step('send', () => deps.gateway.revokeMandate({ mandate: wire, ownerSignature }))
    if (result.relayId) await ctx.step('confirm', () => awaitRelay(deps, ctx, 'confirm', result.relayId as string))
    else ctx.mark('confirm', 'skipped', t("鏈上已撤銷"))
  }

  // 鏡像：撤銷時間出現才算同步；逾時不是失敗（交易已在鏈上生效），但這時還不銷毀金鑰，交給使用者稍後處理
  const sync = await pollUntil(deps, () => readMandate(deps, args.mandateHash), (m) => m.revokedAt !== null, deps.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS)
  if (!sync.done) {
    ctx.mark('sync', 'pending', t("等待中：Gateway 還沒同步，稍後再按「銷毀金鑰」"))
    ctx.mark('retire', 'pending', null)
    return { synced: false, retired: false }
  }
  ctx.mark('sync', 'done')
  await ctx.step('retire', () => retireMandateKey(deps, args.mandateHash))
  return { synced: true, retired: true }
}

/** 只銷毀委派金鑰（不撤銷）：丟棄尚未登記的草稿，或撤銷後補做這一步。冪等 */
export async function retireMandateKey(deps: Pick<MandateFlowDeps, 'agent'>, hash: string): Promise<void> {
  await viaAgent(() => deps.agent.retireMandate(hash))
}

// ── 匯出簽好的撤銷（服務停機時交給別人代送）────────────────────────────────────

/** `Backend/scripts/revoke-mandate.js` 讀得懂的檔案：`mandate` 是委託物件，`ownerSignature` 是擁有者對 RevokeMandate 的簽名 */
export interface RevokeExport {
  version: 'settle402-revoke-mandate-v1'
  chainId: number
  vault: string
  mandateHash: string
  mandate: MandateWire
  ownerSignature: string
}

/**
 * 錢包簽一份 RevokeMandate 並組成可匯出的檔案（不送出任何東西）。任何人憑這份簽名都能用
 * `node scripts/revoke-mandate.js --rpc <url> --vault <vault> --mandate <檔案> --signature <簽名>` 代送 `revokeMandateFor`，
 * 不需要 Gateway、代理服務，也不需要擁有者有 ETH。簽名只能用來撤銷這一份委託。
 */
export async function exportSignedRevoke(deps: Pick<MandateFlowDeps, 'chainId' | 'vault' | 'owner' | 'sign'>, args: { mandate: MandateFields; mandateHash: string }): Promise<RevokeExport> {
  const wire = mandateToWire(args.mandate as unknown as Record<string, unknown>)
  if (mandateHash(deps.chainId, deps.vault, wire) !== args.mandateHash.toLowerCase()) throw new FlowError(t("委託的欄位與編號對不上，沒有簽名。請重新整理後再試。"))
  if (wire.owner.toLowerCase() !== deps.owner.toLowerCase()) throw new FlowError(t("這份委託的擁有者不是目前的錢包。"))
  const ownerSignature = await deps.sign(revokeMandateTypedData(deps.chainId, deps.vault, wire))
  return { version: 'settle402-revoke-mandate-v1', chainId: deps.chainId, vault: deps.vault, mandateHash: args.mandateHash.toLowerCase(), mandate: wire, ownerSignature }
}

/** 給畫面顯示的指令（RPC 網址與代送者金鑰由使用者自己填，這裡不放任何秘密） */
export function revokeScriptCommand(file: string, ex: Pick<RevokeExport, 'vault' | 'ownerSignature'>): string {
  return `RELAYER_KEY=<key> node scripts/revoke-mandate.js --rpc <rpc-url> --vault ${ex.vault} --mandate ${file} --signature ${ex.ownerSignature}`
}
