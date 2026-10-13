/**
 * 由地址決定顏色的圓形標記，幫助使用者一眼分辨不同地址（不代表任何身分或信任）。
 */
const PALETTE = ['#EA580C', '#0EA5E9', '#10B981', '#8B5CF6', '#F59E0B', '#EC4899', '#14B8A6', '#6366F1']

function hueIndex(address: string, salt: number): number {
  const hex = address.toLowerCase().replace(/^0x/, '')
  let acc = salt
  for (let i = 0; i < hex.length; i++) acc = (acc * 31 + hex.charCodeAt(i)) >>> 0
  return acc % PALETTE.length
}

export default function AddressAvatar({ address, size = 24 }: { address: string; size?: number }) {
  const a = PALETTE[hueIndex(address, 7)]
  const b = PALETTE[hueIndex(address, 13)]
  return (
    <span
      aria-hidden
      className="inline-block shrink-0 rounded-full ring-1 ring-black/5"
      style={{ width: size, height: size, background: `conic-gradient(from 210deg, ${a}, ${b}, ${a})` }}
    />
  )
}
