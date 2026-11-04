'use client'
import { t } from '@/libs/i18n'

/**
 * 資金操作的送出按鈕：進行中改成像素進度條（顯示目前步驟），完成時播放一次成功動畫
 * （入金是投幣翻轉，其餘是像素迸發）。狀態文字仍以 FlowSteps 為準，動畫只是回饋。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CoinFlip, PixelBurst, PixelProgress } from '@/js/components/ui/Motion'
import type { FlowStatus, FlowStep } from '@/libs/hooks/useTxFlow'

type Props = {
  status: FlowStatus
  steps: FlowStep[]
  onClick: () => void
  disabled?: boolean
  /** 按鈕類別，預設主要按鈕 */
  className?: string
  /** 撐滿容器寬度 */
  wide?: boolean
  celebrate?: 'burst' | 'coin'
  children: ReactNode
}

export default function TxActionButton({ status, steps, onClick, disabled, className = 'btn-primary', wide, celebrate = 'burst', children }: Props) {
  const [played, setPlayed] = useState(0)
  const previous = useRef(status)

  useEffect(() => {
    if (previous.current !== 'done' && status === 'done') setPlayed((n) => n + 1)
    previous.current = status
  }, [status])

  if (status === 'running') {
    const active = steps.find((step) => step.state === 'active')
    return <PixelProgress label={active ? `${active.label}…` : t("處理中…")} className={wide ? 'w-full' : ''} />
  }

  return (
    <span className={`relative ${wide ? 'flex w-full' : 'inline-flex'}`}>
      {played > 0 && (celebrate === 'coin' ? <CoinFlip key={played} /> : <PixelBurst key={played} />)}
      <button type="button" className={`${className} ${wide ? 'w-full' : ''}`} onClick={onClick} disabled={disabled}>
        {children}
      </button>
    </span>
  )
}
