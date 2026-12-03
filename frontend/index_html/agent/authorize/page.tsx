import { Suspense } from 'react'
import AuthorizeView from '@/js/components/agent/AuthorizeView'

export default function AgentAuthorizePage() {
  return (
    <Suspense fallback={null}>
      <AuthorizeView />
    </Suspense>
  )
}
