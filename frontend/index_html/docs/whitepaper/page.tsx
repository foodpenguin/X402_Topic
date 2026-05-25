import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'

export default function WhitepaperPage() {
  const meta = pageMeta.whitepaper

  return (
    <PageShell>
      <PageHeader eyebrow="文件" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <article className="max-w-3xl mx-auto glass-card p-10 text-text-secondary space-y-5 text-sm leading-relaxed">
          <p>
            x402 協議以 HTTP 402 Payment Required 為核心，讓 AI Agent 在呼叫 API 時自動完成鏈上微支付，
            無需傳統帳戶系統即可實現機器對機器結算。
          </p>
          <p>
            本白皮書概述跨鏈結算層、供應商註冊模型、手續費分配與安全托管機制。完整 PDF 將於主網上線前公開。
          </p>
        </article>
      </section>
    </PageShell>
  )
}
