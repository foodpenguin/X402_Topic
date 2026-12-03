import BrandIcon from '@/js/components/brand/BrandIcon'
import { brand } from '@/lang/zh-TW'

/** 品牌標誌：圖示＋產品名稱；`withTagline` 時在名稱下方加上中文副標。 */
export default function BrandMark({
  size = 'md',
  withTagline = false,
  iconOnly = false,
}: {
  size?: 'md' | 'lg'
  withTagline?: boolean
  iconOnly?: boolean
}) {
  const icon = size === 'lg' ? 32 : 28
  return (
    <span className="inline-flex items-center gap-2.5">
      <BrandIcon size={icon} decorative={!iconOnly} />
      {!iconOnly && (
        <span className="flex min-w-0 flex-col leading-tight">
          <span className={`font-semibold tracking-tight text-ink ${size === 'lg' ? 'text-lg' : 'text-[0.95rem]'}`}>{brand.name}</span>
          {withTagline && <span className="truncate text-2xs text-text-muted">{brand.tagline}</span>}
        </span>
      )}
    </span>
  )
}
