import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import ProviderStatCards from '@/js/components/provider-dashboard/ProviderStatCards'
import { pageMeta } from '@/lang/pages'

export default function ProviderDashboardPage() {
  const meta = pageMeta.providerDashboard

  return (
    <PageShell>
      <PageHeader eyebrow="供應商" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <ProviderStatCards />
      </section>
    </PageShell>
  )
}
