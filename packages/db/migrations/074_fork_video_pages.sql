-- 074_fork_video_pages: いつでも見られる動画ページ（フォーク独自）
--
-- オートウェビナー（疑似ライブ）とは別物。LINE で本人確認した友だちだけが、
-- 自分の好きな時間に見られる動画。早送り不可・倍速可・一人ずつの視聴期限・
-- 視聴位置の記録・決まった位置まで見た人だけに申し込みボタン。
-- 本家更新で番号がぶつからないよう、ファイル名に fork を入れている。

CREATE TABLE IF NOT EXISTS video_pages (
  id TEXT PRIMARY KEY,
  account_id TEXT REFERENCES line_accounts(id),
  title TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  video_prefix TEXT,                         -- R2 のキー接頭辞。配下に master.m3u8
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  expire_hours INTEGER,                      -- 見られる時間（NULL = 期限なし）
  start_scenario_id TEXT,                    -- 期限の数え始め＝このシナリオに入った時刻（無ければ初めて開いた時刻）
  cta_at_seconds INTEGER,                    -- ここまで見た人にボタンを出す（NULL = 出さない）
  cta_label TEXT,
  cta_url TEXT,
  expired_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS video_page_viewers (
  id TEXT PRIMARY KEY,
  video_page_id TEXT NOT NULL REFERENCES video_pages(id) ON DELETE CASCADE,
  friend_id TEXT NOT NULL REFERENCES friends(id) ON DELETE CASCADE,
  first_opened_at TEXT NOT NULL,
  last_opened_at TEXT NOT NULL,
  open_count INTEGER NOT NULL DEFAULT 1,
  max_position_seconds INTEGER NOT NULL DEFAULT 0,   -- いちばん先まで見た位置（早送りの上限にも使う）
  last_position_seconds INTEGER NOT NULL DEFAULT 0,  -- 続きから再生する位置
  watched_seconds INTEGER NOT NULL DEFAULT 0,        -- 実際に再生していた時間の合計（倍速なら短くなる）
  last_heartbeat_at TEXT,
  cta_shown_at TEXT,
  cta_clicked_at TEXT,
  completed_at TEXT,
  UNIQUE (video_page_id, friend_id)
);
CREATE INDEX IF NOT EXISTS idx_video_page_viewers_page
  ON video_page_viewers (video_page_id, first_opened_at);
