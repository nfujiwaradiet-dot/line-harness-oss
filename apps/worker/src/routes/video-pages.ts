// いつでも見られる動画ページ（フォーク独自）
//
// LIFF:   GET  /api/liff/videos/:slug            本人確認 → 期限チェック → 再生情報
//         POST /api/liff/videos/:slug/progress   再生位置の報告（早送りの上限もここで守る）
//         POST /api/liff/videos/:slug/cta-click  申し込みボタン（決まった位置まで見た人だけ）
// Assets: GET  /video-assets/:token/:slug/*      HMAC トークン付きで R2 から HLS 配信
// Admin:  /api/video-pages/*                     既存 authMiddleware が守る
//
// オートウェビナー（疑似ライブ）とは別物。webinars のテーブル・ルートには触らない。
// 本家更新時はこのファイルごと残す（docs: CLAUDE メモ「動画ページ」）。

import { Hono, type Context } from 'hono';
import {
  getVideoPages,
  getVideoPageById,
  getVideoPageBySlug,
  createVideoPage,
  updateVideoPage,
  deleteVideoPage,
  getVideoPageViewer,
  recordVideoPageOpen,
  recordVideoPageProgress,
  recordVideoPageCtaClick,
  getScenarioStartedAt,
  getVideoPageStats,
  getVideoPageDropoff,
  getVideoPageViewerList,
  getFriendByLineUserIdForAccount,
  type VideoPage,
  type VideoPageInput,
} from '@line-crm/db';
import { verifyCallerLineUserId } from '../services/liff-auth.js';
import { signWebinarToken, verifyWebinarToken } from '../lib/webinar-token.js';
import { requireRole } from '../middleware/role-guard.js';
import { safeDecode } from '../utils/safe-decode.js';
import type { Env } from '../index.js';

const videoPageRoutes = new Hono<Env>();

// 再生トークンの有効時間。途中で止めて数時間後に再開しても切れないように長め
const TOKEN_TTL_SECONDS = 6 * 3600;
// 早送り対策: 報告と報告の間に進んでよい秒数 = 経過秒 × この倍率 + 余裕
const MAX_RATE = 2.2;
const SLACK_SECONDS = 20;

const CONTENT_TYPES: Record<string, string> = {
  m3u8: 'application/vnd.apple.mpegurl',
  ts: 'video/mp2t',
  m4s: 'video/iso.segment',
  mp4: 'video/mp4',
  aac: 'audio/aac',
};

function nowMs(): number {
  return Date.now();
}

/** friend_scenarios.started_at など「+09:00 なし」の JST 文字列も正しく読む */
export function parseJst(s: string): number {
  const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s);
  return new Date(hasZone ? s : `${s.replace(' ', 'T')}+09:00`).getTime();
}

function tokenSlug(slug: string): string {
  return `video:${slug}`;
}

async function resolveCaller(
  c: Context<Env>,
  slug: string,
): Promise<{ page: VideoPage; friendId: string } | Response> {
  const lineUserId = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
  if (!lineUserId) return c.json({ error: 'unauthorized' }, 401);
  const page = await getVideoPageBySlug(c.env.DB, slug);
  if (!page || page.status !== 'active') return c.json({ error: 'not_found' }, 404);
  const friend = await getFriendByLineUserIdForAccount(c.env.DB, lineUserId, page.account_id);
  if (!friend) return c.json({ error: 'friend_not_found' }, 403);
  return { page, friendId: friend.id };
}

/** 期限の数え始め（ms）。シナリオ指定があればそこに入った時刻、無ければ初めて開いた時刻 */
async function accessStartMs(
  db: D1Database,
  page: VideoPage,
  friendId: string,
  firstOpenedAt: string | null,
): Promise<number> {
  if (page.start_scenario_id) {
    const started = await getScenarioStartedAt(db, page.start_scenario_id, friendId);
    if (started) return parseJst(started);
  }
  return firstOpenedAt ? parseJst(firstOpenedAt) : nowMs();
}

function ctaUnlocked(page: VideoPage, maxPosition: number): boolean {
  return page.cta_at_seconds !== null && !!page.cta_url && maxPosition >= page.cta_at_seconds;
}

function ctaPayload(page: VideoPage, maxPosition: number) {
  if (page.cta_at_seconds === null || !page.cta_url) return null;
  const unlocked = ctaUnlocked(page, maxPosition);
  return {
    atSeconds: page.cta_at_seconds,
    label: page.cta_label || '個別相談のお申し込みはこちら',
    // URL は位置に届いた人にだけ渡す（画面を書き換えても先に押せないように）
    url: unlocked ? page.cta_url : null,
  };
}

// ----------------------------------------------------------------
// LIFF
// ----------------------------------------------------------------

videoPageRoutes.get('/api/liff/videos/:slug', async (c) => {
  try {
    const auth = await resolveCaller(c, c.req.param('slug'));
    if (auth instanceof Response) return auth;
    const { page, friendId } = auth;
    if (!page.video_prefix) return c.json({ error: 'video_not_ready' }, 409);

    const existing = await getVideoPageViewer(c.env.DB, page.id, friendId);
    const startMs = await accessStartMs(c.env.DB, page, friendId, existing?.first_opened_at ?? null);
    const expiresMs = page.expire_hours ? startMs + page.expire_hours * 3600_000 : null;
    if (expiresMs !== null && nowMs() > expiresMs) {
      return c.json({
        expired: true,
        title: page.title,
        message: page.expired_message || 'この動画の公開期間は終了しました。',
      });
    }

    const viewer = await recordVideoPageOpen(c.env.DB, page.id, friendId);
    const exp = Math.floor(nowMs() / 1000) + TOKEN_TTL_SECONDS;
    const token = await signWebinarToken(c.env.LINE_CHANNEL_SECRET, tokenSlug(page.slug), exp);
    const resumeAt =
      viewer.last_position_seconds < page.duration_seconds - 10 ? viewer.last_position_seconds : 0;
    return c.json({
      expired: false,
      title: page.title,
      durationSeconds: page.duration_seconds,
      playlistUrl: `/video-assets/${token}/${page.slug}/master.m3u8`,
      resumeAt,
      maxPosition: viewer.max_position_seconds,
      expiresAt: expiresMs !== null ? new Date(expiresMs).toISOString() : null,
      cta: ctaPayload(page, viewer.max_position_seconds),
    });
  } catch (err) {
    console.error('GET /api/liff/videos error:', err);
    return c.json({ error: 'internal_error' }, 500);
  }
});

videoPageRoutes.post('/api/liff/videos/:slug/progress', async (c) => {
  try {
    const auth = await resolveCaller(c, c.req.param('slug'));
    if (auth instanceof Response) return auth;
    const { page, friendId } = auth;
    const viewer = await getVideoPageViewer(c.env.DB, page.id, friendId);
    if (!viewer) return c.json({ error: 'not_opened' }, 409);

    const body = await c.req.json<{ position?: unknown; maxPosition?: unknown; watched?: unknown }>();
    const position = Math.floor(Number(body.position));
    const claimedMax = Math.floor(Number(body.maxPosition));
    const watched = Number(body.watched);
    if (![position, claimedMax, watched].every(Number.isFinite) || position < 0 || claimedMax < 0 || watched < 0) {
      return c.json({ error: 'invalid_body' }, 422);
    }

    // 前回の報告（無ければ開いた時刻）からの経過時間で、進んでよい上限を決める
    const lastAt = parseJst(viewer.last_heartbeat_at ?? viewer.last_opened_at);
    const elapsed = Math.max(0, (nowMs() - lastAt) / 1000);
    const allowedMax = viewer.max_position_seconds + elapsed * MAX_RATE + SLACK_SECONDS;
    const maxPosition = Math.min(claimedMax, Math.floor(allowedMax), page.duration_seconds);
    const addWatched = Math.min(watched, elapsed + 5, 120);
    const newMax = Math.max(viewer.max_position_seconds, maxPosition);

    await recordVideoPageProgress(c.env.DB, page.id, friendId, {
      maxPosition: newMax,
      position: Math.min(position, newMax, page.duration_seconds),
      addWatched: Math.floor(addWatched),
      completed: newMax >= page.duration_seconds - 3,
      ctaShown: ctaUnlocked(page, newMax),
    });
    return c.json({ ok: true, maxPosition: newMax, cta: ctaPayload(page, newMax) });
  } catch (err) {
    console.error('POST /api/liff/videos/progress error:', err);
    return c.json({ error: 'internal_error' }, 500);
  }
});

videoPageRoutes.post('/api/liff/videos/:slug/cta-click', async (c) => {
  try {
    const auth = await resolveCaller(c, c.req.param('slug'));
    if (auth instanceof Response) return auth;
    const { page, friendId } = auth;
    const viewer = await getVideoPageViewer(c.env.DB, page.id, friendId);
    if (!viewer || !ctaUnlocked(page, viewer.max_position_seconds)) {
      return c.json({ error: 'locked' }, 403);
    }
    await recordVideoPageCtaClick(c.env.DB, page.id, friendId);
    return c.json({ ok: true, url: page.cta_url });
  } catch (err) {
    console.error('POST /api/liff/videos/cta-click error:', err);
    return c.json({ error: 'internal_error' }, 500);
  }
});

// ----------------------------------------------------------------
// HLS 配信
// ----------------------------------------------------------------

videoPageRoutes.get('/video-assets/:token/:slug/*', async (c) => {
  const token = c.req.param('token');
  const slug = c.req.param('slug');
  const valid = await verifyWebinarToken(
    c.env.LINE_CHANNEL_SECRET, tokenSlug(slug), token, Math.floor(nowMs() / 1000),
  );
  if (!valid) return c.json({ error: 'forbidden' }, 403);

  const page = await getVideoPageBySlug(c.env.DB, slug);
  if (!page || !page.video_prefix) return c.json({ error: 'not_found' }, 404);

  const prefix = `/video-assets/${token}/${slug}/`;
  const rest = safeDecode(c.req.path.slice(prefix.length));
  if (!rest || rest.includes('..') || rest.startsWith('/')) return c.json({ error: 'bad_path' }, 400);

  const object = await c.env.IMAGES.get(`${page.video_prefix}/${rest}`);
  if (!object) return c.json({ error: 'not_found' }, 404);
  const ext = rest.split('.').pop() ?? '';
  const headers = new Headers();
  headers.set('Content-Type', CONTENT_TYPES[ext] ?? 'application/octet-stream');
  headers.set('Cache-Control', ext === 'm3u8' ? 'private, max-age=300' : 'public, max-age=31536000, immutable');
  headers.set('ETag', object.etag);
  return new Response(object.body as ReadableStream, { headers });
});

// ----------------------------------------------------------------
// 管理画面
// ----------------------------------------------------------------

interface VideoPageBody {
  accountId?: string | null;
  title?: string;
  slug?: string;
  status?: string;
  videoPrefix?: string | null;
  durationSeconds?: number;
  expireHours?: number | null;
  startScenarioId?: string | null;
  ctaAtSeconds?: number | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  expiredMessage?: string | null;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

function optInt(v: unknown): number | null | undefined | 'bad' {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 'bad';
  return Math.floor(n);
}

function optText(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

export function validateVideoPageBody(
  body: VideoPageBody,
  requireCore: boolean,
): Partial<VideoPageInput> | string {
  const out: Partial<VideoPageInput> = {};
  if (requireCore || body.title !== undefined) {
    if (typeof body.title !== 'string' || !body.title.trim()) return 'invalid_title';
    out.title = body.title.trim();
  }
  if (requireCore || body.slug !== undefined) {
    if (typeof body.slug !== 'string' || !SLUG_RE.test(body.slug)) return 'invalid_slug';
    out.slug = body.slug;
  }
  if (body.status !== undefined) {
    if (!['draft', 'active', 'archived'].includes(body.status)) return 'invalid_status';
    out.status = body.status as VideoPage['status'];
  }
  if (body.accountId !== undefined) out.accountId = body.accountId || null;
  if (body.videoPrefix !== undefined) {
    const p = optText(body.videoPrefix);
    if (p && (p.includes('..') || !/^[A-Za-z0-9/_-]+$/.test(p.replace(/^\/+|\/+$/g, '')))) return 'invalid_video_prefix';
    out.videoPrefix = p ? p.replace(/^\/+|\/+$/g, '') : null;
  }
  const ints: Array<[keyof VideoPageBody, keyof VideoPageInput]> = [
    ['durationSeconds', 'durationSeconds'],
    ['expireHours', 'expireHours'],
    ['ctaAtSeconds', 'ctaAtSeconds'],
  ];
  for (const [src, dst] of ints) {
    const v = optInt(body[src]);
    if (v === 'bad') return `invalid_${String(src)}`;
    if (v !== undefined) (out as Record<string, unknown>)[dst] = src === 'durationSeconds' ? (v ?? 0) : v;
  }
  for (const k of ['startScenarioId', 'ctaLabel', 'ctaUrl', 'expiredMessage'] as const) {
    const v = optText(body[k]);
    if (v !== undefined) out[k] = v;
  }
  if (out.ctaUrl && !/^https:\/\//.test(out.ctaUrl)) return 'invalid_cta_url';
  return out;
}

videoPageRoutes.get('/api/video-pages', async (c) => {
  try {
    return c.json({ success: true, data: await getVideoPages(c.env.DB) });
  } catch (err) {
    console.error('GET /api/video-pages error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

videoPageRoutes.post('/api/video-pages', requireRole('owner', 'admin'), async (c) => {
  try {
    const input = validateVideoPageBody(await c.req.json<VideoPageBody>(), true);
    if (typeof input === 'string') return c.json({ success: false, error: input }, 400);
    if (await getVideoPageBySlug(c.env.DB, input.slug!)) {
      return c.json({ success: false, error: 'slug_taken' }, 409);
    }
    const page = await createVideoPage(c.env.DB, input as VideoPageInput);
    return c.json({ success: true, data: page }, 201);
  } catch (err) {
    console.error('POST /api/video-pages error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

videoPageRoutes.get('/api/video-pages/:id', async (c) => {
  const page = await getVideoPageById(c.env.DB, c.req.param('id'));
  if (!page) return c.json({ success: false, error: 'not_found' }, 404);
  return c.json({ success: true, data: page });
});

videoPageRoutes.put('/api/video-pages/:id', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id') ?? '';
    const input = validateVideoPageBody(await c.req.json<VideoPageBody>(), false);
    if (typeof input === 'string') return c.json({ success: false, error: input }, 400);
    if (input.slug) {
      const other = await getVideoPageBySlug(c.env.DB, input.slug);
      if (other && other.id !== id) return c.json({ success: false, error: 'slug_taken' }, 409);
    }
    const page = await updateVideoPage(c.env.DB, id, input);
    if (!page) return c.json({ success: false, error: 'not_found' }, 404);
    return c.json({ success: true, data: page });
  } catch (err) {
    console.error('PUT /api/video-pages error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

videoPageRoutes.delete('/api/video-pages/:id', requireRole('owner', 'admin'), async (c) => {
  await deleteVideoPage(c.env.DB, c.req.param('id') ?? '');
  return c.json({ success: true, data: null });
});

videoPageRoutes.get('/api/video-pages/:id/analytics', async (c) => {
  try {
    const page = await getVideoPageById(c.env.DB, c.req.param('id'));
    if (!page) return c.json({ success: false, error: 'not_found' }, 404);
    const [stats, dropoff, viewers] = await Promise.all([
      getVideoPageStats(c.env.DB, page.id),
      getVideoPageDropoff(c.env.DB, page.id, page.duration_seconds),
      getVideoPageViewerList(c.env.DB, page.id),
    ]);
    const liffBase = (c.env.LIFF_URL || '').replace(/\/+$/, '');
    const shareUrl = liffBase ? `${liffBase}?page=video&slug=${encodeURIComponent(page.slug)}` : null;
    return c.json({ success: true, data: { page, stats, dropoff, viewers, shareUrl } });
  } catch (err) {
    console.error('GET /api/video-pages/analytics error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { videoPageRoutes };
