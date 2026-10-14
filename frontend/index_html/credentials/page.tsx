import { Suspense } from 'react'
import CredentialsView from '@/js/components/credentials/CredentialsView'

export default function CredentialsPage() {
  return (
    // 讀取網址參數（?address=、?role=），需要 Suspense 邊界
    <Suspense fallback={null}>
      <CredentialsView />
    </Suspense>
  )
}
