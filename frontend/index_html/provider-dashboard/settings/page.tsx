import { Suspense } from 'react'
import ProviderSettingsView from '@/js/components/provider-dashboard/ProviderSettingsView'

export default function Page() {
  return (
    <Suspense fallback={null}>
      <ProviderSettingsView />
    </Suspense>
  )
}
