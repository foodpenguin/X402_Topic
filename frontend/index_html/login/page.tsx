import Link from 'next/link'
import PageShell from '@/js/components/PageShell'
import BrandMark from '@/js/components/BrandMark'
import LoginActions from '@/js/components/login/LoginActions'

export default function LoginPage() {
  return (
    <PageShell>
      <div className="page flex justify-center py-16 md:py-24">
        <div className="card w-full max-w-sm p-8">
          <BrandMark size="lg" />
          <h1 className="mt-6 text-xl font-semibold tracking-tight text-ink">連接錢包</h1>
          <p className="mt-1 text-sm text-text-secondary">
            使用瀏覽器錢包，或以 Email 建立內建錢包。登入只用來取得錢包地址，之後每一筆操作都由你逐次簽名。
          </p>
          <div className="mt-6">
            <LoginActions />
          </div>
          <p className="mt-2 text-center text-xs text-text-muted">
            還不確定？先
            <Link href="/dashboard" className="link mx-1">
              唯讀檢視
            </Link>
            任何地址的資料。
          </p>
        </div>
      </div>
    </PageShell>
  )
}
