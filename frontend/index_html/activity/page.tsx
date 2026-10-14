import { Suspense } from 'react'
import ActivityView from '@/js/components/activity/ActivityView'

export default function ActivityPage() {
  return (
    <Suspense fallback={null}>
      <ActivityView />
    </Suspense>
  )
}
