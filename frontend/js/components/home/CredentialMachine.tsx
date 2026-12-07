'use client'

/**
 * 首頁主視覺右側的「憑證機」：一張票券反覆印出、用量條增長、蓋上 SETTLED 章。
 * 純示意（文案標明「示意」），不讀取任何資料；「投幣試試」只播放一次投幣動畫。
 */
import { useState } from 'react'
import { homeText } from '@/lang/home'

export default function CredentialMachine() {
  const text = homeText.machine
  const [drops, setDrops] = useState(0)

  return (
    <figure className="m-0 w-full max-w-[440px]">
      <div className="brackets flex flex-col gap-3.5 rounded-[18px] bg-ink-soft p-[18px]">
        <div className="flex items-center justify-between text-cream">
          <span className="font-pixel text-xs">{text.title}</span>
          <span className="flex items-center gap-2">
            <span className="font-pixel text-[10px] text-marigold">{text.demo}</span>
            <span className="flex gap-1.5" aria-hidden>
              <span className="h-2.5 w-2.5 rounded-full bg-brand" />
              <span className="h-2.5 w-2.5 rounded-full bg-marigold" />
              <span className="h-2.5 w-2.5 rounded-full bg-sage" />
            </span>
          </span>
        </div>

        <div className="relative h-[210px] overflow-hidden rounded-xl bg-surface-subtle px-4 sm:px-[22px]" aria-hidden>
          <div className="ticket-print frame-dash relative mt-[22px] grid grid-cols-[minmax(0,1fr)_80px] rounded-[14px] sm:grid-cols-[minmax(0,1fr)_96px] bg-surface">
            <div className="flex min-w-0 flex-col gap-2 px-3.5 py-4 sm:px-[18px]">
              <span className="break-words font-mono text-[11px] text-text-muted">
                {text.ticketNo} · {text.payTo}
              </span>
              <span className="flex flex-wrap items-baseline gap-x-1 font-mono text-[26px] font-bold leading-none text-ink sm:text-[30px]">
                {text.amount}
                <span className="whitespace-nowrap text-xs font-normal text-text-muted sm:text-[13px]">{text.cap}</span>
              </span>
              <span className="h-2.5 overflow-hidden rounded-[3px] bg-surface-muted">
                <span className="meter-grow block h-full bg-ink" />
              </span>
            </div>
            <div className="flex items-center justify-center border-l-2 border-dotted border-ink">
              <span className="stamp-in rounded-md border-2 border-emerald-700 bg-emerald-50 px-1 py-1 font-pixel text-[10px] text-emerald-800 sm:px-1.5 sm:text-[11px]">
                {text.stamp}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="relative flex h-11 flex-1 items-end">
            {drops > 0 && (
              <span
                key={drops}
                className="coin-drop absolute bottom-1.5 left-[30px] flex h-[34px] w-[34px] items-center justify-center rounded-full bg-brand font-pixel text-xs text-ink"
                aria-hidden
              >
                U
              </span>
            )}
            <span className="h-3 w-24 rounded-md bg-ink" aria-hidden />
          </div>
          <button type="button" className="btn-primary btn-sm" onClick={() => setDrops((n) => n + 1)}>
            {text.coin}
          </button>
        </div>
      </div>
      <figcaption className="mt-2 text-xs text-text-muted">{text.caption}</figcaption>
    </figure>
  )
}
