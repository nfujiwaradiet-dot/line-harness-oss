import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createVideoPage, recordVideoPageOpen, recordVideoPageProgress, recordVideoPageCtaClick,
  getVideoPageViewer, getScenarioStartedAt, getVideoPageStats, getVideoPageDropoff, getVideoPageViewerList,
  updateVideoPage,
} from '../src/video-pages.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, '..');
const MIGRATIONS_DIR = join(PKG_ROOT, 'migrations');

const BENIGN = /duplicate column name|already exists/i;

function execSafe(db: Database.Database, sql: string): void {
  for (const stmt of sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    try {
      db.exec(stmt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!BENIGN.test(msg)) throw err;
    }
  }
}

function setupDb(): Database.Database {
  const db = new Database(':memory:');
  execSafe(db, readFileSync(join(PKG_ROOT, 'schema.sql'), 'utf8'));
  for (const file of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    execSafe(db, readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return db;
}

/**
 * Minimal D1 shim. Unlike the shims in the sibling migration tests this one
 * reports `meta.changes` and implements `batch()` — both are load-bearing for
 * the single-use semantics under test.
 */
function asD1(sqlite: Database.Database): D1Database {
  const bound = (query: string, params: unknown[]) => ({
    async run() {
      const info = sqlite.prepare(query).run(...(params as never[]));
      return { results: [], success: true, meta: { changes: info.changes } };
    },
    async first<T>() {
      return (sqlite.prepare(query).get(...(params as never[])) as T) ?? null;
    },
    async all<T>() {
      return {
        results: sqlite.prepare(query).all(...(params as never[])) as T[],
        success: true,
        meta: {},
      };
    },
  });

  return {
    prepare(query: string) {
      return {
        bind: (...params: unknown[]) => bound(query, params),
        ...bound(query, []),
      };
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  } as unknown as D1Database;
}


// 動画ページ（フォーク独自・074_fork_video_pages）の SQL を本物の SQLite で確かめる
describe('074_fork_video_pages', () => {
  let sqlite: Database.Database;
  let db: D1Database;
  beforeEach(() => {
    sqlite = setupDb();
    db = asD1(sqlite);
    sqlite.prepare(`INSERT INTO friends (id, line_user_id, display_name) VALUES ('f1','U1','花子'),('f2','U2','次郎')`).run();
  });

  it('作成・開く・進む・ボタン・数字', async () => {
    const page = await createVideoPage(db, { title: 'ローンチ', slug: 'launch', durationSeconds: 1000, ctaAtSeconds: 900, ctaUrl: 'https://x', expireHours: 72 });
    expect(page.status).toBe('draft');
    const upd = await updateVideoPage(db, page.id, { status: 'active', ctaAtSeconds: 800 });
    expect(upd!.status).toBe('active');
    expect(upd!.cta_at_seconds).toBe(800);
    expect(upd!.expire_hours).toBe(72);

    const v1 = await recordVideoPageOpen(db, page.id, 'f1');
    expect(v1.open_count).toBe(1);
    const v1b = await recordVideoPageOpen(db, page.id, 'f1');
    expect(v1b.open_count).toBe(2);
    expect(v1b.first_opened_at).toBe(v1.first_opened_at);
    await recordVideoPageOpen(db, page.id, 'f2');

    await recordVideoPageProgress(db, page.id, 'f1', { maxPosition: 850, position: 850, addWatched: 500, completed: false, ctaShown: true });
    // 戻って見ても「いちばん先」は下がらない
    await recordVideoPageProgress(db, page.id, 'f1', { maxPosition: 300, position: 300, addWatched: 20, completed: false, ctaShown: false });
    await recordVideoPageProgress(db, page.id, 'f2', { maxPosition: 1000, position: 1000, addWatched: 1000, completed: true, ctaShown: true });
    await recordVideoPageCtaClick(db, page.id, 'f2');

    const f1 = await getVideoPageViewer(db, page.id, 'f1');
    expect(f1!.max_position_seconds).toBe(850);
    expect(f1!.last_position_seconds).toBe(300);
    expect(f1!.watched_seconds).toBe(520);
    expect(f1!.cta_shown_at).not.toBeNull();

    const stats = await getVideoPageStats(db, page.id);
    expect(stats).toEqual({ viewers: 2, avg_max_position: 925, avg_watched_seconds: 760, reached_cta: 2, cta_clicks: 1, completed: 1 });

    const drop = await getVideoPageDropoff(db, page.id, 1000);
    expect(drop).toEqual([{ percent: 80, viewers: 1 }, { percent: 100, viewers: 1 }]);

    const list = await getVideoPageViewerList(db, page.id);
    expect(list.map((r) => r.friend_name).sort()).toEqual(['花子', '次郎'].sort());
  });

  it('ボタンなしの動画は「位置まで見た人」が0', async () => {
    const page = await createVideoPage(db, { title: 'a', slug: 'a', durationSeconds: 100 });
    await recordVideoPageOpen(db, page.id, 'f1');
    await recordVideoPageProgress(db, page.id, 'f1', { maxPosition: 100, position: 100, addWatched: 100, completed: true, ctaShown: false });
    expect((await getVideoPageStats(db, page.id)).reached_cta).toBe(0);
  });

  it('シナリオに入った時刻', async () => {
    sqlite.prepare(`INSERT INTO scenarios (id, name, trigger_type) VALUES ('sc1','新ステップ','friend_add')`).run();
    sqlite.prepare(`INSERT INTO friend_scenarios (id, friend_id, scenario_id, started_at) VALUES ('a','f1','sc1','2026-12-18T10:00:00.000')`).run();
    expect(await getScenarioStartedAt(db, 'sc1', 'f1')).toBe('2026-12-18T10:00:00.000');
    expect(await getScenarioStartedAt(db, 'sc1', 'f2')).toBeNull();
  });
});
