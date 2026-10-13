import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import CrossChainDeposit from '@/js/components/deposit/CrossChainDeposit'
import { pageMeta } from '@/lang/pages'

export default function DepositPage() {
  const meta = pageMeta.deposit
  return (
    <PageShell>
      <PageHeader eyebrow="資金" title={meta.title} description={meta.description} />
      <div className="page">
        <CrossChainDeposit />
      </div>
    </PageShell>
  )
}
