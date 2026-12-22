import { useEffect, useState } from 'react'
import { LoaderCircle, PanelsTopLeft } from 'lucide-react'
import i18n from 'i18next'
import { useTranslation } from 'react-i18next'
import { board } from '../wishboardBridge'
import en from '../i18n/locales/wishboard.en.json'
import zh from '../i18n/locales/wishboard.zh.json'
import './wishboard.css'

export { WishboardView as View } from './WishboardView'

i18n.addResourceBundle('en', 'translation', en, true)
i18n.addResourceBundle('zh', 'translation', zh, true)

export function Tab({ active, onClick }: { active: boolean; onClick: () => void }) {
  const { t } = useTranslation()
  const [boardRunning, setBoardRunning] = useState(false)
  useEffect(() => {
    void board.get().then(value => setBoardRunning(Boolean(value.build?.running))).catch(() => {})
    return board.onChanged(value => setBoardRunning(Boolean(value.build?.running)))
  }, [])

  return (
    <button onClick={onClick}
      aria-label={t(boardRunning ? 'wishboard.buildInProgress' : 'titleBar.wishboard')}
      title={t(boardRunning ? 'wishboard.buildInProgress' : 'titleBar.wishboard')}
      className={`flex items-center gap-1.5 px-4 py-1.5 rounded-full text-xs font-extrabold transition-colors ${
        active ? 'bg-text text-white' : 'text-text hover:bg-[#DCD0C0]'}`}>
      {boardRunning ? <LoaderCircle className="w-3.5 h-3.5 animate-spin" strokeWidth={2.5} /> : <PanelsTopLeft className="w-3.5 h-3.5" strokeWidth={2.5} />}{t('titleBar.wishboard')}
    </button>
  )
}
