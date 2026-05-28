import Link from 'next/link'
import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'
import { blogPosts } from '@/js/data/blog'

export default function BlogPage() {
  const meta = pageMeta.blog

  return (
    <PageShell>
      <PageHeader eyebrow="社群" title={meta.title} description={meta.description} />
      <section className="px-6 pb-28 -mt-4">
        <div className="max-w-3xl mx-auto space-y-6">
          {blogPosts.map((post) => (
            <article key={post.slug} className="glass-card p-8 glass-card-hover">
              <time className="text-micro text-text-muted">{post.date}</time>
              <h2 className="font-display text-h3 text-text-primary mt-3 mb-2">{post.title}</h2>
              <p className="text-sm text-text-secondary mb-4">{post.excerpt}</p>
              <Link href={`/blog/${post.slug}`} className="text-sm font-semibold text-prism-purple hover:underline">
                閱讀更多 →
              </Link>
            </article>
          ))}
        </div>
      </section>
    </PageShell>
  )
}
