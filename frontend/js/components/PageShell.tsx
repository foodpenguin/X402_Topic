import Navbar from '@/js/components/Navbar'
import Footer from '@/js/components/Footer'

export default function PageShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-mesh-light text-text-primary">
      <Navbar />
      {children}
      <Footer />
    </div>
  )
}
