import { Suspense } from 'react'
import ExitView from '@/js/components/exit/ExitView'

export default function ExitPage() {
  return (
    <Suspense fallback={null}>
      <ExitView />
    </Suspense>
  )
}
