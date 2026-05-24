import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'

const endpoints = [
  { method: 'POST', path: '/v1/payments/settle', desc: '觸發 x402 微支付結算' },
  { method: 'GET', path: '/v1/providers', desc: '列出已註冊供應商' },
  { method: 'GET', path: '/v1/orders/{id}', desc: '查詢訂單與鏈上憑證' },
]

export default function ApiDocsPage() {
  const meta = pageMeta.apiDocs

  return (
    <PageShell>
      <PageHeader eyebrow="API" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-3xl mx-auto space-y-4">
          {endpoints.map((ep) => (
            <div key={ep.path} className="glass-card p-6 font-mono text-sm glass-card-hover">
              <span className="text-xs font-bold px-2 py-0.5 rounded-md bg-gradient-prism-soft text-prism-purple mr-3">
                {ep.method}
              </span>
              <span className="text-text-primary font-semibold">{ep.path}</span>
              <p className="text-text-secondary mt-3 font-sans text-sm">{ep.desc}</p>
            </div>
          ))}
        </div>
      </section>
    </PageShell>
  )
}
