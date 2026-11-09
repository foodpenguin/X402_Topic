'use client'
import { t } from '@/libs/i18n'

/**
 * 預算政策檔（規劃 §4.4）：產生 `agent-policy.json` 供下載。
 *
 * 網站無法強制這些上限：上限由代理那台機器上的 MCP server 在啟動時讀入並執行，改了政策檔要重啟代理才生效。
 * 金額欄位用 USDC 小數輸入，存成最小單位字串；驗證規則與 Backend/examples/agent-mcp/policy.js 相同（libs/agents.ts）。
 * 預設值與 SDK 的 DEFAULT_POLICY 相同。
 * daily.maxSpend 限制的是「今天開出的所有憑證的圈存額度總和」（供應商可以回報到每張憑證的圈存上限），不是已付金額。
 */
import { useEffect, useMemo, useState } from 'react'
import { Download, Link2 } from 'lucide-react'
import { saveTextFile } from '@/js/components/agents/download'
import Notice from '@/js/components/status/Notice'
import {
  TOP_UP_MODES,
  attachPolicy,
  buildPolicy,
  checksumOrNull,
  defaultPolicyForm,
  policyIssueMessage,
  policyToForm,
  serializePolicy,
  type AgentEntry,
  type PolicyForm,
  type PolicyIssue,
  type TopUpMode,
} from '@/libs/agents'
import type { useConsole } from '@/libs/hooks/useConsole'

type ConsoleState = ReturnType<typeof useConsole>

function Field({
  id,
  label,
  value,
  onChange,
  hint,
  issues,
  paths,
  unit,
  mono,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  hint?: string
  issues: PolicyIssue[]
  paths: string[]
  unit?: string
  mono?: boolean
}) {
  const mine = issues.filter((i) => paths.some((p) => i.path === p || i.path.startsWith(`${p}[`)))
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="label">
        {label}
        {unit && <span className="ml-1 font-normal text-text-muted">({unit})</span>}
      </label>
      <input
        id={id}
        className={`input ${mono ? 'font-mono' : ''}`}
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={mine.length > 0 ? true : undefined}
        aria-describedby={mine.length > 0 ? `${id}-error` : hint ? `${id}-hint` : undefined}
      />
      {mine.length > 0 ? (
        <p id={`${id}-error`} className="text-xs text-red-700">
          {policyIssueMessage(mine[0])}
        </p>
      ) : (
        hint && (
          <p id={`${id}-hint`} className="text-xs text-text-muted">
            {hint}
          </p>
        )
      )}
    </div>
  )
}

const MODE_LABELS: Record<TopUpMode, () => string> = {
  none: () => t("不補充"),
  'gasless-deposit': () => t("Gasless 入金"),
  'zap-deposit': () => t("ETH 換成 USDC（Zap）"),
  'gasless-burn': () => t("跨鏈燒毀（Gasless）"),
}

export default function PolicyCard({
  c,
  agents,
  apply,
  selected,
  onSelect,
}: {
  c: ConsoleState
  agents: AgentEntry[]
  apply: (change: (list: AgentEntry[]) => AgentEntry[]) => AgentEntry[]
  selected: string | null
  onSelect: (address: string | null) => void
}) {
  const [form, setForm] = useState<PolicyForm>(defaultPolicyForm)
  const [attachedMessage, setAttachedMessage] = useState<string | null>(null)
  const set = <K extends keyof PolicyForm>(key: K) => (value: PolicyForm[K]) => {
    setAttachedMessage(null)
    setForm((f) => ({ ...f, [key]: value }))
  }

  const vault = c.deployment ? checksumOrNull(c.deployment.contracts.vault) : null
  const deployment = c.deployment && vault ? { chainId: c.deployment.chainId, vault } : null
  const result = useMemo(() => (deployment ? buildPolicy(form, deployment) : null), [form, deployment?.chainId, deployment?.vault]) // eslint-disable-line react-hooks/exhaustive-deps
  const issues: PolicyIssue[] = result && !result.ok ? result.errors : []

  const agent = agents.find((a) => a.address.toLowerCase() === selected?.toLowerCase()) ?? null
  // 換一個代理時，若它附了政策就載入到表單
  useEffect(() => {
    setAttachedMessage(null)
    if (agent?.policy) setForm(policyToForm(agent.policy))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent?.address])

  const mode = form.mode
  const gasless = mode === 'gasless-deposit' || mode === 'gasless-burn'

  const download = () => {
    if (!result || !result.ok) return
    saveTextFile('agent-policy.json', serializePolicy(result.policy))
  }
  const attach = () => {
    if (!result || !result.ok || !agent) return
    apply((list) => attachPolicy(list, agent.address, result.policy))
    setAttachedMessage(t("已把這份政策附到「{0}」。", agent.label))
  }

  return (
    <section className="card" aria-labelledby="policy-card">
      <div className="card-header">
        <h2 id="policy-card" className="card-title">
          {t("預算政策檔")}
        </h2>
        <span className="text-xs text-text-muted">agent-policy.json</span>
      </div>
      <div className="card-body space-y-5">
        <Notice tone="warning" title={t("網站無法強制這些上限")}>
          <p>{t("上限由代理那台機器上的 MCP server 在啟動時讀入並執行；改了政策檔要重啟代理才生效。檔案由你保管，網站不會收到它。")}</p>
        </Notice>

        {agents.length > 0 && (
          <div className="space-y-1.5">
            <label htmlFor="policy-agent" className="label">
              {t("附到哪個代理（選填）")}
            </label>
            <select id="policy-agent" className="input" value={agent?.address ?? ''} onChange={(event) => onSelect(event.target.value || null)}>
              <option value="">{t("不附加，只下載檔案")}</option>
              {agents.map((a) => (
                <option key={a.address} value={a.address}>
                  {a.label}
                </option>
              ))}
            </select>
            <p className="text-xs text-text-muted">{t("附上之後，代理卡片會顯示政策摘要；摘要只是你在這裡填的內容，不代表代理機器上實際使用的檔案。")}</p>
          </div>
        )}

        <fieldset className="space-y-4">
          <legend className="eyebrow mb-2">{t("每次呼叫與憑證")}</legend>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Field id="p-maxPrice" label={t("單次呼叫價格上限")} unit="USDC" value={form.maxPrice} onChange={set('maxPrice')} issues={issues} paths={['perCall.maxPrice']} />
            <Field id="p-calls" label={t("每張憑證的呼叫次數")} value={form.callsPerSession} onChange={set('callsPerSession')} issues={issues} paths={['session.callsPerSession']} />
            <Field
              id="p-maxCap"
              label={t("單張憑證的圈存上限")}
              unit="USDC"
              value={form.maxCap}
              onChange={set('maxCap')}
              issues={issues}
              paths={['session.maxCap']}
              hint={t("憑證最多會被扣的金額；供應商可以回報到這個上限。")}
            />
            <Field id="p-ttl" label={t("憑證有效秒數")} value={form.ttlSeconds} onChange={set('ttlSeconds')} issues={issues} paths={['session.ttlSeconds']} hint={t("60 到 3600 秒。")} />
          </div>
        </fieldset>

        <fieldset className="space-y-4">
          <legend className="eyebrow mb-2">{t("每日與頻率")}</legend>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Field id="p-maxSpend" label={t("每日圈存總額上限")} unit="USDC" value={form.maxSpend} onChange={set('maxSpend')} issues={issues} paths={['daily.maxSpend']} hint={t("限制今天（UTC）開出的所有憑證的圈存額度總和：供應商可以回報到每張憑證的圈存上限，所以這才是當日最壞的損失。開新憑證前，今天已開的加上這張憑證最壞的圈存額度不得超過；沿用既有憑證的呼叫不增加。")} />
            <Field id="p-maxCalls" label={t("每日付費呼叫次數")} value={form.maxPaidCalls} onChange={set('maxPaidCalls')} issues={issues} paths={['daily.maxPaidCalls']} />
            <Field id="p-rate" label={t("每分鐘付費呼叫次數")} value={form.maxPaidCallsPerMinute} onChange={set('maxPaidCallsPerMinute')} issues={issues} paths={['rate.maxPaidCallsPerMinute']} />
            <Field id="p-bytes" label={t("回應大小上限（位元組）")} value={form.maxBytes} onChange={set('maxBytes')} issues={issues} paths={['response.maxBytes']} hint={t("回給 LLM 的外部內容會截斷到這個大小。")} />
          </div>
        </fieldset>

        <fieldset className="space-y-4">
          <legend className="eyebrow mb-2">{t("供應商")}</legend>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <Field id="p-minStake" label={t("供應商最低質押")} unit="USDC" value={form.minStake} onChange={set('minStake')} issues={issues} paths={['providers.minStake']} />
            <div className="space-y-1.5 md:col-span-2">
              <label htmlFor="p-allow" className="label">
                {t("供應商允許清單")}
              </label>
              <textarea
                id="p-allow"
                className="input min-h-[5rem] font-mono"
                spellCheck={false}
                value={form.allow}
                onChange={(event) => set('allow')(event.target.value)}
                placeholder={t("每行一個地址；留空表示不限制")}
                aria-invalid={issues.some((i) => i.path.startsWith('providers.allow')) ? true : undefined}
              />
              {issues.filter((i) => i.path.startsWith('providers.allow')).slice(0, 3).map((i) => (
                <p key={i.path} className="text-xs text-red-700">
                  {i.path.includes('[') ? t("第 {0} 個地址：", Number(i.path.slice(i.path.indexOf('[') + 1, -1)) + 1) : ''}
                  {policyIssueMessage(i)}
                </p>
              ))}
            </div>
          </div>
        </fieldset>

        <fieldset className="space-y-4">
          <legend className="eyebrow mb-2">{t("餘額不足時的自動補充")}</legend>
          <div className="segmented flex-wrap" role="group" aria-label={t("補充方式")}>
            {TOP_UP_MODES.map((m) => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={() => set('mode')(m)}>
                {MODE_LABELS[m]()}
              </button>
            ))}
          </div>
          {mode !== 'none' && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <Field
                id="p-topMax"
                label={t("單次補充上限")}
                unit="USDC"
                value={form.topUpMaxAmount}
                onChange={set('topUpMaxAmount')}
                issues={issues}
                paths={['topUp.maxAmount']}
                hint={t("也是每日補充檢查用的單次最大額：今天已補的加上它不得超過每日補充上限。")}
              />
              <Field id="p-dailyTop" label={t("每日補充上限")} unit="USDC" value={form.maxTopUp} onChange={set('maxTopUp')} issues={issues} paths={['daily.maxTopUp']} />
              {gasless && <Field id="p-topAmount" label={t("每次補充金額")} unit="USDC" value={form.topUpAmount} onChange={set('topUpAmount')} issues={issues} paths={['topUp.amount']} />}
              {gasless && <Field id="p-fee" label={t("代送手續費上限")} unit="USDC" value={form.maxFee} onChange={set('maxFee')} issues={issues} paths={['topUp.maxFee']} />}
              {mode === 'zap-deposit' && <Field id="p-eth" label={t("每次投入的 ETH")} unit="ETH" value={form.ethAmount} onChange={set('ethAmount')} issues={issues} paths={['topUp.ethAmount']} />}
              {mode === 'zap-deposit' && (
                <Field id="p-minOut" label={t("至少要換到的 USDC")} unit="USDC" value={form.minUsdcOut} onChange={set('minUsdcOut')} issues={issues} paths={['topUp.minUsdcOut']} hint={t("報價不能把這個下限壓低。")} />
              )}
              {mode === 'zap-deposit' && <Field id="p-slip" label={t("滑價（bps）")} value={form.slippageBps} onChange={set('slippageBps')} issues={issues} paths={['topUp.slippageBps']} />}
            </div>
          )}
        </fieldset>

        {!deployment && (
          <Notice tone="info">
            <p>{t("等待部署資訊（Gateway 的網路與合約位址）後才能產生政策檔。")}</p>
          </Notice>
        )}
        {issues.length > 0 && (
          <Notice tone="error" title={t("政策檔還不能產生")}>
            <ul className="list-disc space-y-0.5 pl-5">
              {issues.slice(0, 6).map((issue, i) => (
                <li key={`${issue.path}-${i}`}>{policyIssueMessage(issue)}</li>
              ))}
              {issues.length > 6 && <li>{t("還有 {0} 項…", issues.length - 6)}</li>}
            </ul>
          </Notice>
        )}
        {attachedMessage && (
          <Notice tone="info">
            <p>{attachedMessage}</p>
          </Notice>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-primary" onClick={download} disabled={!result || !result.ok}>
            <Download size={16} aria-hidden />
            {t("下載 agent-policy.json")}
          </button>
          <button type="button" className="btn-secondary" onClick={attach} disabled={!result || !result.ok || !agent} title={agent ? undefined : t("先選一個代理")}>
            <Link2 size={16} aria-hidden />
            {t("附到所選的代理")}
          </button>
          <button type="button" className="btn-ghost" onClick={() => setForm(defaultPolicyForm())}>
            {t("還原預設值")}
          </button>
        </div>
        <p className="text-xs text-text-muted">{t("在代理那台機器上用環境變數 AGENT_POLICY 指向這個檔案，再以 `cli.js serve` 啟動 MCP server；deployment 必須與 VAULT 和鏈相同，否則拒絕啟動。")}</p>
      </div>
    </section>
  )
}
