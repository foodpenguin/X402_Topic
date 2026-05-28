import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'
import { BarChart2, CreditCard, Key } from 'lucide-react'

const cards = [
  { label: '錢包餘額', value: '1,240.50', unit: 'USDC', icon: CreditCard, highlight: true },
  { label: '本月 API 呼叫', value: '3,842', unit: '次', icon: BarChart2, highlight: false },
  { label: '有效 API Key', value: '2', unit: '組', icon: Key, highlight: false },
]

export default function DashboardPage() {
  const meta = pageMeta.dashboard

  return (
    <PageShell>
      <PageHeader eyebrow="用戶" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-5xl mx-auto grid grid-cols-1 md:grid-cols-3 gap-6">
          {cards.map(({ label, value, unit, icon: Icon, highlight }) =>
            highlight ? (
              <div key={label} className="glow-card">
                <div className="glow-card-inner p-8">
                  <Icon size={22} className="text-prism-purple mb-4" />
                  <p className="text-micro text-text-muted mb-2">{label}</p>
                  <p className="stat-number text-3xl text-gradient-prism">{value}</p>
                  <p className="text-sm text-text-secondary mt-1">{unit}</p>
                </div>
              </div>
            ) : (
              <div key={label} className="glass-card p-8 glass-card-hover">
                <Icon size={22} className="text-prism-purple mb-4" />
                <p className="text-micro text-text-muted mb-2">{label}</p>
                <p className="stat-number text-3xl text-text-primary">{value}</p>
                <p className="text-sm text-text-secondary mt-1">{unit}</p>
              </div>
            )
          )}
        </div>
      </section>
    </PageShell>
  )
}
