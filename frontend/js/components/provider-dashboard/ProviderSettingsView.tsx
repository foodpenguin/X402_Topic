'use client'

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

const REGISTER_STEPS: FlowStepDef[] = [
  { key: 'check', label: '核對合約、最低質押與錢包餘額' },
  { key: 'approve', label: '授權 Registry 動用質押金額（USDC）' },
  { key: 'send', label: '送出 registerProvider 交易' },
  { key: 'sync', label: 'Gateway 同步供應商資料' },
]
const SIMPLE_STEPS = (label: string): FlowStepDef[] => [
  { key: 'check', label: '核對合約與目前狀態' },
  { key: 'send', label },
  { key: 'sync', label: 'Gateway 同步' },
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
    if (stake === null || stake <= BigInt(0)) return '請輸入大於 0 的金額，小數最多 6 位。'
    if (s && stake < s.minStake) return `最低質押為 ${formatUsdc(s.minStake.toString())} USDC。`
    if (s && stake > s.walletUsdc) return '超過錢包中的 USDC。'
    return null
  }, [stakeText, stake, s])

  const refresh = () => {
    if (!c.scope || !c.address) return
    void queryClient.invalidateQueries({ queryKey: queryKeys.chainAccount(c.scope, c.address, 'registry') })
    void queryClient.invalidateQueries({ queryKey: queryKeys.providerProfile(c.scope, c.address) })
  }

  type Kind = 'register' | 'update' | 'pause' | 'resume' | 'initiate' | 'complete'
  const STEP_LABEL: Record<Exclude<Kind, 'register'>, string> = {
    update: '送出 updateProvider 交易',
    pause: '送出 updateProvider（停止接受新憑證）',
    resume: '送出 updateProvider（恢復接受新憑證）',
    initiate: '送出 initiateUnstake 交易',
    complete: '送出 completeUnstake 交易（取回質押）',
  }

  const execute = (kind: Kind) =>
    flow.run(
      async (ctx) => {
        if (c.env.status !== 'ready' || !s) throw new FlowError('部署資訊或供應商狀態尚未就緒。')
        const meta = c.env.meta
        const reg = meta.deployment.contracts.registry as Address | null
        if (!reg) throw new FlowError('此部署沒有回報 Registry 位址。')
        const session = await getSession(meta.chainId)
        const { usdc: stakeToken } = await ctx.step('check', async () => {
          const checked = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { registry: true })
          if (kind === 'register') {
            if (s.registered) throw new FlowError('此地址已經註冊。')
            if (endpointError || endpoint.trim() === '') throw new FlowError(endpointError ?? '請輸入服務端點。')
            if (openapiError) throw new FlowError(`OpenAPI 網址：${openapiError}`)
            if (!pubKey.ok) throw new FlowError(`公鑰：${pubKey.reason}`)
            if (stake === null || stakeError) throw new FlowError(stakeError ?? '請輸入質押金額。')
            const balance = await session.publicClient.readContract({ address: checked.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] })
            if (balance < stake) throw new FlowError('錢包中的 USDC 不足以質押。')
          }
          if (kind === 'update' && (endpointError || endpoint.trim() === '' || openapiError)) throw new FlowError(endpointError ?? openapiError ?? '請輸入服務端點。')
          if (kind === 'complete') {
            const now = Math.floor(Date.now() / 1000)
            if (s.cooldownEnd === 0 || now < s.cooldownEnd) throw new FlowError('冷卻期尚未結束。')
            if (s.lastSettledAt !== 0 && now <= s.lastSettledAt + disputeWindow) {
              throw new FlowError(`最後一筆鏈上結算的爭議窗口要到 ${formatDateTime(dateFromUnixSeconds(s.lastSettledAt + disputeWindow))} 才結束。`)
            }
          }
          return checked
        })

        if (kind === 'register') {
          await ctx.step('approve', async () => {
            const amount = stake as bigint
            const allowance = await session.publicClient.readContract({ address: stakeToken, abi: ERC20_ABI, functionName: 'allowance', args: [session.account, reg] })
            if (allowance >= amount) {
              ctx.detail('approve', '已有足夠的授權，略過')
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
            ctx.detail('approve', `授權 ${formatUsdc(amount.toString())} USDC（恰好是質押金額）`)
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
        ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : '交易已生效，Gateway 尚未同步；供應商清單稍後會更新。')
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
        eyebrow="供應商"
        title="註冊與質押"
        description="依協議規則質押 USDC 即可上架，不需要人工審核。質押是爭議賠付與風控曝險上限（質押 × 倍數）的依據。"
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
            {!registry && c.env.status === 'ready' && <div className="card card-body text-sm text-text-muted">此部署沒有回報 Registry 位址。</div>}
            <QueryFootnote view={state.view} retry={state.retry} />

            {s && !s.registered && (
              <section className="card" aria-labelledby="register">
                <div className="card-header">
                  <h2 id="register" className="card-title">
                    註冊為供應商
                  </h2>
                  <span className="text-xs text-text-muted">最低質押 {formatUsdc(s.minStake.toString())} USDC</span>
                </div>
                <div className="card-body space-y-5">
                  {gate.notice}
                  <div className="space-y-1.5">
                    <label htmlFor="endpoint" className="label">
                      服務端點
                    </label>
                    <input id="endpoint" className="input font-mono" placeholder="https://api.example.com/v1" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} disabled={flow.busy} />
                    {endpointError && <p className="text-xs text-red-700">{endpointError}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="openapi" className="label">
                      OpenAPI 規格網址（選填）
                    </label>
                    <input id="openapi" className="input font-mono" placeholder="https://api.example.com/openapi.json" value={openapi} onChange={(e) => setOpenapi(e.target.value)} disabled={flow.busy} />
                    <p className="text-xs text-text-muted">{openapiError ?? '名稱、類別與定價的 metadata 慣例尚未定案（B6），目前只登記網址。'}</p>
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="pubkey" className="label">
                      X25519 公鑰（選填，端對端加密示範用）
                    </label>
                    <input id="pubkey" className="input font-mono" placeholder="0x…（32 bytes）" value={pubKeyText} onChange={(e) => setPubKeyText(e.target.value)} disabled={flow.busy} />
                    <p className={`text-xs ${pubKey.ok ? 'text-text-muted' : 'text-red-700'}`}>{pubKey.ok ? '註冊後不能更改。E2EE 不屬於核心支付協議。' : pubKey.reason}</p>
                  </div>
                  <AmountField
                    id="stake"
                    label="質押金額"
                    value={stakeText}
                    onChange={setStakeText}
                    max={s.walletUsdc}
                    maxLabel="錢包全部"
                    error={stakeError}
                    hint={`錢包中有 ${formatUsdc(s.walletUsdc.toString())} USDC。質押從錢包轉入 Registry，不使用 Vault 餘額。`}
                    disabled={flow.busy}
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => execute('register')}
                    disabled={!gate.ok || flow.busy || endpoint.trim() === '' || endpointError !== null || openapiError !== null || !pubKey.ok || stake === null || stakeError !== null}
                  >
                    <BadgeCheck size={16} aria-hidden />
                    {flow.busy ? '處理中…' : '質押並註冊'}
                  </button>
                </div>
              </section>
            )}

            {s && s.registered && (
              <>
                <section className="card" aria-labelledby="current">
                  <div className="card-header">
                    <h2 id="current" className="card-title">
                      目前的註冊資料
                    </h2>
                    <StatusBadge tone={s.isActive ? 'success' : 'neutral'}>{s.isActive ? '接受新憑證' : '未接受新憑證'}</StatusBadge>
                  </div>
                  <div className="card-body space-y-5">
                    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-3">
                      <Field label="質押">
                        <Usdc value={s.stakeAmount.toString()} />
                      </Field>
                      <Field label="註冊時間">{formatDateTime(dateFromUnixSeconds(s.registeredAt)) ?? '—'}</Field>
                      <Field label="端點主機">{hostnameFromEndpoint(s.endpointUrl) ?? '端點格式無效'}</Field>
                      <Field label="最後一筆鏈上結算">{s.lastSettledAt ? formatDateTime(dateFromUnixSeconds(s.lastSettledAt)) : '尚無'}</Field>
                      <Field label="X25519 公鑰">{s.pubKey && s.pubKey !== '0x' ? <span className="address">{s.pubKey.slice(0, 10)}…</span> : '未登記'}</Field>
                    </dl>

                    {!cooldownActive && (
                      <div className="space-y-4 border-t border-line pt-5">
                        <div className="space-y-1.5">
                          <label htmlFor="endpoint-edit" className="label">
                            服務端點
                          </label>
                          <input id="endpoint-edit" className="input font-mono" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} disabled={flow.busy} />
                          {endpointError && <p className="text-xs text-red-700">{endpointError}</p>}
                        </div>
                        <div className="space-y-1.5">
                          <label htmlFor="openapi-edit" className="label">
                            OpenAPI 規格網址（選填）
                          </label>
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
                            儲存變更
                          </button>
                          <button type="button" className="btn-secondary btn-sm" onClick={() => execute(s.isActive ? 'pause' : 'resume')} disabled={!gate.ok || flow.busy}>
                            {s.isActive ? <PauseCircle size={14} aria-hidden /> : <PlayCircle size={14} aria-hidden />}
                            {s.isActive ? '暫停接受新憑證' : '恢復接受新憑證'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                <section className="card" aria-labelledby="unstake">
                  <div className="card-header">
                    <h2 id="unstake" className="card-title">
                      解質押
                    </h2>
                  </div>
                  <div className="card-body space-y-4 text-sm">
                    {!cooldownActive ? (
                      <>
                        <p className="text-text-secondary">
                          發起後立即停止接受新憑證，並進入 7 天冷卻期。期滿、沒有進行中的爭議、且最後一筆鏈上結算的 72 小時爭議窗口已過，才能取回質押。
                        </p>
                        <button type="button" className="btn-secondary btn-sm" onClick={() => execute('initiate')} disabled={!gate.ok || flow.busy}>
                          <Undo2 size={14} aria-hidden />
                          發起解質押
                        </button>
                      </>
                    ) : (
                      <>
                        <ul className="space-y-1.5">
                          <li className="flex justify-between gap-3">
                            <span className="text-text-secondary">冷卻期結束</span>
                            <span className="tabular-nums text-ink">{when(s.cooldownEnd, c.nowSec)}</span>
                          </li>
                          <li className="flex justify-between gap-3">
                            <span className="text-text-secondary">最後一筆結算的爭議窗口結束</span>
                            <span className="tabular-nums text-ink">{unlockAt ? when(unlockAt, c.nowSec) : '沒有結算紀錄'}</span>
                          </li>
                        </ul>
                        <p className="text-xs text-text-muted">另需沒有進行中的爭議（由合約檢查）。</p>
                        <button type="button" className="btn-primary btn-sm" onClick={() => execute('complete')} disabled={!gate.ok || flow.busy || !completeReady}>
                          取回質押 {formatUsdc(s.stakeAmount.toString())} USDC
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
            <div className="card card-body">
              <p className="mb-3 text-sm font-medium text-ink">進度</p>
              <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
            </div>
            <div className="card card-body space-y-2 text-xs text-text-secondary">
              <p className="font-medium text-ink">質押的用途</p>
              <p>爭議退款先由你的 Vault 餘額支付，不足的部分由質押補足（規格 §6.3）。對同一張憑證簽兩個不同金額，會被罰沒質押的 10%。</p>
              <p>Gateway 依「質押 × 倍數」限制你同時可承接的圈存總額（D6）。</p>
            </div>
          </aside>
        </div>
      </div>
    </>
  )
}
