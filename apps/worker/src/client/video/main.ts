// いつでも見られる動画ページ（フォーク独自）。?page=video&slug=<slug> で開く。
// - 倍速（1 / 1.25 / 1.5 / 2倍）はOK
// - 早送りはできない（いちばん先まで見た位置より先へは進めない。戻るのはOK）
// - 15秒ごとに再生位置をサーバーへ報告（サーバー側でも早送りの上限を守る）
// - 決まった位置まで見たら申し込みボタンが出る
// オートウェビナー（webinar/）とは別物で、そちらのコードには触らない。

declare const liff: {
  isInClient(): boolean;
  openWindow(params: { url: string; external: boolean }): void;
};

export interface VideoContext {
  idToken: string;
}

interface Cta {
  atSeconds: number;
  label: string;
  url: string | null;
}

interface VideoState {
  expired: boolean;
  title: string;
  message?: string;
  durationSeconds?: number;
  playlistUrl?: string;
  resumeAt?: number;
  maxPosition?: number;
  expiresAt?: string | null;
  cta?: Cta | null;
}

const RATES = [1, 1.25, 1.5, 2] as const;
const REPORT_MS = 15_000;
const SEEK_TOLERANCE = 1.5;

const CSS = `
.vp{max-width:720px;margin:0 auto;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;color:#222}
.vp h1{font-size:17px;margin:14px 14px 8px;line-height:1.4}
.vp-box{position:relative;background:#000}
.vp-box video{width:100%;display:block;aspect-ratio:16/9;background:#000}
.vp-start{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.35);border:0;cursor:pointer}
.vp-start span{background:#06C755;color:#fff;font-weight:700;font-size:17px;padding:14px 26px;border-radius:999px}
.vp-bar{height:6px;background:#ddd;position:relative}
.vp-bar i{position:absolute;left:0;top:0;bottom:0;display:block}
.vp-bar .seen{background:#c9e9d4}
.vp-bar .now{background:#06C755}
.vp-ctrl{display:flex;align-items:center;gap:8px;padding:10px 12px;flex-wrap:wrap}
.vp-ctrl button{border:1px solid #ccc;background:#fff;border-radius:999px;padding:7px 12px;font-size:14px;font-weight:600;color:#333}
.vp-ctrl .play{background:#333;color:#fff;border-color:#333;min-width:64px}
.vp-ctrl .rate.on{background:#06C755;color:#fff;border-color:#06C755}
.vp-time{margin-left:auto;font-size:13px;color:#666;font-variant-numeric:tabular-nums}
.vp-note{font-size:12px;color:#888;padding:0 14px}
.vp-exp{font-size:13px;color:#b45309;padding:4px 14px 0}
.vp-cta{display:block;margin:16px 14px;padding:16px;text-align:center;background:#06C755;color:#fff;font-weight:700;font-size:17px;border-radius:12px;border:0;width:calc(100% - 28px)}
.vp-card{margin:40px 16px;padding:24px;border-radius:12px;background:#f6f6f6;text-align:center;line-height:1.7}
`;

function fmt(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

function fmtDeadline(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('ja-JP', {
    timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}

export async function mountVideoPage(container: HTMLElement, ctx: VideoContext, slug: string): Promise<void> {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  const api = (path: string, init?: RequestInit) =>
    fetch(`/api/liff/videos/${encodeURIComponent(slug)}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.idToken}`, ...init?.headers },
    });

  const res = await api('');
  if (!res.ok) {
    const msg = res.status === 404 ? 'この動画は見つかりませんでした。' : '読み込みに失敗しました。時間をおいてもう一度開いてください。';
    container.innerHTML = `<div class="vp"><div class="vp-card">${msg}</div></div>`;
    return;
  }
  const state = (await res.json()) as VideoState;
  if (state.expired) {
    container.innerHTML = `<div class="vp"><h1>${esc(state.title)}</h1><div class="vp-card">${esc(state.message ?? '')}</div></div>`;
    return;
  }

  const duration = state.durationSeconds ?? 0;
  let maxReached = Math.max(0, state.maxPosition ?? 0);
  let cta: Cta | null = state.cta ?? null;

  container.innerHTML = `
    <div class="vp">
      <h1>${esc(state.title)}</h1>
      <div class="vp-box">
        <video playsinline webkit-playsinline preload="metadata"></video>
        <button class="vp-start"><span>▶ 動画を再生する</span></button>
      </div>
      <div class="vp-bar"><i class="seen"></i><i class="now"></i></div>
      <div class="vp-ctrl">
        <button class="play">▶ 再生</button>
        <button class="back">10秒戻る</button>
        ${RATES.map((r) => `<button class="rate${r === 1 ? ' on' : ''}" data-rate="${r}">${r}倍</button>`).join('')}
        <span class="vp-time">0:00 / ${fmt(duration)}</span>
      </div>
      <p class="vp-note">※ 早送りはできません（戻るのはできます）。前回の続きから再生されます。</p>
      ${state.expiresAt ? `<p class="vp-exp">視聴期限：${fmtDeadline(state.expiresAt)} まで</p>` : ''}
      <div class="vp-cta-wrap"></div>
    </div>`;

  const video = container.querySelector('video')!;
  const startBtn = container.querySelector<HTMLButtonElement>('.vp-start')!;
  const playBtn = container.querySelector<HTMLButtonElement>('.play')!;
  const backBtn = container.querySelector<HTMLButtonElement>('.back')!;
  const rateBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('.rate'));
  const timeEl = container.querySelector<HTMLSpanElement>('.vp-time')!;
  const seenBar = container.querySelector<HTMLElement>('.vp-bar .seen')!;
  const nowBar = container.querySelector<HTMLElement>('.vp-bar .now')!;
  const ctaWrap = container.querySelector<HTMLDivElement>('.vp-cta-wrap')!;

  let rate = 1;
  let resumed = false;
  const resumeAt = Math.min(state.resumeAt ?? 0, maxReached);

  // --- 再生の準備（iOS は標準の HLS、それ以外は hls.js） ---
  const src = state.playlistUrl!;
  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = src;
  } else {
    const { default: Hls } = await import('hls.js');
    if (!Hls.isSupported()) {
      container.innerHTML = `<div class="vp"><div class="vp-card">この端末では再生できません。</div></div>`;
      return;
    }
    const hls = new Hls();
    hls.loadSource(src);
    hls.attachMedia(video);
  }

  const applyResume = () => {
    if (resumed) return;
    resumed = true;
    if (resumeAt > 1) video.currentTime = resumeAt;
  };
  video.addEventListener('loadedmetadata', applyResume, { once: true });

  // --- 早送りさせない ---
  let guarding = false;
  const guard = () => {
    if (guarding) return;
    if (video.currentTime > maxReached + SEEK_TOLERANCE) {
      guarding = true;
      video.currentTime = maxReached;
      setTimeout(() => { guarding = false; }, 200);
    }
  };
  video.addEventListener('seeking', guard);

  // --- 見た時間を数える ---
  let watchedPending = 0;
  let lastTick = performance.now();
  let lastTime = video.currentTime;
  video.addEventListener('timeupdate', () => {
    const t = video.currentTime;
    const nowT = performance.now();
    if (!video.paused && !video.seeking) {
      const dt = (nowT - lastTick) / 1000;
      if (dt > 0 && dt < 5) watchedPending += dt;
      // ふつうに再生して進んだ分だけ「いちばん先」を伸ばす
      if (t <= maxReached + SEEK_TOLERANCE + 1 && t > maxReached) maxReached = t;
    }
    lastTick = nowT;
    lastTime = t;
    guard();
    render();
    if (cta && !cta.url && maxReached >= cta.atSeconds) void report();
  });

  function render() {
    const d = duration || video.duration || 1;
    seenBar.style.width = `${Math.min(100, (maxReached / d) * 100)}%`;
    nowBar.style.width = `${Math.min(100, (video.currentTime / d) * 100)}%`;
    timeEl.textContent = `${fmt(video.currentTime)} / ${fmt(d)}`;
    playBtn.textContent = video.paused ? '▶ 再生' : '❚❚ 一時停止';
  }

  function renderCta() {
    if (!cta || !cta.url) {
      ctaWrap.innerHTML = '';
      return;
    }
    if (ctaWrap.querySelector('button')) return;
    ctaWrap.innerHTML = `<button class="vp-cta">${esc(cta.label)}</button>`;
    ctaWrap.querySelector('button')!.addEventListener('click', async () => {
      const r = await api('/cta-click', { method: 'POST', body: '{}' });
      if (!r.ok) return;
      const { url } = (await r.json()) as { url: string };
      try {
        if (liff.isInClient()) liff.openWindow({ url, external: false });
        else window.location.href = url;
      } catch {
        window.location.href = url;
      }
    });
  }

  // --- サーバーへ報告 ---
  let reporting = false;
  async function report() {
    if (reporting) return;
    reporting = true;
    const watched = watchedPending;
    watchedPending = 0;
    try {
      const r = await api('/progress', {
        method: 'POST',
        body: JSON.stringify({ position: Math.floor(video.currentTime), maxPosition: Math.floor(maxReached), watched }),
        keepalive: true,
      });
      if (r.ok) {
        const data = (await r.json()) as { maxPosition: number; cta: Cta | null };
        // サーバーが認めた位置より先には進ませない
        if (data.maxPosition < maxReached - SEEK_TOLERANCE) maxReached = data.maxPosition;
        cta = data.cta;
        renderCta();
      } else {
        watchedPending += watched;
      }
    } catch {
      watchedPending += watched;
    } finally {
      reporting = false;
    }
  }
  setInterval(() => { if (!video.paused) void report(); }, REPORT_MS);
  video.addEventListener('pause', () => void report());
  video.addEventListener('ended', () => void report());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void report();
  });

  // --- ボタン ---
  const play = () => {
    startBtn.style.display = 'none';
    applyResume();
    video.playbackRate = rate;
    lastTick = performance.now();
    void video.play().catch(() => { startBtn.style.display = ''; });
  };
  startBtn.addEventListener('click', play);
  playBtn.addEventListener('click', () => (video.paused ? play() : video.pause()));
  backBtn.addEventListener('click', () => {
    video.currentTime = Math.max(0, video.currentTime - 10);
  });
  rateBtns.forEach((b) =>
    b.addEventListener('click', () => {
      rate = Number(b.dataset.rate);
      video.playbackRate = rate;
      rateBtns.forEach((x) => x.classList.toggle('on', x === b));
    }),
  );
  // iOS は再生開始時に速度が 1 に戻ることがあるので合わせ直す
  video.addEventListener('playing', () => { if (video.playbackRate !== rate) video.playbackRate = rate; render(); });
  video.addEventListener('pause', render);

  void lastTime;
  render();
  renderCta();
}
