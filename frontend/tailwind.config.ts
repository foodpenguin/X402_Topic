import type { Config } from 'tailwindcss'

/**
 * 設計 token。色彩一律引用 css/globals.css 的 CSS 變數（--c-*，RGB 三元組），
 * 之後要換整體視覺風格時只需改 globals.css 的 :root，元件與頁面不用動。
 * 元件類別定義在 css/globals.css 的 components layer。
 */
const v = (name: string) => `rgb(var(--c-${name}) / <alpha-value>)`
const scale = (name: string) =>
  Object.fromEntries([50, 100, 200, 300, 400, 500, 600, 700, 800, 900].map((shade) => [shade, v(`${name}-${shade}`)]))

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
        'on-dark': v('on-dark'),
        'ember-deep': v('ember-deep'),
        brand: { DEFAULT: v('brand'), soft: v('brand-soft'), line: v('brand-line') },
        surface: { DEFAULT: v('surface'), subtle: v('surface-subtle'), muted: v('surface-muted') },
        line: { DEFAULT: v('line'), strong: v('line-strong') },
        marigold: v('marigold'),
        sage: v('sage'),
        olive: v('olive'),
        caramel: v('caramel'),
        ember: v('ember'),
        scrim: v('scrim'),
        cocoa: v('cocoa'),
        cream: v('cream'),
        white: v('surface'),

        // 狀態色：頁面裡直接寫的 emerald／amber／red／sky 一律換成焙火色調的暖色版本（對比皆 ≥ 4.5:1）。
        // 數值定義在 css/globals.css（--c-emerald-50 …），深色模式另有一組
        emerald: scale('emerald'),
        amber: scale('amber'),
        red: scale('red'),
        sky: scale('sky'),
        gray: {
          300: v('line-strong'), 400: v('text-muted'),
        },

        // 文字層級
        text: {
          primary: v('ink'),
          secondary: v('text-secondary'),
          muted: v('text-muted'),
        },
        // 只寫 border 不指定顏色時的預設色
        border: { DEFAULT: v('line') },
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
        pop: '0 12px 32px rgb(var(--c-shadow) / var(--shadow-alpha))',
        focus: '0 0 0 3px rgb(var(--c-ember))',
        // 舊名稱沿用
        soft: 'none',
        glow: '0 0 0 3px rgb(var(--c-ember) / 0.35)',
        'glow-amber': 'none',
        porcelain: 'none',
        'porcelain-md': '0 12px 32px rgb(var(--c-shadow) / var(--shadow-alpha))',
      },
      maxWidth: {
        page: '80rem',
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
}

export default config
