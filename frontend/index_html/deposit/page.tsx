import { Suspense } from 'react'
import DepositView from '@/js/components/deposit/DepositView'

export default function DepositPage() {
  return (
    <Suspense fallback={null}>
      <DepositView />
    </Suspense>
  )
}
