/**
 * Settle402 品牌圖示（等角方塊與 402 數字）。
 *
 * 圖檔是 public/brand/logo.svg（由官方 Illustrator 輸出清理而來：移除隱藏圖層、樣式改為屬性，viewBox 已裁到內容邊界，寬高比約 0.875）。
 * 以 <img> 載入：SVG 向量不需要 next/image 的最佳化，也不會失真。
 * 與品牌名稱並排時圖示只是裝飾（`decorative`，alt 為空並隱藏於輔助技術）；單獨出現（如收合的側邊欄）時
 * 要提供名稱 "Settle402"。`size` 是圖示的寬高（px），圖形在方框內等比例置中。
 */
export default function BrandIcon({ size = 28, decorative = false }: { size?: number; decorative?: boolean }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/brand/logo.svg"
      alt={decorative ? '' : 'Settle402'}
      aria-hidden={decorative ? true : undefined}
      width={size}
      height={size}
      // Tailwind preflight 會把 img 的 height 設為 auto；這裡明確指定，圖形在方框內等比例置中
      style={{ width: size, height: size }}
      className="inline-block shrink-0 object-contain"
      draggable={false}
    />
  )
}
