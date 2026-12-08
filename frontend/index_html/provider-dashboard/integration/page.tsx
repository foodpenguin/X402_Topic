import { Suspense } from 'react'
import IntegrationGuideView from '@/js/components/provider-dashboard/IntegrationGuideView'

export default function Page() {
  return (
    <Suspense fallback={null}>
      <IntegrationGuideView />
    </Suspense>
  )
}
