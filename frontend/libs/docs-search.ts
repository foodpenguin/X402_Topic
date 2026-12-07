/**
 * 文件站內搜尋：搜尋與排序。純函式，可直接以 node 測試。
 *
 * 索引的每一筆是文件裡的一個段落（DocSection）或一頁的開頭（標題與說明）。建立索引在瀏覽器裡做
 * （js/components/docs/DocsSearch.tsx：以目前的語言把各頁畫成靜態 HTML 再取出文字），這裡只負責比對與排序。
 *
 * 比對不分大小寫，查詢以空白分成多個詞，每個詞都要出現在「頁名＋段落標題＋內文」之中（中文不斷詞，直接以子字串比對）。
 * 排序：段落標題命中（最重）> 段落錨點 id 命中（例如 #exit）> 頁名命中 > 內文命中；整句出現在標題時另外加分；
 * 同分時依文件目錄的順序。標題的權重大到足以勝過內文多次出現同一個詞。
 */

export interface DocEntry {
  /** 連結，例如 /docs/guide#exit；頁首為 /docs/guide */
  href: string
  /** 頁名（文件目錄上的名稱） */
  page: string
  /** 段落標題；頁首為 null */
  section: string | null
  /** 內文（已去掉多餘空白） */
  text: string
  /** 文件目錄的順序，用於同分時排序 */
  order: number
}

export interface DocSnippet {
  before: string
  match: string
  after: string
}

export interface DocResult {
  entry: DocEntry
  score: number
  /** 內文中第一個命中的位置附近；只有標題命中時為 null */
  snippet: DocSnippet | null
}

const SNIPPET_RADIUS = 36

export function normalizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0)
}

function snippetOf(text: string, terms: readonly string[]): DocSnippet | null {
  const lower = text.toLowerCase()
  let best = -1
  let term = ''
  for (const t of terms) {
    const i = lower.indexOf(t)
    if (i >= 0 && (best < 0 || i < best)) {
      best = i
      term = t
    }
  }
  if (best < 0) return null
  const start = Math.max(0, best - SNIPPET_RADIUS)
  const end = Math.min(text.length, best + term.length + SNIPPET_RADIUS)
  return {
    before: (start > 0 ? '…' : '') + text.slice(start, best),
    match: text.slice(best, best + term.length),
    after: text.slice(best + term.length, end) + (end < text.length ? '…' : ''),
  }
}

export function searchDocs(entries: readonly DocEntry[], query: string, limit = 20): DocResult[] {
  const terms = normalizeQuery(query)
  if (terms.length === 0) return []
  const phrase = terms.join(' ')
  const results: DocResult[] = []
  for (const entry of entries) {
    const section = (entry.section ?? '').toLowerCase()
    const anchor = (entry.href.split('#')[1] ?? '').toLowerCase()
    const page = entry.page.toLowerCase()
    const text = entry.text.toLowerCase()
    let score = 0
    let all = true
    for (const term of terms) {
      const inSection = section.includes(term)
      const inAnchor = anchor.includes(term)
      const inPage = page.includes(term)
      const inText = text.includes(term)
      if (!inSection && !inAnchor && !inPage && !inText) {
        all = false
        break
      }
      if (inSection) score += 12
      if (inAnchor) score += 8
      if (inPage) score += 6
      if (inText) score += 1 + Math.min(3, text.split(term).length - 2)
    }
    if (!all) continue
    if (terms.length > 1 && (section.includes(phrase) || text.includes(phrase))) score += 5
    if (section.includes(phrase)) score += 4
    // 頁首（沒有段落標題）只在頁名命中時才有意義，排在該頁的段落之後
    if (entry.section === null) score -= 1
    results.push({ entry, score, snippet: snippetOf(entry.text, terms) })
  }
  results.sort((a, b) => b.score - a.score || a.entry.order - b.entry.order)
  return results.slice(0, limit)
}
