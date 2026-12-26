package pool

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/riba2534/agy-rotate/internal/lease"
	"github.com/riba2534/agy-rotate/internal/model"
)

var _ lease.SessionPicker = (*Pool)(nil)

func TestPickForSessionBalancesLoadAndQuotaWithoutChangingCurrent(t *testing.T) {
	e := newEnv(t, []model.Account{
		acct("a@x", pro(0.9, 1)),
		acct("b@x", pro(0.7, 1)),
		acct("c@x", pro(0.5, 1)),
		acct("low@x", pro(0.05, 1)),
	}, "current.gemini", "a@x")
	ctx := context.Background()

	// 同为 0 活跃会话时，优先剩余额度高的 a@x。
	l, err := e.p.PickForSession(ctx, gem, nil, nil)
	if err != nil || l.Email != "a@x" {
		t.Fatalf("0 负载应选最高额度 a@x，got=%+v err=%v", l, err)
	}

	// a@x 有 1 个活跃会话时，优先 0 会话且高于阈值中额度最高的 b@x，不选低于阈值的 low@x。
	l, err = e.p.PickForSession(ctx, gem, nil, map[string]int{"a@x": 1})
	if err != nil || l.Email != "b@x" {
		t.Fatalf("a@x 负载 1 时应选 b@x，got=%+v err=%v", l, err)
	}

	// a@x、b@x 均负载 1 时，选 0 负载且高于阈值的 c@x。
	l, err = e.p.PickForSession(ctx, gem, nil, map[string]int{"a@x": 1, "b@x": 1})
	if err != nil || l.Email != "c@x" {
		t.Fatalf("应选 c@x，got=%+v err=%v", l, err)
	}

	// 所有高于阈值的账号都负载 1 时，仍不选低于阈值的 low@x，按剩余额度选回 a@x。
	l, err = e.p.PickForSession(ctx, gem, nil, map[string]int{"a@x": 1, "b@x": 1, "c@x": 1})
	if err != nil || l.Email != "a@x" {
		t.Fatalf("同负载应优先高于阈值且额度最高的 a@x，got=%+v err=%v", l, err)
	}

	// 排除全部高于阈值的账号后，才兜底选择低于阈值的 low@x。
	l, err = e.p.PickForSession(ctx, gem, []string{"a@x", "b@x", "c@x"}, map[string]int{"low@x": 2})
	if err != nil || l.Email != "low@x" {
		t.Fatalf("无高于阈值账号时应兜底 low@x，got=%+v err=%v", l, err)
	}

	// 全程不改动本机 current.gemini（内存与持久化），也不产生 switch 事件。
	eq(t, "内存 current.gemini 保持不变", e.p.current[gem], "a@x")
	eq(t, "current.gemini 保持不变", e.st.setting("current.gemini"), "a@x")
	eq(t, "不产生 switch 事件", len(e.st.eventsOf(model.EventSwitch)), 0)
}

func TestPickForSessionTieBreakersAndEdgeCases(t *testing.T) {
	ctx := context.Background()

	// 恰好等于默认阈值 0.10 不算高于阈值；未知额度（Quota == nil）按 1.0 视作高于阈值。
	t.Run("threshold_boundary_and_nil_quota", func(t *testing.T) {
		e := newEnv(t, []model.Account{
			acct("edge@x", pro(0.10, 1)),
			acct("above@x", pro(0.50, 1)),
			acct("nilq@x", nil),
		})
		l, err := e.p.PickForSession(ctx, gem, nil, map[string]int{"above@x": 1, "nilq@x": 2})
		if err != nil || l.Email != "above@x" {
			t.Fatalf("等于阈值 0.10 不应压过高于阈值的 above@x，got=%+v err=%v", l, err)
		}
		l, err = e.p.PickForSession(ctx, gem, nil, map[string]int{"above@x": 1, "nilq@x": 1})
		if err != nil || l.Email != "nilq@x" {
			t.Fatalf("Quota==nil 应按 1.0 胜过 0.50，got=%+v err=%v", l, err)
		}
	})

	// 负载与额度均相同时按 LastUsedAt 升序，再按邮箱字典序；负数活跃计数按 0 处理。
	t.Run("last_used_email_and_negative_active", func(t *testing.T) {
		a, b, c := acct("b@x", pro(0.8, 1)), acct("c@x", pro(0.8, 1)), acct("d@x", pro(0.8, 1))
		a.LastUsedAt = t0.Add(-time.Minute)
		b.LastUsedAt = t0.Add(-time.Hour)
		c.LastUsedAt = b.LastUsedAt
		e := newEnv(t, []model.Account{a, b, c})

		l, err := e.p.PickForSession(ctx, gem, nil, map[string]int{"b@x": -5, "d@x": -1})
		if err != nil || l.Email != "c@x" {
			t.Fatalf("负数计数应按 0 处理并按 LastUsedAt/Email 选中 c@x，got=%+v err=%v", l, err)
		}
	})

	// 空分组走非推理委托路径，忽略额度耗尽且不改写 current。
	t.Run("empty_group_delegates", func(t *testing.T) {
		e := newEnv(t, []model.Account{acct("a@x", pro(0, 1))}, "current.gemini", "a@x")
		l, err := e.p.PickForSession(ctx, "", nil, map[string]int{"a@x": 3})
		if err != nil || l.Email != "a@x" {
			t.Fatalf("空分组应走非推理选号，got=%+v err=%v", l, err)
		}
		eq(t, "current.gemini 保持不变", e.st.setting("current.gemini"), "a@x")
	})
}

func TestPickForSessionFallbackBelowThresholdBalancesLoad(t *testing.T) {
	a, b := acct("a@x", pro(0.08, 1)), acct("b@x", pro(0.04, 1))
	e := newEnv(t, []model.Account{a, b}, "current.gemini", "a@x")
	ctx := context.Background()

	// 全部低于阈值时同样优先活跃会话少的账号。
	l, err := e.p.PickForSession(ctx, gem, nil, map[string]int{"a@x": 1})
	if err != nil || l.Email != "b@x" {
		t.Fatalf("全部低于阈值时应选负载更少的 b@x，got=%+v err=%v", l, err)
	}
	// 同负载时选剩余额度更高的 a@x。
	l, err = e.p.PickForSession(ctx, gem, nil, map[string]int{"a@x": 1, "b@x": 1})
	if err != nil || l.Email != "a@x" {
		t.Fatalf("同负载时应选额度更高的 a@x，got=%+v err=%v", l, err)
	}
}

func TestPickForSessionRetriesErrorsAndCancel(t *testing.T) {
	t.Run("temp_err_fallback_and_all_temp_err", func(t *testing.T) {
		a, b := acct("a@x", pro(1, 1)), acct("b@x", pro(0.8, 1))
		a.AccessExpiry, b.AccessExpiry = t0, t0
		e := newEnv(t, []model.Account{a, b})
		e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = errTemp })

		l, err := e.p.PickForSession(context.Background(), gem, nil, nil)
		if err != nil || l.Email != "b@x" {
			t.Fatalf("a@x 临时刷新失败应回退 b@x，got=%+v err=%v", l, err)
		}
		eq(t, "a 状态保持 active", e.st.account(t, "a@x").Status, model.StatusActive)

		e.clk.Advance(56 * time.Minute)
		e.api.set(func(f *fakeAPI) { f.refreshErr["b@x"] = errTemp })
		if _, err := e.p.PickForSession(context.Background(), gem, nil, nil); err == nil || errors.Is(err, model.ErrNoAccount) || !errors.Is(err, errTemp) {
			t.Fatalf("全部临时失败应返回包装后的 errTemp，got=%v", err)
		}
	})

	t.Run("invalid_grant_returns_err_no_account", func(t *testing.T) {
		a := acct("a@x", pro(1, 1))
		a.AccessExpiry = t0
		e := newEnv(t, []model.Account{a})
		e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = invalidGrant() })

		if _, err := e.p.PickForSession(context.Background(), gem, nil, nil); !errors.Is(err, model.ErrNoAccount) {
			t.Fatalf("invalid_grant 耗尽候选应返回 ErrNoAccount，got=%v", err)
		}
		eq(t, "a 状态标记需重新授权", e.st.account(t, "a@x").Status, model.StatusReauthRequired)
	})

	t.Run("post_refresh_ineligible", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			a, b := acct("a@x", pro(1, 1)), acct("b@x", pro(0.8, 1))
			a.AccessExpiry = t0
			e := newEnv(t, []model.Account{a, b})
			gate := make(chan struct{})
			e.api.set(func(f *fakeAPI) { f.refreshGate = gate })

			type res struct {
				lease model.Lease
				err   error
			}
			ch := make(chan res, 1)
			go func() {
				l, err := e.p.PickForSession(context.Background(), gem, nil, nil)
				ch <- res{lease: l, err: err}
			}()
			synctest.Wait()
			eq(t, "a@x 刷新已启动", e.api.refreshCount("a@x"), 1)

			e.p.Report(context.Background(), model.Attempt{
				Email: "a@x", Group: gem, Status: 429, Body: []byte(retryBody("120s")),
			})
			close(gate)
			got := <-ch
			if got.err != nil || got.lease.Email != "b@x" {
				t.Fatalf("刷新期间进入冷却应复核并改选 b@x，got=%+v err=%v", got.lease, got.err)
			}
		})
	})

	t.Run("cancel_during_refresh", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			a, b := acct("a@x", pro(1, 1)), acct("b@x", pro(0.8, 1))
			a.AccessExpiry = t0
			e := newEnv(t, []model.Account{a, b})
			gate := make(chan struct{})
			e.api.set(func(f *fakeAPI) { f.refreshGate = gate })

			ctx, cancel := context.WithCancel(context.Background())
			errCh := make(chan error, 1)
			go func() {
				_, err := e.p.PickForSession(ctx, gem, nil, nil)
				errCh <- err
			}()
			synctest.Wait()
			eq(t, "a@x 刷新已启动", e.api.refreshCount("a@x"), 1)

			cancel()
			close(gate)
			if err := <-errCh; !errors.Is(err, context.Canceled) {
				t.Fatalf("刷新期间取消 ctx 应返回 context.Canceled，got=%v", err)
			}
		})
	})
}

func TestLeaseSchedulerSpreadsRemoteSessionsAcrossPool(t *testing.T) {
	e := newEnv(t, []model.Account{
		acct("a@x", pro(0.9, 0.9)),
		acct("b@x", pro(0.8, 0.8)),
		acct("c@x", pro(0.7, 0.7)),
	}, "current.gemini", "a@x")
	// 故意只传 Base（与 gateway.New 一致），验证自动推导 AccountLeaser 后既均衡又保粘性。
	sched, err := lease.New(lease.Config{Base: e.p, Idle: 30 * time.Minute, Now: e.clk.Now})
	if err != nil {
		t.Fatal(err)
	}

	s1 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s1"})
	s2 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m2", SessionID: "s1"})
	s3 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m3", SessionID: "s1"})
	s4 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m4", SessionID: "s1"})

	// 三个新远程会话依次分散到 a@x、b@x、c@x，第四个选剩余额度最高的 a@x。
	for _, tc := range []struct {
		ctx  context.Context
		want string
	}{
		{s1, "a@x"},
		{s2, "b@x"},
		{s3, "c@x"},
		{s4, "a@x"},
	} {
		l, err := sched.Pick(tc.ctx, gem, nil)
		if err != nil || l.Email != tc.want {
			t.Fatalf("远程会话选号 = %+v, %v；期望 %s", l, err, tc.want)
		}
	}

	// 既有会话保持粘性不变。
	if l, err := sched.Pick(s2, gem, nil); err != nil || l.Email != "b@x" {
		t.Fatalf("s2 应保持粘性 b@x，got=%+v err=%v", l, err)
	}

	// 3p 分组的活跃会话数独立统计：s1 的 3p 请求仍应选 3p 额度最高的 a@x。
	if l, err := sched.Pick(s1, p3, nil); err != nil || l.Email != "a@x" {
		t.Fatalf("3p 分组应独立统计负载并选 a@x，got=%+v err=%v", l, err)
	}

	// 释放 c@x 的会话（而非额度更高的 b@x）后，新会话 s5 必须补到负载降为 0 的 c@x，证明 Release 生效。
	sched.Release("m3", "s1", gem)
	s5 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m5", SessionID: "s1"})
	if l, err := sched.Pick(s5, gem, nil); err != nil || l.Email != "c@x" {
		t.Fatalf("释放 c@x 后新会话应优先选 c@x，got=%+v err=%v", l, err)
	}

	// 释放 a@x 的全部会话使其负载降为 0，已绑定 c@x 的 s5 续期仍必须经 LeaseFor 保持在 c@x。
	sched.Release("m1", "s1", gem)
	sched.Release("m4", "s1", gem)
	if l, err := sched.Pick(s5, gem, nil); err != nil || l.Email != "c@x" {
		t.Fatalf("Base-only 构造下 s5 续期应继续粘在 c@x，got=%+v err=%v", l, err)
	}
	eq(t, "内存 current.gemini 全程不变", e.p.current[gem], "a@x")
	eq(t, "current.gemini 全程不变", e.st.setting("current.gemini"), "a@x")
	eq(t, "全程不产生 switch 事件", len(e.st.eventsOf(model.EventSwitch)), 0)

	// 超过空闲时间后，s5 自身的旧租约也已过期，重新请求 s5 应从最高额度 a@x 重新选起。
	e.clk.Advance(31 * time.Minute)
	if l, err := sched.Pick(s5, gem, nil); err != nil || l.Email != "a@x" {
		t.Fatalf("旧会话过期后 s5 应从最高额度 a@x 重新选起，got=%+v err=%v", l, err)
	}
}
