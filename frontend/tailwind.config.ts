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
        canvas: '#FAF9F6',
        'aura-solar': '#FFFBEB',
        'aura-glow': '#FEF3C7',
        'intent-amber': '#F97316',
        'solar-flare': '#FBBF24',
        'text-warm': '#1E1B4B',
        prism: {
          pink: '#ff6b9d',
          purple: '#a855f7',
          blue: '#3b82f6',
          cyan: '#06b6d4',
          orange: '#f97316',
        },
        bg: {
          base: '#FAFAFC',
          alt: '#F5F3FF',
          soft: '#EEF2FF',
          card: '#FFFFFF',
          surface: '#F5F3FF',
        },
        text: {
          primary: '#09090B',
          secondary: '#5A5A66',
          muted: '#9A9AA8',
        },
        border: {
          dim: 'rgba(9, 9, 11, 0.03)',
          DEFAULT: 'rgba(9, 9, 11, 0.06)',
        },
        teal: {
          300: '#67e8f9',
          400: '#06b6d4',
        },
      },
      fontFamily: {
        display: ['"Geist Sans"', '"Inter Tight"', 'Inter', 'sans-serif'],
        sans: ['Inter', 'system-ui', 'sans-serif'],
        sansTC: ['"Noto Sans TC"', 'Inter', 'sans-serif'],
        mono: ['JetBrains Mono', 'SF Mono', 'monospace'],
      },
      boxShadow: {
        soft: '0 30px 60px -15px rgba(9, 9, 11, 0.03)',
        card: '0 8px 32px rgba(9, 9, 11, 0.08)',
        glow: '0 12px 48px rgba(37, 99, 235, 0.15)',
        'glow-lime': '0 12px 40px rgba(57, 255, 20, 0.2)',
        'glow-amber': '0 12px 40px rgba(217, 119, 6, 0.2)',
      },
      borderRadius: {
        card: '12px',
      },
      backgroundImage: {
        'gradient-lattice':
          'radial-gradient(circle, rgba(9, 9, 11, 0.05) 1px, transparent 1px)',
        'gradient-aura':
          'radial-gradient(600px 400px, rgba(238, 242, 255, 0.8) 0%, rgba(245, 243, 255, 0.4) 50%, transparent 100%)',
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
}

export default config
