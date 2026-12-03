'use client'
import { t } from '@/libs/i18n'

/** 付款對象在白名單內的小徽章：「白名單」加上暱稱（沒有暱稱就只有徽章）。暱稱是外部文字，只當資料顯示。 */
import { StatusBadge } from '@/js/components/ui/primitives'
import type { AllowlistEntry } from '@/libs/agent-allowlist'

export default function AllowlistBadge({ entry }: { entry: AllowlistEntry }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 align-middle">
      <StatusBadge tone="success" title={entry.value}>
        {t("白名單")}
      </StatusBadge>
      {entry.label !== '' && <span className="break-words text-xs text-text-secondary">{entry.label}</span>}
    </span>
  )
}
