import { t } from '@/libs/i18n'
/**
 * 品牌圖示的預留位置。
 *
 * 正式圖示尚未設計：這裡只放一個中性的方框，尺寸與圓角就是正式圖示的版位。
 * 換成正式圖示時只需改這個檔案（例如改為 <img src="/brand/icon.svg" …> 或內嵌 SVG），
 * 導覽列、側邊欄、登入頁與頁尾會一起更新。
 */
export default function BrandIcon({ size = 28 }: { size?: number }) {
  return (
    <span
      className="brand-icon-slot inline-block shrink-0"
      style={{ width: size, height: size }}
      role="img"
      aria-label={t("Settle402 圖示（預留）")}
      data-placeholder="brand-icon"
    />
  )
}
