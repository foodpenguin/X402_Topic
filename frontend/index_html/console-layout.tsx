import ConsoleShell from '@/js/components/console/ConsoleShell'

/** 主控台版面（版面圖鑑 N01 左側固定導覽，手機為 N07 抽屜）：帳戶、資金與供應商功能。 */
export default function ConsoleLayout({ children }: { children: React.ReactNode }) {
  return <ConsoleShell>{children}</ConsoleShell>
}
