package pool

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// 令牌里带 SECRET，泄露检查搜这个字符串。
const (
	rtPrefix = "rt-SECRET-"
	atPrefix = "at-SECRET-"
	project  = "aicode-consumers"
)

var t0 = time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

// fakeStore 是内存版 model.Store。
type fakeStore struct {
	mu        sync.Mutex
	accounts  map[string]model.Account
	cooldowns map[cdKey]model.Cooldown
	events    []model.Event
	requests  []model.RequestLog
	settings  map[string]string
	prunes    []time.Time
}

func newFakeStore() *fakeStore {
	return &fakeStore{accounts: map[string]model.Account{}, cooldowns: map[cdKey]model.Cooldown{}, settings: map[string]string{}}
}

func (s *fakeStore) ListAccounts(context.Context) ([]model.Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []model.Account
	for _, a := range s.accounts {
		out = append(out, a)
	}
	return out, nil
}

func (s *fakeStore) GetAccount(_ context.Context, email string) (model.Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a, ok := s.accounts[email]
	if !ok {
		return a, model.ErrNotFound
	}
	return a, nil
}

func (s *fakeStore) UpsertAccount(_ context.Context, a model.Account) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.accounts[a.Email] = a
	return nil
}

func (s *fakeStore) DeleteAccount(_ context.Context, email string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.accounts[email]; !ok {
		return model.ErrNotFound
	}
	delete(s.accounts, email)
	for k := range s.cooldowns {
		if k.email == email {
			delete(s.cooldowns, k)
		}
	}
	return nil
}

func (s *fakeStore) ListCooldowns(context.Context) ([]model.Cooldown, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []model.Cooldown
	for _, c := range s.cooldowns {
		out = append(out, c)
	}
	return out, nil
}

func (s *fakeStore) PutCooldown(_ context.Context, c model.Cooldown) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cooldowns[cdKey{c.Email, c.Group}] = c
	return nil
}

func (s *fakeStore) DeleteCooldown(_ context.Context, email string, g model.Group) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.cooldowns, cdKey{email, g})
	return nil
}

func (s *fakeStore) AddEvent(_ context.Context, e model.Event) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e.ID = int64(len(s.events) + 1)
	s.events = append(s.events, e)
	return e.ID, nil
}

func (s *fakeStore) RecentEvents(_ context.Context, limit int) ([]model.Event, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []model.Event
	for i := len(s.events) - 1; i >= 0 && len(out) < limit; i-- {
		out = append(out, s.events[i])
	}
	return out, nil
}

func (s *fakeStore) AddRequest(_ context.Context, r model.RequestLog) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = append(s.requests, r)
	return nil
}

func (s *fakeStore) RequestCounts(_ context.Context, since time.Time) (map[string]model.RequestCount, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]model.RequestCount{}
	for _, r := range s.requests {
		if r.Time.Before(since) {
			continue
		}
		c := out[r.Email]
		c.Total++
		if r.Status == 0 || r.Status >= 400 {
			c.Errors++
		}
		out[r.Email] = c
	}
	return out, nil
}

func (s *fakeStore) Prune(_ context.Context, before time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.prunes = append(s.prunes, before)
	return nil
}

func (s *fakeStore) GetSetting(_ context.Context, key string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.settings[key], nil
}

func (s *fakeStore) SetSetting(_ context.Context, key, value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settings[key] = value
	return nil
}

func (s *fakeStore) Close() error { return nil }

func (s *fakeStore) account(t *testing.T, email string) model.Account {
	t.Helper()
	a, err := s.GetAccount(context.Background(), email)
	if err != nil {
		t.Fatalf("store 里没有 %s", email)
	}
	return a
}

func (s *fakeStore) setting(key string) string {
	v, _ := s.GetSetting(context.Background(), key)
	return v
}

func (s *fakeStore) cooldown(email string, g model.Group) (model.Cooldown, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.cooldowns[cdKey{email, g}]
	return c, ok
}

// eventsOf 按时间顺序返回某类事件。
func (s *fakeStore) eventsOf(kind string) []model.Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []model.Event
	for _, e := range s.events {
		if e.Kind == kind {
			out = append(out, e)
		}
	}
	return out
}

// fakeAPI 是 model.GoogleAPI 的假实现，按邮箱配置结果。令牌格式：rtPrefix+邮箱、atPrefix+邮箱+"#序号"。
type fakeAPI struct {
	clk *clock

	mu          sync.Mutex
	refreshes   map[string]int
	refreshErr  map[string]error
	newRT       map[string]string // Refresh 时返回的新 refresh_token
	refreshGate chan struct{}     // 非 nil 时 Refresh 阻塞到它关闭
	loads       map[string]int
	ca          map[string]model.CodeAssist
	caErr       map[string]error
	quotas      map[string]int
	quota       map[string]*model.Quota // 没配置时返回满额 Pro 额度
	quotaErr    map[string]error
	quotaTokens []string // QuotaSummary 收到的 access token
}

func newFakeAPI(clk *clock) *fakeAPI {
	return &fakeAPI{
		clk: clk, refreshes: map[string]int{}, refreshErr: map[string]error{}, newRT: map[string]string{},
		loads: map[string]int{}, ca: map[string]model.CodeAssist{}, caErr: map[string]error{},
		quotas: map[string]int{}, quota: map[string]*model.Quota{}, quotaErr: map[string]error{},
	}
}

func emailOfAT(at string) string {
	e, _, _ := strings.Cut(strings.TrimPrefix(at, atPrefix), "#")
	return e
}

func (f *fakeAPI) Refresh(_ context.Context, rt string) (model.OAuthToken, error) {
	email := strings.TrimPrefix(rt, rtPrefix)
	email, _, _ = strings.Cut(email, "#")
	f.mu.Lock()
	f.refreshes[email]++
	n := f.refreshes[email]
	gate, err, newRT := f.refreshGate, f.refreshErr[email], f.newRT[email]
	f.mu.Unlock()
	if gate != nil {
		<-gate
	}
	if err != nil {
		return model.OAuthToken{}, err
	}
	return model.OAuthToken{AccessToken: fmt.Sprintf("%s%s#%d", atPrefix, email, n), RefreshToken: newRT, Expiry: f.clk.Now().Add(time.Hour)}, nil
}

func (f *fakeAPI) LoadCodeAssist(_ context.Context, at string) (model.CodeAssist, error) {
	email := emailOfAT(at)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loads[email]++
	if err := f.caErr[email]; err != nil {
		return model.CodeAssist{}, err
	}
	if ca, ok := f.ca[email]; ok {
		return ca, nil
	}
	return model.CodeAssist{Project: project, TierID: "g1-pro-tier", TierName: "Gemini Code Assist Pro"}, nil
}

func (f *fakeAPI) QuotaSummary(_ context.Context, at, proj string) (model.Quota, error) {
	email := emailOfAT(at)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.quotas[email]++
	f.quotaTokens = append(f.quotaTokens, at)
	if err := f.quotaErr[email]; err != nil {
		return model.Quota{}, err
	}
	if q := f.quota[email]; q != nil {
		return *q, nil
	}
	return *pro(1, 1), nil
}

// set 在锁内修改假接口的配置。
func (f *fakeAPI) set(fn func(f *fakeAPI)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	fn(f)
}

func (f *fakeAPI) count(m *map[string]int, email string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return (*m)[email]
}

func (f *fakeAPI) refreshCount(email string) int { return f.count(&f.refreshes, email) }
func (f *fakeAPI) loadCount(email string) int    { return f.count(&f.loads, email) }
func (f *fakeAPI) quotaCount(email string) int   { return f.count(&f.quotas, email) }

var errTemp = errors.New("dial tcp 142.250.0.1:443: i/o timeout")

func invalidGrant() error {
	return &model.APIError{Op: "token", Status: 400, Reason: "invalid_grant", Body: `{"error":"invalid_grant","error_description":"Token has been expired or revoked."}`}
}

// pro 是 Pro 号额度：gemini、3p 两组，各有 5h 和 weekly 窗口；参数是 5h 窗口的剩余。
func pro(gem, p3 float64) *model.Quota {
	return &model.Quota{FetchedAt: t0, Groups: []model.GroupQuota{
		{Group: model.GroupGemini, DisplayName: "Gemini Models", Buckets: []model.Bucket{
			{BucketID: "gemini-5h", Window: "5h", Remaining: gem, ResetTime: t0.Add(5 * time.Hour)},
			{BucketID: "gemini-weekly", Window: "weekly", Remaining: 1, ResetTime: t0.Add(7 * 24 * time.Hour)},
		}},
		{Group: model.Group3P, DisplayName: "Claude and GPT models", Buckets: []model.Bucket{
			{BucketID: "3p-5h", Window: "5h", Remaining: p3, ResetTime: t0.Add(5 * time.Hour)},
			{BucketID: "3p-weekly", Window: "weekly", Remaining: 1, ResetTime: t0.Add(7 * 24 * time.Hour)},
		}},
	}}
}

// free 是免费号额度：只有 gemini weekly。
func free(gem float64) *model.Quota {
	return &model.Quota{FetchedAt: t0, Groups: []model.GroupQuota{
		{Group: model.GroupGemini, DisplayName: "Gemini Models", Buckets: []model.Bucket{
			{BucketID: "gemini-weekly", Window: "weekly", Remaining: gem, ResetTime: t0.Add(7 * 24 * time.Hour)},
		}},
	}}
}

// acct 是一个可用账号：令牌 1 小时后过期，刚检查过额度。
func acct(email string, q *model.Quota) model.Account {
	return model.Account{
		Email: email, RefreshToken: rtPrefix + email, AccessToken: atPrefix + email + "#0", AccessExpiry: t0.Add(time.Hour),
		Project: project, Status: model.StatusActive, Enabled: true, Quota: q, CheckedAt: t0, CreatedAt: t0,
	}
}

type env struct {
	p   *Pool
	st  *fakeStore
	api *fakeAPI
	clk *clock
	log *bytes.Buffer
}

// newEnv 用给定账号和设置建一个池；settings 依次是 key、value。
func newEnv(t *testing.T, accs []model.Account, settings ...string) *env {
	t.Helper()
	st := newFakeStore()
	for _, a := range accs {
		st.accounts[a.Email] = a
	}
	for i := 0; i+1 < len(settings); i += 2 {
		st.settings[settings[i]] = settings[i+1]
	}
	clk := &clock{t: t0}
	return openEnv(t, st, newFakeAPI(clk), clk)
}

func openEnv(t *testing.T, st *fakeStore, api *fakeAPI, clk *clock) *env {
	t.Helper()
	var buf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&buf, nil))
	p, err := New(st, api, Config{Now: clk.Now}, log)
	if err != nil {
		t.Fatal(err)
	}
	p.gap = 0
	t.Cleanup(p.tasks.Wait)
	return &env{p: p, st: st, api: api, clk: clk, log: &buf}
}

func (e *env) pick(t *testing.T, g model.Group, exclude ...string) string {
	t.Helper()
	l, err := e.p.Pick(context.Background(), g, exclude)
	if err != nil {
		t.Fatalf("Pick(%q, %v): %v", g, exclude, err)
	}
	return l.Email
}

// lastDetail 返回某类最后一条事件的说明。
func (e *env) lastDetail(kind string) string {
	evs := e.st.eventsOf(kind)
	if len(evs) == 0 {
		return ""
	}
	return evs[len(evs)-1].Detail
}

func (e *env) account(email string) model.Account {
	e.p.mu.Lock()
	defer e.p.mu.Unlock()
	return *e.p.accounts[email]
}

// eventually 轮询 cond 直到为真或超时，只用于等后台 goroutine。
func eventually(d time.Duration, cond func() bool) bool {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return true
		}
		time.Sleep(time.Millisecond)
	}
	return cond()
}

func names(accs []model.AccountView) []string {
	var out []string
	for _, a := range accs {
		out = append(out, a.Email)
	}
	return out
}

func eq[T comparable](t *testing.T, what string, got, want T) {
	t.Helper()
	if got != want {
		t.Fatalf("%s = %v，期望 %v", what, got, want)
	}
}

func eqSlice[T comparable](t *testing.T, what string, got, want []T) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s = %v，期望 %v", what, got, want)
	}
}
