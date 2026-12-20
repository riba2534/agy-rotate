package pool

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	gem = model.GroupGemini
	p3  = model.Group3P
)

func TestPickStickyAboveThreshold(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(0.5, 1)), acct("b@x", pro(1, 1))}, "current.gemini", "a@x")
	for range 3 {
		eq(t, "选中", e.pick(t, gem), "a@x")
	}
	eq(t, "switch 事件数", len(e.st.eventsOf(model.EventSwitch)), 0)
}

func TestPickSwitchesBelowThreshold(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(0.08, 1)), acct("b@x", pro(1, 1)), acct("c@x", pro(0.6, 1))}, "current.gemini", "a@x")
	eq(t, "选中", e.pick(t, gem), "b@x")
	eq(t, "事件", e.lastDetail(model.EventSwitch), "Gemini 组：a@x 剩余 8%，低于阈值 10%，切到 b@x（剩余 100%）")
	eq(t, "current.gemini", e.st.setting("current.gemini"), "b@x")
	// 切换后新的当前账号保持粘性
	eq(t, "再选", e.pick(t, gem), "b@x")
	eq(t, "switch 事件数", len(e.st.eventsOf(model.EventSwitch)), 1)
}

func TestPickTieBreaksByLastUsedThenEmail(t *testing.T) {
	b, c, d := acct("b@x", pro(1, 1)), acct("c@x", pro(1, 1)), acct("d@x", pro(1, 1))
	b.LastUsedAt, c.LastUsedAt = t0.Add(-time.Minute), t0.Add(-time.Hour)
	d.LastUsedAt = c.LastUsedAt
	e := newEnv(t, []model.Account{b, c, d})
	eq(t, "选中", e.pick(t, gem), "c@x")
	eq(t, "事件", e.lastDetail(model.EventSwitch), "Gemini 组：没有当前账号，选用 c@x（剩余 100%）")
}

func TestPickStaysWhenNoneAboveThreshold(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(0.05, 1)), acct("b@x", pro(0.08, 1))}, "current.gemini", "a@x")
	eq(t, "选中", e.pick(t, gem), "a@x")
	eq(t, "switch 事件数", len(e.st.eventsOf(model.EventSwitch)), 0)
}

func TestPickExclude(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), acct("b@x", pro(0.5, 1))}, "current.gemini", "a@x")
	eq(t, "选中", e.pick(t, gem, "a@x"), "b@x")
	eq(t, "事件", e.lastDetail(model.EventSwitch), "Gemini 组：a@x 本次请求已失败，切到 b@x（剩余 50%）")
	if _, err := e.p.Pick(context.Background(), gem, []string{"a@x", "b@x"}); !errors.Is(err, model.ErrNoAccount) {
		t.Fatalf("全部 exclude 应返回 ErrNoAccount，得到 %v", err)
	}
}

func TestPickFreeAccountNotUsedFor3P(t *testing.T) {
	e := newEnv(t, []model.Account{acct("free@x", free(1)), acct("pro@x", pro(1, 0.3))})
	eq(t, "3p 选中", e.pick(t, p3), "pro@x")
	eq(t, "gemini 选中", e.pick(t, gem), "free@x")

	e = newEnv(t, []model.Account{acct("free@x", free(1))})
	if _, err := e.p.Pick(context.Background(), p3, nil); !errors.Is(err, model.ErrNoAccount) {
		t.Fatalf("只有免费号时 3p 应无号可用，得到 %v", err)
	}
}

func TestPickSkipsExhaustedUntilReset(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(0, 1))})
	if _, err := e.p.Pick(context.Background(), gem, nil); !errors.Is(err, model.ErrNoAccount) {
		t.Fatalf("额度为 0 应无号可用，得到 %v", err)
	}
	eq(t, "3p 不受影响", e.pick(t, p3), "a@x")
	e.clk.Advance(5 * time.Hour) // 5h 窗口重置
	eq(t, "重置后", e.pick(t, gem), "a@x")
}

func TestPickSkipsCooldownUntilExpiry(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), acct("b@x", pro(0.5, 1))}, "current.gemini", "a@x")
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Status: 429, Body: []byte(retryBody("90s"))})
	eq(t, "冷却中", e.pick(t, gem), "b@x")
	if !strings.Contains(e.lastDetail(model.EventSwitch), "a@x 冷却中") {
		t.Fatalf("切换原因应是冷却中：%s", e.lastDetail(model.EventSwitch))
	}
	e.clk.Advance(91 * time.Second)
	if err := e.p.SetEnabled(context.Background(), "b@x", false); err != nil {
		t.Fatal(err)
	}
	eq(t, "冷却到期后", e.pick(t, gem), "a@x")
}

func TestPickNonInferenceIgnoresQuotaAndCooldown(t *testing.T) {
	// 所有号 Gemini 额度耗尽、当前号还在冷却：loadCodeAssist 等非推理请求照样有号可用
	e := newEnv(t, []model.Account{acct("c@x", pro(0, 1)), acct("a@x", pro(0, 1)), acct("b@x", pro(0, 0.5))}, "current.gemini", "c@x")
	ctx := context.Background()
	e.p.Report(ctx, model.Attempt{Email: "c@x", Group: gem, Status: 429, Body: []byte(retryBody("1h"))})
	l, err := e.p.Pick(ctx, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "优先 current.gemini", l.Email, "c@x")
	eq(t, "Project", l.Project, project)
	eq(t, "AccessToken", l.AccessToken, atPrefix+"c@x#0")

	e.p.SetEnabled(ctx, "c@x", false)
	eq(t, "当前号不可用时选任意候选", e.pick(t, ""), "a@x")
	eq(t, "exclude 生效", e.pick(t, "", "a@x"), "b@x")
	eq(t, "不改 current", e.st.setting("current.gemini"), "c@x")
	eq(t, "不写 switch 事件", len(e.st.eventsOf(model.EventSwitch)), 0)
	if _, err := e.p.Pick(ctx, "", []string{"a@x", "b@x"}); !errors.Is(err, model.ErrNoAccount) {
		t.Fatalf("没有候选应返回 ErrNoAccount，得到 %v", err)
	}
}

func TestPickSkipsReauthAccount(t *testing.T) {
	a := acct("a@x", pro(1, 1))
	a.AccessExpiry = t0.Add(time.Minute) // 需要刷新
	e := newEnv(t, []model.Account{a, acct("b@x", pro(0.5, 1))}, "current.gemini", "a@x")
	e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = invalidGrant() })

	eq(t, "选中", e.pick(t, gem), "b@x")
	eq(t, "a 状态", e.st.account(t, "a@x").Status, model.StatusReauthRequired)
	eq(t, "status 事件数", len(e.st.eventsOf(model.EventStatus)), 1)
	eq(t, "切换原因", e.lastDetail(model.EventSwitch), "Gemini 组：a@x 状态不可用（需要重新授权），切到 b@x（剩余 50%）")
}

func TestPickTemporaryTokenError(t *testing.T) {
	a, b := acct("a@x", pro(1, 1)), acct("b@x", pro(0.5, 1))
	a.AccessExpiry, b.AccessExpiry = t0, t0
	e := newEnv(t, []model.Account{a, b}, "current.gemini", "a@x")
	e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = errTemp })

	eq(t, "临时错误跳过", e.pick(t, gem), "b@x")
	eq(t, "a 状态不变", e.st.account(t, "a@x").Status, model.StatusActive)
	eq(t, "current 不变", e.st.setting("current.gemini"), "a@x")
	eq(t, "不写 switch 事件", len(e.st.eventsOf(model.EventSwitch)), 0)

	e.clk.Advance(56 * time.Minute) // b 刚刷新的令牌也快过期
	e.api.set(func(f *fakeAPI) { f.refreshErr["b@x"] = errTemp })
	_, err := e.p.Pick(context.Background(), gem, nil)
	if err == nil || errors.Is(err, model.ErrNoAccount) || !errors.Is(err, errTemp) {
		t.Fatalf("全部临时失败应返回包装后的错误，得到 %v", err)
	}
}

func TestTokenCacheAndRefresh(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", nil)})
	ctx := context.Background()
	tok, err := e.p.Token(ctx, "a@x", false)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "缓存令牌", tok, atPrefix+"a@x#0")
	eq(t, "刷新次数", e.api.refreshCount("a@x"), 0)

	e.clk.Advance(56 * time.Minute) // 剩 4 分钟，低于 5 分钟
	e.api.set(func(f *fakeAPI) { f.newRT["a@x"] = rtPrefix + "a@x#2" })
	tok, err = e.p.Token(ctx, "a@x", false)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "新令牌", tok, atPrefix+"a@x#1")
	got := e.st.account(t, "a@x")
	eq(t, "Store 里的 access token", got.AccessToken, tok)
	eq(t, "Store 里的过期时间", got.AccessExpiry, e.clk.Now().Add(time.Hour))
	eq(t, "Store 里的新 refresh_token", got.RefreshToken, rtPrefix+"a@x#2")

	tok, _ = e.p.Token(ctx, "a@x", true)
	eq(t, "强制刷新", tok, atPrefix+"a@x#2")

	if _, err := e.p.Token(ctx, "nobody@x", false); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("不存在的账号应返回 ErrNotFound，得到 %v", err)
	}
}

func TestTokenSingleFlight(t *testing.T) {
	a := acct("a@x", nil)
	a.AccessExpiry = t0
	e := newEnv(t, []model.Account{a})
	gate := make(chan struct{})
	e.api.set(func(f *fakeAPI) { f.refreshGate = gate })

	var wg sync.WaitGroup
	toks := make([]string, 20)
	errs := make([]error, 20)
	for i := range 20 {
		wg.Go(func() { toks[i], errs[i] = e.p.Token(context.Background(), "a@x", false) })
	}
	// 给其他调用足够时间进入 Refresh：没有单飞时刷新次数会超过 1
	if eventually(100*time.Millisecond, func() bool { return e.api.refreshCount("a@x") > 1 }) {
		t.Fatalf("并发刷新了 %d 次", e.api.refreshCount("a@x"))
	}
	close(gate)
	wg.Wait()
	eq(t, "刷新次数", e.api.refreshCount("a@x"), 1)
	for i := range 20 {
		if errs[i] != nil || toks[i] != atPrefix+"a@x#1" {
			t.Fatalf("第 %d 个调用得到 %q, %v", i, toks[i], errs[i])
		}
	}
}

func TestTokenInvalidGrant(t *testing.T) {
	a := acct("a@x", nil)
	a.AccessExpiry = t0
	e := newEnv(t, []model.Account{a})
	e.api.set(func(f *fakeAPI) { f.refreshErr["a@x"] = invalidGrant() })
	_, err := e.p.Token(context.Background(), "a@x", false)
	if err == nil {
		t.Fatal("应返回错误")
	}
	if strings.Contains(err.Error(), "SECRET") {
		t.Fatalf("错误里有令牌：%v", err)
	}
	eq(t, "状态", e.st.account(t, "a@x").Status, model.StatusReauthRequired)
	if d := e.lastDetail(model.EventStatus); !strings.HasPrefix(d, "a@x 状态变为「需要重新授权」") {
		t.Fatalf("status 事件：%s", d)
	}
}

func retryBody(delay string) string {
	return `{"error":{"code":429,"message":"You have exhausted your capacity on this model.","status":"RESOURCE_EXHAUSTED","details":[
	  {"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"QUOTA_EXHAUSTED"},
	  {"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"` + delay + `"}]}}`
}

func TestReport429WithDelay(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ok := e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: p3, Method: "streamGenerateContent", Status: 429, Body: []byte(retryBody("3723s"))})
	eq(t, "换号", ok, true)
	c, found := e.st.cooldown("a@x", p3)
	if !found || !c.Until.Equal(t0.Add(3723*time.Second)) {
		t.Fatalf("冷却 %+v", c)
	}
	eq(t, "冷却事件", e.lastDetail(model.EventCooldown), "Claude/GPT 组：a@x 冷却 1 小时 2 分钟（HTTP 429 QUOTA_EXHAUSTED）")
	if _, found := e.st.cooldown("a@x", gem); found {
		t.Fatal("不应冷却 gemini 组")
	}
	eq(t, "有提示时不查额度", e.api.quotaCount("a@x"), 0)
}

func TestReport429WithoutDelayExtendsToReset(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	q := pro(1, 1)
	q.Groups[0].Buckets[0].Remaining = 0
	q.Groups[0].Buckets[0].ResetTime = t0.Add(3 * time.Hour)
	e.api.set(func(f *fakeAPI) { f.quota["a@x"] = q })

	body := `{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}`
	ok := e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 429, Body: []byte(body)})
	eq(t, "换号", ok, true)
	c, _ := e.st.cooldown("a@x", gem)
	if c.Until.IsZero() || c.Until.After(t0.Add(time.Minute)) {
		t.Fatalf("应先冷却 60 秒：%+v", c)
	}
	e.p.tasks.Wait()
	eq(t, "查了额度", e.api.quotaCount("a@x"), 1)
	c, _ = e.st.cooldown("a@x", gem)
	eq(t, "延长到重置时间", c.Until, t0.Add(3*time.Hour))
	evs := e.st.eventsOf(model.EventCooldown)
	eq(t, "冷却事件数", len(evs), 2)
	eq(t, "延长事件", evs[1].Detail, "Gemini 组：a@x 冷却 3 小时（额度已用尽，等待窗口重置）")
}

func TestReport429WithoutDelayKeepsShortCooldownWhenQuotaLeft(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Status: 429, Body: []byte(`{}`)})
	e.p.tasks.Wait()
	c, _ := e.st.cooldown("a@x", gem)
	eq(t, "冷却", c.Until, t0.Add(time.Minute))
}

func TestReportCapacityDoesNotSwitch(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	body := `{"error":{"code":503,"message":"No capacity available for model claude-opus-5-5-high on the server","status":"UNAVAILABLE","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"MODEL_CAPACITY_EXHAUSTED"}]}}`
	ok := e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: p3, Status: 503, Body: []byte(body)})
	eq(t, "换号", ok, false)
	if _, found := e.st.cooldown("a@x", p3); found {
		t.Fatal("容量不足不应冷却")
	}
}

func TestReport403ValidationRequired(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	body := `{"error":{"code":403,"status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"VALIDATION_REQUIRED"}]}}`
	ok := e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 403, Body: []byte(body)})
	eq(t, "换号", ok, true)
	got := e.st.account(t, "a@x")
	eq(t, "状态", got.Status, model.StatusValidationRequired)
	eq(t, "状态说明", got.StatusDetail, "streamGenerateContent 返回 HTTP 403")
	eq(t, "status 事件", e.lastDetail(model.EventStatus), "a@x 状态变为「需要人工验证」：streamGenerateContent 返回 HTTP 403")

	ok = e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Status: 403, Body: []byte(`{"error":{"code":403,"message":"denied"}}`)})
	eq(t, "其他 403 不换号", ok, false)
}

func TestReport401AndNetworkError(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	eq(t, "401 换号", e.p.Report(ctx, model.Attempt{Email: "a@x", Group: p3, Status: 401}), true)
	c, _ := e.st.cooldown("a@x", p3)
	eq(t, "401 冷却", c.Until, t0.Add(5*time.Minute))

	eq(t, "网络错误换号", e.p.Report(ctx, model.Attempt{Email: "a@x", Group: gem, Status: 0, Err: "EOF"}), true)
	if _, found := e.st.cooldown("a@x", gem); found {
		t.Fatal("网络错误不应冷却")
	}
	eq(t, "状态不变", e.st.account(t, "a@x").Status, model.StatusActive)
}

func TestReportRequestLogs(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	e.p.Report(ctx, model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 200, Duration: 1500 * time.Millisecond, Try: 1, Via: "mitm"})
	e.p.Report(ctx, model.Attempt{Email: "a@x", Method: "loadCodeAssist", Status: 200})
	e.p.Report(ctx, model.Attempt{Email: "a@x", Method: "fetchAvailableModels", Status: 500})
	eq(t, "请求记录数", len(e.st.requests), 2)
	r := e.st.requests[0]
	if r.Method != "streamGenerateContent" || r.DurationMS != 1500 || r.Via != "mitm" || r.Try != 1 || !r.Time.Equal(t0) {
		t.Fatalf("请求记录 %+v", r)
	}
	eq(t, "失败的非推理请求", e.st.requests[1].Status, 500)
	eq(t, "LastUsedAt", e.st.account(t, "a@x").LastUsedAt, t0)
}

func TestReportSuccessRefreshesQuotaDebounced(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	ok := model.Attempt{Email: "a@x", Group: gem, Method: "generateContent", Status: 200}

	e.p.Report(ctx, ok) // 距上次检查不到 60 秒
	e.p.tasks.Wait()
	eq(t, "刚检查过不刷新", e.api.quotaCount("a@x"), 0)

	e.clk.Advance(61 * time.Second)
	for range 5 {
		e.p.Report(ctx, ok)
	}
	e.p.tasks.Wait()
	eq(t, "超过间隔刷新一次", e.api.quotaCount("a@x"), 1)

	e.clk.Advance(30 * time.Second)
	e.p.Report(ctx, ok)
	e.p.tasks.Wait()
	eq(t, "间隔内不再刷新", e.api.quotaCount("a@x"), 1)

	e.clk.Advance(31 * time.Second)
	e.p.Report(ctx, ok)
	e.p.tasks.Wait()
	eq(t, "再次超过间隔", e.api.quotaCount("a@x"), 2)

	last := e.clk.Now()
	e.clk.Advance(time.Second)
	e.p.Report(ctx, model.Attempt{Email: "a@x", Method: "loadCodeAssist", Status: 200})
	eq(t, "非推理请求不更新 LastUsedAt", e.st.account(t, "a@x").LastUsedAt, last)
}

func TestReport5xxIsGlobal(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	body := `{"error":{"code":503,"message":"The service is currently unavailable.","status":"UNAVAILABLE"}}`
	for _, st := range []int{503, 500, 502} {
		ok := e.p.Report(ctx, model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: st, Body: []byte(body)})
		eq(t, "5xx 不换号", ok, false)
	}
	e.p.tasks.Wait()
	if _, found := e.st.cooldown("a@x", gem); found {
		t.Fatal("5xx 不应冷却")
	}
	eq(t, "状态不变", e.st.account(t, "a@x").Status, model.StatusActive)
	eq(t, "不查额度", e.api.quotaCount("a@x"), 0)
	eq(t, "不写事件", len(e.st.events), 0)
	eq(t, "仍记请求", len(e.st.requests), 3)
}

func TestReportNonInferenceDoesNotCooldown(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	for st, want := range map[int]bool{429: true, 401: true, 503: false} {
		ok := e.p.Report(ctx, model.Attempt{Email: "a@x", Method: "recordCodeAssistMetrics", Status: st, Body: []byte(`{}`)})
		eq(t, "非推理请求的返回值", ok, want)
	}
	e.p.tasks.Wait()
	for _, g := range model.Groups {
		if _, found := e.st.cooldown("a@x", g); found {
			t.Fatalf("非推理请求不应冷却 %s 组", g)
		}
	}
	eq(t, "不查额度", e.api.quotaCount("a@x"), 0)
	eq(t, "不写冷却事件", len(e.st.eventsOf(model.EventCooldown)), 0)
}

func TestRepeated429WithoutHintWritesOneEvent(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	ctx := context.Background()
	hit := model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 429, Body: []byte(`{}`)}
	e.p.Report(ctx, hit)
	e.p.tasks.Wait()
	e.clk.Advance(10 * time.Second)
	e.p.Report(ctx, hit)
	e.p.tasks.Wait()
	c, _ := e.st.cooldown("a@x", gem)
	eq(t, "冷却按规则延长", c.Until, t0.Add(70*time.Second))
	eq(t, "冷却事件数", len(e.st.eventsOf(model.EventCooldown)), 1)

	e.clk.Advance(2 * time.Minute) // 冷却到期后再 429 照常写事件
	e.p.Report(ctx, hit)
	e.p.tasks.Wait()
	eq(t, "到期后的冷却事件数", len(e.st.eventsOf(model.EventCooldown)), 2)
}

func TestMarkUsedLeavesCheckedAtToCheck(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1))})
	e.p.shutdown() // 后台任务不再启动：刷新排上了但不会执行
	e.clk.Advance(2 * time.Minute)
	e.p.Report(context.Background(), model.Attempt{Email: "a@x", Group: gem, Method: "streamGenerateContent", Status: 200})
	got := e.st.account(t, "a@x")
	eq(t, "LastUsedAt", got.LastUsedAt, t0.Add(2*time.Minute))
	eq(t, "刷新没执行时 CheckedAt 不变", got.CheckedAt, t0)
}
