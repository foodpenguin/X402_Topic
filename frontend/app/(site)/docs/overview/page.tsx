import type { Metadata } from 'next'
import Page from '@/index_html/docs/overview/page'

// 伺服器端輸出的分頁標題（繁體中文）；使用者切換語言後由 DocsLayout 依目前語言改寫
export const metadata: Metadata = { title: '認識 Settle402 · Settle402' }

// 頁面是 client component（隨語言切換重繪）；由伺服器元件包一層，路由才會靜態預先產生
export default function Route() {
  return <Page />
}
