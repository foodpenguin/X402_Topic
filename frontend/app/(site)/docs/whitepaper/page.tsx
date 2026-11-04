import Page from '@/index_html/docs/whitepaper/page'

// 頁面是 client component（隨語言切換重繪）；由伺服器元件包一層，路由才會靜態預先產生
export default function Route() {
  return <Page />
}
