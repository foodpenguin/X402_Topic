import Link from 'next/link'
import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import LoginActions from '@/js/components/login/LoginActions'
import { pageMeta } from '@/lang/pages'

export default function LoginPage() {
  const meta = pageMeta.login

  return (
    <PageShell>
      <PageHeader title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-md mx-auto glow-card">
          <div className="glow-card-inner p-10">
            <LoginActions />
            <p className="text-xs text-text-muted text-center">
              登入即表示同意{' '}
              <Link href="/docs" className="text-prism-purple font-medium hover:underline">服務條款</Link>
            </p>
          </div>
        </div>
      </section>
    </PageShell>
  )
}
