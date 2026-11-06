'use client'
import { t, lazy } from '@/libs/i18n'

/** 多步驟資金操作的進度（P09 步驟）：每一步獨立標示，並附上交易連結。 */
import { AlertCircle, Check, LoaderCircle, Minus, X } from 'lucide-react'
import { TxHashLink } from '@/js/components/ui/primitives'
import type { FlowStatus, FlowStep } from '@/libs/hooks/useTxFlow'

/** 步驟節點（跨鏈入金的進度也用這個，全站的步驟長得一樣） */
export function StepIndex({ step, index }: { step: Pick<FlowStep, 'state'>; index: number }) {
  switch (step.state) {
    case 'done':
      return (
        <span className="step-index border-0 bg-sage text-ink" aria-hidden>
          <Check size={13} strokeWidth={3} />
        </span>
      )
    case 'active':
      return (
        <span className="step-index node-pulse border-0 bg-brand text-ink" aria-hidden>
          <LoaderCircle size={13} className="animate-spin" />
        </span>
      )
    case 'failed':
      return (
        <span className="step-index node-shake border-0 bg-red-600 text-surface" aria-hidden>
          <X size={13} strokeWidth={3} />
        </span>
      )
    case 'skipped':
      return (
        <span className="step-index border-0 bg-surface-muted text-text-muted" aria-hidden>
          <Minus size={13} />
        </span>
      )
    default:
      return (
        <span className="step-index border-0 bg-surface-muted font-pixel text-[11px] font-normal text-text-secondary" aria-hidden>
          {index + 1}
        </span>
      )
  }
}

const stateText: Record<FlowStep['state'], string> = lazy(() => ({
  pending: t("等待中"),
  active: t("進行中"),
  done: t("完成"),
  failed: t("失敗"),
  skipped: t("略過"),
}))

export default function FlowSteps({
  steps,
  status,
  error,
  explorer,
}: {
  steps: FlowStep[]
  status: FlowStatus
  error: string | null
  explorer?: string | null
}) {
  return (
    <div className="space-y-4">
      <ol className="space-y-0" aria-live="polite">
        {steps.map((step, index) => (
          <li key={step.key} className="relative flex gap-3 pb-5 last:pb-0">
            {index < steps.length - 1 && (
              <span
                className={`absolute left-[11px] top-7 h-[calc(100%-1.5rem)] border-l-[3px] ${step.state === 'done' ? 'border-ink' : 'border-dotted border-line-strong'}`}
                aria-hidden
              />
            )}
            <StepIndex step={step} index={index} />
            <div className="min-w-0 flex-1 pt-0.5">
              <p className={`text-sm ${step.state === 'pending' ? 'text-text-muted' : 'font-medium text-ink'}`}>
                {step.label}
                <span className="sr-only">{t("：")}{stateText[step.state]}</span>
              </p>
              {step.detail && <p className="mt-0.5 text-xs text-text-muted">{step.detail}</p>}
              {step.txHash && (
                <p className="mt-1 text-xs">
                  <TxHashLink hash={step.txHash} explorer={explorer} />
                </p>
              )}
            </div>
          </li>
        ))}
      </ol>
      {status === 'failed' && error && (
        <div role="alert" className="node-shake flex gap-2 rounded-[12px] bg-red-50 px-3 py-2.5 text-sm text-red-800 shadow-[inset_4px_0_0_rgb(var(--c-ember))]">
          <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
          <p>{error}</p>
        </div>
      )}
    </div>
  )
}
