import { Suspense } from 'react'
import WithdrawView from '@/js/components/withdraw/WithdrawView'

export default function WithdrawPage() {
  return (
    <Suspense fallback={null}>
      <WithdrawView />
    </Suspense>
  )
}
