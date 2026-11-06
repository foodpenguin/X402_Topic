'use client'

import { t, tc, tn } from '@/libs/i18n'
import Link from 'next/link'
import BrandMark from '@/js/components/brand/BrandMark'
import LoginActions from '@/js/components/login/LoginActions'

export default function LoginPage() {
  return (
    <>
      <div className="page flex justify-center py-16 md:py-24">
        <div className="card w-full max-w-sm p-8">
          <BrandMark size="lg" />
          <h1 className="mt-6 text-xl font-extrabold tracking-tight text-ink">{t("連接錢包")}</h1>
          <p className="mt-1 text-sm text-text-secondary">
            {t("使用瀏覽器錢包，或以 Email 建立內建錢包。登入只用來取得錢包地址，之後每一筆操作都由你逐次簽名。")}</p>
          <div className="mt-6">
            <LoginActions />
          </div>
          <p className="mt-2 text-center text-xs text-text-muted">
            {tn(
              "還不確定？先{0}任何地址的資料。",
              <Link href="/dashboard" className="link mx-1">
                {tc('inline', "唯讀檢視")}
              </Link>
            )}
          </p>
        </div>
      </div>
    </>
  )
}
