'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 供應商註冊與質押（Registry；規格 v3 §1、§2）。無須許可：依協議規則質押即可上架，不需要人工審核或白名單。
 *
 *   註冊：授權 Registry 動用質押金額 → registerProvider(endpoint, X25519 公鑰, openapiURI, stake)
 *   更新：updateProvider(endpoint, isActive, openapiURI)；公鑰註冊後不能更改
 *   解質押：initiateUnstake（立即停止接受新憑證，冷卻 7 天）→ completeUnstake
 *          完成條件：冷卻期滿、沒有進行中的爭議、最後一筆鏈上結算的 72 小時爭議窗口已過
 *
 * 狀態直接讀 Registry，不依賴 Gateway 的鏡像。
 */
import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { BadgeCheck, PauseCircle, PlayCircle, Undo2 } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import { Field, when } from '@/js/components/credentials/shared'
import PageHeader from '@/js/components/PageHeader'
import EnvironmentNotice from '@/js/components/status/EnvironmentNotice'
import { QueryFootnote } from '@/js/components/status/CardStatus'
import { useActionGate } from '@/js/components/tx/ActionGate'
import AmountField from '@/js/components/tx/AmountField'
import FlowSteps from '@/js/components/tx/FlowSteps'
import { StatusBadge, Usdc } from '@/js/components/ui/primitives'
import { ERC20_ABI, REGISTRY_ABI, VAULT_ABI, withErrors } from '@/libs/contracts'
import { parseUsdcInput } from '@/libs/crosschain'
import { dateFromUnixSeconds, formatDateTime, formatUsdc, hostnameFromEndpoint } from '@/libs/format'
import { useChainRead } from '@/libs/hooks/useChainRead'
import { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess, type FlowStepDef } from '@/libs/hooks/useTxFlow'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { parsePubKeyInput, validateEndpointInput } from '@/libs/protocol'
import { queryKeys } from '@/libs/query-keys'

type Address = `0x${string}`

interface RegistryState {
  registered: boolean
  endpointUrl: string
  pubKey: string
  stakeAmount: bigint
  isActive: boolean
  openapiURI: string
  registeredAt: number
  cooldownEnd: number
  minStake: bigint
  lastSettledAt: number
  walletUsdc: bigint
}

const REGISTER_STEPS: FlowStepDef[] = lazy(() => ([
  { key: 'check', label: t("核對合約與餘額") },
  { key: 'approve', label: t("授權質押金額") },
  { key: 'send', label: t("送出註冊交易") },
  { key: 'sync', label: t("Gateway 同步") },
]))
const SIMPLE_STEPS = (label: string): FlowStepDef[] => [
  { key: 'check', label: t("核對合約與目前狀態") },
  { key: 'send', label },
  { key: 'sync', label: t("Gateway 同步") },
]

export default function ProviderSettingsView() {
  const c = useConsole()
  const gate = useActionGate(c.env, c.account)
  const getSession = useWalletSession()
  const queryClient = useQueryClient()
  const flow = useTxFlow(REGISTER_STEPS)

  const registry = c.meta?.deployment.contracts.registry ?? null
  const vault = c.meta?.deployment.contracts.vault ?? null
  const usdc = c.meta?.deployment.contracts.usdc ?? null
  const chainId = c.meta?.chainId ?? null
  const disputeWindow = c.meta?.params.disputeWindow ?? 72 * 3600

  const state = useChainRead<RegistryState>(
    c.scope && c.address && registry && vault ? queryKeys.chainAccount(c.scope, c.address, 'registry') : null,
    async () => {
      const reader = readClient(chainId as number)
      const account = c.address as Address
      const [info, minStake, lastSettledAt, walletUsdc] = await Promise.all([
        reader.readContract({ address: registry as Address, abi: REGISTRY_ABI, functionName: 'getProvider', args: [account] }),
        reader.readContract({ address: registry as Address, abi: REGISTRY_ABI, functionName: 'getMinStake' }),
        reader.readContract({ address: vault as Address, abi: VAULT_ABI, functionName: 'getLastSettledAt', args: [account] }),
        usdc ? reader.readContract({ address: usdc as Address, abi: ERC20_ABI, functionName: 'balanceOf', args: [account] }) : Promise.resolve(BigInt(0)),
      ])
      return {
        registered: info.registeredAt > BigInt(0),
        endpointUrl: info.endpointUrl,
        pubKey: info.pubKey,
        stakeAmount: info.stakeAmount,
        isActive: info.isActive,
        openapiURI: info.openapiURI,
        registeredAt: Number(info.registeredAt),
        cooldownEnd: Number(info.cooldownEnd),
        minStake,
        lastSettledAt: Number(lastSettledAt),
        walletUsdc,
      }
    }
  )
  const s = state.view.state === 'ready' ? state.view.data : null

  // 表單
  const [endpoint, setEndpoint] = useState('')
  const [openapi, setOpenapi] = useState('')
  const [pubKeyText, setPubKeyText] = useState('')
  const [stakeText, setStakeText] = useState('')
  useEffect(() => {
    if (s?.registered) {
      setEndpoint(s.endpointUrl)
      setOpenapi(s.openapiURI)
    }
    // 只在讀到註冊資料時帶入一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s?.registered, s?.registeredAt])

  const endpointError = endpoint.trim() === '' ? null : validateEndpointInput(endpoint)
  const openapiError = openapi.trim() === '' ? null : validateEndpointInput(openapi)
  const pubKey = parsePubKeyInput(pubKeyText)
  const stake = parseUsdcInput(stakeText)
  const stakeError = useMemo(() => {
    if (stakeText.trim() === '') return null
    if (stake === null || stake <= BigInt(0)) return t("請輸入大於 0 的金額，小數最多 6 位。")
    if (s && stake < s.minStake) return t("最低質押為 {0} USDC。", formatUsdc(s.minStake.toString()))
    if (s && stake > s.walletUsdc) return t("超過錢包中的 USDC。")
    return null
  }, [stakeText, stake, s])

  const refresh = () => {
    if (!c.scope || !c.address) return
    void queryClient.invalidateQueries({ queryKey: queryKeys.chainAccount(c.scope, c.address, 'registry') })
    void queryClient.invalidateQueries({ queryKey: queryKeys.providerProfile(c.scope, c.address) })
  }

  type Kind = 'register' | 'update' | 'pause' | 'resume' | 'initiate' | 'complete'
  const STEP_LABEL: Record<Exclude<Kind, 'register'>, string> = {
    update: t("送出 updateProvider 交易"),
    pause: t("送出 updateProvider（停止接受新憑證）"),
    resume: t("送出 updateProvider（恢復接受新憑證）"),
    initiate: t("送出 initiateUnstake 交易"),
    complete: t("送出 completeUnstake 交易（取回質押）"),
  }

  const execute = (kind: Kind) =>
    flow.run(
      async (ctx) => {
        if (c.env.status !== 'ready' || !s) throw new FlowError(t("部署資訊或供應商狀態尚未就緒。"))
        const meta = c.env.meta
        const reg = meta.deployment.contracts.registry as Address | null
        if (!reg) throw new FlowError(t("此部署沒有回報 Registry 位址。"))
        const session = await getSession(meta.chainId)
        const { usdc: stakeToken } = await ctx.step('check', async () => {
          const checked = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { registry: true })
          if (kind === 'register') {
            if (s.registered) throw new FlowError(t("此地址已經註冊。"))
            if (endpointError || endpoint.trim() === '') throw new FlowError(endpointError ?? t("請輸入服務端點。"))
            if (openapiError) throw new FlowError(t("OpenAPI 網址：{0}", openapiError))
            if (!pubKey.ok) throw new FlowError(t("公鑰：{0}", pubKey.reason))
            if (stake === null || stakeError) throw new FlowError(stakeError ?? t("請輸入質押金額。"))
            const balance = await session.publicClient.readContract({ address: checked.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] })
            if (balance < stake) throw new FlowError(t("錢包中的 USDC 不足以質押。"))
          }
          if (kind === 'update' && (endpointError || endpoint.trim() === '' || openapiError)) throw new FlowError(endpointError ?? openapiError ?? t("請輸入服務端點。"))
          if (kind === 'complete') {
            const now = Math.floor(Date.now() / 1000)
            if (s.cooldownEnd === 0 || now < s.cooldownEnd) throw new FlowError(t("冷卻期尚未結束。"))
            if (s.lastSettledAt !== 0 && now <= s.lastSettledAt + disputeWindow) {
              throw new FlowError(t("最後一筆鏈上結算的爭議窗口要到 {0} 才結束。", formatDateTime(dateFromUnixSeconds(s.lastSettledAt + disputeWindow))))
            }
          }
          return checked
        })

        if (kind === 'register') {
          await ctx.step('approve', async () => {
            const amount = stake as bigint
            const allowance = await session.publicClient.readContract({ address: stakeToken, abi: ERC20_ABI, functionName: 'allowance', args: [session.account, reg] })
            if (allowance >= amount) {
              ctx.detail('approve', t("已有足夠的授權，略過"))
              return
            }
            const hash = await session.walletClient.writeContract({
              account: session.account,
              chain: session.chain,
              address: stakeToken,
              abi: ERC20_ABI,
              functionName: 'approve',
              args: [reg, amount],
            })
            ctx.tx('approve', hash)
            await waitForSuccess(session.publicClient, hash)
            ctx.detail('approve', t("授權 {0} USDC（恰好是質押金額）", formatUsdc(amount.toString())))
          })
        }

        const block = await ctx.step('send', async () => {
          const common = { account: session.account, chain: session.chain, address: reg, abi: withErrors(REGISTRY_ABI) } as const
          let hash: `0x${string}`
          switch (kind) {
            case 'register':
              hash = await session.walletClient.writeContract({
                ...common,
                functionName: 'registerProvider',
                args: [endpoint.trim(), pubKey.ok ? pubKey.value : '0x', openapi.trim(), stake as bigint],
              })
              break
            case 'update':
              hash = await session.walletClient.writeContract({ ...common, functionName: 'updateProvider', args: [endpoint.trim(), s.isActive, openapi.trim()] })
              break
            case 'pause':
            case 'resume':
              hash = await session.walletClient.writeContract({
                ...common,
                functionName: 'updateProvider',
                args: [s.endpointUrl, kind === 'resume', s.openapiURI],
              })
              break
            case 'initiate':
              hash = await session.walletClient.writeContract({ ...common, functionName: 'initiateUnstake' })
              break
            case 'complete':
              hash = await session.walletClient.writeContract({ ...common, functionName: 'completeUnstake' })
              break
          }
          ctx.tx('send', hash)
          const { blockNumber } = await waitForSuccess(session.publicClient, hash)
          return blockNumber
        })
        refresh()
        ctx.mark('sync', 'active')
        const synced = await waitForIndexer(block)
        ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : t("交易已生效，Gateway 尚未同步；供應商清單稍後會更新。"))
        refresh()
      },
      kind === 'register' ? REGISTER_STEPS : SIMPLE_STEPS(STEP_LABEL[kind])
    )

  const cooldownActive = s !== null && s.cooldownEnd !== 0
  const unlockAt = s && s.lastSettledAt !== 0 ? s.lastSettledAt + disputeWindow : 0
  const completeReady = s !== null && cooldownActive && c.nowSec >= s.cooldownEnd && c.nowSec > unlockAt

  return (
    <>
      <PageHeader
        title={t("註冊與質押")}
        help="/docs/whitepaper#provider"
        description={t("質押 USDC 即可上架，不需審核。")}
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} walletNotice={false} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="space-y-6">
            {state.view.state === 'loading' && <div className="card card-body"><div className="skeleton h-32 w-full" /></div>}
            {state.view.state === 'idle' && !c.waiting && (
              <div className="card card-body text-sm text-text-muted">{c.address ? c.idleMessage : gate.notice}</div>
            )}
            {!registry && c.env.status === 'ready' && <div className="card card-body text-sm text-text-muted">{t("此部署沒有回報 Registry 位址。")}</div>}
            <QueryFootnote view={state.view} retry={state.retry} />

            {s && !s.registered && (
              <section className="card" aria-labelledby="register">
                <div className="card-header">
                  <h2 id="register" className="card-title">
                    {t("註冊為供應商")}</h2>
                  <span className="text-xs text-text-muted">{t("最低質押")} {formatUsdc(s.minStake.toString())} USDC</span>
                </div>
                <div className="card-body space-y-5">
                  {gate.notice}
                  <div className="space-y-1.5">
                    <label htmlFor="endpoint" className="label">
                      {t("服務端點")}</label>
                    <input id="endpoint" className="input font-mono" placeholder="https://api.example.com/v1" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} disabled={flow.busy} />
                    {endpointError && <p className="text-xs text-red-700">{endpointError}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="openapi" className="label">
                      {t("OpenAPI 規格網址（選填）")}</label>
                    <input id="openapi" className="input font-mono" placeholder="https://api.example.com/openapi.json" value={openapi} onChange={(e) => setOpenapi(e.target.value)} disabled={flow.busy} />
                    {openapiError && <p className="text-xs text-red-700">{openapiError}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="pubkey" className="label">
                      {t("X25519 公鑰（選填，端對端加密示範用）")}</label>
                    <input id="pubkey" className="input font-mono" placeholder={t("0x…（32 bytes）")} value={pubKeyText} onChange={(e) => setPubKeyText(e.target.value)} disabled={flow.busy} />
                    <p className={`text-xs ${pubKey.ok ? 'text-text-muted' : 'text-red-700'}`}>{pubKey.ok ? t("註冊後不能更改") : pubKey.reason}</p>
                  </div>
                  <AmountField
                    id="stake"
                    label={t("質押金額")}
                    value={stakeText}
                    onChange={setStakeText}
                    max={s.walletUsdc}
                    maxLabel={t("錢包全部")}
                    error={stakeError}
                    hint={t("錢包中有 {0} USDC", formatUsdc(s.walletUsdc.toString()))}
                    disabled={flow.busy}
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => execute('register')}
                    disabled={!gate.ok || flow.busy || endpoint.trim() === '' || endpointError !== null || openapiError !== null || !pubKey.ok || stake === null || stakeError !== null}
                  >
                    <BadgeCheck size={16} aria-hidden />
                    {flow.busy ? t("處理中…") : t("質押並註冊")}
                  </button>
                </div>
              </section>
            )}

            {s && s.registered && (
              <>
                <section className="card" aria-labelledby="current">
                  <div className="card-header">
                    <h2 id="current" className="card-title">
                      {t("目前的註冊資料")}</h2>
                    <StatusBadge tone={s.isActive ? 'success' : 'neutral'}>{s.isActive ? t("接受新憑證") : t("未接受新憑證")}</StatusBadge>
                  </div>
                  <div className="card-body space-y-5">
                    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-3">
                      <Field label={t("質押")}>
                        <Usdc value={s.stakeAmount.toString()} />
                      </Field>
                      <Field label={t("註冊時間")}>{formatDateTime(dateFromUnixSeconds(s.registeredAt)) ?? '—'}</Field>
                      <Field label={t("端點主機")}>{hostnameFromEndpoint(s.endpointUrl) ?? t("端點格式無效")}</Field>
                      <Field label={t("最後一筆鏈上結算")}>{s.lastSettledAt ? formatDateTime(dateFromUnixSeconds(s.lastSettledAt)) : t("尚無")}</Field>
                      <Field label={t("X25519 公鑰")}>{s.pubKey && s.pubKey !== '0x' ? <span className="address">{s.pubKey.slice(0, 10)}…</span> : t("未登記")}</Field>
                    </dl>

                    {!cooldownActive && (
                      <div className="space-y-4 border-t-2 border-dashed border-line pt-5">
                        <div className="space-y-1.5">
                          <label htmlFor="endpoint-edit" className="label">
                            {t("服務端點")}</label>
                          <input id="endpoint-edit" className="input font-mono" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} disabled={flow.busy} />
                          {endpointError && <p className="text-xs text-red-700">{endpointError}</p>}
                        </div>
                        <div className="space-y-1.5">
                          <label htmlFor="openapi-edit" className="label">
                            {t("OpenAPI 規格網址（選填）")}</label>
                          <input id="openapi-edit" className="input font-mono" value={openapi} onChange={(e) => setOpenapi(e.target.value)} disabled={flow.busy} />
                          {openapiError && <p className="text-xs text-red-700">{openapiError}</p>}
                        </div>
                        {gate.notice}
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            className="btn-primary btn-sm"
                            onClick={() => execute('update')}
                            disabled={!gate.ok || flow.busy || endpointError !== null || openapiError !== null || (endpoint === s.endpointUrl && openapi === s.openapiURI)}
                          >
                            {t("儲存變更")}</button>
                          <button type="button" className="btn-secondary btn-sm" onClick={() => execute(s.isActive ? 'pause' : 'resume')} disabled={!gate.ok || flow.busy}>
                            {s.isActive ? <PauseCircle size={14} aria-hidden /> : <PlayCircle size={14} aria-hidden />}
                            {s.isActive ? t("暫停接受新憑證") : t("恢復接受新憑證")}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                <section className="card" aria-labelledby="unstake">
                  <div className="card-header">
                    <h2 id="unstake" className="card-title">
                      {t("解質押")}</h2>
                  </div>
                  <div className="card-body space-y-4 text-sm">
                    {!cooldownActive ? (
                      <>
                        <p className="text-text-secondary">
                          {t("發起後停止接受新憑證，冷卻 7 天後可取回質押。")}</p>
                        <button type="button" className="btn-secondary btn-sm" onClick={() => execute('initiate')} disabled={!gate.ok || flow.busy}>
                          <Undo2 size={14} aria-hidden />
                          {t("發起解質押")}</button>
                      </>
                    ) : (
                      <>
                        <ul className="space-y-1.5">
                          <li className="flex justify-between gap-3">
                            <span className="text-text-secondary">{t("冷卻期結束")}</span>
                            <span className="tabular-nums text-ink">{when(s.cooldownEnd, c.nowSec)}</span>
                          </li>
                          <li className="flex justify-between gap-3">
                            <span className="text-text-secondary">{t("最後一筆結算的爭議窗口結束")}</span>
                            <span className="tabular-nums text-ink">{unlockAt ? when(unlockAt, c.nowSec) : t("沒有結算紀錄")}</span>
                          </li>
                        </ul>
                        <button type="button" className="btn-primary btn-sm" onClick={() => execute('complete')} disabled={!gate.ok || flow.busy || !completeReady}>
                          {t("取回質押")} {formatUsdc(s.stakeAmount.toString())} USDC
                        </button>
                      </>
                    )}
                    {gate.notice}
                  </div>
                </section>
              </>
            )}
          </div>

          <aside className="space-y-4">
            {/* 已註冊且沒有進行中的操作時不顯示：預設步驟是註冊流程，對已註冊的供應商沒有意義 */}
            {!(s?.registered && flow.status === 'idle') && (
              <div className="card card-body">
                <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
                <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
              </div>
            )}
          </aside>
        </div>
      </div>
    </>
  )
}
