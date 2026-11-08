import { Suspense } from 'react'
import AgentsView from '@/js/components/agents/AgentsView'

export default function AgentsPage() {
  return (
    <Suspense fallback={null}>
      <AgentsView />
    </Suspense>
  )
}
