'use client'

import { useEffect, useState } from 'react'

/** 頁面捲離頂端超過 threshold（px）時回傳 true；頂部列據此切換成浮動列（STYLE_DESIGN §8）。 */
export function useStuck(threshold = 24): boolean {
  const [stuck, setStuck] = useState(false)
  useEffect(() => {
    const onScroll = () => setStuck(window.scrollY > threshold)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [threshold])
  return stuck
}
