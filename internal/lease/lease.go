// Package lease 为远程网关请求提供会话级账号粘性。
package lease

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

type identityKey struct{}

// Identity 是中心网关识别一个远程会话所需的机器和 session ID。
type Identity struct {
	MachineID string
	SessionID string
}

// WithIdentity 将远程请求身份放入 context。没有身份的请求沿用原有轮换逻辑。
func WithIdentity(ctx context.Context, id Identity) context.Context {
	return context.WithValue(ctx, identityKey{}, id)
}

func identityFrom(ctx context.Context) (Identity, bool) {
	id, ok := ctx.Value(identityKey{}).(Identity)
	return id, ok && id.MachineID != "" && id.SessionID != ""
}

// AccountLeaser 是 pool.Pool 提供的指定账号租约接口。
type AccountLeaser interface {
	LeaseFor(context.Context, string, model.Group) (model.Lease, error)
}

// SessionPicker 是可选的按活跃会话负载选号接口，*pool.Pool 已实现。
type SessionPicker interface {
	PickForSession(ctx context.Context, group model.Group, exclude []string, active map[string]int) (model.Lease, error)
}

// SessionStore 是可选的远程会话持久化接口。持久化失败不会阻断请求。
type SessionStore interface {
	GetGatewaySession(context.Context, string, string, model.Group) (model.GatewaySession, error)
	UpsertGatewaySession(context.Context, model.GatewaySession) error
	ReleaseGatewaySession(context.Context, string, string, model.Group, time.Time) error
}

type Config struct {
	Base     model.Rotator
	Accounts AccountLeaser
	Store    SessionStore
	Idle     time.Duration
	Now      func() time.Time
	Log      *slog.Logger
}

type key struct {
	machine, session string
	group            model.Group
}

type entry struct {
	gen        uint64
	email      string
	createdAt  time.Time
	lastSeenAt time.Time
	requests   int64
}

// Scheduler 实现 model.Rotator。普通本机请求不携带身份，直接委托 Base。
type Scheduler struct {
	base     model.Rotator
	accounts AccountLeaser
	store    SessionStore
	idle     time.Duration
	now      func() time.Time
	log      *slog.Logger
	mu       sync.Mutex
	nextGen  uint64
	entries  map[key]entry
}

var _ model.Rotator = (*Scheduler)(nil)

func New(cfg Config) (*Scheduler, error) {
	if cfg.Base == nil {
		return nil, fmt.Errorf("lease: 缺少基础账号池")
	}
	if cfg.Idle <= 0 {
		cfg.Idle = 30 * time.Minute
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	if cfg.Accounts == nil {
		cfg.Accounts, _ = cfg.Base.(AccountLeaser)
	}
	return &Scheduler{base: cfg.Base, accounts: cfg.Accounts, store: cfg.Store, idle: cfg.Idle,
		now: cfg.Now, log: cfg.Log, entries: make(map[key]entry)}, nil
}

func (s *Scheduler) Pick(ctx context.Context, group model.Group, exclude []string) (model.Lease, error) {
	if err := ctx.Err(); err != nil {
		return model.Lease{}, err
	}
	id, ok := identityFrom(ctx)
	if !ok || group == "" {
		l, err := s.base.Pick(ctx, group, exclude)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return model.Lease{}, ctxErr
		}
		return l, err
	}
	k := key{machine: id.MachineID, session: id.SessionID, group: group}
	excluded := make(map[string]bool, len(exclude))
	for _, e := range exclude {
		excluded[e] = true
	}

	retried := false
	for {
		if err := ctx.Err(); err != nil {
			return model.Lease{}, err
		}
		now := s.now()
		s.mu.Lock()
		s.expireLocked(now)
		e, has := s.entries[k]
		if has {
			// 先续期再取令牌：取令牌较慢时，别的会话触发的过期清理不能把它删掉。
			if now.After(e.lastSeenAt) {
				e.lastSeenAt = now
			}
			s.entries[k] = e
		}
		s.mu.Unlock()
		skip := has && excluded[e.email]
		if has && !skip && s.accounts != nil {
			l, err := s.accounts.LeaseFor(ctx, e.email, group)
			if ctxErr := ctx.Err(); ctxErr != nil {
				return model.Lease{}, ctxErr
			}
			now = s.now()
			if err == nil {
				if s.touchOrReplaced(id, group, e, now, excluded) {
					continue
				}
				return l, nil
			}
			s.releaseGen(k, e.gen, now)
		}

		l, err := s.pickNew(ctx, k, group, exclude)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return model.Lease{}, ctxErr
		}
		if err != nil {
			if !retried && has && !skip && s.accounts == nil {
				retried = true
				s.releaseGen(k, e.gen, s.now())
				continue
			}
			return model.Lease{}, err
		}
		if has && !skip && s.accounts == nil && l.Email == e.email {
			s.touch(id, group, e, s.now())
			return l, nil
		}
		now = s.now()
		s.mu.Lock()
		s.expireLocked(now)
		cur, exists := s.entries[k]
		if exists && cur.email == l.Email {
			if now.After(cur.lastSeenAt) {
				cur.lastSeenAt = now
			}
			cur.requests++
			e = cur
			s.entries[k] = e
			s.mu.Unlock()
			s.persist(id, group, e, false)
			return l, nil
		}
		if exists && s.accounts != nil && !excluded[cur.email] {
			// 并发请求已先建立其他绑定，丢弃陈旧候选并回到循环首部通过 LeaseFor 复用现行绑定。
			s.mu.Unlock()
			continue
		}
		s.nextGen++
		e = entry{gen: s.nextGen, email: l.Email, createdAt: now, lastSeenAt: now, requests: 1}
		s.entries[k] = e
		s.mu.Unlock()
		s.persist(id, group, e, false)
		return l, nil
	}
}

func (s *Scheduler) Token(ctx context.Context, email string, force bool) (string, error) {
	return s.base.Token(ctx, email, force)
}

func (s *Scheduler) Report(ctx context.Context, at model.Attempt) bool {
	switchAccount := s.base.Report(ctx, at)
	id, ok := identityFrom(ctx)
	if !ok || at.Group == "" {
		return switchAccount
	}
	k := key{machine: id.MachineID, session: id.SessionID, group: at.Group}
	now := s.now()
	if switchAccount {
		s.mu.Lock()
		e, exists := s.entries[k]
		if exists && e.email == at.Email {
			delete(s.entries, k)
		}
		s.mu.Unlock()
		if exists && e.email == at.Email {
			s.persist(id, at.Group, e, true)
		}
	} else {
		s.mu.Lock()
		e, exists := s.entries[k]
		updated := exists && e.email == at.Email
		if updated {
			if now.After(e.lastSeenAt) {
				e.lastSeenAt = now
			}
			s.entries[k] = e
		}
		s.mu.Unlock()
		if updated {
			s.persist(id, at.Group, e, false)
		}
	}
	return switchAccount
}

// Release 立即释放远程会话的某个额度组租约。
func (s *Scheduler) Release(machineID, sessionID string, group model.Group) {
	if machineID == "" || sessionID == "" || group == "" {
		return
	}
	s.releaseKey(key{machine: machineID, session: sessionID, group: group}, "", s.now())
}

func (s *Scheduler) touch(id Identity, group model.Group, e entry, now time.Time) {
	k := key{machine: id.MachineID, session: id.SessionID, group: group}
	s.mu.Lock()
	cur, ok := s.touchLocked(k, e, now)
	s.mu.Unlock()
	if ok {
		s.persist(id, group, cur, false)
	}
}

// releaseKey 释放指定租约；email 非空时仅在当前绑定仍是该账号时才删除，避免延迟失败误删新绑定。
func (s *Scheduler) releaseKey(k key, email string, now time.Time) {
	s.releaseIf(k, now, func(cur entry) bool { return email == "" || cur.email == email })
}

func (s *Scheduler) releaseGen(k key, gen uint64, now time.Time) {
	s.releaseIf(k, now, func(cur entry) bool { return cur.gen == gen })
}

func (s *Scheduler) releaseIf(k key, now time.Time, match func(entry) bool) {
	s.mu.Lock()
	cur, ok := s.entries[k]
	released := ok && match(cur)
	if released {
		delete(s.entries, k)
	}
	s.mu.Unlock()
	if released && s.store != nil {
		if err := s.store.ReleaseGatewaySession(context.Background(), k.machine, k.session, k.group, now); err != nil {
			s.log.Warn("lease: 持久化会话释放失败", "machine", k.machine, "err", err)
		}
	}
}

func (s *Scheduler) expireLocked(now time.Time) {
	for k, e := range s.entries {
		if now.Sub(e.lastSeenAt) > s.idle {
			delete(s.entries, k)
		}
	}
}

func (s *Scheduler) persist(id Identity, group model.Group, e entry, released bool) {
	if s.store == nil {
		return
	}
	g := model.GatewaySession{MachineID: id.MachineID, SessionID: id.SessionID, Group: group,
		Email: e.email, CreatedAt: e.createdAt, LastSeenAt: e.lastSeenAt, RequestCount: e.requests}
	if released {
		g.ReleasedAt = s.now()
	}
	if err := s.store.UpsertGatewaySession(context.Background(), g); err != nil {
		s.log.Warn("lease: 持久化会话失败", "machine", id.MachineID, "err", err)
	}
}

func (s *Scheduler) pickNew(ctx context.Context, self key, group model.Group, exclude []string) (model.Lease, error) {
	picker, ok := s.base.(SessionPicker)
	if !ok {
		return s.base.Pick(ctx, group, exclude)
	}
	now := s.now()
	s.mu.Lock()
	s.expireLocked(now)
	active := s.activeCountsLocked(group, self)
	s.mu.Unlock()
	return picker.PickForSession(ctx, group, exclude, active)
}

func (s *Scheduler) activeCountsLocked(group model.Group, self key) map[string]int {
	counts := make(map[string]int)
	for k, e := range s.entries {
		if k.group == group && k != self {
			counts[e.email]++
		}
	}
	return counts
}

func (s *Scheduler) touchOrReplaced(id Identity, group model.Group, e entry, now time.Time, excluded map[string]bool) bool {
	k := key{machine: id.MachineID, session: id.SessionID, group: group}
	s.mu.Lock()
	cur, ok := s.touchLocked(k, e, now)
	if ok {
		s.mu.Unlock()
		s.persist(id, group, cur, false)
		return false
	}
	s.expireLocked(now)
	existing, exists := s.entries[k]
	replaced := exists && existing.gen != e.gen && !excluded[existing.email]
	s.mu.Unlock()
	return replaced
}

func (s *Scheduler) touchLocked(k key, e entry, now time.Time) (entry, bool) {
	cur, exists := s.entries[k]
	if !exists || cur.gen != e.gen {
		return entry{}, false
	}
	if now.After(cur.lastSeenAt) {
		cur.lastSeenAt = now
	}
	cur.requests++
	s.entries[k] = cur
	return cur, true
}
