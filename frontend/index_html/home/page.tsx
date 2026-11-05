'use client'

import { t } from '@/libs/i18n'
import Link from 'next/link'
import { ArrowRight, Check, CircleAlert } from 'lucide-react'
import { homeText as text } from '@/lang/home'
import { brand, project } from '@/lang/zh-TW'
import CredentialMachine from '@/js/components/home/CredentialMachine'

const LEVEL_BG = ['bg-brand', 'bg-marigold', 'bg-sage', 'bg-surface-muted']

/** 首頁：產品說明、實測數據、運作方式、設計原則、使用對象與如實的現況。 */
export default function HomePage() {
  return (
    <>
      {/* 主視覺：左側標語與計畫名稱，右側是會動的憑證機（示意） */}
      <section className="halftone bg-surface-subtle">
        <div className="page grid items-center gap-12 py-16 md:py-20 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
          <div className="animate-in space-y-6">
            <p className="font-pixel text-[13px] tracking-[0.06em] text-text-muted">
              {text.hero.kicker} · {brand.tagline}
            </p>
            <h1 className="text-5xl font-extrabold leading-[1.06] tracking-tight text-ink md:text-6xl xl:text-7xl">
              {text.hero.titleLead}
              <br />
              <span className="mt-2 inline-block rounded-[10px] bg-brand px-2.5">{text.hero.titleMark}</span>
            </h1>
            {/* 計畫完整名稱（中英文） */}
            <div className="border-l-4 border-ink pl-3.5">
              <p className="text-[15px] font-bold leading-relaxed text-ink">{project.primary}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-text-muted">{project.secondary}</p>
            </div>
            <p className="max-w-xl text-base leading-relaxed text-text-secondary md:text-lg">{text.hero.body}</p>
            <div className="flex flex-wrap gap-3">
              <Link href="/console" className="btn-primary btn-lg">
                {text.hero.primary}
                <ArrowRight size={16} aria-hidden />
              </Link>
              <Link href="/docs" className="btn-secondary btn-lg">
                {text.hero.secondary}
              </Link>
            </div>
          </div>
          <div className="flex justify-center">
            <CredentialMachine />
          </div>
        </div>
      </section>

      {/* 實測數據 */}
      <section className="bg-surface">
        <div className="page py-8">
          <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
            {text.metrics.map((metric, index) => (
              <div key={metric.label} className={`rounded-[14px] bg-ink-soft px-5 py-5 text-surface-subtle ${index === 0 ? 'brackets' : ''}`}>
                <dt className="text-sm text-on-dark">{metric.label}</dt>
                <dd className="mt-1 font-mono text-3xl font-bold tracking-tight tabular-nums">{metric.value}</dd>
                <dd className="mt-1 text-xs text-on-dark">{metric.note}</dd>
              </div>
            ))}
          </dl>
          <p className="pt-3 text-xs text-text-muted">{text.metricsSource}</p>
        </div>
      </section>

      {/* 運作方式：捲動時一張張疊上來的關卡卡片 */}
      <section className="page py-16 md:py-24">
        <h2 className="text-3xl font-extrabold tracking-tight text-ink md:text-4xl">{text.steps.title}</h2>
        <p className="mt-2 text-base text-text-secondary">{text.steps.hint}</p>
        <ol className="mt-10 flex flex-col gap-7">
          {text.steps.items.map((step, index) => (
            <li
              key={step.title}
              className={`sticky grid min-h-[200px] items-center gap-7 rounded-[18px] px-7 py-8 md:grid-cols-[minmax(0,1fr)_auto] md:px-10 ${LEVEL_BG[index]}`}
              style={{ top: `${88 + index * 16}px` }}
            >
              <div className="space-y-3">
                <p className="font-pixel text-sm text-ink">LEVEL 0{index + 1}</p>
                <h3 className="font-display text-4xl font-extrabold text-ink">{step.title}</h3>
                <p className="max-w-md text-base leading-relaxed text-ink/80">{step.body}</p>
              </div>
              <div className="min-w-[240px] space-y-2 rounded-[14px] bg-surface px-5 py-4">
                <p className="font-pixel text-[11px] text-text-muted">{step.tag}</p>
                <p className="font-mono text-lg font-bold text-ink">{step.code}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      {/* 設計原則 */}
      <section className="bg-ink-soft text-surface-subtle">
        <div className="page py-16 md:py-20">
          <h2 className="text-3xl font-extrabold tracking-tight">{text.pillars.title}</h2>
          <div className="mt-8 grid gap-10 md:grid-cols-3">
            {text.pillars.items.map((pillar, index) => (
              <div key={pillar.title} className="border-t-2 border-dashed border-marigold pt-5">
                <p className="font-pixel text-xs text-marigold">RULE 0{index + 1}</p>
                <h3 className="mt-2 font-semibold">{pillar.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-on-dark">{pillar.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 使用對象 */}
      <section className="page py-16 md:py-20">
        <h2 className="text-2xl font-extrabold tracking-tight text-ink">{text.audiences.title}</h2>
        <div className="mt-8 grid gap-4 md:grid-cols-3">
          {text.audiences.items.map((item) => (
            <Link key={item.title} href={item.href} className="card card-interactive group flex flex-col p-6">
              <h3 className="font-semibold text-ink">{item.title}</h3>
              <p className="mt-2 flex-1 text-sm leading-relaxed text-text-secondary">{item.body}</p>
              <span className="mt-5 inline-flex items-center gap-1 text-sm font-medium text-ink">
                {t("了解更多")}<ArrowRight size={15} className="transition-transform group-hover:translate-x-0.5" aria-hidden />
              </span>
            </Link>
          ))}
        </div>
      </section>

      {/* 現況與限制 */}
      <section className="page pb-16 md:pb-20">
        <div className="card receipt grid gap-8 rounded-b-none p-6 md:grid-cols-[16rem_1fr_1fr] md:p-8">
          <div>
            <h2 className="text-lg font-bold text-ink">{text.trust.title}</h2>
            <p className="mt-1 text-sm text-text-secondary">{text.trust.body}</p>
            <Link href="/docs/audit" className="link mt-4 inline-block text-sm">
              {text.trust.link}
            </Link>
          </div>
          <ul className="space-y-3">
            {text.trust.verified.map((item) => (
              <li key={item} className="flex gap-2.5 text-sm text-text-secondary">
                <Check size={16} className="mt-0.5 shrink-0 text-emerald-600" aria-hidden />
                {item}
              </li>
            ))}
          </ul>
          <ul className="space-y-3">
            {text.trust.limits.map((item) => (
              <li key={item} className="flex gap-2.5 text-sm text-text-secondary">
                <CircleAlert size={16} className="mt-0.5 shrink-0 text-amber-600" aria-hidden />
                {item}
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* 行動呼籲 */}
      <section className="page">
        <div className="flex flex-col items-start justify-between gap-6 rounded-[20px] bg-ink-soft px-6 py-10 text-surface-subtle md:flex-row md:items-center md:px-10">
          <div>
            <h2 className="text-xl font-bold tracking-tight">{text.cta.title}</h2>
            <p className="mt-1 text-sm text-on-dark">{text.cta.body}</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link href="/deposit" className="btn-primary btn-lg">
              {text.cta.primary}
            </Link>
            <Link href="/providers" className="btn btn-lg bg-surface-subtle/10 text-surface-subtle hover:bg-surface-subtle/20">
              {text.cta.secondary}
            </Link>
          </div>
        </div>
      </section>
    </>
  )
}
