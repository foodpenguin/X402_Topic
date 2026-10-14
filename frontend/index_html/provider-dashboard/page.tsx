import { Suspense } from 'react'
import ProviderDashboardView from '@/js/components/provider-dashboard/ProviderDashboardView'

export default function ProviderDashboardPage() {
  return (
    <>
      {/* 讀取網址參數（?address=），需要 Suspense 邊界 */}
      <Suspense fallback={null}>
        <ProviderDashboardView />
      </Suspense>
    </>
  )
}
