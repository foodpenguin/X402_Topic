import Link from 'next/link'
import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'
import { ChevronRight, FileText, Shield, Code } from 'lucide-react'

const docLinks = [
  { href: '/docs/whitepaper', label: '白皮書', desc: '協議架構與代幣經濟', icon: FileText },
  { href: '/docs/api', label: 'API 文件', desc: '端點、認證與 x402 流程', icon: Code },
  { href: '/docs/audit', label: '審計報告', desc: '智能合約安全審計', icon: Shield },
]

export default function DocsPage() {
  const meta = pageMeta.docs

  return (
    <PageShell>
      <PageHeader eyebrow="開發者" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-3xl mx-auto space-y-4">
          {docLinks.map(({ href, label, desc, icon: Icon }) => (
            <Link
              key={href}
              href={href}
              className="glass-card p-6 flex items-center justify-between glass-card-hover group"
            >
              <div className="flex items-center gap-4">
                <div className="icon-gradient-box">
                  <Icon size={20} />
                </div>
                <div>
                  <p className="font-display font-semibold text-text-primary">{label}</p>
                  <p className="text-sm text-text-secondary">{desc}</p>
                </div>
              </div>
              <ChevronRight size={20} className="text-text-muted group-hover:text-prism-purple transition-colors" />
            </Link>
          ))}
        </div>
      </section>
    </PageShell>
  )
}
