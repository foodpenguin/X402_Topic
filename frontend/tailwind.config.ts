import type { Config } from 'tailwindcss'

/**
 * 設計 token。色彩一律引用 css/globals.css 的 CSS 變數（--c-*，RGB 三元組），
 * 之後要換整體視覺風格時只需改 globals.css 的 :root，元件與頁面不用動。
 * 元件類別定義在 css/globals.css 的 components layer。
 */
const v = (name: string) => `rgb(var(--c-${name}) / <alpha-value>)`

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
        ink: { DEFAULT: v('ink'), soft: v('ink-soft') },
        brand: { DEFAULT: v('brand'), soft: v('brand-soft'), line: v('brand-line') },
        surface: { DEFAULT: v('surface'), subtle: v('surface-subtle'), muted: v('surface-muted') },
        line: { DEFAULT: v('line'), strong: v('line-strong') },

        // 文字層級
        text: {
          primary: v('ink'),
          secondary: v('text-secondary'),
          muted: v('text-muted'),
        },

        // 舊名稱沿用（尚未改寫的元件仍在使用），對應到新色票
        'canvas-base': '#F7F8FA',
        'intent-amber': '#EA580C',
        'solar-flare': '#F59E0B',
        'text-warm': '#0B1220',
        'warm-base': '#0B1220',
        bg: {
          base: '#F7F8FA',
          alt: '#F7F8FA',
          soft: '#F1F3F6',
          card: '#FFFFFF',
          surface: '#F1F3F6',
        },
        border: {
          dim: '#EEF0F3',
          light: '#E6E8EC',
          DEFAULT: '#E6E8EC',
        },
      },
      fontFamily: {
        display: ['Inter', '"Noto Sans TC"', 'system-ui', 'sans-serif'],
        sans: ['Inter', '"Noto Sans TC"', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      fontSize: {
        '2xs': ['0.6875rem', { lineHeight: '1rem' }],
      },
      boxShadow: {
        card: '0 1px 2px rgba(16, 24, 40, 0.04)',
        pop: '0 12px 32px -8px rgba(16, 24, 40, 0.18), 0 2px 6px rgba(16, 24, 40, 0.06)',
        focus: '0 0 0 3px rgba(234, 88, 12, 0.25)',
        // 舊名稱沿用
        soft: '0 1px 2px rgba(16, 24, 40, 0.04)',
        glow: '0 0 0 3px rgba(234, 88, 12, 0.18)',
        'glow-amber': '0 1px 2px rgba(16, 24, 40, 0.04)',
        porcelain: '0 1px 2px rgba(16, 24, 40, 0.04)',
        'porcelain-md': '0 4px 12px rgba(16, 24, 40, 0.08)',
      },
      maxWidth: {
        page: '80rem',
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
}

export default config
