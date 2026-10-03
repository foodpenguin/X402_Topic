import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import ProviderGrid from '@/js/components/providers/ProviderGrid'
import { pageMeta } from '@/lang/pages'

export default function ProvidersPage() {
  const meta = pageMeta.providers

  return (
    <PageShell>
      <PageHeader
        eyebrow="生態系統"
        title={meta.title}
        description={meta.description}
      />

      {/* 供應商矩陣區塊：資料由 Gateway `GET /providers` 取得（js/components/providers/ProviderGrid.tsx） */}
      <section className="px-6 pb-24 -mt-4">
        <ProviderGrid />
      </section>
    </PageShell>
  )
}
