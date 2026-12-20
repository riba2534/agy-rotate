// Package store 用 SQLite（modernc.org/sqlite，纯 Go）实现 model.Store。
//
// 数据库只由服务进程一个进程访问：单连接、rollback journal（不开 WAL，避免共享内存在 virtiofs 上出问题）、
// busy_timeout 5000ms。库里存 refresh_token 明文，靠文件权限保护：数据库文件 0600，新建的目录 0700。
// 时间统一存 Unix 纳秒整数（可表示 1678–2262 年），零值存 NULL，读回为 UTC。
package store

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"

	_ "modernc.org/sqlite"
)

// Store 实现 model.Store，所有方法并发安全。
type Store struct {
	db *sql.DB
}

var _ model.Store = (*Store)(nil)

// migrations 是按顺序执行的表结构迁移，执行完第 i 条后 PRAGMA user_version 为 i+1。
// 只能在末尾追加，不能修改已发布的条目。
var migrations = []string{
	`CREATE TABLE accounts (
		email          TEXT PRIMARY KEY,
		refresh_token  TEXT NOT NULL,
		access_token   TEXT NOT NULL,
		access_expiry  INTEGER,
		project        TEXT NOT NULL,
		tier_id        TEXT NOT NULL,
		tier_name      TEXT NOT NULL,
		paid_tier      TEXT NOT NULL,
		status         TEXT NOT NULL,
		status_detail  TEXT NOT NULL,
		validation_url TEXT NOT NULL,
		enabled        INTEGER NOT NULL,
		note           TEXT NOT NULL,
		quota          TEXT, -- model.Quota 的 JSON；NULL 表示额度未知
		checked_at     INTEGER,
		last_used_at   INTEGER,
		created_at     INTEGER,
		updated_at     INTEGER
	) STRICT;
	CREATE TABLE cooldowns (
		email  TEXT NOT NULL,
		grp    TEXT NOT NULL,
		until  INTEGER NOT NULL,
		reason TEXT NOT NULL,
		PRIMARY KEY (email, grp)
	) STRICT;
	CREATE TABLE events (
		id     INTEGER PRIMARY KEY AUTOINCREMENT, -- Prune 之后 ID 也不复用
		time   INTEGER NOT NULL,
		kind   TEXT NOT NULL,
		email  TEXT NOT NULL,
		grp    TEXT NOT NULL,
		detail TEXT NOT NULL
	) STRICT;
	CREATE INDEX events_time ON events (time, id);
	CREATE TABLE requests (
		id          INTEGER PRIMARY KEY,
		time        INTEGER NOT NULL,
		email       TEXT NOT NULL,
		model       TEXT NOT NULL,
		grp         TEXT NOT NULL,
		method      TEXT NOT NULL,
		status      INTEGER NOT NULL,
		duration_ms INTEGER NOT NULL,
		try         INTEGER NOT NULL,
		via         TEXT NOT NULL
	) STRICT;
	CREATE INDEX requests_time ON requests (time);
	CREATE TABLE settings (
		key   TEXT PRIMARY KEY,
		value TEXT NOT NULL
	) STRICT;`,
	`CREATE TABLE machines (
		id             TEXT PRIMARY KEY,
		name           TEXT NOT NULL,
		token_hash     TEXT NOT NULL UNIQUE,
		token_prefix   TEXT NOT NULL,
		enabled        INTEGER NOT NULL,
		created_at     INTEGER NOT NULL,
		last_seen_at   INTEGER,
		last_ip        TEXT NOT NULL,
		client_version TEXT NOT NULL,
		note           TEXT NOT NULL
	) STRICT;
	CREATE TABLE gateway_sessions (
		machine_id    TEXT NOT NULL,
		session_id    TEXT NOT NULL,
		grp           TEXT NOT NULL,
		email         TEXT NOT NULL,
		created_at    INTEGER NOT NULL,
		last_seen_at  INTEGER NOT NULL,
		request_count INTEGER NOT NULL,
		released_at   INTEGER,
		PRIMARY KEY (machine_id, session_id, grp)
	) STRICT;
	CREATE INDEX gateway_sessions_seen ON gateway_sessions (last_seen_at);
	CREATE TABLE gateway_requests (
		id           INTEGER PRIMARY KEY AUTOINCREMENT,
		time         INTEGER NOT NULL,
		machine_id   TEXT NOT NULL,
		session_id   TEXT NOT NULL,
		email        TEXT NOT NULL,
		grp          TEXT NOT NULL,
		model        TEXT NOT NULL,
		method       TEXT NOT NULL,
		status       INTEGER NOT NULL,
		duration_ms  INTEGER NOT NULL,
		retry_count  INTEGER NOT NULL,
		request_id   TEXT NOT NULL,
		error_kind   TEXT NOT NULL
	) STRICT;
	CREATE INDEX gateway_requests_time ON gateway_requests (time);
	CREATE TABLE audit_events (
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		time       INTEGER NOT NULL,
		actor      TEXT NOT NULL,
		kind       TEXT NOT NULL,
		machine_id TEXT NOT NULL,
		detail     TEXT NOT NULL
	) STRICT;
	CREATE INDEX audit_events_time ON audit_events (time, id);`,
}

// Open 打开数据库（不存在时创建，所在目录不存在时以 0700 创建），把文件权限收紧到 0600，并执行未完成的迁移。
func Open(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("store: 创建数据目录: %w", err)
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("store: 打开数据库文件: %w", err)
	}
	err = f.Chmod(0o600)
	f.Close()
	if err != nil {
		return nil, fmt.Errorf("store: 设置数据库文件权限: %w", err)
	}

	// 用 file: URI 并转义路径，避免路径里的 ? # % 被当成参数。SQLite 新建的 journal 文件沿用数据库文件的权限。
	dsn := "file:" + (&url.URL{Path: path}).EscapedPath() +
		"?_busy_timeout=5000&_journal_mode=DELETE&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("store: 打开数据库: %w", err)
	}
	db.SetMaxOpenConns(1)
	s := &Store{db: db}
	if err := s.migrate(context.Background()); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// Close 关闭数据库。
func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) migrate(ctx context.Context) error {
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil {
		return fmt.Errorf("store: 读取数据库版本: %w", err)
	}
	if v > len(migrations) {
		return fmt.Errorf("store: 数据库版本 %d 高于程序支持的 %d，请升级程序", v, len(migrations))
	}
	for ; v < len(migrations); v++ {
		err := s.inTx(ctx, func(tx *sql.Tx) error {
			if _, err := tx.ExecContext(ctx, migrations[v]); err != nil {
				return err
			}
			_, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", v+1))
			return err
		})
		if err != nil {
			return fmt.Errorf("store: 迁移到版本 %d: %w", v+1, err)
		}
	}
	return nil
}

// inTx 在一个事务里执行 fn，fn 返回错误时回滚。单连接下 fn 里只能用 tx，不能再用 s.db。
func (s *Store) inTx(ctx context.Context, fn func(tx *sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		tx.Rollback()
		return err
	}
	return tx.Commit()
}

// nanos 把时间转成存储值：零值为 NULL，其余为 Unix 纳秒。
func nanos(t time.Time) any {
	if t.IsZero() {
		return nil
	}
	return t.UnixNano()
}

// fromNanos 是 nanos 的逆操作，返回 UTC 时间。
func fromNanos(n sql.NullInt64) time.Time {
	if !n.Valid {
		return time.Time{}
	}
	return time.Unix(0, n.Int64).UTC()
}

// bound 把范围查询的边界转成 Unix 纳秒，零值视为最早时间。
func bound(t time.Time) int64 {
	if t.IsZero() {
		return math.MinInt64
	}
	return t.UnixNano()
}
