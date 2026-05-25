import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'
import { mockProviders } from '@/js/data/providers'

export default function ProvidersPage() {
  const meta = pageMeta.providers

  return (
    <PageShell>
      <PageHeader eyebrow="生態" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-5xl mx-auto glass-card overflow-hidden shadow-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>供應商</th>
                <th>類別</th>
                <th>定價</th>
                <th>鏈</th>
                <th>狀態</th>
              </tr>
            </thead>
            <tbody>
              {mockProviders.map((p) => (
                <tr key={p.name}>
                  <td className="font-semibold">{p.name}</td>
                  <td>{p.category}</td>
                  <td className="stat-number text-base text-gradient-prism">{p.price}</td>
                  <td>{p.chain}</td>
                  <td>
                    <span className={`text-xs px-2.5 py-1 rounded-full ${p.status === 'active' ? 'badge-success' : 'badge-pending'}`}>
                      {p.status === 'active' ? '運行中' : '審核中'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </PageShell>
  )
}
