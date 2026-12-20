package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const accountCols = `email, refresh_token, access_token, access_expiry, project, tier_id, tier_name, paid_tier,
	status, status_detail, validation_url, enabled, note, quota, checked_at, last_used_at, created_at, updated_at`

func scanAccount(row interface{ Scan(...any) error }) (model.Account, error) {
	var (
		a                                                     model.Account
		quota                                                 sql.NullString
		accessExpiry, checkedAt, lastUsedAt, created, updated sql.NullInt64
	)
	err := row.Scan(&a.Email, &a.RefreshToken, &a.AccessToken, &accessExpiry, &a.Project, &a.TierID, &a.TierName,
		&a.PaidTier, &a.Status, &a.StatusDetail, &a.ValidationURL, &a.Enabled, &a.Note, &quota,
		&checkedAt, &lastUsedAt, &created, &updated)
	if err != nil {
		return model.Account{}, err
	}
	if quota.Valid {
		a.Quota = new(model.Quota)
		if err := json.Unmarshal([]byte(quota.String), a.Quota); err != nil {
			return model.Account{}, fmt.Errorf("store: 解析 %s 的额度数据: %w", a.Email, err)
		}
	}
	a.AccessExpiry = fromNanos(accessExpiry)
	a.CheckedAt = fromNanos(checkedAt)
	a.LastUsedAt = fromNanos(lastUsedAt)
	a.CreatedAt = fromNanos(created)
	a.UpdatedAt = fromNanos(updated)
	return a, nil
}

// ListAccounts 按 Email 排序返回全部账号。
func (s *Store) ListAccounts(ctx context.Context) ([]model.Account, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+accountCols+` FROM accounts ORDER BY email`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.Account{}
	for rows.Next() {
		a, err := scanAccount(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) GetAccount(ctx context.Context, email string) (model.Account, error) {
	a, err := scanAccount(s.db.QueryRowContext(ctx, `SELECT `+accountCols+` FROM accounts WHERE email = ?`, email))
	if errors.Is(err, sql.ErrNoRows) {
		return model.Account{}, model.ErrNotFound
	}
	return a, err
}

func (s *Store) UpsertAccount(ctx context.Context, a model.Account) error {
	var quota any
	if a.Quota != nil {
		b, err := json.Marshal(a.Quota)
		if err != nil {
			return err
		}
		quota = string(b)
	}
	_, err := s.db.ExecContext(ctx, `REPLACE INTO accounts (`+accountCols+`)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		a.Email, a.RefreshToken, a.AccessToken, nanos(a.AccessExpiry), a.Project, a.TierID, a.TierName,
		a.PaidTier, a.Status, a.StatusDetail, a.ValidationURL, a.Enabled, a.Note, quota,
		nanos(a.CheckedAt), nanos(a.LastUsedAt), nanos(a.CreatedAt), nanos(a.UpdatedAt))
	return err
}

func (s *Store) DeleteAccount(ctx context.Context, email string) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM accounts WHERE email = ?`, email)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return model.ErrNotFound
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM cooldowns WHERE email = ?`, email)
		return err
	})
}

// ListCooldowns 按 (Email, Group) 排序返回全部冷却记录，包括已过期的。
func (s *Store) ListCooldowns(ctx context.Context) ([]model.Cooldown, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT email, grp, until, reason FROM cooldowns ORDER BY email, grp`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.Cooldown{}
	for rows.Next() {
		var (
			c     model.Cooldown
			until sql.NullInt64
		)
		if err := rows.Scan(&c.Email, &c.Group, &until, &c.Reason); err != nil {
			return nil, err
		}
		c.Until = fromNanos(until)
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) PutCooldown(ctx context.Context, c model.Cooldown) error {
	_, err := s.db.ExecContext(ctx, `REPLACE INTO cooldowns (email, grp, until, reason) VALUES (?, ?, ?, ?)`,
		c.Email, c.Group, nanos(c.Until), c.Reason)
	return err
}

func (s *Store) DeleteCooldown(ctx context.Context, email string, g model.Group) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM cooldowns WHERE email = ? AND grp = ?`, email, g)
	return err
}

func (s *Store) AddEvent(ctx context.Context, e model.Event) (int64, error) {
	res, err := s.db.ExecContext(ctx, `INSERT INTO events (time, kind, email, grp, detail) VALUES (?, ?, ?, ?, ?)`,
		nanos(e.Time), e.Kind, e.Email, e.Group, e.Detail)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// RecentEvents 按时间倒序（同一时间按 ID 倒序）返回最近 limit 条；limit <= 0 时返回空。
func (s *Store) RecentEvents(ctx context.Context, limit int) ([]model.Event, error) {
	out := []model.Event{}
	if limit <= 0 {
		return out, nil
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, time, kind, email, grp, detail FROM events ORDER BY time DESC, id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			e  model.Event
			at sql.NullInt64
		)
		if err := rows.Scan(&e.ID, &at, &e.Kind, &e.Email, &e.Group, &e.Detail); err != nil {
			return nil, err
		}
		e.Time = fromNanos(at)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) AddRequest(ctx context.Context, r model.RequestLog) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO requests
		(time, email, model, grp, method, status, duration_ms, try, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		nanos(r.Time), r.Email, r.Model, r.Group, r.Method, r.Status, r.DurationMS, r.Try, r.Via)
	return err
}

// RequestCounts 统计时间不早于 since 的请求；since 为零值时统计全部。
func (s *Store) RequestCounts(ctx context.Context, since time.Time) (map[string]model.RequestCount, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT email, COUNT(*), SUM(status >= 400 OR status = 0)
		FROM requests WHERE time >= ? GROUP BY email`, bound(since))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]model.RequestCount{}
	for rows.Next() {
		var (
			email string
			c     model.RequestCount
		)
		if err := rows.Scan(&email, &c.Total, &c.Errors); err != nil {
			return nil, err
		}
		out[email] = c
	}
	return out, rows.Err()
}

func (s *Store) Prune(ctx context.Context, before time.Time) error {
	at := bound(before)
	return s.inTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM requests WHERE time < ?`, at); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM events WHERE time < ?`, at)
		return err
	})
}

func (s *Store) GetSetting(ctx context.Context, key string) (string, error) {
	var v string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, key).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return v, err
}

func (s *Store) SetSetting(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx, `REPLACE INTO settings (key, value) VALUES (?, ?)`, key, value)
	return err
}
