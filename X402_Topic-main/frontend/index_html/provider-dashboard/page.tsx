import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'
import { DollarSign, Server, Users } from 'lucide-react'

const cards = [
  { label: '本月收益', value: '$4,820', icon: DollarSign },
  { label: '註冊服務', value: '3', icon: Server },
  { label: '活躍用戶', value: '128', icon: Users },
]

export default function ProviderDashboardPage() {
  const meta = pageMeta.providerDashboard

  return (
    <PageShell>
      <PageHeader eyebrow="供應商" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-5xl mx-auto grid grid-cols-1 md:grid-cols-3 gap-6">
          {cards.map(({ label, value, icon: Icon }) => (
            <div key={label} className="stat-glow-card p-8 glass-card-hover">
              <Icon size={22} className="text-prism-purple mb-4" />
              <p className="text-micro text-text-muted mb-2">{label}</p>
              <p className="stat-number text-3xl text-text-primary">{value}</p>
            </div>
          ))}
        </div>
      </section>
    </PageShell>
  )
}
