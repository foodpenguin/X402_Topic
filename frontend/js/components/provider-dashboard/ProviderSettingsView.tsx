'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 供應商註冊與質押（Registry）。無須許可：依協議規則質押即可上架，不需要人工審核或白名單。
 *
 *   註冊：授權 Registry 動用質押金額 → registerProvider(endpoint, X25519 公鑰, openapiURI, stake)
 *   更新：updateProvider(endpoint, isActive, openapiURI)；公鑰註冊後不能更改
 *   解質押：initiateUnstake（立即停止接受新憑證，冷卻 7 天）→ completeUnstake
 *          完成條件：冷卻期滿、沒有進行中的爭議、最後一筆鏈上結算的 72 小時爭議窗口已過
 *
 * 商家資料（名稱、說明、參考單價、官網）是鏈下資料，由供應商以 EIP-712 簽名後送給 Gateway：
 *   註冊：商家資料是必填，與端點、公鑰、質押一起填。順序是先向 Gateway 查現行版本（解質押後重新註冊時 Gateway 仍保留舊資料，
 *        版本要接著往上；查不到就停止，不猜版本，這時還沒送出任何交易）、請錢包簽商家資料、送出註冊交易，交易確認後再把簽好的資料送給
 *        Gateway（Gateway 會讀鏈確認已註冊，不必等 Indexer）。簽好的資料立刻存在本機：送出失敗（網路、限流、503）時
 *        不必重簽也不必重送交易，按「重新送出」即可；版本不對（409）時依 Gateway 回報的版本重新簽名。
 *   已註冊：顯示現行資料，可編輯（簽 version = 現行 + 1）；沒有資料的供應商直接顯示填寫表單。
 *
 * 鏈上狀態（質押、端點、解質押）直接讀 Registry，不依賴 Gateway 的鏡像；商家資料讀 Gateway 的 GET /providers/{address}/profile（不依賴 Indexer 鏡像，剛註冊也查得到）。
 */
import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { BadgeCheck, PauseCircle, PlayCircle, Undo2 } from 'lucide-react'
import AccountBar from '@/js/components/account/AccountBar'
import { Field, when } from '@/js/components/credentials/shared'
import PageHeader from '@/js/components/PageHeader'
import ProviderProfileCard from '@/js/components/provider-dashboard/ProviderProfileCard'
import ProviderProfileForm from '@/js/components/provider-dashboard/ProviderProfileForm'
import EnvironmentNotice, { ContractSourceNote } from '@/js/components/status/EnvironmentNotice'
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
import { useMerchantProfile } from '@/libs/hooks/useGatewayQueries'
import { failureText, useProviderProfileFlow } from '@/libs/hooks/useProviderProfileFlow'
import { useTxFlow, useWalletSession, waitForIndexer, waitForSuccess, type FlowStepDef } from '@/libs/hooks/useTxFlow'
import { refreshProviderIdentity } from '@/libs/hooks/useProviderIdentity'
import { FlowError, readClient, verifyDeployment } from '@/libs/onchain'
import { parsePubKeyInput, validateEndpointInput } from '@/libs/protocol'
import type { ProfileDraft } from '@/libs/provider-profile-submit'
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
  { key: 'check', label: t("核對合約、餘額與商家資料版本") },
  { key: 'sign', label: t("簽署商家資料") },
  { key: 'approve', label: t("授權質押金額") },
  { key: 'send', label: t("送出註冊交易") },
  { key: 'profile', label: t("送出商家資料到 Gateway") },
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
    void queryClient.invalidateQueries({ queryKey: queryKeys.merchantProfile(c.scope, c.address) })
    // 側欄的供應商群組也重新判斷（Gateway 的鏡像要等 Indexer 同步，沒找到時一分鐘後會再問）
    refreshProviderIdentity(queryClient, c.scope, c.address)
  }

  // 商家資料：現行資料來自 Gateway 的商家資料端點（只有已註冊才查）。沒有資料時端點回 profile: null，那才是「資料未填」；
  // 讀取失敗是「還不知道」，不能當成沒有（否則會顯示空白表單、簽出錯的版本）
  const profileQuery = useMerchantProfile(c.scope, s?.registered ? c.address : null)
  const pv = profileQuery.view
  const currentProfile = pv.state === 'ready' ? pv.data.profile : undefined
  const profileFlow = useProviderProfileFlow({ c, registered: s?.registered ?? false, current: currentProfile, refresh, beforeRun: () => flow.reset() })
  const { lookupNextVersion } = profileFlow
  const busy = flow.busy || profileFlow.flow.busy

  type Kind = 'register' | 'update' | 'pause' | 'resume' | 'initiate' | 'complete'
  const STEP_LABEL: Record<Exclude<Kind, 'register'>, string> = {
    update: t("更新註冊資料"),
    pause: t("停止接受新憑證"),
    resume: t("恢復接受新憑證"),
    initiate: t("發起解質押"),
    complete: t("取回質押"),
  }

  const execute = (kind: Kind) => {
    profileFlow.flow.reset()
    return flow.run(
      async (ctx) => {
        if (c.env.status !== 'ready' || !s) throw new FlowError(t("部署資訊或供應商狀態尚未就緒。"))
        const meta = c.env.meta
        const reg = meta.deployment.contracts.registry as Address | null
        if (!reg) throw new FlowError(t("此部署沒有提供供應商註冊合約的位址。"))
        const session = await getSession(meta.chainId)
        const { usdc: stakeToken, profileVersion } = await ctx.step('check', async () => {
          const checked = await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { registry: true })
          if (kind === 'register') {
            if (s.registered) throw new FlowError(t("此地址已經註冊。"))
            if (endpointError || endpoint.trim() === '') throw new FlowError(endpointError ?? t("請輸入服務端點。"))
            if (openapiError) throw new FlowError(t("OpenAPI 網址：{0}", openapiError))
            if (!pubKey.ok) throw new FlowError(t("公鑰：{0}", pubKey.reason))
            if (stake === null || stakeError) throw new FlowError(stakeError ?? t("請輸入質押金額。"))
            if (!profileFlow.validation.ok) throw new FlowError(t("商家資料還有欄位需要修正。"))
            const balance = await session.publicClient.readContract({ address: checked.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [session.account] })
            if (balance < stake) throw new FlowError(t("錢包中的 USDC 不足以質押。"))
          }
          // 解質押後重新註冊時 Gateway 仍有舊的商家資料，版本要接著往上；查詢失敗就在這裡停下（還沒送出任何交易），不猜版本
          const profileVersion = kind === 'register' ? await lookupNextVersion(session.account) : null
          if (kind === 'update' && (endpointError || endpoint.trim() === '' || openapiError)) throw new FlowError(endpointError ?? openapiError ?? t("請輸入服務端點。"))
          if (kind === 'complete') {
            const now = Math.floor(Date.now() / 1000)
            if (s.cooldownEnd === 0 || now < s.cooldownEnd) throw new FlowError(t("冷卻期尚未結束。"))
            if (s.lastSettledAt !== 0 && now <= s.lastSettledAt + disputeWindow) {
              throw new FlowError(t("最後一筆鏈上結算的爭議窗口要到 {0} 才結束。", formatDateTime(dateFromUnixSeconds(s.lastSettledAt + disputeWindow))))
            }
          }
          return { ...checked, profileVersion }
        })

        // 先請錢包簽商家資料（版本是 Gateway 現行版本加 1），簽好立刻存在本機；之後交易確認、Gateway 送出失敗都不必重簽
        let draft: ProfileDraft | null = null
        if (kind === 'register' && profileVersion !== null && profileFlow.validation.ok) {
          const content = profileFlow.validation.content
          draft = await ctx.step('sign', () => profileFlow.signDraft(session, content, profileVersion))
        }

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
        // 交易已確認，把簽好的商家資料送給 Gateway（它會讀鏈確認已註冊，不必等 Indexer）。
        // 失敗不能讓整個流程變成失敗：質押已鎖定，資料保留在本機，由「商家資料」卡片重新送出
        if (kind === 'register' && draft) {
          ctx.mark('profile', 'active')
          const sent = await profileFlow.sendDraft(draft)
          if (sent.ok) ctx.mark('profile', 'done', sent.alreadyAccepted ? t("Gateway 已有這一份") : null)
          else ctx.mark('profile', 'failed', failureText(sent.failure))
        }
        refresh()
        ctx.mark('sync', 'active')
        const synced = await waitForIndexer(block)
        ctx.mark('sync', synced ? 'done' : 'pending', synced ? null : t("交易已生效，Gateway 尚未同步；供應商清單稍後會更新。"))
        refresh()
      },
      kind === 'register' ? REGISTER_STEPS : SIMPLE_STEPS(STEP_LABEL[kind])
    )
  }

  const cooldownActive = s !== null && s.cooldownEnd !== 0
  const unlockAt = s && s.lastSettledAt !== 0 ? s.lastSettledAt + disputeWindow : 0
  const completeReady = s !== null && cooldownActive && c.nowSec >= s.cooldownEnd && c.nowSec > unlockAt

  return (
    <>
      <PageHeader
        title={t("註冊與質押")}
        help="/docs/provider#register"
        description={t("質押 USDC 即可上架，不需審核。")}
      />
      <div className="page space-y-5">
        <div className="space-y-3 empty:hidden">
          <EnvironmentNotice result={c.envResult} />
        </div>
        <AccountBar account={c.account} />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="space-y-6">
            {state.view.state === 'loading' && <div className="card card-body"><div className="skeleton h-32 w-full" /></div>}
            {state.view.state === 'idle' && !c.waiting && (
              c.address ? (
                <div className="card card-body text-sm text-text-muted">{c.idleMessage}</div>
              ) : (
                <section className="card" aria-labelledby="register-needs">
                  <div className="card-header">
                    <h2 id="register-needs" className="card-title">
                      {t("註冊需要準備的資料")}
                    </h2>
                  </div>
                  <div className="card-body space-y-3 text-sm text-text-secondary">
                    <ul className="list-disc space-y-1.5 pl-5">
                      <li>{t("服務端點：你的 API 對外的 HTTPS 網址。")}</li>
                      <li>{t("商家資料：名稱、說明、官網等，顯示在供應商目錄；註冊時由錢包簽名。")}</li>
                      <li>{t("質押金額：用 USDC 質押，不需審核。最低質押金額由合約決定，連接錢包後會顯示。")}</li>
                    </ul>
                  </div>
                </section>
              )
            )}
            {!registry && c.env.status === 'ready' && <div className="card card-body text-sm text-text-muted">{t("此部署沒有提供供應商註冊合約的位址。")}</div>}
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
                    <input id="endpoint" className="input font-mono" placeholder="https://api.example.com/v1" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} disabled={busy} />
                    {endpointError && <p className="text-xs text-red-700">{endpointError}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="openapi" className="label">
                      {t("OpenAPI 規格網址（選填）")}</label>
                    <input id="openapi" className="input font-mono" placeholder="https://api.example.com/openapi.json" value={openapi} onChange={(e) => setOpenapi(e.target.value)} disabled={busy} />
                    {openapiError && <p className="text-xs text-red-700">{openapiError}</p>}
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="pubkey" className="label">
                      {t("X25519 公鑰（選填，端對端加密示範用）")}</label>
                    <input id="pubkey" className="input font-mono" placeholder={t("0x…（32 bytes）")} value={pubKeyText} onChange={(e) => setPubKeyText(e.target.value)} disabled={busy} />
                    <p className={`text-xs ${pubKey.ok ? 'text-text-muted' : 'text-red-700'}`}>{pubKey.ok ? t("註冊後不能更改") : pubKey.reason}</p>
                  </div>
                  <div className="space-y-4 border-t-2 border-dashed border-line pt-5">
                    <div className="space-y-0.5">
                      <h3 className="text-sm font-bold text-ink">{t("商家資料")}</h3>
                      <p className="text-xs text-text-muted">{t("顯示在供應商目錄。註冊時先請錢包簽名，交易確認後再送給 Gateway。")}</p>
                    </div>
                    <ProviderProfileForm
                      idPrefix="register-profile"
                      values={profileFlow.form}
                      onChange={profileFlow.setForm}
                      errors={profileFlow.validation.ok ? {} : profileFlow.validation.errors}
                      serverProblem={profileFlow.serverProblem}
                      disabled={busy}
                    />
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
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => execute('register')}
                    disabled={!gate.ok || busy || endpoint.trim() === '' || endpointError !== null || openapiError !== null || !pubKey.ok || stake === null || stakeError !== null || !profileFlow.validation.ok}
                  >
                    <BadgeCheck size={16} aria-hidden />
                    {busy ? t("處理中…") : t("簽名、質押並註冊")}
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
                          <input id="endpoint-edit" className="input font-mono" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} disabled={busy} />
                          {endpointError && <p className="text-xs text-red-700">{endpointError}</p>}
                        </div>
                        <div className="space-y-1.5">
                          <label htmlFor="openapi-edit" className="label">
                            {t("OpenAPI 規格網址（選填）")}</label>
                          <input id="openapi-edit" className="input font-mono" value={openapi} onChange={(e) => setOpenapi(e.target.value)} disabled={busy} />
                          {openapiError && <p className="text-xs text-red-700">{openapiError}</p>}
                        </div>
                        {gate.notice}
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            className="btn-primary btn-sm"
                            onClick={() => execute('update')}
                            disabled={!gate.ok || busy || endpointError !== null || openapiError !== null || (endpoint === s.endpointUrl && openapi === s.openapiURI)}
                          >
                            {t("儲存變更")}</button>
                          <button type="button" className="btn-secondary btn-sm" onClick={() => execute(s.isActive ? 'pause' : 'resume')} disabled={!gate.ok || busy}>
                            {s.isActive ? <PauseCircle size={14} aria-hidden /> : <PlayCircle size={14} aria-hidden />}
                            {s.isActive ? t("暫停接受新憑證") : t("恢復接受新憑證")}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                <ProviderProfileCard
                  profileFlow={profileFlow}
                  view={pv}
                  current={currentProfile}
                  retry={profileQuery.retry}
                  canAct={gate.ok}
                  gateNotice={gate.notice}
                  busy={busy}
                />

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
                        <button type="button" className="btn-secondary btn-sm" onClick={() => execute('initiate')} disabled={!gate.ok || busy}>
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
                        <button type="button" className="btn-primary btn-sm" onClick={() => execute('complete')} disabled={!gate.ok || busy || !completeReady}>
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
            {/* 商家資料的編輯與重新送出有自己的進度；同一時間只會有一條流程不是閒置（開始時會清掉另一條） */}
            {profileFlow.flow.status !== 'idle' ? (
              <div className="card card-body">
                <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
                <FlowSteps steps={profileFlow.flow.steps} status={profileFlow.flow.status} error={profileFlow.flow.error} explorer={c.explorer} />
              </div>
            ) : (
              /* 已註冊且沒有進行中的操作時不顯示：預設步驟是註冊流程，對已註冊的供應商沒有意義 */
              !(s?.registered && flow.status === 'idle') && (
                <div className="card card-body">
                  <p className="mb-3 text-sm font-medium text-ink">{t("進度")}</p>
                  <FlowSteps steps={flow.steps} status={flow.status} error={flow.error} explorer={c.explorer} />
                </div>
              )
            )}
          </aside>
        </div>
        <ContractSourceNote result={c.envResult} />
      </div>
    </>
  )
}
