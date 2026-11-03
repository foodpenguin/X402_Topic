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
        marigold: v('marigold'),
        sage: v('sage'),
        olive: v('olive'),
        caramel: v('caramel'),
        ember: v('ember'),
        white: '#FFFBF2',

        // 狀態色：頁面裡直接寫的 emerald／amber／red／sky 一律換成焙火色調的暖色版本（對比皆 ≥ 4.5:1）
        emerald: {
          50: '#E9EBD9', 100: '#DEE2C8', 200: '#CDD3B4', 300: '#B5BE94', 400: '#8F9A5F',
          500: '#6E7A3A', 600: '#5E6B2A', 700: '#4F5B22', 800: '#4F5B22', 900: '#3D4719',
        },
        amber: {
          50: '#FCEBC2', 100: '#F9E0A6', 200: '#F0D58F', 300: '#E8C06A', 400: '#DDA545',
          500: '#C98A1E', 600: '#A86E12', 700: '#85540A', 800: '#85540A', 900: '#6B4308',
        },
        red: {
          50: '#F9DECF', 100: '#F4CDB8', 200: '#EDB79C', 300: '#E39A78', 400: '#D2744B',
          500: '#B8471F', 600: '#A33A16', 700: '#A33A16', 800: '#8A3012', 900: '#6E260E',
        },
        sky: {
          50: '#E2E9EC', 100: '#D3DEE3', 200: '#C3D1D9', 300: '#A3B8C4', 400: '#7C98AA',
          500: '#5A7A8F', 600: '#4A6A80', 700: '#3D5A73', 800: '#3D5A73', 900: '#2F4759',
        },
        gray: {
          300: '#DCCBA6', 400: '#B39E84',
        },

        // 文字層級
        text: {
          primary: v('ink'),
          secondary: v('text-secondary'),
          muted: v('text-muted'),
        },

        // 舊名稱沿用（尚未改寫的元件仍在使用），對應到新色票
        'canvas-base': '#FAF3E1',
        'intent-amber': '#FA8112',
        'solar-flare': '#F4AE52',
        'text-warm': '#46362A',
        'warm-base': '#46362A',
        bg: {
          base: '#FAF3E1',
          alt: '#FAF3E1',
          soft: '#F5E7C6',
          card: '#FFFBF2',
          surface: '#F5E7C6',
        },
        border: {
          dim: '#F5E7C6',
          light: '#EBDDBE',
          DEFAULT: '#EBDDBE',
        },
      },
      fontFamily: {
        display: ['Archivo', '"Noto Sans TC"', 'system-ui', 'sans-serif'],
        sans: ['"Plex Up"', '"IBM Plex Sans"', '"Noto Sans TC"', 'system-ui', 'sans-serif'],
        mono: ['"Space Mono"', '"Noto Sans TC"', 'ui-monospace', 'monospace'],
        pixel: ['Silkscreen', '"Noto Sans TC"', 'monospace'],
      },
      fontSize: {
        '2xs': ['0.6875rem', { lineHeight: '1rem' }],
      },
      boxShadow: {
        // 不使用卡片投影；只有浮層（選單、抽屜、對話框）有柔和投影
        card: 'none',
        pop: '0 12px 32px rgba(70, 54, 42, 0.16)',
        focus: '0 0 0 3px rgb(212, 98, 26)',
        // 舊名稱沿用
        soft: 'none',
        glow: '0 0 0 3px rgba(212, 98, 26, 0.35)',
        'glow-amber': 'none',
        porcelain: 'none',
        'porcelain-md': '0 12px 32px rgba(70, 54, 42, 0.16)',
      },
      maxWidth: {
        page: '80rem',
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
}

export default config
