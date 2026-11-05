'use client'

/**
 * 主控台入口（選擇身分）：先選使用者或供應商，再連接錢包，最後進入對應的主控台首頁。
 * 身分只是偏好（libs/role.ts），不是權限控管；營運管理在後端提供管理者驗證前不開放。
 */
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { ArrowRight } from 'lucide-react'
import AddressAvatar from '@/js/components/ui/AddressAvatar'
import { entryText as text } from '@/lang/entry'
import { shortAddress } from '@/libs/format'
import { useActiveWallet } from '@/libs/hooks/useActiveWallet'
import { readRole, roleHome, writeRole, type ConsoleRole } from '@/libs/role'

type CardKey = ConsoleRole | 'ops'

const CARDS: { key: CardKey; icon: string; iconClass: string; dotClass: string }[] = [
  { key: 'user', icon: 'P1', iconClass: 'bg-marigold', dotClass: 'bg-sky-700' },
  { key: 'provider', icon: 'P2', iconClass: 'bg-sage', dotClass: 'bg-emerald-700' },
  { key: 'ops', icon: '??', iconClass: 'bg-surface-muted text-text-muted', dotClass: 'bg-line-strong' },
]

export default function ConsoleEntryPage() {
  const wallet = useActiveWallet()
  const [role, setRole] = useState<ConsoleRole | null>(null)
  const [connectOpen, setConnectOpen] = useState(false)

  useEffect(() => setRole(readRole()), [])

  const pick = (next: ConsoleRole) => {
    setRole(next)
    writeRole(next)
  }

  const connected = wallet.status === 'connected' && !!wallet.address
  const unavailable = wallet.status === 'unavailable'
  const ready = role !== null && connected

  let note = text.connect.pickFirst
  if (unavailable) note = text.connect.unavailable
  else if (role && connected) note = role === 'provider' ? text.connect.providerHint : text.connect.ready
  else if (role) note = role === 'provider' ? text.connect.providerHint : text.connect.userHint

  return (
    <div className="halftone">
      <div className="page flex flex-col gap-9 py-14 md:py-16">
        <div className="max-w-3xl space-y-3">
          <p className="font-pixel text-[13px] text-ember">{text.kicker}</p>
          <h1 className="text-4xl font-extrabold leading-[1.1] tracking-tight text-ink md:text-5xl">{text.title}</h1>
          <p className="text-base leading-relaxed text-text-secondary md:text-lg">{text.body}</p>
        </div>

        <div className="grid gap-6 md:grid-cols-3">
          {CARDS.map((card) => {
            const copy = text.roles[card.key]
            const locked = card.key === 'ops'
            const chosen = card.key === role
            return (
              <button
                key={card.key}
                type="button"
                className={`role-card flex flex-col gap-4 rounded-[18px] p-6 text-left ${
                  locked ? 'cursor-not-allowed bg-surface-muted outline-dashed outline-2 -outline-offset-2 outline-line-strong' : chosen ? 'bg-brand' : 'bg-surface'
                } ${role && !chosen && !locked ? 'opacity-60' : ''}`}
                onClick={() => !locked && pick(card.key as ConsoleRole)}
                disabled={locked}
                aria-pressed={locked ? undefined : chosen}
              >
                <span className="flex w-full items-center justify-between">
                  <span className={`font-pixel text-xs ${locked ? 'text-text-muted' : 'text-ink'}`}>{copy.tag}</span>
                  {chosen && <span className="rounded-md bg-ink-soft px-1.5 py-0.5 font-pixel text-[11px] text-marigold">{text.ready}</span>}
                </span>
                <span className="flex items-center gap-3.5">
                  <span className={`flex h-14 w-14 items-center justify-center rounded-xl font-pixel text-lg text-ink ${card.iconClass}`}>{card.icon}</span>
                  <span className="font-display text-2xl font-extrabold text-ink">{copy.name}</span>
                </span>
                <span className="min-h-[3.25rem] text-[15px] leading-relaxed text-text-secondary">{copy.body}</span>
                <span className={`flex w-full flex-col gap-2 border-t-2 border-dashed pt-3.5 ${chosen ? 'border-ink' : 'border-line'}`}>
                  {copy.features.map((feature) => (
                    <span key={feature} className="flex items-center gap-2.5 text-sm font-semibold text-ink">
                      <span className={`h-2 w-2 rounded-[2px] ${card.dotClass}`} aria-hidden />
                      {feature}
                    </span>
                  ))}
                </span>
              </button>
            )
          })}
        </div>

        <section className="flex flex-wrap items-center gap-5 rounded-[18px] bg-surface p-6" aria-labelledby="entry-connect">
          <div className="min-w-[16rem] flex-1 space-y-1">
            <p className="font-pixel text-[11px] text-text-muted">{text.connect.step}</p>
            <h2 id="entry-connect" className="text-lg font-bold text-ink">
              {text.connect.title}
            </h2>
            <p className="text-sm leading-relaxed text-text-secondary" aria-live="polite">
              {note}
            </p>
          </div>

          {connected ? (
            <span className="inline-flex items-center gap-2.5 rounded-xl bg-emerald-50 px-3 py-2 font-mono text-sm text-ink">
              <AddressAvatar address={wallet.address!} size={18} />
              {shortAddress(wallet.address)}
              <span className="font-sans text-xs font-bold text-emerald-800">{text.connect.connected}</span>
            </span>
          ) : connectOpen && !unavailable ? (
            <span className="expand-in flex flex-wrap gap-3">
              <button type="button" className="btn-secondary" onClick={() => wallet.login('wallet')} disabled={wallet.isLoginPending}>
                {text.connect.wallet}
              </button>
              <button type="button" className="btn-secondary" onClick={() => wallet.login('email')} disabled={wallet.isLoginPending}>
                {text.connect.email}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setConnectOpen(true)}
              disabled={!role || unavailable || wallet.status === 'loading'}
              aria-expanded={false}
            >
              {text.connect.open}
              <ArrowRight size={15} aria-hidden />
            </button>
          )}

          <span className="hidden h-10 w-0.5 bg-line md:block" aria-hidden />

          {ready && role ? (
            <Link href={roleHome[role]} className="btn-primary btn-lg">
              {text.start}
              <ArrowRight size={16} aria-hidden />
            </Link>
          ) : (
            <button type="button" className="btn-primary btn-lg" disabled>
              {text.start}
              <ArrowRight size={16} aria-hidden />
            </button>
          )}
        </section>

        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-text-muted">
          <Link href="/dashboard" className="link">
            {text.skip}
          </Link>
          <span>{text.footnote}</span>
        </div>
      </div>
    </div>
  )
}
