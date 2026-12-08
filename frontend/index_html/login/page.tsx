'use client'

import { t } from '@/libs/i18n'
import Link from 'next/link'
import BrandMark from '@/js/components/brand/BrandMark'
import LoginActions from '@/js/components/login/LoginActions'

export default function LoginPage() {
  return (
    <>
      <div className="page flex justify-center py-16 md:py-24">
        <div className="card w-full max-w-sm p-8">
          <BrandMark size="lg" />
          <h1 className="mt-6 text-xl font-extrabold tracking-tight text-ink">{t("登入")}</h1>
          <p className="mt-1 text-sm text-text-secondary">
            {t("使用瀏覽器錢包，或以 Email 建立內建錢包。登入只用來取得錢包地址，之後每一筆操作都由你逐次簽名。")}</p>
          <div className="mt-6">
            <LoginActions />
          </div>
          <p className="mt-2 text-center text-xs text-text-muted">
            <Link href="/dashboard" className="link">
              {t("想先看看？可以不連錢包，唯讀查看任何地址。")}
            </Link>
          </p>
        </div>
      </div>
    </>
  )
}
