'use client'

import Link from 'next/link'
import { useState } from 'react'
import { Menu, X, Zap } from 'lucide-react'

const navLinks = [
  { href: '/', label: '首頁' },
  { href: '/providers', label: '供應商列表' },
  { href: '/docs', label: '文件' },
  { href: '/dashboard', label: '儀表板' },
]

export default function Navbar() {
  const [mobileOpen, setMobileOpen] = useState(false)

  return (
    <nav className="fixed top-0 left-0 right-0 z-50 px-4 py-3">
      <div className="max-w-7xl mx-auto">
        <div
          className="flex items-center justify-between px-5 py-3 rounded-xl"
          style={{
            background: 'rgba(11, 17, 25, 0.85)',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
            border: '1px solid rgba(30, 45, 64, 0.8)',
          }}
        >
          {/* Logo */}
          <Link href="/" className="flex items-center gap-2.5 group">
            <div
              className="w-8 h-8 rounded-lg flex items-center justify-center"
              style={{ background: 'rgba(0,212,170,0.15)', border: '1px solid rgba(0,212,170,0.3)' }}
            >
              <Zap size={16} className="text-teal-400 group-hover:text-teal-300 transition-colors" />
            </div>
            <span className="font-display font-bold text-lg text-text-primary tracking-tight">
              x<span className="text-teal-400">402</span>
              <span className="text-text-secondary font-normal text-sm ml-1">Network</span>
            </span>
          </Link>

          {/* Desktop Nav */}
          <div className="hidden md:flex items-center gap-1">
            {navLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="px-4 py-2 rounded-lg text-sm text-text-secondary hover:text-text-primary hover:bg-white/5 transition-all duration-150"
              >
                {link.label}
              </Link>
            ))}
          </div>

          {/* CTA Buttons */}
          <div className="hidden md:flex items-center gap-3">
            <Link
              href="/login"
              className="btn-outline px-4 py-2 text-sm"
            >
              登入
            </Link>
            <button className="btn-teal px-4 py-2 text-sm flex items-center gap-2">
              <span className="pulse-dot" style={{ width: 6, height: 6 }} />
              連接錢包
            </button>
          </div>

          {/* Mobile hamburger */}
          <button
            className="md:hidden text-text-secondary hover:text-text-primary p-1"
            onClick={() => setMobileOpen(!mobileOpen)}
            aria-label="Toggle menu"
          >
            {mobileOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>

        {/* Mobile Menu */}
        {mobileOpen && (
          <div
            className="mt-2 rounded-xl px-4 py-4 md:hidden"
            style={{
              background: 'rgba(11, 17, 25, 0.95)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(30, 45, 64, 0.8)',
            }}
          >
            <div className="flex flex-col gap-1">
              {navLinks.map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  className="px-3 py-2.5 rounded-lg text-sm text-text-secondary hover:text-text-primary hover:bg-white/5 transition-all"
                  onClick={() => setMobileOpen(false)}
                >
                  {link.label}
                </Link>
              ))}
              <div className="pt-3 border-t border-border-dim mt-2 flex flex-col gap-2">
                <Link href="/login" className="btn-ghost px-4 py-2.5 text-sm text-center">
                  登入
                </Link>
                <button className="btn-teal px-4 py-2.5 text-sm">連接錢包</button>
              </div>
            </div>
          </div>
        )}
      </div>
    </nav>
  )
}
