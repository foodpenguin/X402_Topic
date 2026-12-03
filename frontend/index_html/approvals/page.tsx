import { Suspense } from 'react'
import ApprovalsView from '@/js/components/approvals/ApprovalsView'

export default function ApprovalsPage() {
  return (
    <Suspense fallback={null}>
      <ApprovalsView />
    </Suspense>
  )
}
