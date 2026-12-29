package pool

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/riba2534/agy-rotate/internal/lease"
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
	e.api.set(func(f *fakeAPI) {
		f.refreshErr["a@x"] = &model.APIError{Op: "token", Status: 400, Reason: "invalid_grant", Body: `{"error":"invalid_grant","trace":"private-marker"}`}
	})

	eq(t, "选中", e.pick(t, gem), "b@x")
	got := e.st.account(t, "a@x")
	eq(t, "a 状态", got.Status, model.StatusReauthRequired)
	eq(t, "a 状态说明去掉原始响应体", got.StatusDetail, "刷新 a@x 的令牌失败：token: HTTP 400 invalid_grant")
	eq(t, "status 事件数", len(e.st.eventsOf(model.EventStatus)), 1)
	eq(t, "status 事件去掉原始响应体", e.lastDetail(model.EventStatus), "a@x 状态变为「需要重新授权」：刷新 a@x 的令牌失败：token: HTTP 400 invalid_grant")
	if !strings.Contains(e.log.String(), "private-marker") {
		t.Fatalf("Pick 跳过失效账号时日志应保留原始响应体：%s", e.log.String())
	}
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
	e.api.set(func(f *fakeAPI) {
		f.refreshErr["a@x"] = &model.APIError{Op: "token", Status: 400, Reason: "invalid_grant", Body: `{"error":"invalid_grant","trace":"private-marker"}`}
	})
	_, err := e.p.Token(context.Background(), "a@x", false)
	if err == nil {
		t.Fatal("应返回错误")
	}
	if strings.Contains(err.Error(), "SECRET") {
		t.Fatalf("错误里有令牌：%v", err)
	}
	if !strings.Contains(err.Error(), "private-marker") {
		t.Fatalf("返回错误应保留原始响应体供日志记录：%v", err)
	}
	got := e.st.account(t, "a@x")
	eq(t, "状态", got.Status, model.StatusReauthRequired)
	eq(t, "状态说明去掉原始响应体", got.StatusDetail, "刷新 a@x 的令牌失败：token: HTTP 400 invalid_grant")
	eq(t, "status 事件", e.lastDetail(model.EventStatus), "a@x 状态变为「需要重新授权」：刷新 a@x 的令牌失败：token: HTTP 400 invalid_grant")
	if !strings.Contains(e.log.String(), "private-marker") {
		t.Fatalf("状态事件日志应保留完整错误诊断：%s", e.log.String())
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

func TestLeaseForGroupEligibility(t *testing.T) {
	expiredQuota := pro(0, 1)
	expiredQuota.Groups[0].Buckets[0].ResetTime = t0.Add(-time.Minute)

	disabled := acct("off@x", pro(1, 1))
	disabled.Enabled = false
	reauth := acct("reauth@x", pro(1, 1))
	reauth.Status = model.StatusReauthRequired
	noRT := acct("nort@x", pro(1, 1))
	noRT.RefreshToken = ""

	e := newEnv(t, []model.Account{
		acct("a@x", pro(1, 1)),
		acct("zero@x", pro(0, 1)),
		acct("free@x", free(1)),
		acct("unknown@x", nil),
		acct("expired@x", expiredQuota),
		acct("low@x", pro(0.05, 1)),
		disabled,
		reauth,
		noRT,
	})
	ctx := context.Background()

	// 不存在的账号保留 ErrNotFound 语义。
	for _, g := range []model.Group{gem, ""} {
		if _, err := e.p.LeaseFor(ctx, "missing@x", g); !errors.Is(err, model.ErrNotFound) {
			t.Fatalf("LeaseFor(missing, %q) 应返回 ErrNotFound，得到 %v", g, err)
		}
	}

	// 账号本身不可用时，推理和非推理分组均拒绝。
	for _, email := range []string{"off@x", "reauth@x", "nort@x"} {
		for _, g := range []model.Group{gem, ""} {
			if _, err := e.p.LeaseFor(ctx, email, g); err == nil {
				t.Fatalf("LeaseFor(%s, %q) 应拒绝不可用账号", email, g)
			}
		}
	}

	// 分组冷却仅阻止目标分组，不影响其他分组和非推理请求；到期后恢复。
	e.p.Report(ctx, model.Attempt{Email: "a@x", Group: gem, Status: 429, Body: []byte(retryBody("90s"))})
	if _, err := e.p.LeaseFor(ctx, "a@x", gem); err == nil || !strings.Contains(err.Error(), "冷却中") {
		t.Fatalf("冷却中的分组应被拒绝，得到 %v", err)
	}
	if l, err := e.p.LeaseFor(ctx, "a@x", p3); err != nil || l.Email != "a@x" {
		t.Fatalf("其他分组应保持可用，得到 %+v, %v", l, err)
	}
	if l, err := e.p.LeaseFor(ctx, "a@x", ""); err != nil || l.Email != "a@x" {
		t.Fatalf("非推理分组应忽略冷却，得到 %+v, %v", l, err)
	}
	e.clk.Advance(91 * time.Second)
	if l, err := e.p.LeaseFor(ctx, "a@x", gem); err != nil || l.Email != "a@x" {
		t.Fatalf("冷却到期后应恢复可用，得到 %+v, %v", l, err)
	}

	// 额度耗尽仅阻止耗尽分组；非推理和其他分组仍可用。
	if _, err := e.p.LeaseFor(ctx, "zero@x", gem); err == nil || !strings.Contains(err.Error(), "额度已用尽") {
		t.Fatalf("耗尽分组应被拒绝，得到 %v", err)
	}
	if l, err := e.p.LeaseFor(ctx, "zero@x", p3); err != nil || l.Email != "zero@x" {
		t.Fatalf("未耗尽分组应保持可用，得到 %+v, %v", l, err)
	}
	if l, err := e.p.LeaseFor(ctx, "zero@x", ""); err != nil || l.Email != "zero@x" {
		t.Fatalf("非推理分组应忽略额度，得到 %+v, %v", l, err)
	}

	// 缺少分组额度（免费号无 3P）拒绝该分组，保留已有分组。
	if _, err := e.p.LeaseFor(ctx, "free@x", p3); err == nil || !strings.Contains(err.Error(), "没有") {
		t.Fatalf("缺少目标分组时应被拒绝，得到 %v", err)
	}
	if l, err := e.p.LeaseFor(ctx, "free@x", gem); err != nil || l.Email != "free@x" {
		t.Fatalf("免费号 Gemini 组应可用，得到 %+v, %v", l, err)
	}

	// 额度未知、重置时间已过、剩余正额度低于换号阈值均保留租约可用。
	for _, email := range []string{"unknown@x", "expired@x", "low@x"} {
		l, err := e.p.LeaseFor(ctx, email, gem)
		if err != nil || l.Email != email {
			t.Fatalf("LeaseFor(%s, gemini) 应保留可用，得到 %+v, %v", email, l, err)
		}
	}
}

func TestLeaseForCanceledContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := acct("a@x", pro(1, 1))
		a.AccessExpiry = t0 // 需要刷新
		e := newEnv(t, []model.Account{a, acct("cached@x", pro(1, 1))})

		canceled, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := e.p.LeaseFor(canceled, "cached@x", gem); !errors.Is(err, context.Canceled) {
			t.Fatalf("已取消 ctx（缓存令牌）应返回 context.Canceled，得到 %v", err)
		}
		if _, err := e.p.LeaseFor(canceled, "a@x", gem); !errors.Is(err, context.Canceled) {
			t.Fatalf("已取消 ctx（需刷新）应返回 context.Canceled，得到 %v", err)
		}
		eq(t, "已取消 ctx 不应发起刷新", e.api.refreshCount("a@x"), 0)

		// 等待在途刷新期间取消 ctx，应立即返回 context.Canceled。
		gate := make(chan struct{})
		e.api.set(func(f *fakeAPI) { f.refreshGate = gate })
		leaderDone := make(chan error, 1)
		go func() {
			_, err := e.p.Token(context.Background(), "a@x", false)
			leaderDone <- err
		}()
		synctest.Wait()
		eq(t, "首个刷新已启动", e.api.refreshCount("a@x"), 1)

		waitCtx, waitCancel := context.WithCancel(context.Background())
		leaseDone := make(chan error, 1)
		go func() {
			_, err := e.p.LeaseFor(waitCtx, "a@x", gem)
			leaseDone <- err
		}()
		synctest.Wait() // 等待 LeaseFor 阻塞在 flight.do 的 select 上
		waitCancel()
		synctest.Wait()
		select {
		case err := <-leaseDone:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("等待刷新期间取消应返回 context.Canceled，得到 %v", err)
			}
		default:
			close(gate)
			t.Fatal("LeaseFor 取消后没有立即返回")
		}
		close(gate)
		if err := <-leaderDone; err != nil {
			t.Fatalf("首个刷新不应受等待者取消影响：%v", err)
		}
	})
}

func TestPickCanceledWhileWaitingOnTokenRefresh(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a, b := acct("a@x", pro(1, 1)), acct("b@x", pro(0.8, 1))
		a.AccessExpiry, b.AccessExpiry = t0, t0
		e := newEnv(t, []model.Account{a, b}, "current.gemini", "a@x")

		// 已取消的 ctx 直接返回，不挑选也不刷新。
		canceled, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := e.p.Pick(canceled, gem, nil); !errors.Is(err, context.Canceled) {
			t.Fatalf("已取消 ctx 应返回 context.Canceled，得到 %v", err)
		}
		eq(t, "a 刷新次数", e.api.refreshCount("a@x"), 0)
		eq(t, "b 刷新次数", e.api.refreshCount("b@x"), 0)

		// 启动 a@x 的在途刷新并阻塞在 refreshGate。
		gate := make(chan struct{})
		e.api.set(func(f *fakeAPI) { f.refreshGate = gate })
		leaderDone := make(chan error, 1)
		go func() {
			_, err := e.p.Token(context.Background(), "a@x", false)
			leaderDone <- err
		}()
		synctest.Wait()
		eq(t, "a@x 刷新已启动", e.api.refreshCount("a@x"), 1)

		pickCtx, pickCancel := context.WithCancel(context.Background())
		pickDone := make(chan error, 1)
		go func() {
			_, err := e.p.Pick(pickCtx, gem, nil)
			pickDone <- err
		}()
		synctest.Wait() // 等待 Pick 进入 flight.do 并阻塞在 select 上
		pickCancel()
		synctest.Wait()

		select {
		case err := <-pickDone:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("等待刷新期间取消应返回 context.Canceled，得到 %v", err)
			}
		default:
			close(gate)
			t.Fatal("Pick 取消后没有立即返回")
		}
		eq(t, "取消后不应循环刷新第二个账号", e.api.refreshCount("b@x"), 0)
		eq(t, "取消后不应重复刷新第一个账号", e.api.refreshCount("a@x"), 1)
		eq(t, "取消后不应切换 current", e.st.setting("current.gemini"), "a@x")
		eq(t, "取消后不应写 switch 事件", len(e.st.eventsOf(model.EventSwitch)), 0)

		close(gate)
		if err := <-leaderDone; err != nil {
			t.Fatalf("在途刷新应继续完成：%v", err)
		}
	})
}

func TestFlightDoAlreadyCanceledDoesNotStart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var f flight[string]
		canceled, cancel := context.WithCancel(context.Background())
		cancel()

		var called atomic.Int32
		if _, err := f.do(canceled, "k", func(context.Context) (string, error) {
			called.Add(1)
			return "ok", nil
		}); !errors.Is(err, context.Canceled) {
			t.Fatalf("已取消 ctx 应返回 context.Canceled，得到 %v", err)
		}
		eq(t, "已取消 ctx 不应启动 fn", called.Load(), int32(0))

		// 正常调用方启动 flight 后，自身 ctx 取消不会中断 flight 本体，其他等待者仍可复用结果。
		gate := make(chan struct{})
		leaderCtx, leaderCancel := context.WithCancel(context.Background())
		leaderDone := make(chan string, 1)
		leaderErr := make(chan error, 1)
		go func() {
			v, err := f.do(leaderCtx, "k", func(ctx context.Context) (string, error) {
				<-gate
				if ctx.Err() != nil {
					return "", ctx.Err()
				}
				return "shared", nil
			})
			leaderDone <- v
			leaderErr <- err
		}()
		synctest.Wait() // leader 已进入 fn 并阻塞在 gate 上

		// 另一个等待者加入 flight；随后取消 leaderCtx（验证 WithoutCancel）以及取消第三个等待者。
		beneficiaryDone := make(chan string, 1)
		beneficiaryErr := make(chan error, 1)
		go func() {
			v, err := f.do(context.Background(), "k", func(context.Context) (string, error) {
				t.Error("等待者不应重新启动 fn")
				return "", nil
			})
			beneficiaryDone <- v
			beneficiaryErr <- err
		}()

		waitCtx, waitCancel := context.WithCancel(context.Background())
		waitDone := make(chan error, 1)
		go func() {
			_, err := f.do(waitCtx, "k", func(context.Context) (string, error) {
				t.Error("等待者不应重新启动 fn")
				return "", nil
			})
			waitDone <- err
		}()
		synctest.Wait() // 两个等待者都已阻塞在 flight.do 的 select 上
		leaderCancel()
		waitCancel()
		synctest.Wait()

		select {
		case err := <-waitDone:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("等待者取消应返回 context.Canceled，得到 %v", err)
			}
		default:
			close(gate)
			t.Fatal("等待者取消后没有提前返回")
		}

		close(gate)
		if err := <-leaderErr; err != nil {
			t.Fatalf("leader 应正常完成，得到 %v", err)
		}
		eq(t, "leader 结果", <-leaderDone, "shared")
		if err := <-beneficiaryErr; err != nil {
			t.Fatalf("同 key 等待者应复用结果，得到 %v", err)
		}
		eq(t, "等待者结果", <-beneficiaryDone, "shared")
	})
}

func TestLeaseForAndPickRevalidateAfterTokenRefresh(t *testing.T) {
	t.Run("LeaseFor", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			a := acct("a@x", pro(1, 1))
			a.AccessExpiry = t0 // 触发刷新
			e := newEnv(t, []model.Account{a})
			gate := make(chan struct{})
			e.api.set(func(f *fakeAPI) { f.refreshGate = gate })

			leaseErr := make(chan error, 1)
			go func() {
				_, err := e.p.LeaseFor(context.Background(), "a@x", gem)
				leaseErr <- err
			}()
			synctest.Wait()
			eq(t, "a@x 刷新已启动", e.api.refreshCount("a@x"), 1)

			// 刷新期间其他会话回报 429 冷却；放行刷新后 LeaseFor 必须复检并拒绝。
			e.p.Report(context.Background(), model.Attempt{
				Email: "a@x", Group: gem, Status: 429, Body: []byte(retryBody("90s")),
			})
			close(gate)
			if err := <-leaseErr; err == nil || !strings.Contains(err.Error(), "冷却中") {
				t.Fatalf("刷新期间被冷却后 LeaseFor 应拒绝，得到 %v", err)
			}
		})
	})

	t.Run("Pick", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			a := acct("a@x", pro(1, 1))
			a.AccessExpiry = t0 // 触发刷新
			e := newEnv(t, []model.Account{a, acct("b@x", pro(0.8, 1))}, "current.gemini", "a@x")
			gate := make(chan struct{})
			e.api.set(func(f *fakeAPI) { f.refreshGate = gate })

			type pickResult struct {
				lease model.Lease
				err   error
			}
			resCh := make(chan pickResult, 1)
			go func() {
				l, err := e.p.Pick(context.Background(), gem, nil)
				resCh <- pickResult{lease: l, err: err}
			}()
			synctest.Wait()
			eq(t, "a@x 刷新已启动", e.api.refreshCount("a@x"), 1)

			// 刷新期间 a@x 进入冷却；放行后 Pick 应复检失效并改选健康的 b@x。
			e.p.Report(context.Background(), model.Attempt{
				Email: "a@x", Group: gem, Status: 429, Body: []byte(retryBody("90s")),
			})
			close(gate)
			res := <-resCh
			if res.err != nil {
				t.Fatalf("Pick 应改选健康账号，得到错误 %v", res.err)
			}
			eq(t, "改选账号", res.lease.Email, "b@x")
		})
	})
}

func TestSchedulerSharedAccount429CooldownSwitchesSecondSession(t *testing.T) {
	e := newEnv(t, []model.Account{
		acct("a@x", pro(1, 1)),
		acct("b@x", pro(0.8, 1)),
	}, "current.gemini", "a@x", "current.3p", "a@x")
	s, err := lease.New(lease.Config{Base: e.p, Accounts: e.p, Now: e.clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx1 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s1"})
	ctx2 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s2"})

	for _, tc := range []struct {
		ctx context.Context
		g   model.Group
	}{{ctx1, gem}, {ctx2, gem}, {ctx2, p3}} {
		l, err := s.Pick(tc.ctx, tc.g, nil)
		if err != nil || l.Email != "a@x" {
			t.Fatalf("初始 Pick(%s) = %+v, %v，期望 a@x", tc.g, l, err)
		}
	}

	if !s.Report(ctx1, model.Attempt{Email: "a@x", Group: gem, Status: 429, Body: []byte(retryBody("90s"))}) {
		t.Fatal("429 应通知换号")
	}
	if l, err := s.Pick(ctx2, gem, nil); err != nil || l.Email != "b@x" {
		t.Fatalf("s2 Gemini 应感知分组冷却并切到 b@x，得到 %+v, %v", l, err)
	}
	if l, err := s.Pick(ctx2, gem, nil); err != nil || l.Email != "b@x" {
		t.Fatalf("s2 Gemini 切换后应保持在 b@x，得到 %+v, %v", l, err)
	}
	if l, err := s.Pick(ctx2, p3, nil); err != nil || l.Email != "a@x" {
		t.Fatalf("s2 3P 组不受 Gemini 组冷却影响，应继续固定在 a@x，得到 %+v, %v", l, err)
	}
}

func TestSchedulerQuotaRefreshEligibility(t *testing.T) {
	expired := pro(0, 1)
	expired.Groups[0].Buckets[0].ResetTime = t0.Add(-time.Minute)

	cases := []struct {
		name            string
		initialQuota    *model.Quota
		refreshedQuota  *model.Quota
		targetGroup     model.Group
		otherGroup      model.Group
		wantTarget      string
		wantOther       string
		wantFreshTarget string
	}{
		{
			name:           "exhausted_switches_affected_group",
			initialQuota:   pro(1, 1),
			refreshedQuota: pro(0, 1),
			targetGroup:    gem,
			otherGroup:     p3,
			wantTarget:     "b@x",
			wantOther:      "a@x",
		},
		{
			name:           "removed_group_switches_affected_group",
			initialQuota:   pro(1, 1),
			refreshedQuota: free(1),
			targetGroup:    p3,
			otherGroup:     gem,
			wantTarget:     "b@x",
			wantOther:      "a@x",
		},
		{
			name:         "unknown_quota_retains_pin",
			initialQuota: nil,
			targetGroup:  gem,
			wantTarget:   "a@x",
		},
		{
			name:           "expired_window_retains_pin",
			initialQuota:   pro(1, 1),
			refreshedQuota: expired,
			targetGroup:    gem,
			wantTarget:     "a@x",
		},
		{
			name:            "below_threshold_retains_pin",
			initialQuota:    pro(0.5, 1),
			refreshedQuota:  pro(0.05, 1),
			targetGroup:     gem,
			wantTarget:      "a@x",
			wantFreshTarget: "b@x",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, []model.Account{
				acct("a@x", tc.initialQuota),
				acct("b@x", pro(1, 1)),
			}, "current.gemini", "a@x", "current.3p", "a@x")
			s, err := lease.New(lease.Config{Base: e.p, Accounts: e.p, Now: e.clk.Now})
			if err != nil {
				t.Fatal(err)
			}
			ctx1 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s1"})
			ctx2 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s2"})

			if l, err := s.Pick(ctx1, tc.targetGroup, nil); err != nil || l.Email != "a@x" {
				t.Fatalf("初始 Pick(%s) = %+v, %v", tc.targetGroup, l, err)
			}
			if tc.otherGroup != "" {
				if l, err := s.Pick(ctx1, tc.otherGroup, nil); err != nil || l.Email != "a@x" {
					t.Fatalf("初始 Pick(%s) = %+v, %v", tc.otherGroup, l, err)
				}
			}
			if tc.refreshedQuota != nil {
				e.api.set(func(f *fakeAPI) { f.quota["a@x"] = tc.refreshedQuota })
				if err := e.p.RefreshQuota(context.Background(), "a@x"); err != nil {
					t.Fatal(err)
				}
			}
			if tc.wantFreshTarget != "" {
				if l, err := s.Pick(ctx2, tc.targetGroup, nil); err != nil || l.Email != tc.wantFreshTarget {
					t.Fatalf("新会话 Pick(%s) = %+v, %v，期望 %s", tc.targetGroup, l, err, tc.wantFreshTarget)
				}
			}
			if l, err := s.Pick(ctx1, tc.targetGroup, nil); err != nil || l.Email != tc.wantTarget {
				t.Fatalf("刷新后 Pick(%s) = %+v, %v，期望 %s", tc.targetGroup, l, err, tc.wantTarget)
			}
			if tc.otherGroup != "" {
				if l, err := s.Pick(ctx1, tc.otherGroup, nil); err != nil || l.Email != tc.wantOther {
					t.Fatalf("其他分组 Pick(%s) = %+v, %v，期望 %s", tc.otherGroup, l, err, tc.wantOther)
				}
			}
		})
	}
}

func TestPickBudgetBoundsDiscoveryRefreshes(t *testing.T) {
	// 1. 单次 Pick 最多触发 budget 上限次数的临时刷新失败，不遍历整池。
	t.Run("single_pick_caps_refresh_failures", func(t *testing.T) {
		var accounts []model.Account
		for i := range 6 {
			a := acct(fmt.Sprintf("f%d@x", i+1), pro(1, 1))
			a.AccessToken = ""
			a.AccessExpiry = time.Time{}
			accounts = append(accounts, a)
		}
		e := newEnv(t, accounts)
		e.api.set(func(f *fakeAPI) {
			for i := range 6 {
				f.refreshErr[fmt.Sprintf("f%d@x", i+1)] = errors.New("temporary network timeout")
			}
		})
		ctx := model.WithPickBudget(context.Background(), 3, "", "")
		if _, err := e.p.Pick(ctx, "", nil); err == nil {
			t.Fatal("预期耗尽预算后返回错误")
		}
		total := 0
		for i := range 6 {
			total += e.api.refreshCount(fmt.Sprintf("f%d@x", i+1))
		}
		eq(t, "单次 Pick 刷新失败次数受预算限制", total, 3)
	})

	// 2. 同一请求内跨多次 Pick 记住临时刷新失败的账号，后续 Pick 不重复刷新。
	t.Run("subsequent_pick_skips_prior_refresh_failures", func(t *testing.T) {
		a1 := acct("a1@x", pro(1, 1))
		a1.AccessToken = ""
		a1.AccessExpiry = time.Time{}
		a2 := acct("a2@x", pro(1, 1))
		a3 := acct("a3@x", pro(1, 1))
		e := newEnv(t, []model.Account{a1, a2, a3}, "current.gemini", "a1@x")
		e.api.set(func(f *fakeAPI) {
			f.refreshErr["a1@x"] = errors.New("temporary timeout")
		})
		ctx := model.WithPickBudget(context.Background(), 3, "", "")

		l1, err := e.p.Pick(ctx, "", nil)
		if err != nil {
			t.Fatalf("第一次 Pick 失败: %v", err)
		}
		if l1.Email == "a1@x" {
			t.Fatal("刷新失败的 a1@x 不应被选中")
		}
		eq(t, "第一次 Pick 尝试刷新 a1@x 一次", e.api.refreshCount("a1@x"), 1)

		l2, err := e.p.Pick(ctx, "", []string{l1.Email})
		if err != nil {
			t.Fatalf("第二次 Pick 失败: %v", err)
		}
		if l2.Email == l1.Email || l2.Email == "a1@x" {
			t.Fatalf("第二次 Pick 选中了错误账号: %s", l2.Email)
		}
		eq(t, "第二次 Pick 不得重复刷新已失败的 a1@x", e.api.refreshCount("a1@x"), 1)
	})

	// 3. 永久错误 invalid_grant 不消耗临时刷新预算，不影响后续健康号或 ErrNoAccount 返回。
	t.Run("invalid_grant_does_not_exhaust_temp_budget", func(t *testing.T) {
		var accounts []model.Account
		for i := range 3 {
			a := acct(fmt.Sprintf("g%d@x", i+1), pro(1, 1))
			a.AccessToken = ""
			a.AccessExpiry = time.Time{}
			accounts = append(accounts, a)
		}
		healthy := acct("z@x", pro(1, 1))
		healthy.AccessToken = ""
		healthy.AccessExpiry = time.Time{}
		accounts = append(accounts, healthy)

		e := newEnv(t, accounts)
		e.api.set(func(f *fakeAPI) {
			for i := range 3 {
				f.refreshErr[fmt.Sprintf("g%d@x", i+1)] = &model.APIError{Op: "token", Status: 400, Reason: "invalid_grant"}
			}
		})
		ctx := model.WithPickBudget(context.Background(), 3, "", "")
		l, err := e.p.Pick(ctx, "", nil)
		if err != nil || l.Email != "z@x" {
			t.Fatalf("3 个 invalid_grant 后应仍能选中健康号 z@x，实际 l=%+v err=%v", l, err)
		}
		// 排除 z@x 后仅剩已失效账号，应返回 model.ErrNoAccount（而非原始 invalid_grant）
		if _, err := e.p.Pick(ctx, "", []string{"z@x"}); !errors.Is(err, model.ErrNoAccount) {
			t.Fatalf("无剩余健康号时应返回 ErrNoAccount，实际 err=%v", err)
		}
	})

	// 4. 临时刷新预算耗尽后，仍允许选用已有有效缓存令牌的账号，且复用耗尽预算和 401 强制刷新不超限。
	t.Run("exhausted_budget_allows_cached_token_and_bounds_forced_refresh", func(t *testing.T) {
		var accounts []model.Account
		for i := range 4 {
			a := acct(fmt.Sprintf("e%d@x", i+1), pro(1, 1))
			a.AccessToken = ""
			a.AccessExpiry = time.Time{}
			accounts = append(accounts, a)
		}
		cached := acct("z-cached@x", pro(1, 1)) // 已有未过期缓存 access token
		accounts = append(accounts, cached)

		e := newEnv(t, accounts)
		e.api.set(func(f *fakeAPI) {
			for i := range 4 {
				f.refreshErr[fmt.Sprintf("e%d@x", i+1)] = errors.New("temporary timeout")
			}
			f.refreshErr["z-cached@x"] = errors.New("forced refresh timeout")
		})
		ctx := model.WithPickBudget(context.Background(), 3, "", "")
		l, err := e.p.Pick(ctx, "", nil)
		if err != nil || l.Email != "z-cached@x" {
			t.Fatalf("3 次临时刷新失败耗尽预算后应仍选中缓存令牌号 z-cached@x，实际 l=%+v err=%v", l, err)
		}
		totalExpiredRefreshes := 0
		for i := range 4 {
			totalExpiredRefreshes += e.api.refreshCount(fmt.Sprintf("e%d@x", i+1))
		}
		eq(t, "过期账号临时刷新严格不超过预算 3 次", totalExpiredRefreshes, 3)

		// 复用已耗尽预算的 ctx 做 401 强制刷新和再次 Pick，都不得再发上游刷新请求
		if _, err := e.p.Token(ctx, "z-cached@x", true); !errors.Is(err, model.ErrRefreshBudgetExhausted) {
			t.Fatalf("耗尽预算后强制 401 刷新应直接返回 ErrRefreshBudgetExhausted，实际 err=%v", err)
		}
		eq(t, "耗尽预算后不再触发 z-cached@x 刷新", e.api.refreshCount("z-cached@x"), 0)

		if _, err := e.p.Pick(ctx, "", []string{"z-cached@x"}); !errors.Is(err, model.ErrNoAccount) {
			t.Fatalf("耗尽预算且无剩余缓存令牌号时应返 ErrNoAccount，实际 err=%v", err)
		}
		totalAfter := 0
		for i := range 4 {
			totalAfter += e.api.refreshCount(fmt.Sprintf("e%d@x", i+1))
		}
		eq(t, "复用已耗尽预算不得额外刷新", totalAfter, 3)
	})

	// 5. PickBudget 游标提示应顺延扫描更大邮箱并回绕，prefer 提示优先选中已确认可用号。
	t.Run("cursor_and_prefer_hints", func(t *testing.T) {
		e := newEnv(t, []model.Account{
			acct("a@x", pro(1, 1)),
			acct("b@x", pro(1, 1)),
			acct("c@x", pro(1, 1)),
		}, "current.gemini", "a@x")

		l, err := e.p.Pick(model.WithPickBudget(context.Background(), 3, "b@x", ""), "", nil)
		if err != nil || l.Email != "c@x" {
			t.Fatalf("cursor=b@x 应选 c@x，实际 l=%+v err=%v", l, err)
		}
		l, err = e.p.Pick(model.WithPickBudget(context.Background(), 3, "c@x", ""), "", nil)
		if err != nil || l.Email != "a@x" {
			t.Fatalf("cursor=c@x 应回绕选 a@x，实际 l=%+v err=%v", l, err)
		}
		l, err = e.p.Pick(model.WithPickBudget(context.Background(), 3, "a@x", "b@x"), "", nil)
		if err != nil || l.Email != "b@x" {
			t.Fatalf("prefer=b@x 应优先选 b@x，实际 l=%+v err=%v", l, err)
		}
	})

	// 6. flight 领航者自己的 ctx 超时时也应立即返回，不被后台刷新 30s/2m 卡住。
	t.Run("flight_leader_respects_own_ctx_deadline", func(t *testing.T) {
		gate := make(chan struct{})
		var gateOnce sync.Once
		unlockGate := func() { gateOnce.Do(func() { close(gate) }) }
		a := acct("slow@x", pro(1, 1))
		a.AccessToken = ""
		a.AccessExpiry = time.Time{}
		e := newEnv(t, []model.Account{a})
		// LIFO cleanup：注册在 newEnv 之后，确保先放行 gate 再执行 Pool.shutdown。
		t.Cleanup(unlockGate)
		e.api.set(func(f *fakeAPI) { f.refreshGate = gate })

		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()
		ctx = model.WithPickBudget(ctx, 3, "", "")

		done := make(chan error, 1)
		start := time.Now()
		go func() {
			_, err := e.p.Token(ctx, "slow@x", true)
			done <- err
		}()
		select {
		case err := <-done:
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("leader 超时应返回 DeadlineExceeded，实际 err=%v", err)
			}
			if elapsed := time.Since(start); elapsed > time.Second {
				t.Fatalf("leader 等待时间过长：%v", elapsed)
			}
		case <-time.After(2 * time.Second):
			unlockGate()
			t.Fatal("leader 未在 ctx 超时后及时返回（被后台刷新阻塞）")
		}
	})
}
