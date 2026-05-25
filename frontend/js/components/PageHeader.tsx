import DecorativeBackground from '@/js/components/DecorativeBackground'
import HexArrows from '@/js/components/HexArrows'

type PageHeaderProps = {
  eyebrow?: string
  title: string
  description?: string
}

export default function PageHeader({ eyebrow, title, description }: PageHeaderProps) {
  return (
    <section className="relative pt-36 pb-16 px-6 overflow-hidden bg-mesh-light bg-grid-light">
      <DecorativeBackground showOrbs showCircuits showHex />
      <div className="max-w-4xl mx-auto relative text-center animate-fade-up">
        {eyebrow && <p className="badge-prism mb-5 mx-auto w-fit">{eyebrow}</p>}
        <h1 className="font-display text-h1 text-text-primary mb-5">{title}</h1>
        {description && (
          <p className="text-body text-lg max-w-2xl mx-auto">{description}</p>
        )}
        <HexArrows />
      </div>
    </section>
  )
}
