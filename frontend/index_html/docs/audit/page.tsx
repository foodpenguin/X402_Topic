import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'

const audits = [
  { firm: 'CertiK', scope: 'Settlement Vault v1', date: '2025-01-15', status: '已完成' },
  { firm: 'OpenZeppelin', scope: 'Router Module', date: '2025-02-02', status: '進行中' },
]

export default function AuditPage() {
  const meta = pageMeta.audit

  return (
    <PageShell>
      <PageHeader eyebrow="安全" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-3xl mx-auto space-y-4">
          {audits.map((a) => (
            <div key={a.scope} className="glass-card p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 glass-card-hover">
              <div>
                <p className="font-display font-semibold text-text-primary">{a.scope}</p>
                <p className="text-sm text-text-secondary">{a.firm} · {a.date}</p>
              </div>
              <span className={`text-xs px-3 py-1.5 rounded-full w-fit ${a.status === '已完成' ? 'badge-success' : 'badge-pending'}`}>
                {a.status}
              </span>
            </div>
          ))}
        </div>
      </section>
    </PageShell>
  )
}
