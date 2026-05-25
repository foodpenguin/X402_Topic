export default function HeroVisual() {
  return (
    <div className="relative w-full max-w-md mx-auto lg:mx-0 hidden lg:block animate-fade-up animate-delay-200">
      <div
        className="relative rounded-[24px] p-8 overflow-hidden"
        style={{
          background: 'linear-gradient(145deg, rgba(255,255,255,0.95) 0%, rgba(240,244,255,0.9) 100%)',
          border: '1px solid rgba(255,255,255,0.9)',
          boxShadow: '0 24px 64px rgba(168, 85, 247, 0.15), inset 0 1px 0 rgba(255,255,255,1)',
        }}
      >
        <div className="absolute top-4 right-4 brand-cube text-sm">x402</div>

        <div className="mt-16 space-y-4">
          <div className="flex items-end justify-between">
            <div>
              <p className="text-micro text-text-muted mb-1">累積結算</p>
              <p className="stat-number text-4xl text-gradient-prism">$2.48M</p>
            </div>
            <div className="pulse-dot" />
          </div>

          <div className="h-24 rounded-xl overflow-hidden relative" style={{ background: 'var(--gradient-prism-soft)' }}>
            <svg className="absolute inset-0 w-full h-full" viewBox="0 0 200 80" preserveAspectRatio="none">
              <defs>
                <linearGradient id="chartGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#ff6b9d" />
                  <stop offset="50%" stopColor="#a855f7" />
                  <stop offset="100%" stopColor="#3b82f6" />
                </linearGradient>
              </defs>
              <path
                d="M0,60 Q30,45 60,50 T120,35 T180,20 L200,80 L0,80 Z"
                fill="url(#chartGrad)"
                opacity="0.35"
              />
              <path
                d="M0,60 Q30,45 60,50 T120,35 T180,20"
                fill="none"
                stroke="url(#chartGrad)"
                strokeWidth="2.5"
              />
            </svg>
          </div>

          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              { label: '訂單', val: '12.4K' },
              { label: '手續費', val: '0%' },
              { label: '鏈', val: '6+' },
            ].map((item) => (
              <div key={item.label} className="rounded-xl py-2 px-1 bg-white/80 border border-border-dim">
                <p className="text-[10px] uppercase tracking-wider text-text-muted">{item.label}</p>
                <p className="font-display font-bold text-sm text-text-primary">{item.val}</p>
              </div>
            ))}
          </div>
        </div>

        <div
          className="absolute -bottom-6 -left-6 w-24 h-24 rounded-2xl opacity-20 hex-pattern"
          style={{ background: 'var(--gradient-prism)' }}
        />
      </div>
    </div>
  )
}
