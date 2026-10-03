import type { Config } from 'tailwindcss'

const config: Config = {
  content: [
    './app/**/*.{js,ts,jsx,tsx,mdx}',
    './index_html/**/*.{js,ts,jsx,tsx,mdx}',
    './js/**/*.{js,ts,jsx,tsx,mdx}',
    './lang/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        'canvas-base': '#FAF9F6',
        'aura-solar-light': '#FFFBEB',
        'aura-solar-dark': '#FEF3C7',
        'intent-amber': '#F97316',
        'solar-flare': '#FBBF24',
        'text-warm': '#1E1B4B',

        bg: {
          base: '#FAF9F6',
          alt: '#FFFBEB',
          soft: '#FEF3C7',
          card: '#FFFFFF',
          surface: '#FEF3C7',
        },
        text: {
          primary: '#1E1B4B',
          secondary: '#6B7280',
          muted: '#9CA3AF',
        },
        border: {
          dim: 'rgba(30, 27, 75, 0.05)',
          light: 'rgba(30, 27, 75, 0.08)',
          DEFAULT: 'rgba(30, 27, 75, 0.12)',
        },
      },
      fontFamily: {
        display: ['"Geist Sans"', '"Inter Tight"', 'Inter', 'sans-serif'],
        sans: ['Inter', 'system-ui', 'sans-serif'],
        sansTC: ['"Noto Sans TC"', 'Inter', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'SF Mono', 'monospace'],
      },
      boxShadow: {
        'porcelain': '0 40px 80px -20px rgba(30, 27, 75, 0.04)',
        'porcelain-md': '0 20px 40px -10px rgba(30, 27, 75, 0.06)',
        'gloss': 'inset 0 1px 3px rgba(255, 255, 255, 0.8)',
        'glow-amber': '0 12px 40px rgba(249, 115, 22, 0.15)',
        'glow-warm': '0 15px 50px rgba(251, 191, 36, 0.12)',
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
}

export default config
