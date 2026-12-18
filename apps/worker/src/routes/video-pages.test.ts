// 動画ページ（フォーク独自）のテスト
import { describe, expect, test, beforeEach, vi, afterEach } from 'vitest';
import { Hono } from 'hono';

const dbMocks = {
  getVideoPages: vi.fn(),
  getVideoPageById: vi.fn(),
  getVideoPageBySlug: vi.fn(),
  createVideoPage: vi.fn(),
  updateVideoPage: vi.fn(),
  deleteVideoPage: vi.fn(),
  getVideoPageViewer: vi.fn(),
  recordVideoPageOpen: vi.fn(),
  recordVideoPageProgress: vi.fn(),
  recordVideoPageCtaClick: vi.fn(),
  getScenarioStartedAt: vi.fn(),
  getVideoPageStats: vi.fn(),
  getVideoPageDropoff: vi.fn(),
  getVideoPageViewerList: vi.fn(),
  getFriendByLineUserIdForAccount: vi.fn(),
};
vi.mock('@line-crm/db', () => dbMocks);

const authMock = { verifyCallerLineUserId: vi.fn() };
vi.mock('../services/liff-auth.js', () => authMock);

const { videoPageRoutes, parseJst, validateVideoPageBody } = await import('./video-pages.js');
const { signWebinarToken } = await import('../lib/webinar-token.js');

const SECRET = 'channel-secret';
const NOW = Date.UTC(2026, 11, 20, 3, 0, 0); // 2026-12-20 12:00 JST

function page(over: Record<string, unknown> = {}) {
  return {
    id: 'v1', account_id: 'acc', title: 'ローンチ動画', slug: 'launch', status: 'active',
    video_prefix: 'video-pages/launch', duration_seconds: 1652, expire_hours: 72,
    start_scenario_id: 'sc1', cta_at_seconds: 1547, cta_label: '申し込む',
    cta_url: 'https://example.com/form', expired_message: '終了しました',
    created_at: '', updated_at: '', ...over,
  };
}

function viewer(over: Record<string, unknown> = {}) {
  return {
    id: 'vw1', video_page_id: 'v1', friend_id: 'f1',
    first_opened_at: '2026-12-20T11:00:00.000+09:00', last_opened_at: '2026-12-20T11:59:00.000+09:00',
    open_count: 1, max_position_seconds: 100, last_position_seconds: 100, watched_seconds: 100,
    last_heartbeat_at: '2026-12-20T11:59:45.000+09:00', cta_shown_at: null, cta_clicked_at: null, completed_at: null,
    ...over,
  };
}

const env = { DB: {} as D1Database, LINE_CHANNEL_SECRET: SECRET, LIFF_URL: 'https://liff.line.me/123-abc', IMAGES: { get: vi.fn() } };

function app() {
  const a = new Hono();
  a.route('/', videoPageRoutes);
  return a;
}

function req(path: string, init: RequestInit = {}) {
  return app().request(path, { ...init, headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' } }, env as never);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  Object.values(dbMocks).forEach((m) => m.mockReset());
  authMock.verifyCallerLineUserId.mockResolvedValue('U1');
  dbMocks.getVideoPageBySlug.mockResolvedValue(page());
  dbMocks.getFriendByLineUserIdForAccount.mockResolvedValue({ id: 'f1' });
});
afterEach(() => vi.useRealTimers());

describe('parseJst', () => {
  test('+09:00 なしの文字列は日本時間として読む', () => {
    expect(parseJst('2026-12-20T12:00:00.000')).toBe(NOW);
    expect(parseJst('2026-12-20T12:00:00.000+09:00')).toBe(NOW);
    expect(parseJst('2026-12-20T03:00:00.000Z')).toBe(NOW);
  });
});

describe('GET /api/liff/videos/:slug', () => {
  test('LINE の本人確認がないと 401', async () => {
    authMock.verifyCallerLineUserId.mockResolvedValue(null);
    const res = await req('/api/liff/videos/launch');
    expect(res.status).toBe(401);
  });

  test('シナリオに入ってから72時間を過ぎたら見られない', async () => {
    dbMocks.getVideoPageViewer.mockResolvedValue(null);
    dbMocks.getScenarioStartedAt.mockResolvedValue('2026-12-17T11:59:00.000'); // 72時間と1分前
    const res = await req('/api/liff/videos/launch');
    const body = await res.json() as { expired: boolean; message: string };
    expect(body.expired).toBe(true);
    expect(body.message).toBe('終了しました');
    expect(dbMocks.recordVideoPageOpen).not.toHaveBeenCalled();
  });

  test('期限内なら再生情報。ボタンの位置まで見ていなければ URL は渡さない', async () => {
    dbMocks.getVideoPageViewer.mockResolvedValue(viewer());
    dbMocks.getScenarioStartedAt.mockResolvedValue('2026-12-18T12:00:00.000');
    dbMocks.recordVideoPageOpen.mockResolvedValue(viewer());
    const res = await req('/api/liff/videos/launch');
    const body = await res.json() as Record<string, any>;
    expect(body.expired).toBe(false);
    expect(body.playlistUrl).toMatch(/^\/video-assets\/[^/]+\/launch\/master\.m3u8$/);
    expect(body.resumeAt).toBe(100);
    expect(body.cta).toEqual({ atSeconds: 1547, label: '申し込む', url: null });
    expect(body.expiresAt).toBe(new Date(Date.UTC(2026, 11, 21, 3, 0)).toISOString());
  });

  test('シナリオに入っていない人は、初めて開いた時から数える', async () => {
    dbMocks.getVideoPageViewer.mockResolvedValue(null);
    dbMocks.getScenarioStartedAt.mockResolvedValue(null);
    dbMocks.recordVideoPageOpen.mockResolvedValue(viewer({ max_position_seconds: 0, last_position_seconds: 0 }));
    const res = await req('/api/liff/videos/launch');
    const body = await res.json() as Record<string, any>;
    expect(body.expired).toBe(false);
    expect(body.expiresAt).toBe(new Date(NOW + 72 * 3600_000).toISOString());
  });
});

describe('POST /api/liff/videos/:slug/progress', () => {
  test('早送りして先の位置を報告しても、経過時間ぶんしか進まない', async () => {
    dbMocks.getVideoPageViewer.mockResolvedValue(viewer()); // 15秒前に max=100
    const res = await req('/api/liff/videos/launch/progress', {
      method: 'POST', body: JSON.stringify({ position: 1600, maxPosition: 1600, watched: 15 }),
    });
    const body = await res.json() as { maxPosition: number; cta: { url: string | null } };
    // 100 + 15秒 × 2.2 + 20 = 153
    expect(body.maxPosition).toBe(153);
    expect(body.cta.url).toBeNull();
    const call = dbMocks.recordVideoPageProgress.mock.calls[0][3];
    expect(call.maxPosition).toBe(153);
    expect(call.position).toBe(153);
  });

  test('ふつうに見てボタンの位置に着いたら URL が渡る', async () => {
    dbMocks.getVideoPageViewer.mockResolvedValue(viewer({ max_position_seconds: 1540 }));
    const res = await req('/api/liff/videos/launch/progress', {
      method: 'POST', body: JSON.stringify({ position: 1548, maxPosition: 1548, watched: 8 }),
    });
    const body = await res.json() as { maxPosition: number; cta: { url: string | null } };
    expect(body.maxPosition).toBe(1548);
    expect(body.cta.url).toBe('https://example.com/form');
    expect(dbMocks.recordVideoPageProgress.mock.calls[0][3].ctaShown).toBe(true);
  });

  test('2倍速で見た分はちゃんと進む', async () => {
    dbMocks.getVideoPageViewer.mockResolvedValue(viewer());
    const res = await req('/api/liff/videos/launch/progress', {
      method: 'POST', body: JSON.stringify({ position: 130, maxPosition: 130, watched: 15 }),
    });
    expect(((await res.json()) as { maxPosition: number }).maxPosition).toBe(130);
  });
});

describe('POST /api/liff/videos/:slug/cta-click', () => {
  test('ボタンの位置まで見ていない人は押せない', async () => {
    dbMocks.getVideoPageViewer.mockResolvedValue(viewer());
    const res = await req('/api/liff/videos/launch/cta-click', { method: 'POST', body: '{}' });
    expect(res.status).toBe(403);
    expect(dbMocks.recordVideoPageCtaClick).not.toHaveBeenCalled();
  });

  test('見た人は押せて、記録される', async () => {
    dbMocks.getVideoPageViewer.mockResolvedValue(viewer({ max_position_seconds: 1600 }));
    const res = await req('/api/liff/videos/launch/cta-click', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { url: string }).url).toBe('https://example.com/form');
    expect(dbMocks.recordVideoPageCtaClick).toHaveBeenCalledWith(env.DB, 'v1', 'f1');
  });
});

describe('GET /video-assets', () => {
  test('トークンが無効なら 403', async () => {
    const res = await app().request('/video-assets/1.bad/launch/master.m3u8', {}, env as never);
    expect(res.status).toBe(403);
  });

  test('ウェビナー用のトークンでは見られない', async () => {
    const tok = await signWebinarToken(SECRET, 'launch', Math.floor(NOW / 1000) + 600);
    const res = await app().request(`/video-assets/${tok}/launch/master.m3u8`, {}, env as never);
    expect(res.status).toBe(403);
  });

  test('正しいトークンなら R2 から返す', async () => {
    const tok = await signWebinarToken(SECRET, 'video:launch', Math.floor(NOW / 1000) + 600);
    env.IMAGES.get.mockResolvedValue({ body: 'x', etag: 'e' });
    const res = await app().request(`/video-assets/${tok}/launch/master.m3u8`, {}, env as never);
    expect(res.status).toBe(200);
    expect(env.IMAGES.get).toHaveBeenCalledWith('video-pages/launch/master.m3u8');
  });
});

describe('validateVideoPageBody', () => {
  test('英数字の名前とボタンの URL を確かめる', () => {
    expect(validateVideoPageBody({ title: 'a', slug: 'Launch!' }, true)).toBe('invalid_slug');
    expect(validateVideoPageBody({ title: 'a', slug: 'launch', ctaUrl: 'http://x' }, true)).toBe('invalid_cta_url');
    expect(validateVideoPageBody({ title: 'a', slug: 'launch', ctaAtSeconds: 1547, expireHours: null }, true)).toEqual({
      title: 'a', slug: 'launch', ctaAtSeconds: 1547, expireHours: null,
    });
  });
});
