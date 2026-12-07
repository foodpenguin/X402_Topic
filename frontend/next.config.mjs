/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  eslint: {
    ignoreDuringBuilds: true,
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  // 舊網址永久轉址：「關於本計畫」移入文件區；文件區改版後，協議說明、API 參考、更新紀錄與安全審查頁已移除，
  // 轉到內容最接近的新頁面（白皮書 -> 認識 Settle402、審查 -> 測試與已知風險，其餘回文件首頁）
  async redirects() {
    return [
      { source: '/about', destination: '/docs/about', permanent: true },
      { source: '/blog', destination: '/docs', permanent: true },
      { source: '/docs/whitepaper', destination: '/docs/overview', permanent: true },
      { source: '/docs/api', destination: '/docs', permanent: true },
      { source: '/docs/changelog', destination: '/docs', permanent: true },
      { source: '/docs/audit', destination: '/docs/risks', permanent: true },
    ]
  },
  transpilePackages: ['@privy-io/react-auth'],
}

export default nextConfig
