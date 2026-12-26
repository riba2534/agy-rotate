package lease

import (
	"context"
	"errors"
	"maps"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

type fakeSessionPicker struct {
	fakeRot
	mu            sync.Mutex
	sessionPicks  int
	lastActive    map[string]int
	onSessionPick func(context.Context, model.Group, []string, map[string]int) (model.Lease, error)
}

func (f *fakeSessionPicker) PickForSession(ctx context.Context, group model.Group, exclude []string, active map[string]int) (model.Lease, error) {
	f.mu.Lock()
	f.sessionPicks++
	f.lastActive = maps.Clone(active)
	fn := f.onSessionPick
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx, group, exclude, active)
	}
	return f.fakeRot.Pick(ctx, group, exclude)
}

// fakePoolBase 同时实现 Rotator、AccountLeaser 和 SessionPicker，模拟仅传 Base 的 *pool.Pool。
type fakePoolBase struct {
	fakeSessionPicker
	fakeAccounts
}

type pickRes struct {
	lease model.Lease
	err   error
}

type raceHarness struct {
	picker   *fakeSessionPicker
	accounts *fakeAccounts
	store    *fakeSessionStore
	sched    *Scheduler
	mu       sync.Mutex
	now      time.Time
	xCtx     context.Context
	kCtx     context.Context
	k        key
}

func newRaceHarness(t *testing.T) *raceHarness {
	t.Helper()
	h := &raceHarness{
		picker:   &fakeSessionPicker{},
		accounts: &fakeAccounts{},
		store:    &fakeSessionStore{},
		now:      time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC),
		xCtx:     WithIdentity(context.Background(), Identity{MachineID: "m0", SessionID: "x"}),
		kCtx:     WithIdentity(context.Background(), Identity{MachineID: "m1", SessionID: "k"}),
		k:        key{machine: "m1", session: "k", group: model.GroupGemini},
	}
	s, err := New(Config{
		Base:     h.picker,
		Accounts: h.accounts,
		Store:    h.store,
		Idle:     30 * time.Minute,
		Now:      func() time.Time { h.mu.Lock(); defer h.mu.Unlock(); return h.now },
	})
	if err != nil {
		t.Fatal(err)
	}
	h.sched = s
	return h
}

func (h *raceHarness) advance(d time.Duration) time.Time {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.now = h.now.Add(d)
	return h.now
}

func (h *raceHarness) entry() (entry, bool) {
	h.sched.mu.Lock()
	defer h.sched.mu.Unlock()
	e, ok := h.sched.entries[h.k]
	return e, ok
}

// startContendedInitialPick 建立会话 X->a@example.com，让会话 K 的请求 1 选到 b@example.com 后阻塞在 pickGate，
// 随后释放 X 并由请求 2 抢先为会话 K 提交 a@example.com；调用方关闭 pickGate 后即可观察请求 1 的并发合并行为。
func (h *raceHarness) startContendedInitialPick(t *testing.T, fallbackPick func(map[string]int) (model.Lease, error)) (req1Ch <-chan pickRes, pickGate chan struct{}) {
	t.Helper()
	req1Entered := make(chan struct{})
	pickGate = make(chan struct{})
	var req1Once sync.Once
	var pickCalls sync.Mutex
	calls := 0
	h.picker.onSessionPick = func(_ context.Context, _ model.Group, _ []string, active map[string]int) (model.Lease, error) {
		pickCalls.Lock()
		calls++
		n := calls
		pickCalls.Unlock()
		switch {
		case n == 1:
			return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
		case n == 2:
			req1Once.Do(func() { close(req1Entered) })
			<-pickGate
			return model.Lease{Email: "b@example.com", AccessToken: "t", Project: "p"}, nil
		case n == 3:
			return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
		default:
			if fallbackPick != nil {
				return fallbackPick(active)
			}
			return model.Lease{Email: "c@example.com", AccessToken: "t", Project: "p"}, nil
		}
	}
	if l, err := h.sched.Pick(h.xCtx, model.GroupGemini, nil); err != nil || l.Email != "a@example.com" {
		t.Fatalf("X 首次 Pick = %+v, %v", l, err)
	}
	ch := make(chan pickRes, 1)
	go func() {
		l, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil)
		ch <- pickRes{lease: l, err: err}
	}()
	<-req1Entered
	h.sched.Release("m0", "x", model.GroupGemini)
	if l2, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil); err != nil || l2.Email != "a@example.com" {
		t.Fatalf("K 请求 2 应先选到 a@example.com，got=%+v err=%v", l2, err)
	}
	return ch, pickGate
}

func TestSchedulerPassesGroupActiveCountsToSessionPicker(t *testing.T) {
	picker := &fakeSessionPicker{}
	accounts := &fakeAccounts{}
	now := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)
	s, err := New(Config{Base: picker, Accounts: accounts, Idle: 30 * time.Minute, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}

	emails := []string{"a@example.com", "b@example.com", "a@example.com", "b@example.com", "c@example.com"}
	picker.onSessionPick = func(_ context.Context, _ model.Group, _ []string, _ map[string]int) (model.Lease, error) {
		email := emails[0]
		emails = emails[1:]
		return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
	}

	m1s1 := WithIdentity(context.Background(), Identity{MachineID: "m1", SessionID: "s1"})
	m2s1 := WithIdentity(context.Background(), Identity{MachineID: "m2", SessionID: "s1"})
	m3s1 := WithIdentity(context.Background(), Identity{MachineID: "m3", SessionID: "s1"})

	if _, err := s.Pick(m1s1, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if len(picker.lastActive) != 0 {
		t.Fatalf("首个会话 active 应为空，got=%v", picker.lastActive)
	}
	if _, err := s.Pick(m2s1, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if picker.lastActive["a@example.com"] != 1 || len(picker.lastActive) != 1 {
		t.Fatalf("第 2 个会话应看到 a=1，got=%v", picker.lastActive)
	}
	if _, err := s.Pick(m1s1, model.Group3P, nil); err != nil {
		t.Fatal(err)
	}
	if len(picker.lastActive) != 0 {
		t.Fatalf("3p 分组 active 应独立为空，got=%v", picker.lastActive)
	}
	if _, err := s.Pick(m1s1, model.GroupGemini, []string{"a@example.com"}); err != nil {
		t.Fatal(err)
	}
	if picker.lastActive["a@example.com"] != 0 || picker.lastActive["b@example.com"] != 1 {
		t.Fatalf("重选时不应计入自身旧绑定，got=%v", picker.lastActive)
	}
	now = now.Add(31 * time.Minute)
	if _, err := s.Pick(m3s1, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if len(picker.lastActive) != 0 {
		t.Fatalf("过期会话不应计入 active，got=%v", picker.lastActive)
	}

	before := picker.sessionPicks
	if _, err := s.Pick(context.Background(), model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pick(m1s1, "", nil); err != nil {
		t.Fatal(err)
	}
	if picker.sessionPicks != before {
		t.Fatalf("无身份或空分组请求不应走 PickForSession：before=%d after=%d", before, picker.sessionPicks)
	}
}

func TestSchedulerAutoWiresAccountLeaserAndFallbackExpiry(t *testing.T) {
	base := &fakePoolBase{}
	base.fakeSessionPicker.onSessionPick = func(_ context.Context, _ model.Group, _ []string, active map[string]int) (model.Lease, error) {
		if active["a@example.com"] == 0 {
			return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
		}
		return model.Lease{Email: "b@example.com", AccessToken: "t", Project: "p"}, nil
	}
	now := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)
	s, err := New(Config{Base: base, Idle: 30 * time.Minute, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}

	s1 := WithIdentity(context.Background(), Identity{MachineID: "m1", SessionID: "s1"})
	s2 := WithIdentity(context.Background(), Identity{MachineID: "m2", SessionID: "s1"})

	if l, err := s.Pick(s1, model.GroupGemini, nil); err != nil || l.Email != "a@example.com" {
		t.Fatalf("s1 首次 Pick = %+v, %v", l, err)
	}
	if l, err := s.Pick(s2, model.GroupGemini, nil); err != nil || l.Email != "b@example.com" {
		t.Fatalf("s2 首次 Pick = %+v, %v", l, err)
	}
	if l, err := s.Pick(s2, model.GroupGemini, nil); err != nil || l.Email != "b@example.com" {
		t.Fatalf("s2 续期 = %+v, %v", l, err)
	}
	if base.fakeAccounts.calls != 1 || base.fakeSessionPicker.sessionPicks != 2 || base.fakeRot.picks != 0 {
		t.Fatalf("续期应走 LeaseFor：calls=%d sessionPicks=%d basePicks=%d",
			base.fakeAccounts.calls, base.fakeSessionPicker.sessionPicks, base.fakeRot.picks)
	}

	base.fakeAccounts.fn = func(context.Context, string, model.Group) (model.Lease, error) {
		now = now.Add(31 * time.Minute)
		return model.Lease{}, errors.New("cooldown")
	}
	if l, err := s.Pick(s2, model.GroupGemini, nil); err != nil || l.Email != "a@example.com" {
		t.Fatalf("s1 过期后 s2 回退重选应看到空 active 并选 a@example.com，got=%+v err=%v", l, err)
	}
	if len(base.fakeSessionPicker.lastActive) != 0 {
		t.Fatalf("慢 LeaseFor 期间过期的 s1 不应计入 active，got=%v", base.fakeSessionPicker.lastActive)
	}
}

func TestSchedulerConcurrentInitialPickRaces(t *testing.T) {
	t.Run("winner_healthy", func(t *testing.T) {
		h := newRaceHarness(t)
		req1Ch, pickGate := h.startContendedInitialPick(t, nil)
		close(pickGate)

		r1 := <-req1Ch
		if r1.err != nil || r1.lease.Email != "a@example.com" {
			t.Fatalf("请求 1 应复用健康绑定 a@example.com，got=%+v err=%v", r1.lease, r1.err)
		}
		got, ok := h.entry()
		if !ok || got.email != "a@example.com" || got.requests != 2 {
			t.Fatalf("会话 K 应保持 a@example.com 且 requests=2，ok=%v got=%+v", ok, got)
		}
	})

	t.Run("winner_unhealthy_revalidates_fresh_instead_of_stale_b", func(t *testing.T) {
		h := newRaceHarness(t)
		inLease := make(chan struct{})
		leaseGate := make(chan struct{})
		h.accounts.fn = func(_ context.Context, email string, _ model.Group) (model.Lease, error) {
			if email == "a@example.com" {
				close(inLease)
				<-leaseGate
				return model.Lease{}, errors.New("cooldown")
			}
			return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
		}
		// 模拟等待 LeaseFor(a) 期间旧候选 b 也失效，重选必须走新鲜 PickForSession 得到 c。
		req1Ch, pickGate := h.startContendedInitialPick(t, func(map[string]int) (model.Lease, error) {
			return model.Lease{Email: "c@example.com", AccessToken: "t", Project: "p"}, nil
		})
		close(pickGate)
		<-inLease
		close(leaseGate)

		r1 := <-req1Ch
		if r1.err != nil || r1.lease.Email != "c@example.com" {
			t.Fatalf("LeaseFor(a) 失败后应重选新鲜的 c@example.com 而非陈旧 b@example.com，got=%+v err=%v", r1.lease, r1.err)
		}
		got, ok := h.entry()
		if !ok || got.email != "c@example.com" || got.requests != 1 {
			t.Fatalf("会话 K 应更新为 c@example.com 且 requests=1，ok=%v got=%+v", ok, got)
		}
	})

	t.Run("third_account_replaces_during_failed_leasefor", func(t *testing.T) {
		h := newRaceHarness(t)
		h.picker.reportSwitch = true
		inLease := make(chan struct{})
		leaseGate := make(chan struct{})
		var once sync.Once
		h.accounts.fn = func(_ context.Context, email string, _ model.Group) (model.Lease, error) {
			if email == "a@example.com" {
				once.Do(func() { close(inLease) })
				<-leaseGate
				return model.Lease{}, errors.New("cooldown")
			}
			return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
		}
		// 第 4 次 pick（req3）选 c@example.com；第 5 次 pick（req1 失败后重选）返回 d@example.com，应再次收敛到现行 c@example.com。
		extra := []string{"c@example.com", "d@example.com"}
		var extraMu sync.Mutex
		req1Ch, pickGate := h.startContendedInitialPick(t, func(map[string]int) (model.Lease, error) {
			extraMu.Lock()
			email := extra[0]
			extra = extra[1:]
			extraMu.Unlock()
			return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
		})
		close(pickGate)
		<-inLease

		// 请求 1 卡在 LeaseFor(a) 期间，请求 3 上报 429 并建立新绑定 c@example.com。
		h.sched.Report(h.kCtx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 429})
		if l3, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil); err != nil || l3.Email != "c@example.com" {
			t.Fatalf("请求 3 应建立 c@example.com，got=%+v err=%v", l3, err)
		}
		close(leaseGate)

		r1 := <-req1Ch
		if r1.err != nil || r1.lease.Email != "c@example.com" {
			t.Fatalf("请求 1 应收敛到现行绑定 c@example.com，got=%+v err=%v", r1.lease, r1.err)
		}
		got, ok := h.entry()
		if !ok || got.email != "c@example.com" || got.requests != 2 {
			t.Fatalf("会话 K 应保持 c@example.com 且 requests=2，ok=%v got=%+v", ok, got)
		}
	})

	t.Run("release_and_same_email_rebind_during_leasefor", func(t *testing.T) {
		h := newRaceHarness(t)
		h.picker.onSessionPick = func(context.Context, model.Group, []string, map[string]int) (model.Lease, error) {
			return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
		}
		if _, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		first, _ := h.entry()

		// 子场景 A：LeaseFor(gen1) 期间会话被释放，LeaseFor 成功后 touch 不得复活已释放租约。
		inLease := make(chan struct{})
		leaseGate := make(chan struct{})
		h.accounts.fn = func(context.Context, string, model.Group) (model.Lease, error) {
			close(inLease)
			<-leaseGate
			return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
		}
		resCh := make(chan pickRes, 1)
		go func() {
			l, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil)
			resCh <- pickRes{lease: l, err: err}
		}()
		<-inLease
		h.sched.Release("m1", "k", model.GroupGemini)
		close(leaseGate)
		if r := <-resCh; r.err != nil || r.lease.Email != "a@example.com" {
			t.Fatalf("已放行 LeaseFor 应返回，got=%+v err=%v", r.lease, r.err)
		}
		if got, ok := h.entry(); ok {
			t.Fatalf("已释放的租约不应被延迟 touch 复活，got=%+v", got)
		}

		// 子场景 B：重新绑定同邮箱 a@example.com(gen2)，旧代 LeaseFor 延迟失败后 releaseGen 不得误删新代 gen3。
		h.accounts.fn = nil
		if _, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		gen2, _ := h.entry()
		if gen2.gen <= first.gen {
			t.Fatalf("新绑定代次应递增：first=%d gen2=%d", first.gen, gen2.gen)
		}

		inLease2 := make(chan struct{})
		leaseGate2 := make(chan struct{})
		h.accounts.fn = func(context.Context, string, model.Group) (model.Lease, error) {
			close(inLease2)
			<-leaseGate2
			return model.Lease{}, errors.New("stale error")
		}
		errCh := make(chan error, 1)
		go func() {
			_, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil)
			errCh <- err
		}()
		<-inLease2

		// 释放 gen2 并用同邮箱重建 gen3，随后让旧请求的 pickNew 报错以便观察 releaseGen 是否误删 gen3。
		h.sched.Release("m1", "k", model.GroupGemini)
		if _, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		gen3, _ := h.entry()
		h.store.mu.Lock()
		releasesBefore := h.store.releases
		h.store.mu.Unlock()

		h.picker.mu.Lock()
		h.picker.onSessionPick = func(context.Context, model.Group, []string, map[string]int) (model.Lease, error) {
			return model.Lease{}, model.ErrNoAccount
		}
		h.picker.mu.Unlock()
		close(leaseGate2)
		if err := <-errCh; !errors.Is(err, model.ErrNoAccount) {
			t.Fatalf("期望旧请求回退得到 ErrNoAccount，got=%v", err)
		}

		h.store.mu.Lock()
		releasesAfter := h.store.releases
		h.store.mu.Unlock()
		if releasesAfter != releasesBefore {
			t.Fatalf("旧代 LeaseFor 失败不应释放同邮箱新代 gen3：before=%d after=%d", releasesBefore, releasesAfter)
		}
		got, ok := h.entry()
		if !ok || got.gen != gen3.gen || got.requests != 1 {
			t.Fatalf("同邮箱新代 gen3 不应被误删或污染：ok=%v got=%+v wantGen=%d", ok, got, gen3.gen)
		}
	})

	t.Run("expired_during_leasefor_rebinds_fresh", func(t *testing.T) {
		h := newRaceHarness(t)
		inLease := make(chan struct{})
		leaseGate := make(chan struct{})
		h.accounts.fn = func(_ context.Context, email string, _ model.Group) (model.Lease, error) {
			if email == "a@example.com" {
				close(inLease)
				<-leaseGate
				return model.Lease{}, errors.New("cooldown")
			}
			return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
		}
		req1Ch, pickGate := h.startContendedInitialPick(t, func(map[string]int) (model.Lease, error) {
			return model.Lease{Email: "c@example.com", AccessToken: "t", Project: "p"}, nil
		})
		close(pickGate)
		<-inLease

		// 超过 idle 后由另一会话触发过期清理。
		h.advance(31 * time.Minute)
		otherCtx := WithIdentity(context.Background(), Identity{MachineID: "m9", SessionID: "z"})
		if _, err := h.sched.Pick(otherCtx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		if _, ok := h.entry(); ok {
			t.Fatal("超时后会话 K 应已被清理")
		}
		close(leaseGate)

		r1 := <-req1Ch
		if r1.err != nil || r1.lease.Email != "c@example.com" {
			t.Fatalf("过期且 LeaseFor 失败后应重新选出 c@example.com，got=%+v err=%v", r1.lease, r1.err)
		}
	})

	t.Run("monotonic_last_seen_on_delayed_touch", func(t *testing.T) {
		h := newRaceHarness(t)
		h.picker.onSessionPick = func(context.Context, model.Group, []string, map[string]int) (model.Lease, error) {
			return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
		}
		if _, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		later := h.advance(5 * time.Minute)
		h.sched.Report(h.kCtx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 200})

		// 模拟更早时间戳的延迟 touch，lastSeenAt 不得倒退。
		cur, _ := h.entry()
		h.sched.touch(Identity{MachineID: "m1", SessionID: "k"}, model.GroupGemini, cur, later.Add(-3*time.Minute))
		got, _ := h.entry()
		if !got.lastSeenAt.Equal(later) || got.requests != 2 {
			t.Fatalf("延迟 touch 不得使 lastSeenAt 倒退：got=%+v wantLastSeen=%v", got, later)
		}
	})

	t.Run("successful_leasefor_retries_on_replacement_and_same_email_rebind", func(t *testing.T) {
		h := newRaceHarness(t)
		// 1. 阻塞在 LeaseFor(a, gen1) 期间被其他请求用 exclude=[a] 改绑到 c(gen2)，LeaseFor(a) 成功后应收敛到 c。
		inLease := make(chan struct{})
		leaseGate := make(chan struct{})
		var gateOnce sync.Once
		h.accounts.fn = func(_ context.Context, email string, _ model.Group) (model.Lease, error) {
			if email == "a@example.com" {
				gateOnce.Do(func() {
					close(inLease)
					<-leaseGate
				})
			}
			return model.Lease{Email: email, AccessToken: "t", Project: "p"}, nil
		}
		req1Ch, pickGate := h.startContendedInitialPick(t, func(map[string]int) (model.Lease, error) {
			return model.Lease{Email: "c@example.com", AccessToken: "t", Project: "p"}, nil
		})
		close(pickGate)
		<-inLease

		// 请求 3 排除 a@example.com 建立 c@example.com(gen2)。
		if l3, err := h.sched.Pick(h.kCtx, model.GroupGemini, []string{"a@example.com"}); err != nil || l3.Email != "c@example.com" {
			t.Fatalf("请求 3 应建立 c@example.com，got=%+v err=%v", l3, err)
		}
		close(leaseGate)

		r1 := <-req1Ch
		if r1.err != nil || r1.lease.Email != "c@example.com" {
			t.Fatalf("LeaseFor(a) 期间被替换为 c 后应重试并返回 c@example.com，got=%+v err=%v", r1.lease, r1.err)
		}
		got, ok := h.entry()
		if !ok || got.email != "c@example.com" || got.requests != 2 {
			t.Fatalf("会话 K 应保持 c@example.com 且 requests=2，ok=%v got=%+v", ok, got)
		}

		// 2. 阻塞在 LeaseFor(c, gen2) 期间会话被释放并同邮箱重建 c(gen3)，LeaseFor(c) 成功后应转向 gen3 重新调用 LeaseFor 并返回新令牌。
		inLease2 := make(chan struct{})
		leaseGate2 := make(chan struct{})
		var leaseCalls int
		var leaseMu sync.Mutex
		h.accounts.mu.Lock()
		h.accounts.fn = func(_ context.Context, email string, _ model.Group) (model.Lease, error) {
			leaseMu.Lock()
			leaseCalls++
			n := leaseCalls
			leaseMu.Unlock()
			if n == 1 {
				close(inLease2)
				<-leaseGate2
				return model.Lease{Email: email, AccessToken: "t-gen2", Project: "p"}, nil
			}
			return model.Lease{Email: email, AccessToken: "t-gen3", Project: "p"}, nil
		}
		h.accounts.mu.Unlock()
		res2 := make(chan pickRes, 1)
		go func() {
			l, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil)
			res2 <- pickRes{lease: l, err: err}
		}()
		<-inLease2
		h.sched.Release("m1", "k", model.GroupGemini)
		if l4, err := h.sched.Pick(h.kCtx, model.GroupGemini, nil); err != nil || l4.Email != "c@example.com" {
			t.Fatalf("同邮箱重建应得到 c@example.com，got=%+v err=%v", l4, err)
		}
		rebound, _ := h.entry()
		close(leaseGate2)
		if r2 := <-res2; r2.err != nil || r2.lease.Email != "c@example.com" || r2.lease.AccessToken != "t-gen3" {
			t.Fatalf("同邮箱重建后应二次调用 LeaseFor 并返回新令牌 t-gen3，got=%+v err=%v", r2.lease, r2.err)
		}
		leaseMu.Lock()
		gotCalls := leaseCalls
		leaseMu.Unlock()
		got, ok = h.entry()
		if !ok || got.gen != rebound.gen || got.requests != 2 || gotCalls != 2 {
			t.Fatalf("同邮箱新代应完成二次 LeaseFor 并累计 requests=2，ok=%v got=%+v wantGen=%d calls=%d", ok, got, rebound.gen, gotCalls)
		}
	})

	t.Run("nil_accounts_renewal_does_not_resurrect_released_lease", func(t *testing.T) {
		base := &fakeRot{pickEmail: "a@example.com"}
		s, err := New(Config{Base: base, Now: time.Now})
		if err != nil {
			t.Fatal(err)
		}
		ctx := WithIdentity(context.Background(), Identity{MachineID: "m1", SessionID: "k"})
		k := key{machine: "m1", session: "k", group: model.GroupGemini}
		if l, err := s.Pick(ctx, model.GroupGemini, nil); err != nil || l.Email != "a@example.com" {
			t.Fatalf("首次 Pick = %+v, %v", l, err)
		}

		// 续期调用 base.Pick 阻塞期间释放租约，返回同邮箱 a@example.com 时不得复活已释放租约。
		inPick := make(chan struct{})
		pickGate := make(chan struct{})
		base.mu.Lock()
		base.onPick = func(context.Context, model.Group, []string) (model.Lease, error) {
			close(inPick)
			<-pickGate
			return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
		}
		base.mu.Unlock()
		ch := make(chan pickRes, 1)
		go func() {
			l, err := s.Pick(ctx, model.GroupGemini, nil)
			ch <- pickRes{lease: l, err: err}
		}()
		<-inPick
		s.Release("m1", "k", model.GroupGemini)
		close(pickGate)

		r := <-ch
		if r.err != nil || r.lease.Email != "a@example.com" {
			t.Fatalf("续期放行后应返回 a@example.com，got=%+v err=%v", r.lease, r.err)
		}
		s.mu.Lock()
		got, ok := s.entries[k]
		s.mu.Unlock()
		if ok {
			t.Fatalf("accounts==nil 续期不应复活已释放租约：entry=%+v", got)
		}

		// 续期失败（非取消错误）时应释放旧租约并重试一次，与 origin/main 语义一致。
		st := &fakeSessionStore{}
		s2, err := New(Config{Base: &fakeRot{pickEmail: "a@example.com"}, Store: st, Now: time.Now})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s2.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		attempts := 0
		s2.base.(*fakeRot).onPick = func(context.Context, model.Group, []string) (model.Lease, error) {
			attempts++
			if attempts == 1 {
				return model.Lease{}, errors.New("transient renewal error")
			}
			return model.Lease{Email: "b@example.com", AccessToken: "t", Project: "p"}, nil
		}
		l, err := s2.Pick(ctx, model.GroupGemini, nil)
		if err != nil || l.Email != "b@example.com" || attempts != 2 || st.releases != 1 {
			t.Fatalf("accounts==nil 续期出错应释放并重试一次：lease=%+v err=%v attempts=%d releases=%d",
				l, err, attempts, st.releases)
		}

		// 若续期失败期间另一请求已改绑到 b@example.com，重试再次失败时不得误删新绑定，且最多重试一次。
		st3 := &fakeSessionStore{}
		base3 := &fakeRot{pickEmail: "a@example.com"}
		s3, err := New(Config{Base: base3, Store: st3, Now: time.Now})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s3.Pick(ctx, model.GroupGemini, nil); err != nil {
			t.Fatal(err)
		}
		firstErr, secondErr := errors.New("renewal failed"), errors.New("retry failed")
		calls := 0
		base3.onPick = func(_ context.Context, g model.Group, exclude []string) (model.Lease, error) {
			if len(exclude) > 0 {
				return model.Lease{Email: "b@example.com", AccessToken: "t", Project: "p"}, nil
			}
			calls++
			if calls == 1 {
				if l, err := s3.Pick(ctx, g, []string{"a@example.com"}); err != nil || l.Email != "b@example.com" {
					t.Fatalf("并发改绑应切到 b@example.com：lease=%+v err=%v", l, err)
				}
				return model.Lease{}, firstErr
			}
			if calls == 2 {
				return model.Lease{}, secondErr
			}
			return model.Lease{}, errors.New("unexpected third attempt")
		}
		if _, err := s3.Pick(ctx, model.GroupGemini, nil); !errors.Is(err, secondErr) {
			t.Fatalf("二次失败应直接返回 secondErr，got=%v", err)
		}
		s3.mu.Lock()
		got3 := s3.entries[k]
		s3.mu.Unlock()
		if calls != 2 || got3.email != "b@example.com" || st3.releases != 0 {
			t.Fatalf("并发改绑后最多重试一次且不得误删新绑定：calls=%d entry=%+v releases=%d",
				calls, got3, st3.releases)
		}
	})
}

func TestSchedulerCanceledPickForSessionPreservesExistingLease(t *testing.T) {
	picker := &fakeSessionPicker{}
	accounts := &fakeAccounts{}
	st := &fakeSessionStore{}
	s, err := New(Config{Base: picker, Accounts: accounts, Store: st, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	liveCtx := WithIdentity(context.Background(), Identity{MachineID: "m1", SessionID: "s1"})
	k := key{machine: "m1", session: "s1", group: model.GroupGemini}

	picker.onSessionPick = func(context.Context, model.Group, []string, map[string]int) (model.Lease, error) {
		return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
	}
	if _, err := s.Pick(liveCtx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(liveCtx)
	picker.onSessionPick = func(context.Context, model.Group, []string, map[string]int) (model.Lease, error) {
		cancel()
		return model.Lease{Email: "b@example.com", AccessToken: "t", Project: "p"}, nil
	}
	if _, err := s.Pick(ctx, model.GroupGemini, []string{"a@example.com"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("PickForSession 期间取消应返回 context.Canceled，got=%v", err)
	}
	s.mu.Lock()
	got, ok := s.entries[k]
	s.mu.Unlock()
	if !ok || got.email != "a@example.com" || st.releases != 0 {
		t.Fatalf("取消不应改写或释放原租约：ok=%v entry=%+v releases=%d", ok, got, st.releases)
	}
}
