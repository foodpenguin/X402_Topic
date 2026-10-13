/** 品牌標誌：幾何符號＋字標。 */
export default function BrandMark({ size = 'md' }: { size?: 'md' | 'lg' }) {
  const box = size === 'lg' ? 'h-8 w-8' : 'h-7 w-7'
  return (
    <span className="inline-flex items-center gap-2">
      <span className={`${box} inline-flex items-center justify-center rounded-lg bg-ink text-white`} aria-hidden>
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
          <circle cx="12" cy="12" r="2.2" fill="#EA580C" stroke="none" />
        </svg>
      </span>
      <span className="text-[0.95rem] font-semibold tracking-tight text-ink">
        x402<span className="ml-1 font-normal text-text-muted">Pay</span>
      </span>
    </span>
  )
}
