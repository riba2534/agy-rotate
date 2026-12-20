package pool

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestRecheckRestoresActive(t *testing.T) {
	a := acct("a@x", nil)
	a.Status, a.StatusDetail, a.ValidationURL = model.StatusValidationRequired, "旧说明", "https://accounts.google.com/verify"
	e := newEnv(t, []model.Account{a})
	e.clk.Advance(time.Minute)
	if err := e.p.Recheck(context.Background(), "a@x"); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "状态", got.Status, model.StatusActive)
	eq(t, "状态说明", got.StatusDetail, "")
	eq(t, "验证链接", got.ValidationURL, "")
	eq(t, "TierName", got.TierName, "Gemini Code Assist Pro")
	eq(t, "CheckedAt", got.CheckedAt, t0.Add(time.Minute))
	if got.Quota == nil || len(got.Quota.Groups) != 2 {
		t.Fatalf("额度 %+v", got.Quota)
	}
	eq(t, "status 事件", e.lastDetail(model.EventStatus), "a@x 状态变为「正常」")
}

func TestRecheckValidationRequired(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	url := "https://accounts.google.com/signin/continue?x=1"
	e.api.set(func(f *fakeAPI) { f.ca["a@x"] = model.CodeAssist{Project: project, ValidationURL: url} })
	if err := e.p.Recheck(context.Background(), "a@x"); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "状态", got.Status, model.StatusValidationRequired)
	eq(t, "验证链接", got.ValidationURL, url)
	eq(t, "不再查额度", e.api.quotaCount("a@x"), 0)
	eq(t, "status 事件数", len(e.st.eventsOf(model.EventStatus)), 1)
}

func TestRecheckAccountErrorChangesStatus(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	e.api.set(func(f *fakeAPI) {
		f.caErr["a@x"] = &model.APIError{Op: "loadCodeAssist", Status: 403, Message: "This service has been disabled in this account for violation of Terms of Service."}
	})
	if err := e.p.Recheck(context.Background(), "a@x"); err == nil {
		t.Fatal("应返回错误")
	}
	eq(t, "状态", e.st.account(t, "a@x").Status, model.StatusTOSSuspended)
}

func TestCheckTemporaryErrorsNeedThreeFailures(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	e.api.set(func(f *fakeAPI) { f.quotaErr["a@x"] = errTemp })
	for i := 1; i <= 2; i++ {
		if err := e.p.RefreshQuota(ctx, "a@x"); err == nil {
			t.Fatal("应返回错误")
		}
		got := e.st.account(t, "a@x")
		eq(t, "前两次状态不变", got.Status, model.StatusActive)
		eq(t, "状态说明", got.StatusDetail, "上次检查失败："+errTemp.Error())
	}
	e.p.RefreshQuota(ctx, "a@x")
	eq(t, "第三次改为 error", e.st.account(t, "a@x").Status, model.StatusError)
	if d := e.lastDetail(model.EventStatus); !strings.HasPrefix(d, "a@x 状态变为「检查出错」：连续 3 次检查失败") {
		t.Fatalf("status 事件：%s", d)
	}

	e.api.set(func(f *fakeAPI) { delete(f.quotaErr, "a@x") })
	if err := e.p.RefreshQuota(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "恢复", got.Status, model.StatusActive)
	eq(t, "清空说明", got.StatusDetail, "")

	// 成功后计数清零：再失败一次不会变 error
	e.api.set(func(f *fakeAPI) { f.quotaErr["a@x"] = errTemp })
	e.p.RefreshQuota(ctx, "a@x")
	eq(t, "计数已清零", e.st.account(t, "a@x").Status, model.StatusActive)
}

func TestRefreshQuotaLoadsCodeAssistOnlyWhenNeeded(t *testing.T) {
	noProject := acct("new@x", nil)
	noProject.Project = ""
	val := acct("val@x", pro(1, 1))
	val.Status = model.StatusValidationRequired
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), noProject, val})
	e.api.set(func(f *fakeAPI) {
		f.ca["val@x"] = model.CodeAssist{Project: project, ValidationURL: "https://accounts.google.com/verify"}
	})
	ctx := context.Background()
	for _, email := range []string{"a@x", "new@x", "val@x"} {
		if err := e.p.RefreshQuota(ctx, email); err != nil {
			t.Fatalf("%s: %v", email, err)
		}
	}
	eq(t, "已有 project 的 active 号不调 loadCodeAssist", e.api.loadCount("a@x"), 0)
	eq(t, "没有 project 时调用", e.api.loadCount("new@x"), 1)
	eq(t, "补上 project", e.st.account(t, "new@x").Project, project)
	eq(t, "非 active 号等同 Recheck", e.api.loadCount("val@x"), 1)
	eq(t, "额度接口能通也不改回 active", e.st.account(t, "val@x").Status, model.StatusValidationRequired)
}

func TestRecheckReauthForcesTokenRefresh(t *testing.T) {
	a := acct("a@x", pro(1, 1))
	a.Status = model.StatusReauthRequired
	e := newEnv(t, []model.Account{a})
	if err := e.p.Recheck(context.Background(), "a@x"); err != nil {
		t.Fatal(err)
	}
	eq(t, "强制刷新", e.api.refreshCount("a@x"), 1)
	eq(t, "状态", e.st.account(t, "a@x").Status, model.StatusActive)

	e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = invalidGrant() })
	e.p.setStatus("a@x", model.StatusReauthRequired, "", nil)
	e.p.Recheck(context.Background(), "a@x")
	eq(t, "refresh_token 仍失效", e.st.account(t, "a@x").Status, model.StatusReauthRequired)
}

func TestRefreshAll(t *testing.T) {
	off := acct("off@x", pro(1, 1))
	off.Enabled = false
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), acct("b@x", pro(1, 1)), off})
	if err := e.p.RefreshAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	e.p.tasks.Wait()
	eq(t, "a", e.api.quotaCount("a@x"), 1)
	eq(t, "b", e.api.quotaCount("b@x"), 1)
	eq(t, "停用的号不刷新", e.api.quotaCount("off@x"), 0)
}

func TestTick(t *testing.T) {
	stale := acct("stale@x", pro(1, 1))
	stale.CheckedAt = t0.Add(-31 * time.Minute)
	reset := acct("reset@x", pro(0, 1))
	reset.Quota.Groups[0].Buckets[0].ResetTime = t0.Add(-time.Minute)
	reset.CheckedAt = t0.Add(-10 * time.Minute)
	val := acct("val@x", nil)
	val.Status, val.CheckedAt = model.StatusValidationRequired, t0.Add(-7*time.Hour)
	valRecent := acct("val2@x", nil)
	valRecent.Status, valRecent.CheckedAt = model.StatusValidationRequired, t0.Add(-time.Hour)
	tos := acct("tos@x", nil)
	tos.Status, tos.CheckedAt = model.StatusTOSSuspended, t0.Add(-7*time.Hour)
	off := acct("off@x", nil)
	off.Enabled, off.CheckedAt = false, t0.Add(-7*time.Hour)
	e := newEnv(t, []model.Account{stale, reset, val, valRecent, tos, off, acct("fresh@x", pro(1, 1))})
	ctx := context.Background()
	e.st.PutCooldown(ctx, model.Cooldown{Email: "fresh@x", Group: gem, Until: t0.Add(-time.Second)})
	e.st.PutCooldown(ctx, model.Cooldown{Email: "fresh@x", Group: p3, Until: t0.Add(time.Hour)})
	e = openEnv(t, e.st, e.api, e.clk) // 重新加载冷却

	e.p.tick(ctx)
	for email, want := range map[string]int{"stale@x": 1, "reset@x": 1, "val@x": 1, "val2@x": 0, "tos@x": 0, "off@x": 0, "fresh@x": 0} {
		eq(t, email+" 查额度次数", e.api.quotaCount(email), want)
	}
	eq(t, "validation_required 做 Recheck", e.api.loadCount("val@x"), 1)
	eq(t, "active 号只刷新额度", e.api.loadCount("stale@x"), 0)
	if _, ok := e.st.cooldown("fresh@x", gem); ok {
		t.Fatal("过期冷却应删除")
	}
	if _, ok := e.st.cooldown("fresh@x", p3); !ok {
		t.Fatal("未过期冷却应保留")
	}
	eq(t, "Prune 次数", len(e.st.prunes), 1)
	eq(t, "Prune 时间", e.st.prunes[0], t0.Add(-14*24*time.Hour))

	e.clk.Advance(time.Minute)
	e.p.tick(ctx)
	eq(t, "刚刷新过不再刷新", e.api.quotaCount("stale@x"), 1)
	eq(t, "重置后已刷新过", e.api.quotaCount("reset@x"), 1)
	eq(t, "一天内不再 Prune", len(e.st.prunes), 1)

	e.clk.Advance(30 * time.Minute)
	e.p.tick(ctx)
	eq(t, "超过 QuotaInterval 再刷新", e.api.quotaCount("stale@x"), 2)
}

func TestRunStopsBackgroundTasks(t *testing.T) {
	stale := acct("a@x", pro(1, 1))
	stale.CheckedAt = time.Time{}
	e := newEnv(t, []model.Account{stale})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		e.p.Run(ctx)
		close(done)
	}()
	if !eventually(5*time.Second, func() bool { return e.api.quotaCount("a@x") == 1 }) {
		t.Fatal("Run 启动后应立即刷新到期账号")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run 没有退出")
	}
	// Run 退出后不再启动后台任务
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Status: 429, Body: []byte(`{}`)})
	e.p.tasks.Wait()
	eq(t, "退出后不再查额度", e.api.quotaCount("a@x"), 1)
}
