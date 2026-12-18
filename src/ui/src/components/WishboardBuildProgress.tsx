import { useEffect, useState } from 'react'
import { Check, LoaderCircle, AlertCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { BoardBuild } from '../../../shared/wishboard'
import { progressSilenceSeconds } from '../../../shared/buildProgress'

const elapsed = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

export function WishboardBuildProgress({ build, active, detailed = false, onDetails }: {
  build: BoardBuild
  active: boolean
  detailed?: boolean
  onDetails?: () => void
}) {
  const { t, i18n } = useTranslation()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!build.running || !active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [build.running, active, build.startedAt])
  const end = build.running ? Math.max(now, build.lastActivityAt ?? 0) : build.finishedAt
  const duration = typeof build.startedAt === 'number' && typeof end === 'number'
    ? Math.max(0, Math.floor((end - build.startedAt) / 1000)) : null
  const silence = progressSilenceSeconds(now, build.lastActivityAt ?? 0, build.running)
  const stage = build.phase === 'ready' ? 2 : build.phase === 'checking' ? 1 : 0
  const activity = build.activity ?? (build.phase === 'generating' ? 'connecting' : build.phase === 'checking' ? 'testing' : build.phase)
  return <div className="wishboard-build-panel" aria-label={t('wishboard.buildProgress')}>
    <div className="wishboard-build-status" role="status">
      {build.running ? <LoaderCircle size={17} className="animate-spin" /> : build.phase === 'ready' ? <Check size={17} /> : <AlertCircle size={17} />}
      <strong>{t('wishboard.activity.' + activity)}</strong>
    </div>
    <div className="wishboard-build-meta">
      {duration !== null && <span>{t('live.elapsed', { time: elapsed(duration) })}</span>}
      {!!build.attempt && <span>{t('wishboard.attempt', { count: build.attempt })}</span>}
      {!!build.receivedChars && <span>{t('wishboard.receivedChars', { count: build.receivedChars, value: new Intl.NumberFormat(i18n.resolvedLanguage).format(build.receivedChars) })}</span>}
    </div>
    <ol className="wishboard-build-stages" aria-label={t('wishboard.buildStages')}>
      {['generateStep', 'verifyStep', 'readyStep'].map((key, index) => <li key={key} data-complete={index < stage || build.phase === 'ready'} aria-current={build.running && index === stage ? 'step' : undefined}>
        <span aria-hidden="true">{index < stage || build.phase === 'ready' ? '✓' : '•'}</span>{t('wishboard.' + key)}
      </li>)}
    </ol>
    {silence >= 15 && <p className="wishboard-build-wait">{t('wishboard.noRecentActivity', { seconds: silence })}</p>}
    {onDetails && <button className="wishboard-build-details" onClick={onDetails}>{t('wishboard.buildDetails')}</button>}
    {detailed && Boolean(build.activities?.length) && <ol className="wishboard-build-history">
      {build.activities!.map((entry, index) => <li key={`${entry.at}-${index}`}>
        <time>{build.startedAt ? elapsed(Math.max(0, Math.floor((entry.at - build.startedAt) / 1000))) : new Date(entry.at).toLocaleTimeString(i18n.resolvedLanguage)}</time>
        <span>{t('wishboard.activity.' + entry.activity)}</span>
      </li>)}
    </ol>}
  </div>
}
