import Link from 'next/link'
import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'
import { Mail, Wallet } from 'lucide-react'

export default function LoginPage() {
  const meta = pageMeta.login

  return (
    <PageShell>
      <PageHeader title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-md mx-auto glow-card">
          <div className="glow-card-inner p-10">
            <button type="button" className="btn-primary w-full py-4 mb-3 flex items-center justify-center gap-2">
              <Wallet size={20} />
              連接 Web3 錢包
            </button>
            <button type="button" className="btn-outline w-full py-4 mb-6 flex items-center justify-center gap-2">
              <Mail size={20} />
              Email 登入
            </button>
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
