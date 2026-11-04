/**
 * 由地址決定的 8-bit 像素圖示（5×5、左右對稱），幫助使用者一眼分辨不同地址；不代表任何身分或信任。
 * 風格參考 CodeMyUI「8-Bit Social Icons and Buttons」，圖形由程式依地址產生，不使用外部圖檔。
 */

// 前景／底色成對，皆取自焙火色票（STYLE_DESIGN §5）
const PALETTE: [string, string][] = [
  ['#FA8112', '#FDEBD3'], // 烘焙橘
  ['#4E220F', '#F5E7C6'], // 深烘焙棕
  ['#5E6B2A', '#E9EBD9'], // 橄欖（鼠尾草深色）
  ['#9D6638', '#FCEBC2'], // 焦糖
  ['#D4621A', '#F9DECF'], // 焦橙
  ['#3D5A73', '#E2E9EC'], // 灰藍
]

/** FNV-1a：同一個地址永遠得到同一串位元 */
function hash(address: string): number {
  let h = 0x811c9dc5
  for (const ch of address.toLowerCase().replace(/^0x/, '')) {
    h ^= ch.charCodeAt(0)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

/** 5×5 格子：左三欄由雜湊決定，右兩欄鏡像；太稀疏時補上中線 */
function cells(address: string): { x: number; y: number }[] {
  const h = hash(address)
  const out: { x: number; y: number }[] = []
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if ((h >>> (y * 3 + x)) & 1) {
        out.push({ x, y })
        if (x < 2) out.push({ x: 4 - x, y })
      }
    }
  }
  if (out.length < 7) for (let y = 1; y < 4; y++) out.push({ x: 2, y })
  return out
}

export default function AddressAvatar({ address, size = 24 }: { address: string; size?: number }) {
  const h = hash(`${address}:color`)
  const [fg, bg] = PALETTE[h % PALETTE.length]
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 7 7"
      shapeRendering="crispEdges"
      className="inline-block shrink-0 rounded-[22%]"
      style={{ background: bg }}
    >
      {cells(address).map(({ x, y }) => (
        <rect key={`${x}-${y}`} x={x + 1} y={y + 1} width={1} height={1} fill={fg} />
      ))}
    </svg>
  )
}
