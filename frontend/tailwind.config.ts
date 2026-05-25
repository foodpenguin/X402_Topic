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
        prism: {
          pink: '#ff6b9d',
          purple: '#a855f7',
          blue: '#3b82f6',
          cyan: '#06b6d4',
          orange: '#f97316',
        },
        bg: {
          base: '#ffffff',
          alt: '#f8f9fc',
          soft: '#f0f4ff',
          card: '#ffffff',
          surface: '#f8f9fc',
        },
        text: {
          primary: '#0f172a',
          secondary: '#475569',
          muted: '#94a3b8',
        },
        border: {
          dim: 'rgba(15, 23, 42, 0.06)',
          DEFAULT: 'rgba(15, 23, 42, 0.1)',
        },
        teal: {
          300: '#67e8f9',
          400: '#06b6d4',
        },
      },
      fontFamily: {
        display: ['"Plus Jakarta Sans"', 'Inter', 'sans-serif'],
        sans: ['Inter', 'system-ui', 'sans-serif'],
        sansTC: ['"Noto Sans TC"', 'Inter', 'sans-serif'],
        mono: ['JetBrains Mono', 'monospace'],
      },
      boxShadow: {
        soft: '0 4px 24px rgba(15, 23, 42, 0.06)',
        card: '0 8px 32px rgba(15, 23, 42, 0.08)',
        glow: '0 12px 48px rgba(168, 85, 247, 0.18)',
        'glow-pink': '0 12px 40px rgba(255, 107, 157, 0.2)',
      },
      borderRadius: {
        card: '16px',
      },
      backgroundImage: {
        'gradient-prism':
          'linear-gradient(135deg, #ff6b9d 0%, #a855f7 38%, #3b82f6 72%, #f97316 100%)',
        'gradient-prism-soft':
          'linear-gradient(135deg, rgba(255,107,157,0.12) 0%, rgba(168,85,247,0.1) 40%, rgba(59,130,246,0.1) 100%)',
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
}

export default config
