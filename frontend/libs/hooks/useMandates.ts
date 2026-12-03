'use client'
import { t } from '@/libs/i18n'

/**
 * 支出委託卡片的 React 接線（AGENT_MANDATE_PLAN_2026-12 第 7 節）。流程本身在 libs/mandate-flow.ts（不含 React），
 * 這裡做四件事：
 *   - 載入並合併資料：代理服務的 `GET /console/mandates`（有委派金鑰與今日次數）與 Gateway 的 `GET /v1/mandates?owner=`（額度、撤銷、政策），
 *     加上每份委託的現行政策（讀回後以 policyHash 核對）；每個資料來源各有自己的載入中、空、失敗狀態；
 *   - 簽名條件：只有外部錢包（不是 Email 錢包）、EOA、已釘選部署位址、環境就緒才能簽（libs/mandate-wallet.ts）；
 *   - 擁有者錢包的 ETH 餘額（撤銷、Exit 與爭議都是擁有者自己送的交易，餘額太少要警示）；
 *   - 動作：建立、設定政策、緊急停用、撤銷（Gateway 代送或自己送）、銷毀金鑰、匯出簽好的撤銷。同一時間只做一件事。
 * 每次簽名都先經 guardTypedData（型別、domain 與釘選的 Vault 核對），要簽的內容由 libs/mandate.ts 與 libs/agent-policy.ts 自己組出。
 */
import { useCallback, useMemo, useState } from 'react'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import type { PublicClient } from 'viem'
import { normalizePolicy, policyHash, type PolicyDocument } from '@/libs/agent-policy'
import type { ServiceMandate } from '@/libs/agent-mandates'
import { fetchServerNowSec } from '@/libs/api/credential-issue'
import { fetchRelayRequest } from '@/libs/api/funds'
import { fetchMandate, fetchOwnerMandates, fetchPolicy, registerMandate, revokeMandateRequest, uploadPolicy, type GatewayMandate } from '@/libs/api/mandates'
import { appConfig } from '@/libs/config'
import { VAULT_ABI, withErrors } from '@/libs/contracts'
import type { DataView } from '@/libs/data-view'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { useAllowlistEntries } from '@/libs/hooks/useAgentAllowlist'
import { useAgentLoad, type AgentServiceState } from '@/libs/hooks/useAgentService'
import { useChainRead } from '@/libs/hooks/useChainRead'
import { useConsole } from '@/libs/hooks/useConsole'
import { useGatewayQuery } from '@/libs/hooks/useGatewayQueries'
import { useTxFlow, useWalletSession, waitForSuccess, type FlowStepDef } from '@/libs/hooks/useTxFlow'
import {
  createMandate,
  exportSignedRevoke,
  retireMandateKey,
  revokeMandate,
  stopMandate,
  submitPolicy,
  type MandateFlowDeps,
  type PolicyInput,
  type RevokeExport,
} from '@/libs/mandate-flow'
import { mandateBlockMessage, mandateBlockReason, type MandateBlockReason } from '@/libs/mandate-wallet'
import { mergeMandates, policyIsEmpty, type MandateRow } from '@/libs/mandate-view'
import { buildMandateRequest, isLowEth, mandateFormProblemMessage, type MandateFormInput } from '@/libs/mandate'
import { FlowError, readClient } from '@/libs/onchain'
import { queryKeys } from '@/libs/query-keys'
import { sameAddress } from '@/libs/relay'
import { guardTypedData } from '@/libs/typed-data-guard'

type Address = `0x${string}`

// ── 步驟 ────────────────────────────────────────────────────────────────────

export type MandateAction = 'create' | 'policy' | 'stop' | 'revoke' | 'retire' | 'export'

export function stepDefs(action: MandateAction): FlowStepDef[] {
  switch (action) {
    case 'create':
      return [
        { key: 'prepare', label: t("產生委派金鑰") },
        { key: 'sign', label: t("錢包簽名") },
        { key: 'send', label: t("送出登記") },
        { key: 'confirm', label: t("交易確認") },
        { key: 'sync', label: t("Gateway 已同步") },
      ]
    case 'policy':
    case 'stop':
      return [
        { key: 'sign', label: t("錢包簽名") },
        { key: 'send', label: t("送出政策") },
        { key: 'verify', label: t("讀回確認") },
      ]
    case 'revoke':
      return [
        { key: 'sign', label: t("錢包簽名") },
        { key: 'send', label: t("送出撤銷") },
        { key: 'confirm', label: t("交易確認") },
        { key: 'sync', label: t("Gateway 已同步") },
        { key: 'retire', label: t("銷毀金鑰") },
      ]
    case 'retire':
      return [{ key: 'retire', label: t("銷毀金鑰") }]
    case 'export':
      return [{ key: 'sign', label: t("錢包簽名") }]
  }
}

// ── 政策 ────────────────────────────────────────────────────────────────────

export interface PolicyInfo {
  status: 'loading' | 'ready' | 'error'
  /** 讀回並正規化的政策文件；未載入或讀不到為 null */
  doc: PolicyDocument | null
  /** 重算的 policyHash 等於 Gateway 回報的（並且文件的擁有者與委託編號相符）；false 時畫面標示不一致 */
  verified: boolean
  /** Gateway 回報的現行 policyHash（小寫）；未載入為 null */
  hash: string | null
}

function checkedPolicy(body: { policy: unknown; policyHash: string; mandateHash: string }, expect: { hash: string; owner: string }): { doc: PolicyDocument | null; verified: boolean } {
  try {
    const doc = normalizePolicy(body.policy)
    const verified =
      policyHash(doc).toLowerCase() === body.policyHash.toLowerCase() && doc.mandateHash === expect.hash.toLowerCase() && sameAddress(doc.owner, expect.owner)
    return { doc, verified }
  } catch {
    return { doc: null, verified: false }
  }
}

// ── 主 hook ─────────────────────────────────────────────────────────────────

export interface MandateConsole {
  /** 可以簽名時為 null；否則是擋下的原因與說明（一行） */
  block: MandateBlockReason | null
  blockMessage: string | null
  rows: MandateRow[]
  service: { status: 'idle' | 'loading' | 'ready' | 'error'; error: string | null; reload: () => void }
  gateway: DataView<GatewayMandate[]>
  /** 以委託編號（小寫）查現行政策 */
  policies: ReadonlyMap<string, PolicyInfo>
  /** 這個瀏覽器的白名單（供應商快速選取） */
  allowlist: ReturnType<typeof useAllowlistEntries>
  eth: { balanceWei: bigint | null; status: 'idle' | 'loading' | 'ready' | 'error'; low: boolean }
  flow: ReturnType<typeof useTxFlow>
  /** 目前（或最近一次）的動作與它的委託編號 */
  current: { action: MandateAction; mandateHash: string | null } | null
  /** 最近一次建立或撤銷的結果訊息（等待中、已完成） */
  notice: string | null
  /** 表單輸入；金額與時間在簽名前以伺服器時間換算（validAfter = 現在、registerBy = 現在 + 1 小時） */
  create: (input: MandateFormInput) => Promise<boolean>
  savePolicy: (mandateHash: string, input: PolicyInput) => Promise<boolean>
  stop: (mandateHash: string) => Promise<boolean>
  revoke: (row: MandateRow, mode: 'relay' | 'self') => Promise<boolean>
  retire: (row: MandateRow) => Promise<boolean>
  exportRevoke: (row: MandateRow) => Promise<RevokeExport | null>
  refresh: () => void
}

export function useMandateConsole(svc: AgentServiceState): MandateConsole {
  const c = useConsole()
  const wallet = useActiveWallet()
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const owner = svc.session?.address ?? null
  const client = svc.client
  const pin = appConfig.deployment
  const [current, setCurrent] = useState<MandateConsole['current']>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const flow = useTxFlow([])

  // 資料：代理服務與 Gateway 各自載入
  const serviceLoad = useAgentLoad<ServiceMandate[]>(client && owner ? () => client.listMandates() : null, `mandates:${owner ?? ''}`)
  const gateway = useGatewayQuery<GatewayMandate[]>({
    queryKey: c.scope && owner ? queryKeys.ownerMandates(c.scope, owner) : null,
    fetcher: (signal) => fetchOwnerMandates(owner as string, { signal }),
    intervalMs: 10_000,
  })
  const gatewayList = gateway.view.state === 'ready' ? gateway.view.data : null

  // 現行政策：只讀需要顯示的（已登記、有政策、沒撤銷、沒過期）；某個版本的政策內容不會改變，所以快取到換版本為止
  const policyTargets = (gatewayList ?? []).filter((g) => g.registered && g.revokedAt === null && g.policy !== null && (g.expiresAt === null || g.expiresAt > c.nowSec))
  const policyResults = useQueries({
    queries: policyTargets.map((g) => ({
      queryKey: c.scope ? queryKeys.mandatePolicy(c.scope, g.mandateHash, g.policy?.version ?? 0) : ['x402', 'disabled'],
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchPolicy(g.mandateHash, g.policy?.version, { signal }),
      enabled: c.scope !== null,
      staleTime: Infinity,
      retry: 1,
    })),
  })
  const policies = useMemo(() => {
    const map = new Map<string, PolicyInfo>()
    policyTargets.forEach((g, i) => {
      const r = policyResults[i]
      const hash = g.mandateHash.toLowerCase()
      if (r?.data) {
        const checked = checkedPolicy(r.data, { hash, owner: g.owner })
        map.set(hash, { status: 'ready', doc: checked.doc, verified: checked.verified && r.data.policyHash.toLowerCase() === g.policy?.policyHash.toLowerCase(), hash: r.data.policyHash.toLowerCase() })
      } else map.set(hash, { status: r?.isError ? 'error' : 'loading', doc: null, verified: false, hash: null })
    })
    return map
    // policyResults 的內容隨查詢更新；policyTargets 每次繪製重算但內容由 results 決定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [policyResults.map((r) => r.dataUpdatedAt).join(','), policyTargets.map((g) => g.mandateHash).join(',')])

  const policyEmpty = useMemo(() => {
    const map = new Map<string, boolean>()
    policies.forEach((p, hash) => {
      const empty = policyIsEmpty(p.doc)
      if (empty !== null) map.set(hash, empty)
    })
    return map
  }, [policies])

  const rows = useMemo(
    () => mergeMandates({ service: serviceLoad.data ?? [], gateway: gatewayList, policyEmpty, nowSec: c.nowSec }),
    [serviceLoad.data, gatewayList, policyEmpty, c.nowSec]
  )

  // 簽名條件
  const reason = mandateBlockReason({
    hasPin: pin !== null,
    environmentReady: c.env.status === 'ready',
    viewMode: c.account.mode,
    walletStatus: wallet.status,
    accountKind: wallet.accountKind,
    isEmbedded: wallet.isEmbedded,
    walletChainId: wallet.chainId,
    expectedChainId: appConfig.expectedChainId,
  })

  // 擁有者錢包的 ETH 餘額（只在可以簽名時讀；讀不到不是 0，不警示）
  const ethRead = useChainRead<bigint>(
    pin && c.chainScope && owner ? queryKeys.chainAccount(c.chainScope, owner, 'eth-balance') : null,
    () => (readClient(pin?.chainId ?? 0) as PublicClient).getBalance({ address: owner as Address }),
    60_000
  )
  const ethBalance = ethRead.view.state === 'ready' ? ethRead.view.data : null

  const refresh = useCallback(() => {
    serviceLoad.reload()
    gateway.retry()
    if (c.scope && owner) void queryClient.invalidateQueries({ queryKey: queryKeys.ownerMandates(c.scope, owner) })
  }, [serviceLoad, gateway, c.scope, owner, queryClient])

  /** 取得錢包（切到部署鏈、確認是 EOA）並組出流程的依賴；簽名前的最後檢查都在這裡 */
  const prepareDeps = useCallback(async () => {
    if (!pin || !client || !owner) throw new FlowError(t("請先登入代理服務。"))
    if (wallet.isEmbedded) throw new FlowError(mandateBlockMessage('embedded_wallet'))
    const session = await getSession(pin.chainId)
    if (!sameAddress(session.account, owner)) throw new FlowError(t("目前的錢包不是登入代理服務的帳戶。"))
    const deps: MandateFlowDeps = {
      chainId: pin.chainId,
      vault: pin.vault,
      owner: session.account,
      agent: client,
      gateway: {
        registerMandate: (body) => registerMandate(body),
        revokeMandate: (body) => revokeMandateRequest(body),
        fetchMandate: (hash) => fetchMandate(hash),
        fetchPolicy: (hash, version) => fetchPolicy(hash, version),
        uploadPolicy: (body) => uploadPolicy(body),
        fetchRelay: (id) => fetchRelayRequest(id),
      },
      sign: (typed) => session.walletClient.signTypedData({ account: session.account, ...guardTypedData(typed) } as never),
      // 伺服器時間（以 /meta 校正）；取不到時退回本機時鐘，Gateway 與合約仍會自己檢查時間
      nowSec: () => fetchServerNowSec().catch(() => Math.floor(Date.now() / 1000)),
    }
    return { deps, session }
  }, [pin, client, owner, wallet.isEmbedded, getSession])

  const run = useCallback(
    async (action: MandateAction, hash: string | null, body: (ctx: Parameters<Parameters<typeof flow.run>[0]>[0]) => Promise<void>): Promise<boolean> => {
      setCurrent({ action, mandateHash: hash })
      setNotice(null)
      const ok = await flow.run(body, stepDefs(action))
      // 成功或失敗都重新載入：失敗時（例如代送逾時）狀態可能已經改變
      refresh()
      return ok
    },
    [flow, refresh]
  )

  const create = useCallback(
    (input: MandateFormInput) =>
      run('create', null, async (ctx) => {
        const { deps } = await prepareDeps()
        const built = buildMandateRequest(input, await deps.nowSec())
        if (!built.ok) throw new FlowError(mandateFormProblemMessage(built.problem))
        const out = await createMandate(deps, ctx, built.request)
        setCurrent({ action: 'create', mandateHash: out.mandateHash })
        setNotice(out.synced ? t("委託已登記。下一步：設定政策。") : t("委託已登記，Gateway 還在同步。稍後重新整理。"))
      }),
    [run, prepareDeps]
  )

  const savePolicy = useCallback(
    (mandateHash: string, input: PolicyInput) =>
      run('policy', mandateHash, async (ctx) => {
        const { deps } = await prepareDeps()
        const out = await submitPolicy(deps, ctx, { mandateHash, input })
        setNotice(t("政策第 {0} 版已生效。", out.version))
      }),
    [run, prepareDeps]
  )

  const stop = useCallback(
    (mandateHash: string) =>
      run('stop', mandateHash, async (ctx) => {
        const { deps } = await prepareDeps()
        const out = await stopMandate(deps, ctx, { mandateHash })
        setNotice(t("已停用（政策第 {0} 版，允許清單是空的）。", out.version))
      }),
    [run, prepareDeps]
  )

  const revoke = useCallback(
    (row: MandateRow, mode: 'relay' | 'self') =>
      run('revoke', row.mandateHash, async (ctx) => {
        const { deps, session } = await prepareDeps()
        const ownTx =
          mode === 'self'
            ? async (wire: Parameters<NonNullable<Parameters<typeof revokeMandate>[2]['ownTx']>>[0]) => {
                const txHash = await session.walletClient.writeContract({
                  account: session.account,
                  chain: session.chain,
                  address: deps.vault as Address,
                  abi: withErrors(VAULT_ABI),
                  functionName: 'revokeMandate',
                  args: [
                    {
                      owner: wire.owner as Address,
                      delegate: wire.delegate as Address,
                      maxPerLock: BigInt(wire.maxPerLock),
                      totalCap: BigInt(wire.totalCap),
                      validAfter: BigInt(wire.validAfter),
                      expiresAt: BigInt(wire.expiresAt),
                      registerBy: BigInt(wire.registerBy),
                      salt: wire.salt as `0x${string}`,
                    },
                  ],
                })
                await waitForSuccess(session.publicClient, txHash)
                return { txHash }
              }
            : undefined
        const out = await revokeMandate(deps, ctx, { mandate: row.fields, mandateHash: row.mandateHash, ownTx })
        setNotice(out.retired ? t("已撤銷。") : t("已撤銷，Gateway 還在同步。稍後再按「銷毀金鑰」。"))
      }),
    [run, prepareDeps]
  )

  const retire = useCallback(
    (row: MandateRow) =>
      run('retire', row.mandateHash, async (ctx) => {
        if (!client) throw new FlowError(t("請先登入代理服務。"))
        await ctx.step('retire', () => retireMandateKey({ agent: client }, row.mandateHash))
        setNotice(t("委派金鑰已銷毀。"))
      }),
    [run, client]
  )

  const exportRevoke = useCallback(
    async (row: MandateRow): Promise<RevokeExport | null> => {
      let out: RevokeExport | null = null
      await run('export', row.mandateHash, async (ctx) => {
        const { deps } = await prepareDeps()
        out = await ctx.step('sign', () => exportSignedRevoke(deps, { mandate: row.fields, mandateHash: row.mandateHash }))
      })
      return out
    },
    [run, prepareDeps]
  )

  const allowlist = useAllowlistEntries(owner)

  return {
    block: reason,
    blockMessage: reason ? mandateBlockMessage(reason) : null,
    rows,
    service: { status: serviceLoad.status, error: serviceLoad.status === 'error' ? serviceLoad.error : null, reload: serviceLoad.reload },
    gateway: gateway.view,
    policies,
    allowlist,
    eth: { balanceWei: ethBalance, status: ethRead.view.state === 'ready' ? 'ready' : ethRead.view.state === 'error' ? 'error' : ethRead.view.state === 'loading' ? 'loading' : 'idle', low: isLowEth(ethBalance) },
    flow,
    current,
    notice,
    create,
    savePolicy,
    stop,
    revoke,
    retire,
    exportRevoke,
    refresh,
  }
}
