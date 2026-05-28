'use client'

import Link from 'next/link'
import { useState } from 'react'
import { Menu, X, Zap } from 'lucide-react'
import { navLinks } from '@/lang/zh-TW'

export default function Navbar() {
  const [mobileOpen, setMobileOpen] = useState(false)

  return (
    <nav className="fixed top-0 left-0 right-0 z-50 px-4 py-4">
      <div className="max-w-7xl mx-auto">
        <div className="glass-nav flex items-center justify-between px-5 py-3 rounded-2xl">
          <Link href="/" className="flex items-center gap-3 group">
            <div className="icon-gradient-box group-hover:shadow-glow transition-shadow">
              <Zap size={18} className="text-prism-purple" />
            </div>
            <span className="font-display font-bold text-lg text-text-primary tracking-tight">
              x<span className="text-gradient-prism">402</span>
              <span className="text-text-muted font-normal text-sm ml-1.5">Network</span>
            </span>
          </Link>

          <div className="hidden md:flex items-center gap-0.5">
            {navLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="px-4 py-2 rounded-xl text-sm font-medium text-text-secondary hover:text-text-primary hover:bg-bg-soft transition-all"
              >
                {link.label}
              </Link>
            ))}
          </div>

          <div className="hidden md:flex items-center gap-3">
            <Link href="/login" className="btn-ghost px-4 py-2.5 text-sm">
              登入
            </Link>
            <button type="button" className="btn-primary px-5 py-2.5 text-sm flex items-center gap-2">
              <span className="pulse-dot" style={{ width: 6, height: 6 }} />
              連接錢包
            </button>
          </div>

          <button
            type="button"
            className="md:hidden text-text-secondary hover:text-text-primary p-2 rounded-xl hover:bg-bg-soft"
            onClick={() => setMobileOpen(!mobileOpen)}
            aria-label="Toggle menu"
          >
            {mobileOpen ? <X size={22} /> : <Menu size={22} />}
          </button>
        </div>

        {mobileOpen && (
          <div className="glass-nav mt-3 rounded-2xl px-4 py-5 md:hidden shadow-card">
            <div className="flex flex-col gap-1">
              {navLinks.map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  className="px-4 py-3 rounded-xl text-sm font-medium text-text-secondary hover:text-text-primary hover:bg-bg-soft"
                  onClick={() => setMobileOpen(false)}
                >
                  {link.label}
                </Link>
              ))}
              <div className="pt-4 mt-2 border-t border-border-dim flex flex-col gap-2">
                <Link href="/login" className="btn-ghost px-4 py-3 text-sm text-center">
                  登入
                </Link>
                <button type="button" className="btn-primary px-4 py-3 text-sm">
                  連接錢包
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </nav>
  )
}
