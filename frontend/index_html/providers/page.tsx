import { Suspense } from 'react'
import ProvidersView from '@/js/components/providers/ProvidersView'

export default function ProvidersPage() {
  return (
    <>
      {/* ProvidersView 讀取網址參數（?p=），需要 Suspense 邊界 */}
      <Suspense fallback={null}>
        <ProvidersView />
      </Suspense>
    </>
  )
}
