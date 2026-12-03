import { Suspense } from 'react'
import AgentServiceView from '@/js/components/agent/AgentServiceView'

export default function AgentPage() {
  return (
    <Suspense fallback={null}>
      <AgentServiceView />
    </Suspense>
  )
}
