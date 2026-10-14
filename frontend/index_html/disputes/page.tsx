import { Suspense } from 'react'
import DisputesView from '@/js/components/disputes/DisputesView'

export default function DisputesPage() {
  return (
    <Suspense fallback={null}>
      <DisputesView />
    </Suspense>
  )
}
