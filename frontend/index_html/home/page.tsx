import Link from 'next/link'
import { ArrowRight, Check, CircleAlert } from 'lucide-react'
import LiveDeployment from '@/js/components/home/LiveDeployment'
import { homeText as text } from '@/lang/home'
import { brand, project } from '@/lang/zh-TW'

/** 首頁：產品說明、即時部署資訊、運作方式、設計原則、使用對象與如實的現況。 */
export default function HomePage() {
  return (
    <>
      {/* 主視覺 */}
      <section className="border-b border-line bg-surface">
        <div className="page grid gap-12 py-16 md:py-20 lg:grid-cols-[minmax(0,1fr)_26rem] lg:items-center">
          <div className="max-w-2xl space-y-6">
            <p className="badge-neutral">
              <span className="dot text-emerald-600" aria-hidden />
              {text.hero.eyebrow}
            </p>
            <div className="space-y-3">
              <p className="text-sm font-semibold tracking-tight text-ink">
                {brand.name}
                <span className="ml-2 font-normal text-text-muted">{brand.tagline}</span>
              </p>
              <h1 className="text-4xl font-semibold leading-[1.15] tracking-tight text-ink md:text-5xl">{text.hero.title}</h1>
              {/* 計畫完整名稱（中英文） */}
              <div className="border-l-2 border-line-strong pl-3">
                <p className="text-sm font-medium leading-relaxed text-text-secondary">{project.titleZh}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-text-muted">{project.titleEn}</p>
              </div>
            </div>
            <p className="text-base leading-relaxed text-text-secondary md:text-lg">{text.hero.body}</p>
            <div className="flex flex-wrap gap-3">
              <Link href="/dashboard" className="btn-primary btn-lg">
                {text.hero.primary}
                <ArrowRight size={16} aria-hidden />
              </Link>
              <Link href="/docs" className="btn-secondary btn-lg">
                {text.hero.secondary}
              </Link>
            </div>
          </div>
          <LiveDeployment />
        </div>
      </section>

      {/* 實測數據 */}
      <section className="border-b border-line bg-surface">
        <div className="page">
          <dl className="grid grid-cols-2 divide-line md:grid-cols-4 md:divide-x">
            {text.metrics.map((metric) => (
              <div key={metric.label} className="px-1 py-8 md:px-6 md:first:pl-0">
                <dt className="text-sm text-text-secondary">{metric.label}</dt>
                <dd className="mt-1 text-3xl font-semibold tracking-tight tabular-nums text-ink">{metric.value}</dd>
                <dd className="mt-1 text-xs text-text-muted">{metric.note}</dd>
              </div>
            ))}
          </dl>
          <p className="border-t border-line py-3 text-xs text-text-muted">{text.metricsSource}</p>
        </div>
      </section>

      {/* 運作方式 */}
      <section className="page py-16 md:py-20">
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{text.steps.title}</h2>
        <ol className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {text.steps.items.map((step, index) => (
            <li key={step.title} className="card p-5">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-ink text-xs font-semibold text-white">
                {index + 1}
              </span>
              <h3 className="mt-4 font-semibold text-ink">{step.title}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-text-secondary">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* 設計原則 */}
      <section className="border-y border-line bg-surface">
        <div className="page py-16 md:py-20">
          <h2 className="text-2xl font-semibold tracking-tight text-ink">{text.pillars.title}</h2>
          <div className="mt-8 grid gap-10 md:grid-cols-3">
            {text.pillars.items.map((pillar) => (
              <div key={pillar.title} className="border-t-2 border-ink pt-5">
                <h3 className="font-semibold text-ink">{pillar.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-text-secondary">{pillar.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 使用對象 */}
      <section className="page py-16 md:py-20">
        <h2 className="text-2xl font-semibold tracking-tight text-ink">{text.audiences.title}</h2>
        <div className="mt-8 grid gap-4 md:grid-cols-3">
          {text.audiences.items.map((item) => (
            <Link key={item.title} href={item.href} className="card card-interactive group flex flex-col p-6">
              <h3 className="font-semibold text-ink">{item.title}</h3>
              <p className="mt-2 flex-1 text-sm leading-relaxed text-text-secondary">{item.body}</p>
              <span className="mt-5 inline-flex items-center gap-1 text-sm font-medium text-ink">
                了解更多
                <ArrowRight size={15} className="transition-transform group-hover:translate-x-0.5" aria-hidden />
              </span>
            </Link>
          ))}
        </div>
      </section>

      {/* 現況與限制 */}
      <section className="page pb-16 md:pb-20">
        <div className="card grid gap-8 p-6 md:grid-cols-[16rem_1fr_1fr] md:p-8">
          <div>
            <h2 className="text-lg font-semibold text-ink">{text.trust.title}</h2>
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
        <div className="flex flex-col items-start justify-between gap-6 rounded-2xl bg-ink px-6 py-10 text-white md:flex-row md:items-center md:px-10">
          <div>
            <h2 className="text-xl font-semibold tracking-tight">{text.cta.title}</h2>
            <p className="mt-1 text-sm text-white/70">{text.cta.body}</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link href="/deposit" className="btn btn-lg bg-white text-ink hover:bg-white/90">
              {text.cta.primary}
            </Link>
            <Link href="/providers" className="btn btn-lg border border-white/25 text-white hover:bg-white/10">
              {text.cta.secondary}
            </Link>
          </div>
        </div>
      </section>
    </>
  )
}
