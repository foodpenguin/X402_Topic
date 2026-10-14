import { Suspense } from 'react'
import DashboardView from '@/js/components/dashboard/DashboardView'

export default function DashboardPage() {
  return (
    <>
      {/* DashboardView 讀取網址參數（?address=），需要 Suspense 邊界 */}
      <Suspense fallback={null}>
        <DashboardView />
      </Suspense>
    </>
  )
}
