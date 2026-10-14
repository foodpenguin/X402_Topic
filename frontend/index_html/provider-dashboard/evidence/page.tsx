import { Suspense } from 'react'
import EvidenceExportView from '@/js/components/provider-dashboard/EvidenceExportView'

export default function Page() {
  return (
    <Suspense fallback={null}>
      <EvidenceExportView />
    </Suspense>
  )
}
