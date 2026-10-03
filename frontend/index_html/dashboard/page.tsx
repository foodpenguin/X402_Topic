import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import UserStatCards from '@/js/components/dashboard/UserStatCards'
import { pageMeta } from '@/lang/pages'

export default function DashboardPage() {
  const meta = pageMeta.dashboard

  return (
    <PageShell>
      <PageHeader eyebrow="用戶" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <UserStatCards />
      </section>
    </PageShell>
  )
}
