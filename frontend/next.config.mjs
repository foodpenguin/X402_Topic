/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  eslint: {
    ignoreDuringBuilds: true,
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  // 「關於本計畫」與「更新紀錄」移入文件區（2026-10-22）；舊網址永久轉址
  async redirects() {
    return [
      { source: '/about', destination: '/docs/about', permanent: true },
      { source: '/blog', destination: '/docs/changelog', permanent: true },
    ]
  },
  transpilePackages: ['@privy-io/react-auth'],
}

export default nextConfig
