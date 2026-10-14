import PageShell from '@/js/components/PageShell'

/** 官網版面（版面圖鑑 N02 頂部導覽）：首頁、供應商目錄、文件、更新紀錄、關於本計畫、登入。 */
export default function SiteLayout({ children }: { children: React.ReactNode }) {
  return <PageShell>{children}</PageShell>
}
