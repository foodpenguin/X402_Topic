'use client'
import { t, lazy } from '@/libs/i18n'

/**
 * 供應商商家資料的簽署與送出（註冊與質押頁用）。規則見 libs/provider-profile.ts 與 libs/provider-profile-submit.ts。
 *
 * 這個 hook 管表單、已簽好但尚未送達 Gateway 的草稿，以及「編輯」「重新送出」兩條流程：
 *   編輯    讀現行版本 → 簽 ProviderProfile（版本 = 現行 + 1）→ POST 給 Gateway
 *   重新送出 把保存的草稿原樣再 POST 一次（不重簽）
 * 新註冊的流程由頁面自己的註冊流程呼叫 signDraft（送交易之前簽名）與 sendDraft（交易確認後送出），
 * 因為交易已經上鏈後 POST 失敗不能叫使用者重簽或重送交易，所以草稿在簽名後立刻保存。
 * 簽名只在使用者的錢包產生；送出前先確認簽名還原出來的就是目前的供應商。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchProviderMerchantProfile, postProviderProfile } from '@/libs/api/provider-profile'
import type { MerchantProfile } from '@/libs/api/types'
import type { useConsole } from '@/libs/hooks/useConsole'
import { useTxFlow, useWalletSession, type FlowStepDef, type WalletSession } from '@/libs/hooks/useTxFlow'
import { FlowError, verifyDeployment } from '@/libs/onchain'
import { signatureTimestamp } from '@/libs/protocol'
import { guardTypedData } from '@/libs/typed-data-guard'
import {
  EMPTY_PROFILE_FORM,
  assertProviderProfile,
  formFromProfile,
  profileFieldLabel,
  profileProblemMessage,
  providerProfileTypedData,
  validateProfileForm,
  verifyProviderProfile,
  type ProfileContent,
  type ProfileFormValues,
  type ProfileProblem,
} from '@/libs/provider-profile'
import {
  clearDraft,
  draftSurvives,
  loadDraft,
  resolveNextVersion,
  saveDraft,
  submitDraft,
  type ProfileDraft,
  type SubmitDeps,
  type SubmitFailure,
  type SubmitResult,
} from '@/libs/provider-profile-submit'

export const PROFILE_STEPS: FlowStepDef[] = lazy(() => ([
  { key: 'check', label: t("核對目前的商家資料") },
  { key: 'sign', label: t("簽署商家資料") },
  { key: 'send', label: t("送出到 Gateway") },
]))
const RESEND_STEPS: FlowStepDef[] = lazy(() => ([{ key: 'send', label: t("重新送出到 Gateway") }]))

type ConsoleState = ReturnType<typeof useConsole>

/**
 * Gateway 現行的商家資料；沒有為 null。讀 GET /providers/{address}/profile：這個端點不依賴 Indexer 鏡像，
 * 剛註冊、鏡像還沒同步，或解質押後重新註冊（Gateway 保留舊資料）時都查得到。任何失敗都往上拋，不當成「沒有資料」。
 */
async function fetchCurrentProfile(address: string): Promise<MerchantProfile | null> {
  return (await fetchProviderMerchantProfile(address)).profile
}

const deps: SubmitDeps = {
  post: (address, body) => postProviderProfile(address, body),
  fetchCurrent: fetchCurrentProfile,
}

/** 失敗之後要告訴使用者的話（含下一步） */
export function failureText(f: SubmitFailure): string {
  switch (f.kind) {
    case 'retry':
      return t("{0} 資料已簽好並保存在這個瀏覽器，不必重簽；稍後按「重新送出」。", f.message)
    case 'invalid':
      return f.path !== '' && f.reason !== ''
        ? t("Gateway 拒絕了「{0}」：{1}", profileFieldLabel(f.path), profileProblemMessage({ path: f.path, reason: f.reason }))
        : f.message
    default:
      return f.message
  }
}

export function useProviderProfileFlow(args: {
  c: ConsoleState
  /** 這個位址在 Registry 已註冊（鏈上讀取） */
  registered: boolean
  /** Gateway 現行的商家資料（GET /providers/{address}/profile）；null 沒有；undefined 還不知道（載入中或讀取失敗） */
  current: MerchantProfile | null | undefined
  /** 資料變動後重新讀取（頁面的 refresh） */
  refresh: () => void
  /** 編輯或重新送出開始前呼叫（頁面用來清掉另一條流程的進度，同一時間只顯示一條） */
  beforeRun?: () => void
}) {
  const { c, registered, current, refresh, beforeRun } = args
  const getSession = useWalletSession()
  const flow = useTxFlow(PROFILE_STEPS)
  const chainId = c.meta?.chainId ?? null
  const address = c.address

  const [form, setFormState] = useState<ProfileFormValues>(EMPTY_PROFILE_FORM)
  const [serverProblem, setServerProblem] = useState<ProfileProblem | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [lastVersion, setLastVersion] = useState<number | null>(null)
  const [stored, setStored] = useState<ProfileDraft | null>(null)
  // Gateway 在 409 回報的應送版本：下一次簽名不低於它
  const [versionHint, setVersionHint] = useState<number | null>(null)

  // 換帳戶或換鏈：表單與狀態歸零，重新讀取保存的草稿
  useEffect(() => {
    setFormState(EMPTY_PROFILE_FORM)
    setServerProblem(null)
    setNotice(null)
    setEditing(false)
    setLastVersion(null)
    setVersionHint(null)
    setStored(chainId !== null && address ? loadDraft(chainId, address) : null)
  }, [chainId, address])

  const setForm = useCallback((values: ProfileFormValues) => {
    setFormState(values)
    setServerProblem(null)
  }, [])

  // 草稿的版本不高於 Gateway 現行版本：已經被接受或已被取代，不必再送
  useEffect(() => {
    if (stored && registered && current && stored.fields.version <= current.version) {
      clearDraft(stored.chainId, stored.address)
      setStored(null)
    }
  }, [stored, registered, current])

  /** 待送出的草稿：已註冊，而且 Gateway 還沒有這一版 */
  const pending = useMemo(() => (stored && registered ? stored : null), [stored, registered])
  const validation = useMemo(() => validateProfileForm(form), [form])
  /** 畫面上顯示的下一次簽名版本：現行 + 1（沒有為 1），不低於 Gateway 回報過的應送版本；實際簽名前會再問 Gateway 一次 */
  const nextVersion = Math.max(current ? current.version + 1 : 1, versionHint ?? 1)

  /**
   * 簽名前向 Gateway 查現行版本，回傳要簽的版本。註冊流程在送出任何交易之前呼叫它：
   * 解質押後重新註冊時 Gateway 仍保留舊資料，版本不是 1。查詢失敗時拋 ProfileVersionLookupError（不猜版本）。
   */
  const lookupNextVersion = useCallback((account: string) => resolveNextVersion(fetchCurrentProfile, account, versionHint), [versionHint])

  /** 草稿不能原樣重送時（版本、簽名、內容有問題）：丟掉草稿，把內容放回表單讓使用者修改後重簽 */
  const settleFailure = useCallback((d: ProfileDraft, f: SubmitFailure) => {
    if (draftSurvives(f)) return
    clearDraft(d.chainId, d.address)
    setStored(null)
    setFormState(formFromProfile(d.fields))
    setEditing(true)
    setServerProblem(f.kind === 'invalid' && f.path !== '' ? { path: f.path, reason: f.reason } : null)
    setNotice(f.kind === 'invalid' ? null : f.message)
    if (f.kind === 'version' && f.expected !== null) setVersionHint(f.expected)
  }, [])

  /** 送出一份草稿；成功時清掉草稿並重新讀取，失敗依分類保留或丟棄草稿 */
  const sendDraft = useCallback(
    async (d: ProfileDraft): Promise<SubmitResult> => {
      const result = await submitDraft(deps, d)
      if (result.ok) {
        clearDraft(d.chainId, d.address)
        setStored(null)
        setLastVersion(d.fields.version)
        setVersionHint(null)
        setEditing(false)
        setNotice(null)
        setServerProblem(null)
        refresh()
      } else {
        settleFailure(d, result.failure)
      }
      return result
    },
    [refresh, settleFailure]
  )

  /**
   * 請錢包簽 ProviderProfile 並立刻把簽好的資料存成草稿（之後送出失敗也不必重簽）。
   * 簽名時間用 Gateway 的 serverTime 校正；簽完先確認還原出來的就是這個錢包才存。
   */
  const signDraft = useCallback(
    async (session: WalletSession, content: ProfileContent, version: number): Promise<ProfileDraft> => {
      if (c.env.status !== 'ready') throw new FlowError(t("部署資訊尚未就緒。"))
      const meta = c.env.meta
      const fields = { provider: session.account, ...content, version, issuedAt: signatureTimestamp(meta, Date.now()) }
      const vault = meta.deployment.contracts.vault
      const signature = await session.walletClient.signTypedData({
        account: session.account,
        ...guardTypedData(providerProfileTypedData({ chainId: meta.chainId, vault, fields })),
      })
      const verified = await verifyProviderProfile({ chainId: meta.chainId, vault, fields, signature })
      if (!verified) throw new FlowError(t("錢包回傳的簽名無法驗證，沒有送出任何資料。"))
      const normalized = assertProviderProfile(fields)
      const draft: ProfileDraft = { chainId: meta.chainId, address: normalized.provider, fields: normalized, signature }
      saveDraft(draft)
      setStored(draft)
      return draft
    },
    [c.env]
  )

  /** 編輯（或第一次填寫）：簽 version = 現行 + 1，成功後送出 */
  const submit = () => {
    beforeRun?.()
    return flow.run(async (ctx) => {
      if (c.env.status !== 'ready' || !registered) throw new FlowError(t("部署資訊或供應商狀態尚未就緒。"))
      const meta = c.env.meta
      const checked = validateProfileForm(form)
      if (!checked.ok) throw new FlowError(t("商家資料還有欄位需要修正。"))
      const session = await getSession(meta.chainId)
      const version = await ctx.step('check', async () => {
        await verifyDeployment(session.publicClient, meta.chainId, meta.deployment.contracts, { registry: true })
        // 簽名前直接問 Gateway 現行版本（不用畫面上可能過期的快取）
        return lookupNextVersion(session.account)
      })
      const draft = await ctx.step('sign', () => signDraft(session, checked.content, version))
      await ctx.step('send', async () => {
        const result = await sendDraft(draft)
        if (!result.ok) throw new FlowError(failureText(result.failure))
      })
    }, PROFILE_STEPS)
  }

  /** 重新送出保存的草稿（不重簽） */
  const resubmit = () => {
    beforeRun?.()
    return flow.run(async (ctx) => {
      if (!pending) throw new FlowError(t("沒有待送出的商家資料。"))
      await ctx.step('send', async () => {
        const result = await sendDraft(pending)
        if (!result.ok) throw new FlowError(failureText(result.failure))
      })
    }, RESEND_STEPS)
  }

  const discard = () => {
    if (!stored) return
    clearDraft(stored.chainId, stored.address)
    setStored(null)
    flow.reset()
  }

  /** 開始編輯：以現行資料預填（沒有則空白） */
  const startEdit = () => {
    setFormState(current ? formFromProfile(current) : EMPTY_PROFILE_FORM)
    setServerProblem(null)
    setNotice(null)
    setEditing(true)
    flow.reset()
  }
  const cancelEdit = () => {
    setEditing(false)
    setServerProblem(null)
    setNotice(null)
  }

  return {
    flow,
    form,
    setForm,
    validation,
    nextVersion,
    serverProblem,
    notice,
    editing,
    lastVersion,
    pending,
    lookupNextVersion,
    signDraft,
    sendDraft,
    submit,
    resubmit,
    discard,
    startEdit,
    cancelEdit,
  }
}
