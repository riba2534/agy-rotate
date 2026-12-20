package store

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func scanMachine(row interface{ Scan(...any) error }) (model.Machine, error) {
	var m model.Machine
	var created, seen sql.NullInt64
	err := row.Scan(&m.ID, &m.Name, &m.TokenHash, &m.TokenPrefix, &m.Enabled, &created, &seen,
		&m.LastIP, &m.ClientVersion, &m.Note)
	if err != nil {
		return model.Machine{}, err
	}
	m.CreatedAt, m.LastSeenAt = fromNanos(created), fromNanos(seen)
	return m, nil
}

func (s *Store) CreateMachine(ctx context.Context, m model.Machine) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO machines
        (id, name, token_hash, token_prefix, enabled, created_at, last_seen_at, last_ip, client_version, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, m.ID, m.Name, m.TokenHash, m.TokenPrefix, m.Enabled,
		nanos(m.CreatedAt), nanos(m.LastSeenAt), m.LastIP, m.ClientVersion, m.Note)
	return err
}

func (s *Store) GetMachine(ctx context.Context, id string) (model.Machine, error) {
	m, err := scanMachine(s.db.QueryRowContext(ctx, `SELECT id, name, token_hash, token_prefix, enabled,
        created_at, last_seen_at, last_ip, client_version, note FROM machines WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return model.Machine{}, model.ErrNotFound
	}
	return m, err
}

func (s *Store) GetMachineByTokenHash(ctx context.Context, hash string) (model.Machine, error) {
	m, err := scanMachine(s.db.QueryRowContext(ctx, `SELECT id, name, token_hash, token_prefix, enabled,
        created_at, last_seen_at, last_ip, client_version, note FROM machines WHERE token_hash = ?`, hash))
	if errors.Is(err, sql.ErrNoRows) {
		return model.Machine{}, model.ErrNotFound
	}
	return m, err
}

func (s *Store) ListMachines(ctx context.Context) ([]model.Machine, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, token_hash, token_prefix, enabled,
        created_at, last_seen_at, last_ip, client_version, note FROM machines ORDER BY name, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.Machine{}
	for rows.Next() {
		m, err := scanMachine(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) SetMachineEnabled(ctx context.Context, id string, enabled bool) error {
	res, err := s.db.ExecContext(ctx, `UPDATE machines SET enabled = ? WHERE id = ?`, enabled, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return model.ErrNotFound
	}
	return nil
}

func (s *Store) DeleteMachine(ctx context.Context, id string) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM machines WHERE id = ?`, id)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return model.ErrNotFound
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM gateway_sessions WHERE machine_id = ?`, id)
		return err
	})
}

func (s *Store) TouchMachine(ctx context.Context, id, ip, version string, at time.Time) error {
	res, err := s.db.ExecContext(ctx, `UPDATE machines SET last_seen_at = ?, last_ip = ?, client_version = ? WHERE id = ?`,
		nanos(at), ip, version, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return model.ErrNotFound
	}
	return nil
}

func scanGatewaySession(row interface{ Scan(...any) error }) (model.GatewaySession, error) {
	var g model.GatewaySession
	var created, seen, released sql.NullInt64
	err := row.Scan(&g.MachineID, &g.SessionID, &g.Group, &g.Email, &created, &seen, &g.RequestCount, &released)
	if err != nil {
		return model.GatewaySession{}, err
	}
	g.CreatedAt, g.LastSeenAt, g.ReleasedAt = fromNanos(created), fromNanos(seen), fromNanos(released)
	return g, nil
}

func (s *Store) UpsertGatewaySession(ctx context.Context, g model.GatewaySession) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO gateway_sessions
        (machine_id, session_id, grp, email, created_at, last_seen_at, request_count, released_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(machine_id, session_id, grp) DO UPDATE SET email = excluded.email,
        last_seen_at = excluded.last_seen_at, request_count = excluded.request_count, released_at = excluded.released_at`,
		g.MachineID, g.SessionID, g.Group, g.Email, nanos(g.CreatedAt), nanos(g.LastSeenAt), g.RequestCount, nanos(g.ReleasedAt))
	return err
}

func (s *Store) GetGatewaySession(ctx context.Context, machineID, sessionID string, group model.Group) (model.GatewaySession, error) {
	g, err := scanGatewaySession(s.db.QueryRowContext(ctx, `SELECT machine_id, session_id, grp, email,
        created_at, last_seen_at, request_count, released_at FROM gateway_sessions
        WHERE machine_id = ? AND session_id = ? AND grp = ?`, machineID, sessionID, group))
	if errors.Is(err, sql.ErrNoRows) {
		return model.GatewaySession{}, model.ErrNotFound
	}
	return g, err
}

func (s *Store) ListGatewaySessions(ctx context.Context, includeReleased bool) ([]model.GatewaySession, error) {
	query := `SELECT machine_id, session_id, grp, email, created_at, last_seen_at, request_count, released_at FROM gateway_sessions`
	if !includeReleased {
		query += ` WHERE released_at IS NULL`
	}
	query += ` ORDER BY last_seen_at DESC`
	rows, err := s.db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.GatewaySession{}
	for rows.Next() {
		g, err := scanGatewaySession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Store) ReleaseGatewaySession(ctx context.Context, machineID, sessionID string, group model.Group, at time.Time) error {
	_, err := s.db.ExecContext(ctx, `UPDATE gateway_sessions SET released_at = ?
        WHERE machine_id = ? AND session_id = ? AND grp = ?`, nanos(at), machineID, sessionID, group)
	return err
}

func (s *Store) AddGatewayRequest(ctx context.Context, r model.GatewayRequest) (int64, error) {
	res, err := s.db.ExecContext(ctx, `INSERT INTO gateway_requests
        (time, machine_id, session_id, email, grp, model, method, status, duration_ms, retry_count, request_id, error_kind)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, nanos(r.Time), r.MachineID, r.SessionID, r.Email, r.Group,
		r.Model, r.Method, r.Status, r.Duration.Milliseconds(), r.RetryCount, r.RequestID, r.ErrorKind)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (s *Store) AddAuditEvent(ctx context.Context, e model.AuditEvent) (int64, error) {
	res, err := s.db.ExecContext(ctx, `INSERT INTO audit_events
        (time, actor, kind, machine_id, detail) VALUES (?, ?, ?, ?, ?)`, nanos(e.Time), e.Actor, e.Kind, e.MachineID, e.Detail)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}
