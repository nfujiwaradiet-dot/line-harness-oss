// いつでも見られる動画ページ（フォーク独自・migration 074_fork_video_pages）
import { jstNow } from './utils.js';

export interface VideoPage {
  id: string;
  account_id: string | null;
  title: string;
  slug: string;
  status: 'draft' | 'active' | 'archived';
  video_prefix: string | null;
  duration_seconds: number;
  expire_hours: number | null;
  start_scenario_id: string | null;
  cta_at_seconds: number | null;
  cta_label: string | null;
  cta_url: string | null;
  expired_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface VideoPageViewer {
  id: string;
  video_page_id: string;
  friend_id: string;
  first_opened_at: string;
  last_opened_at: string;
  open_count: number;
  max_position_seconds: number;
  last_position_seconds: number;
  watched_seconds: number;
  last_heartbeat_at: string | null;
  cta_shown_at: string | null;
  cta_clicked_at: string | null;
  completed_at: string | null;
}

export interface VideoPageInput {
  accountId?: string | null;
  title: string;
  slug: string;
  status?: VideoPage['status'];
  videoPrefix?: string | null;
  durationSeconds?: number;
  expireHours?: number | null;
  startScenarioId?: string | null;
  ctaAtSeconds?: number | null;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  expiredMessage?: string | null;
}

export async function getVideoPages(db: D1Database): Promise<VideoPage[]> {
  const { results } = await db
    .prepare(`SELECT * FROM video_pages ORDER BY created_at DESC`)
    .all<VideoPage>();
  return results ?? [];
}

export async function getVideoPageById(db: D1Database, id: string): Promise<VideoPage | null> {
  return db.prepare(`SELECT * FROM video_pages WHERE id = ?`).bind(id).first<VideoPage>();
}

export async function getVideoPageBySlug(db: D1Database, slug: string): Promise<VideoPage | null> {
  return db.prepare(`SELECT * FROM video_pages WHERE slug = ?`).bind(slug).first<VideoPage>();
}

export async function createVideoPage(db: D1Database, input: VideoPageInput): Promise<VideoPage> {
  const id = crypto.randomUUID();
  const now = jstNow();
  await db
    .prepare(
      `INSERT INTO video_pages (id, account_id, title, slug, status, video_prefix, duration_seconds,
         expire_hours, start_scenario_id, cta_at_seconds, cta_label, cta_url, expired_message,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id, input.accountId ?? null, input.title, input.slug, input.status ?? 'draft',
      input.videoPrefix ?? null, input.durationSeconds ?? 0, input.expireHours ?? null,
      input.startScenarioId ?? null, input.ctaAtSeconds ?? null, input.ctaLabel ?? null,
      input.ctaUrl ?? null, input.expiredMessage ?? null, now, now,
    )
    .run();
  return (await getVideoPageById(db, id))!;
}

export async function updateVideoPage(
  db: D1Database,
  id: string,
  patch: Partial<VideoPageInput>,
): Promise<VideoPage | null> {
  const cur = await getVideoPageById(db, id);
  if (!cur) return null;
  const pick = <K extends keyof VideoPageInput, T>(k: K, fallback: T) =>
    (Object.prototype.hasOwnProperty.call(patch, k) ? patch[k] : fallback) as T;
  await db
    .prepare(
      `UPDATE video_pages SET account_id = ?, title = ?, slug = ?, status = ?, video_prefix = ?,
         duration_seconds = ?, expire_hours = ?, start_scenario_id = ?, cta_at_seconds = ?,
         cta_label = ?, cta_url = ?, expired_message = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      pick('accountId', cur.account_id), pick('title', cur.title), pick('slug', cur.slug),
      pick('status', cur.status), pick('videoPrefix', cur.video_prefix),
      pick('durationSeconds', cur.duration_seconds), pick('expireHours', cur.expire_hours),
      pick('startScenarioId', cur.start_scenario_id), pick('ctaAtSeconds', cur.cta_at_seconds),
      pick('ctaLabel', cur.cta_label), pick('ctaUrl', cur.cta_url),
      pick('expiredMessage', cur.expired_message), jstNow(), id,
    )
    .run();
  return getVideoPageById(db, id);
}

export async function deleteVideoPage(db: D1Database, id: string): Promise<void> {
  await db.prepare(`DELETE FROM video_pages WHERE id = ?`).bind(id).run();
}

export async function getVideoPageViewer(
  db: D1Database,
  videoPageId: string,
  friendId: string,
): Promise<VideoPageViewer | null> {
  return db
    .prepare(`SELECT * FROM video_page_viewers WHERE video_page_id = ? AND friend_id = ?`)
    .bind(videoPageId, friendId)
    .first<VideoPageViewer>();
}

/** 開いた記録。初回は行を作り、2回目以降は回数と最終オープン時刻だけ更新する */
export async function recordVideoPageOpen(
  db: D1Database,
  videoPageId: string,
  friendId: string,
): Promise<VideoPageViewer> {
  const now = jstNow();
  await db
    .prepare(
      `INSERT INTO video_page_viewers (id, video_page_id, friend_id, first_opened_at, last_opened_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (video_page_id, friend_id)
       DO UPDATE SET last_opened_at = excluded.last_opened_at, open_count = open_count + 1`,
    )
    .bind(crypto.randomUUID(), videoPageId, friendId, now, now)
    .run();
  return (await getVideoPageViewer(db, videoPageId, friendId))!;
}

/** 再生中の定期報告。max は下がらない。watched は加算 */
export async function recordVideoPageProgress(
  db: D1Database,
  videoPageId: string,
  friendId: string,
  p: { maxPosition: number; position: number; addWatched: number; completed: boolean; ctaShown: boolean },
): Promise<void> {
  const now = jstNow();
  await db
    .prepare(
      `UPDATE video_page_viewers SET
         max_position_seconds = MAX(max_position_seconds, ?),
         last_position_seconds = ?,
         watched_seconds = watched_seconds + ?,
         last_heartbeat_at = ?,
         completed_at = CASE WHEN ? AND completed_at IS NULL THEN ? ELSE completed_at END,
         cta_shown_at = CASE WHEN ? AND cta_shown_at IS NULL THEN ? ELSE cta_shown_at END
       WHERE video_page_id = ? AND friend_id = ?`,
    )
    .bind(
      p.maxPosition, p.position, p.addWatched, now,
      p.completed ? 1 : 0, now, p.ctaShown ? 1 : 0, now,
      videoPageId, friendId,
    )
    .run();
}

export async function recordVideoPageCtaClick(
  db: D1Database,
  videoPageId: string,
  friendId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE video_page_viewers SET cta_clicked_at = COALESCE(cta_clicked_at, ?)
       WHERE video_page_id = ? AND friend_id = ?`,
    )
    .bind(jstNow(), videoPageId, friendId)
    .run();
}

/** 期限の数え始め: 指定シナリオに入った時刻（いちばん早いもの） */
export async function getScenarioStartedAt(
  db: D1Database,
  scenarioId: string,
  friendId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT MIN(started_at) AS started_at FROM friend_scenarios
       WHERE scenario_id = ? AND friend_id = ?`,
    )
    .bind(scenarioId, friendId)
    .first<{ started_at: string | null }>();
  return row?.started_at ?? null;
}

export interface VideoPageStats {
  viewers: number;
  avg_max_position: number;
  avg_watched_seconds: number;
  reached_cta: number;
  cta_clicks: number;
  completed: number;
}

export async function getVideoPageStats(db: D1Database, videoPageId: string): Promise<VideoPageStats> {
  const page = await getVideoPageById(db, videoPageId);
  const ctaAt = page?.cta_at_seconds ?? null;
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS viewers,
              CAST(COALESCE(AVG(max_position_seconds), 0) AS INTEGER) AS avg_max_position,
              CAST(COALESCE(AVG(watched_seconds), 0) AS INTEGER) AS avg_watched_seconds,
              SUM(CASE WHEN ? IS NOT NULL AND max_position_seconds >= ? THEN 1 ELSE 0 END) AS reached_cta,
              SUM(CASE WHEN cta_clicked_at IS NOT NULL THEN 1 ELSE 0 END) AS cta_clicks,
              SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END) AS completed
       FROM video_page_viewers WHERE video_page_id = ?`,
    )
    .bind(ctaAt, ctaAt ?? 0, videoPageId)
    .first<VideoPageStats>();
  return {
    viewers: row?.viewers ?? 0,
    avg_max_position: row?.avg_max_position ?? 0,
    avg_watched_seconds: row?.avg_watched_seconds ?? 0,
    reached_cta: row?.reached_cta ?? 0,
    cta_clicks: row?.cta_clicks ?? 0,
    completed: row?.completed ?? 0,
  };
}

/** どこまで見たか（いちばん先の位置）を動画全体の10%刻みで数える */
export async function getVideoPageDropoff(
  db: D1Database,
  videoPageId: string,
  durationSeconds: number,
): Promise<Array<{ percent: number; viewers: number }>> {
  const d = Math.max(1, durationSeconds);
  const { results } = await db
    .prepare(
      `SELECT MIN(100, CAST(max_position_seconds * 10 / ? AS INTEGER) * 10) AS percent, COUNT(*) AS viewers
       FROM video_page_viewers WHERE video_page_id = ?
       GROUP BY percent ORDER BY percent`,
    )
    .bind(d, videoPageId)
    .all<{ percent: number; viewers: number }>();
  return results ?? [];
}

export interface VideoPageViewerRow extends VideoPageViewer {
  friend_name: string | null;
}

export async function getVideoPageViewerList(
  db: D1Database,
  videoPageId: string,
): Promise<VideoPageViewerRow[]> {
  const { results } = await db
    .prepare(
      `SELECT v.*, f.display_name AS friend_name
       FROM video_page_viewers v LEFT JOIN friends f ON f.id = v.friend_id
       WHERE v.video_page_id = ?
       ORDER BY v.first_opened_at DESC`,
    )
    .bind(videoPageId)
    .all<VideoPageViewerRow>();
  return results ?? [];
}
