import type { Config } from 'tailwindcss'

/**
 * 設計 token。風格：乾淨的金融科技產品介面——白底與淺灰底、1px 細框、黑色主按鈕、
 * 單一品牌色（brand，橘）只用於標誌、焦點與目前位置；狀態色只用於狀態。
 * 元件類別定義在 css/globals.css 的 components layer。
 */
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
        ink: { DEFAULT: '#0B1220', soft: '#1F2937' },
        brand: { DEFAULT: '#EA580C', soft: '#FFF4ED', line: '#FED7C3' },
        surface: { DEFAULT: '#FFFFFF', subtle: '#F7F8FA', muted: '#F1F3F6' },
        line: { DEFAULT: '#E6E8EC', strong: '#D5D9E0' },

        // 文字層級
        text: {
          primary: '#0B1220',
          secondary: '#4B5563',
          muted: '#6B7280',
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
        page: '72rem',
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
}

export default config
