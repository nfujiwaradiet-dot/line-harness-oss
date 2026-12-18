'use client'

// 動画ページ（フォーク独自）: いつでも見られる動画の設定と、視聴の数字
// 一覧 → ?id= で設定・数字の画面

import { Suspense, useCallback, useEffect, useState } from 'react'
import { useSearchParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import Header from '@/components/layout/header'
import { api } from '@/lib/api'
import { videoPageApi, type VideoPage, type VideoPageAnalytics, type VideoPageInput } from '@/lib/video-pages-api'

const STATUS_LABEL: Record<VideoPage['status'], string> = {
  draft: '下書き（見られない）', active: '公開中', archived: '終了',
}

function fmt(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

/** "25:47" や "1:02:03" や "1547" を秒にする。空なら null */
function parseTime(v: string): number | null | 'bad' {
  const t = v.trim()
  if (!t) return null
  const parts = t.split(':').map((x) => Number(x))
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 'bad'
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

function pct(part: number, whole: number): string {
  if (!whole) return '0%'
  return `${Math.round((part / whole) * 100)}%`
}

function fmtDate(s: string | null): string {
  if (!s) return '—'
  const d = new Date(/([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}+09:00`)
  return d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

const field = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm'
const label = 'block text-sm font-medium text-gray-700 mb-1'
const help = 'mt-1 text-xs text-gray-500'

function ListView() {
  const [items, setItems] = useState<VideoPage[]>([])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    videoPageApi.list().then((r) => setItems(r.data)).catch((e) => setError(String(e)))
  }, [])
  return (
    <>
      <Header
        title="動画ページ"
        description="いつでも見られる動画（倍速OK・早送り不可・一人ずつの期限・決まった位置で申し込みボタン）"
        action={<Link href="/video-pages?id=new" className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700">＋ 新しい動画ページ</Link>}
      />
      <div className="p-6 max-w-5xl mx-auto space-y-3">
        {error && <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">{error}</div>}
        {items.length === 0 && !error && (
          <div className="bg-white rounded-lg border border-gray-200 p-10 text-center text-gray-500">まだありません</div>
        )}
        {items.map((v) => (
          <Link key={v.id} href={`/video-pages?id=${v.id}`} className="block bg-white rounded-xl border border-gray-200 p-5 hover:border-blue-300">
            <div className="flex justify-between gap-3">
              <span className="font-bold text-gray-900">{v.title}</span>
              <span className="text-xs text-gray-500">{STATUS_LABEL[v.status]}</span>
            </div>
            <div className="mt-2 text-sm text-gray-600">
              長さ {fmt(v.duration_seconds)} ・ 期限 {v.expire_hours ? `${v.expire_hours}時間` : 'なし'} ・ ボタン {v.cta_at_seconds !== null ? `${fmt(v.cta_at_seconds)}から` : 'なし'}
            </div>
          </Link>
        ))}
      </div>
    </>
  )
}

function EditView({ id }: { id: string }) {
  const router = useRouter()
  const isNew = id === 'new'
  const [data, setData] = useState<VideoPageAnalytics | null>(null)
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string }>>([])
  const [scenarios, setScenarios] = useState<Array<{ id: string; name: string }>>([])
  const [form, setForm] = useState({
    title: '', slug: '', status: 'draft' as VideoPage['status'], accountId: '', videoPrefix: '',
    duration: '', expireHours: '72', startScenarioId: '', ctaAt: '', ctaLabel: '個別相談のお申し込みはこちら',
    ctaUrl: '', expiredMessage: 'この動画の公開期間は終了しました。',
  })
  const [msg, setMsg] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const [acc, sc] = await Promise.all([api.lineAccounts.list(), api.scenarios.list()])
    if (acc.success) setAccounts(acc.data.map((a) => ({ id: a.id, name: a.name })))
    if (sc.success) setScenarios(sc.data.map((s) => ({ id: s.id, name: s.name })))
    if (isNew) return
    const r = await videoPageApi.analytics(id)
    setData(r.data)
    const p = r.data.page
    setForm({
      title: p.title, slug: p.slug, status: p.status, accountId: p.account_id ?? '', videoPrefix: p.video_prefix ?? '',
      duration: p.duration_seconds ? fmt(p.duration_seconds) : '', expireHours: p.expire_hours?.toString() ?? '',
      startScenarioId: p.start_scenario_id ?? '', ctaAt: p.cta_at_seconds !== null ? fmt(p.cta_at_seconds) : '',
      ctaLabel: p.cta_label ?? '', ctaUrl: p.cta_url ?? '', expiredMessage: p.expired_message ?? '',
    })
  }, [id, isNew])

  useEffect(() => { load().catch((e) => setMsg(String(e))) }, [load])

  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })

  async function save() {
    setMsg(null)
    const duration = parseTime(form.duration)
    const ctaAt = parseTime(form.ctaAt)
    if (duration === 'bad' || ctaAt === 'bad') return setMsg('時間は「25:47」のように 分:秒 で入れてください')
    const input: VideoPageInput = {
      title: form.title, slug: form.slug, status: form.status, accountId: form.accountId || null,
      videoPrefix: form.videoPrefix || null, durationSeconds: duration ?? 0,
      expireHours: form.expireHours.trim() ? Number(form.expireHours) : null,
      startScenarioId: form.startScenarioId || null, ctaAtSeconds: ctaAt,
      ctaLabel: form.ctaLabel || null, ctaUrl: form.ctaUrl || null, expiredMessage: form.expiredMessage || null,
    }
    setSaving(true)
    try {
      if (isNew) {
        const r = await videoPageApi.create(input)
        router.replace(`/video-pages?id=${r.data.id}`)
      } else {
        await videoPageApi.update(id, input)
        await load()
        setMsg('保存しました')
      }
    } catch (e) {
      setMsg(`保存できませんでした（${String(e)}）。英数字の名前がほかと重なっていないか、URLが https:// で始まっているか確認してください`)
    } finally {
      setSaving(false)
    }
  }

  const s = data?.stats
  const dur = data?.page.duration_seconds ?? 0
  return (
    <>
      <Header title={isNew ? '新しい動画ページ' : form.title || '動画ページ'} description="設定と、視聴の数字" />
      <div className="p-6 max-w-5xl mx-auto space-y-6">
        <Link href="/video-pages" className="text-sm text-blue-600">← 一覧へ</Link>

        {!isNew && data && (
          <section className="bg-white rounded-xl border border-gray-200 p-5 space-y-4">
            <h2 className="font-bold text-gray-900">視聴の数字</h2>
            {data.shareUrl && (
              <div className="text-sm">
                <div className="text-gray-600 mb-1">LINEに貼るリンク</div>
                <code className="block break-all rounded bg-gray-50 p-2 text-xs">{data.shareUrl}</code>
              </div>
            )}
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3 text-sm">
              <Stat name="見た人数" value={`${s?.viewers ?? 0}人`} />
              <Stat name="平均でどこまで見たか" value={`${fmt(s?.avg_max_position ?? 0)}（${pct(s?.avg_max_position ?? 0, dur)}）`} />
              <Stat name="平均の再生時間" value={`${fmt(s?.avg_watched_seconds ?? 0)}`} sub="倍速で見ると短くなります" />
              <Stat name="ボタンの位置まで見た人" value={`${s?.reached_cta ?? 0}人`} sub={pct(s?.reached_cta ?? 0, s?.viewers ?? 0)} />
              <Stat name="ボタンを押した人" value={`${s?.cta_clicks ?? 0}人`} sub={pct(s?.cta_clicks ?? 0, s?.viewers ?? 0)} />
              <Stat name="最後まで見た人" value={`${s?.completed ?? 0}人`} sub={pct(s?.completed ?? 0, s?.viewers ?? 0)} />
            </div>
            <div>
              <div className="text-sm text-gray-600 mb-2">どこまで見たか（全体の何％まで）</div>
              <div className="space-y-1">
                {Array.from({ length: 11 }, (_, i) => i * 10).map((p) => {
                  const n = data.dropoff.find((d) => d.percent === p)?.viewers ?? 0
                  const max = Math.max(1, ...data.dropoff.map((d) => d.viewers))
                  return (
                    <div key={p} className="flex items-center gap-2 text-xs">
                      <span className="w-16 text-right text-gray-500">{p === 100 ? '最後まで' : `${p}〜${p + 9}%`}</span>
                      <div className="flex-1 bg-gray-100 rounded h-4"><div className="bg-green-500 h-4 rounded" style={{ width: `${(n / max) * 100}%` }} /></div>
                      <span className="w-10 text-gray-700">{n}人</span>
                    </div>
                  )
                })}
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead><tr className="text-left text-gray-500 border-b">
                  <th className="py-2 pr-2">名前</th><th className="pr-2">初めて開いた</th><th className="pr-2">開いた回数</th>
                  <th className="pr-2">どこまで見たか</th><th className="pr-2">再生時間</th><th>ボタン</th>
                </tr></thead>
                <tbody>
                  {data.viewers.map((v) => (
                    <tr key={v.friend_id} className="border-b border-gray-100">
                      <td className="py-2 pr-2">{v.friend_name ?? '—'}</td>
                      <td className="pr-2">{fmtDate(v.first_opened_at)}</td>
                      <td className="pr-2">{v.open_count}回</td>
                      <td className="pr-2">{fmt(v.max_position_seconds)}（{pct(v.max_position_seconds, dur)}）</td>
                      <td className="pr-2">{fmt(v.watched_seconds)}</td>
                      <td>{v.cta_clicked_at ? `押した ${fmtDate(v.cta_clicked_at)}` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        <section className="bg-white rounded-xl border border-gray-200 p-5 space-y-4">
          <h2 className="font-bold text-gray-900">設定</h2>
          <div><label className={label}>タイトル（画面の上に出ます）</label><input className={field} value={form.title} onChange={set('title')} /></div>
          <div><label className={label}>英数字の名前</label><input className={field} value={form.slug} onChange={set('slug')} placeholder="launch" />
            <p className={help}>リンクに入ります。小文字の英数字とハイフンだけ</p></div>
          <div className="grid md:grid-cols-2 gap-4">
            <div><label className={label}>状態</label>
              <select className={field} value={form.status} onChange={set('status')}>
                {(['draft', 'active', 'archived'] as const).map((k) => <option key={k} value={k}>{STATUS_LABEL[k]}</option>)}
              </select></div>
            <div><label className={label}>アカウント</label>
              <select className={field} value={form.accountId} onChange={set('accountId')}>
                <option value="">（指定なし）</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select></div>
          </div>
          <div className="grid md:grid-cols-2 gap-4">
            <div><label className={label}>動画の保存場所</label><input className={field} value={form.videoPrefix} onChange={set('videoPrefix')} placeholder="video-pages/launch" /></div>
            <div><label className={label}>動画の長さ（分:秒）</label><input className={field} value={form.duration} onChange={set('duration')} placeholder="27:32" /></div>
          </div>
          <div className="grid md:grid-cols-2 gap-4">
            <div><label className={label}>見られる時間（時間）</label><input className={field} value={form.expireHours} onChange={set('expireHours')} placeholder="72" />
              <p className={help}>72 = 3日間。空にすると期限なし</p></div>
            <div><label className={label}>期限の数え始め</label>
              <select className={field} value={form.startScenarioId} onChange={set('startScenarioId')}>
                <option value="">初めて動画を開いた時</option>
                {scenarios.map((sc) => <option key={sc.id} value={sc.id}>シナリオ「{sc.name}」に入った時</option>)}
              </select>
              <p className={help}>シナリオに入っていない人は、初めて開いた時から数えます</p></div>
          </div>
          <div className="grid md:grid-cols-2 gap-4">
            <div><label className={label}>申し込みボタンを出す位置（分:秒）</label><input className={field} value={form.ctaAt} onChange={set('ctaAt')} placeholder="25:47" />
              <p className={help}>ここまで見た人にだけボタンが出ます。空にするとボタンなし</p></div>
            <div><label className={label}>ボタンの文字</label><input className={field} value={form.ctaLabel} onChange={set('ctaLabel')} /></div>
          </div>
          <div><label className={label}>ボタンを押した時に開くページ（https://〜）</label><input className={field} value={form.ctaUrl} onChange={set('ctaUrl')} /></div>
          <div><label className={label}>期限が過ぎた人に出す文</label><textarea className={field} rows={3} value={form.expiredMessage} onChange={set('expiredMessage')} /></div>
          {msg && <div className="text-sm text-gray-700">{msg}</div>}
          <button disabled={saving} onClick={() => void save()} className="px-5 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50">
            {saving ? '保存中…' : '保存する'}
          </button>
        </section>
      </div>
    </>
  )
}

function Stat({ name, value, sub }: { name: string; value: string; sub?: string }) {
  return (
    <div className="rounded-lg bg-gray-50 p-3">
      <div className="text-gray-500 text-xs">{name}</div>
      <div className="text-lg font-bold text-gray-900">{value}</div>
      {sub && <div className="text-xs text-gray-500">{sub}</div>}
    </div>
  )
}

function Inner() {
  const id = useSearchParams().get('id')
  return id ? <EditView id={id} /> : <ListView />
}

export default function VideoPagesPage() {
  return (
    <Suspense fallback={null}>
      <Inner />
    </Suspense>
  )
}
