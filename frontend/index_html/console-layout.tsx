import ConsoleShell from '@/js/components/console/ConsoleShell'

/** 主控台版面（左側固定導覽，手機為抽屜）：帳戶、資金與供應商功能。 */
export default function ConsoleLayout({ children }: { children: React.ReactNode }) {
  return <ConsoleShell>{children}</ConsoleShell>
}
