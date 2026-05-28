import PageShell from '@/js/components/PageShell'
import PageHeader from '@/js/components/PageHeader'
import { pageMeta } from '@/lang/pages'
import { mockProviders } from '@/js/data/providers'

export default function ProvidersPage() {
  const meta = pageMeta.providers

  return (
    <PageShell>
      {/* 修正第14行：title 恢復為純字串，完美對齊其他頁面設計並解決紅線錯誤 */}
      <PageHeader 
        eyebrow="生態系統" 
        title={meta.title} 
        description={meta.description} 
      />

      {/* 供應商矩陣區塊 */}
      <section className="px-6 pb-24 -mt-4">
        <div className="max-w-6xl mx-auto">
          
          {/* 精緻簡約的卡片矩陣 */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {mockProviders.map((p) => (
              <div 
                key={p.name} 
                className="group relative bg-white/60 backdrop-blur-md rounded-xl p-6 
                           border border-gray-100 hover:border-amber-500/20 hover:bg-white
                           transition-all duration-300 ease-out flex flex-col justify-between min-h-[180px]"
              >
                {/* 上半部：類別、名稱與精緻狀態 */}
                <div>
                  <div className="flex justify-between items-start mb-3">
                    {/* 灰字小標，略帶字距 */}
                    <span className="text-[11px] uppercase tracking-widest text-gray-400 font-semibold">
                      {p.category}
                    </span>
                    
                    {/* 狀態點：運行中使用精緻綠色調 (emerald)，審核中使用低調灰 */}
                    {p.status === 'active' ? (
                      <span className="inline-flex items-center gap-1.5 text-xs text-emerald-600 font-medium bg-emerald-50/60 px-2.5 py-0.5 rounded-md">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        運行中
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-xs text-gray-400 font-medium bg-gray-50 px-2.5 py-0.5 rounded-md">
                        <span className="w-1.5 h-1.5 rounded-full bg-gray-300" />
                        審核中
                      </span>
                    )}
                  </div>

                  {/* 標題：纖細優雅的字體，Hover 時輕微變色 */}
                  <h3 className="text-lg font-medium text-gray-900 tracking-tight group-hover:text-amber-600 transition-colors duration-300">
                    {p.name}
                  </h3>
                </div>

                {/* 下半部：計費與區塊鏈 */}
                <div className="mt-8 pt-4 border-t border-gray-50 flex items-center justify-between">
                  <div>
                    <span className="text-[11px] text-gray-400 block mb-0.5">單次調用</span>
                    <span className="font-mono text-base font-semibold text-gray-800">
                      {p.price}
                    </span>
                  </div>

                  {/* 鏈名稱：極簡的白底細線外框 */}
                  <span className="font-mono text-xs text-gray-500 bg-gray-50/80 border border-gray-200/60 px-2.5 py-1 rounded-md">
                    {p.chain}
                  </span>
                </div>
              </div>
            ))}
          </div>

        </div>
      </section>
    </PageShell>
  )
}