import type { Config } from 'tailwindcss'

const config: Config = {
  content: [
    './app/**/*.{js,ts,jsx,tsx,mdx}',
    './components/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        teal: {
          300: '#4dd9c0',
          400: '#00d4aa',
        },
        bg: {
          base: '#060a0f',
          surface: '#0c1219',
          card: '#111820',
        },
        text: {
          primary: '#dde9f8',
          secondary: '#7a8fa6',
          muted: '#3d5266',
        },
        border: {
          dim: '#1a2535',
          DEFAULT: '#1e2d40',
        },
      },
      fontFamily: {
        display: ['"Plus Jakarta Sans"', 'DM Sans', 'sans-serif'],
        sansTC: ['"Noto Sans TC"', 'DM Sans', 'sans-serif'],
        mono: ['JetBrains Mono', 'monospace'],
      },
    },
  },
  plugins: [require('@tailwindcss/forms')],
}

export default config
