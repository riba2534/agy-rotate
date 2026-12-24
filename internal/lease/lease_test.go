package lease

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

type fakeRot struct {
	mu           sync.Mutex
	picks        int
	reports      int
	reportSwitch bool
	pickGate     chan struct{}
	picked       chan struct{}
}

func (f *fakeRot) Pick(context.Context, model.Group, []string) (model.Lease, error) {
	f.mu.Lock()
	f.picks++
	gate, picked := f.pickGate, f.picked
	f.mu.Unlock()
	if picked != nil {
		picked <- struct{}{}
	}
	if gate != nil {
		<-gate
	}
	return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
}
func (f *fakeRot) Token(context.Context, string, bool) (string, error) { return "t", nil }
func (f *fakeRot) Report(context.Context, model.Attempt) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reports++
	return f.reportSwitch
}

type fakeAccounts struct {
	mu    sync.Mutex
	calls int
}

func (f *fakeAccounts) LeaseFor(context.Context, string) (model.Lease, error) {
	f.mu.Lock()
	f.calls++
	f.mu.Unlock()
	return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
}

type fakeSessionStore struct {
	mu       sync.Mutex
	upserts  []model.GatewaySession
	releases int
}

func (f *fakeSessionStore) GetGatewaySession(context.Context, string, string, model.Group) (model.GatewaySession, error) {
	return model.GatewaySession{}, model.ErrNotFound
}
func (f *fakeSessionStore) UpsertGatewaySession(_ context.Context, g model.GatewaySession) error {
	f.mu.Lock()
	f.upserts = append(f.upserts, g)
	f.mu.Unlock()
	return nil
}
func (f *fakeSessionStore) ReleaseGatewaySession(context.Context, string, string, model.Group, time.Time) error {
	f.mu.Lock()
	f.releases++
	f.mu.Unlock()
	return nil
}

func TestSchedulerPinsSession(t *testing.T) {
	base := &fakeRot{}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	now := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if base.picks != 1 || accounts.calls != 1 {
		t.Fatalf("base picks=%d account calls=%d", base.picks, accounts.calls)
	}
	now = now.Add(time.Minute)
	s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 200})
	if got := st.upserts[len(st.upserts)-1]; got.RequestCount != 2 || !got.LastSeenAt.Equal(now) {
		t.Fatalf("Report 不应重复累加请求次数，got=%+v", got)
	}
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if accounts.calls != 2 {
		t.Fatalf("expected pinned account after success, calls=%d", accounts.calls)
	}
	if got := st.upserts[len(st.upserts)-1]; got.RequestCount != 3 {
		t.Fatalf("期望累计 3 次请求，got=%d", got.RequestCount)
	}
}

func TestSchedulerReleasesOnAccountFailure(t *testing.T) {
	base := &fakeRot{reportSwitch: true}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	if _, err := s.Pick(ctx, model.Group3P, nil); err != nil {
		t.Fatal(err)
	}
	if !s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.Group3P, Status: 429}) {
		t.Fatal("expected Report to signal account switch")
	}
	if got := st.upserts[len(st.upserts)-1]; got.ReleasedAt.IsZero() {
		t.Fatalf("expected released session to be persisted, got=%+v", got)
	}
	if _, err := s.Pick(ctx, model.Group3P, nil); err != nil {
		t.Fatal(err)
	}
	if base.picks != 2 || accounts.calls != 0 {
		t.Fatalf("expected new pick via base after failure, base.picks=%d accounts.calls=%d", base.picks, accounts.calls)
	}
}

func TestSchedulerReportIgnoresReleasedSession(t *testing.T) {
	base := &fakeRot{}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	s, err := New(Config{Base: base, Accounts: accounts, Store: st, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	s.Release("m", "s", model.GroupGemini)
	before := len(st.upserts)
	s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 200})
	if len(st.upserts) != before {
		t.Fatalf("已释放会话的 Report 不应写入新记录，got=%+v", st.upserts[len(st.upserts)-1])
	}
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if base.picks != 2 || accounts.calls != 0 {
		t.Fatalf("已释放会话不应被 Report 写回空条目，base.picks=%d accounts.calls=%d", base.picks, accounts.calls)
	}
}

func TestSchedulerConcurrentInitialPickPreservesCount(t *testing.T) {
	gate := make(chan struct{})
	picked := make(chan struct{}, 2)
	base := &fakeRot{pickGate: gate, picked: picked}
	accounts := &fakeAccounts{}
	s, err := New(Config{Base: base, Accounts: accounts, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
				t.Errorf("Pick failed: %v", err)
			}
		}()
	}
	<-picked
	<-picked
	close(gate)
	wg.Wait()

	s.mu.Lock()
	got := s.entries[key{machine: "m", session: "s", group: model.GroupGemini}]
	s.mu.Unlock()
	if got.requests != 2 {
		t.Fatalf("并发首次 Pick 应累计 2 次请求，got=%d", got.requests)
	}
}

// slowAccounts 在 LeaseFor 期间执行 during，模拟取令牌较慢时别的会话发来请求。
type slowAccounts struct {
	fakeAccounts
	during func()
}

func (f *slowAccounts) LeaseFor(ctx context.Context, email string) (model.Lease, error) {
	if during := f.during; during != nil {
		f.during = nil
		during()
	}
	return f.fakeAccounts.LeaseFor(ctx, email)
}

func TestSchedulerKeepsLeaseWhileFetchingToken(t *testing.T) {
	base := &fakeRot{}
	accounts := &slowAccounts{}
	now := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	s, err := New(Config{Base: base, Accounts: accounts, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	other := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "other"})
	pick := func(ctx context.Context) {
		t.Helper()
		if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
	}
	pick(ctx)
	now = now.Add(29 * time.Minute)
	accounts.during = func() {
		now = now.Add(2 * time.Minute)
		pick(other) // 触发过期清理
	}
	pick(ctx)
	pick(ctx)
	// 只有两个会话的首次请求走基础池，原会话的租约一直保留。
	if base.picks != 2 || accounts.calls != 2 {
		t.Fatalf("租约在取令牌期间丢失：base.picks=%d accounts.calls=%d", base.picks, accounts.calls)
	}
}
