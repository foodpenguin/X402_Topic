/** 把文字存成檔案（在瀏覽器本機產生，不經過任何伺服器）。 */
export function saveTextFile(filename: string, text: string, type = 'application/json'): void {
  const blob = new Blob([text], { type })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

/** 讀入使用者選的文字檔；太大的檔案（>1 MB）直接拒絕，不讀進記憶體 */
export async function readTextFile(file: File, maxBytes = 1_000_000): Promise<string> {
  if (file.size > maxBytes) throw new Error('file too large')
  return file.text()
}
