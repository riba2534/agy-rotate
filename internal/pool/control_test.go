package pool

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestStateViewAndNoTokenLeak(t *testing.T) {
	a := acct("a@x", pro(0.05, 1))
	a.Note = "P2"
	b := acct("b@x", pro(1, 1))
	b.Note = "P1"
	val := acct("val@x", nil)
	val.Status, val.Note = model.StatusValidationRequired, "P0"
	reauth := acct("re@x", nil)
	reauth.AccessExpiry = t0
	e := newEnv(t, []model.Account{a, b, val, reauth}, "current.gemini", "a@x", "current.3p", "a@x")
	e.api.set(func(f *fakeAPI) { f.refreshErr["re@x"] = invalidGrant() })
	ctx := context.Background()

	// 制造各种事件：换号、冷却、状态变化、检查失败
	e.pick(t, gem)
	e.p.Report(ctx, model.Attempt{Email: "b@x", Group: gem, Method: "streamGenerateContent", Status: 200})
	e.p.Report(ctx, model.Attempt{Email: "a@x", Group: p3, Method: "streamGenerateContent", Status: 429, Body: []byte(retryBody("60s"))})
	e.p.Report(ctx, model.Attempt{Email: "a@x", Group: gem, Status: 401})
	e.p.Recheck(ctx, "re@x")
	e.api.set(func(f *fakeAPI) { f.quotaErr["b@x"] = errTemp })
	e.p.RefreshQuota(ctx, "b@x")
	e.p.tasks.Wait()
	e.clk.Advance(2 * time.Minute) // 3p 冷却到期，gemini 的 401 冷却还在

	s, err := e.p.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "SECRET") {
		t.Fatalf("State 里有令牌：%s", raw)
	}
	if strings.Contains(e.log.String(), "SECRET") {
		t.Fatalf("日志里有令牌：%s", e.log.String())
	}

	eq(t, "Now", s.Now, t0.Add(2*time.Minute))
	eq(t, "Threshold", s.Threshold, 0.10)
	eq(t, "current.gemini", s.Current[gem], "b@x")
	eq(t, "current.3p", s.Current[p3], "a@x")
	eqSlice(t, "排序", names(s.Accounts), []string{"b@x", "a@x", "re@x", "val@x"})
	views := map[string]model.AccountView{}
	for _, v := range s.Accounts {
		views[v.Email] = v
	}
	eqSlice(t, "a 承担的分组", views["a@x"].CurrentFor, []model.Group{p3})
	eqSlice(t, "b 承担的分组", views["b@x"].CurrentFor, []model.Group{gem})
	if cds := views["a@x"].Cooldowns; len(cds) != 1 || cds[0].Group != gem {
		t.Fatalf("只列未到期冷却：%+v", cds)
	}
	eq(t, "a 24h 请求", views["a@x"].Requests24h, model.RequestCount{Total: 2, Errors: 2})
	eq(t, "b 24h 请求", views["b@x"].Requests24h, model.RequestCount{Total: 1})
	eq(t, "re 状态", views["re@x"].Status, model.StatusReauthRequired)
	eq(t, "最新事件在前", s.Events[0].ID > s.Events[len(s.Events)-1].ID, true)
}

func TestStateEventsLimit(t *testing.T) {
	e := newEnv(t, nil)
	for range 60 {
		e.p.addEvent(model.EventError, "", "", "x")
	}
	s, err := e.p.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "事件数", len(s.Events), 50)
	eq(t, "最新的在前", s.Events[0].ID, int64(60))
	eq(t, "Accounts 非 nil", s.Accounts != nil, true)
}

func TestCurrentAndThresholdPersist(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(0.3, 1)), acct("b@x", pro(1, 1))})
	ctx := context.Background()
	eq(t, "首次选号", e.pick(t, gem), "b@x")
	if err := e.p.SetCurrent(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	if err := e.p.SetThreshold(ctx, 0.4); err != nil {
		t.Fatal(err)
	}
	e2 := openEnv(t, e.st, e.api, e.clk)
	s, _ := e2.p.State(ctx)
	eq(t, "重新加载后的 current.gemini", s.Current[gem], "a@x")
	eq(t, "重新加载后的阈值", s.Threshold, 0.4)
	// 新阈值生效：a 剩余 30% 低于 40%，切到 b
	eq(t, "按新阈值换号", e2.pick(t, gem), "b@x")
}

func TestSetThresholdRange(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	for _, v := range []float64{-0.01, 0.91, 1} {
		if err := e.p.SetThreshold(ctx, v); err == nil {
			t.Fatalf("阈值 %v 应报错", v)
		}
	}
	for _, v := range []float64{0, 0.9} {
		if err := e.p.SetThreshold(ctx, v); err != nil {
			t.Fatalf("阈值 %v: %v", v, err)
		}
	}
	eq(t, "设置表", e.st.setting("threshold"), "0.9")
}

func TestSetCurrentSkipsMissingGroup(t *testing.T) {
	e := newEnv(t, []model.Account{acct("free@x", free(1)), acct("pro@x", pro(1, 1)), acct("new@x", nil)},
		"current.gemini", "pro@x", "current.3p", "pro@x")
	ctx := context.Background()
	if err := e.p.SetCurrent(ctx, "free@x"); err != nil {
		t.Fatal(err)
	}
	eq(t, "current.gemini", e.st.setting("current.gemini"), "free@x")
	eq(t, "免费号不设 3p", e.st.setting("current.3p"), "pro@x")
	eq(t, "switch 事件", e.lastDetail(model.EventSwitch), "Gemini 组：手动切到 free@x（原为 pro@x）")

	// 额度未知的号设为全部分组
	e.p.SetCurrent(ctx, "new@x")
	eq(t, "current.3p", e.st.setting("current.3p"), "new@x")
	eq(t, "switch 事件数", len(e.st.eventsOf(model.EventSwitch)), 3)

	if err := e.p.SetCurrent(ctx, "nobody@x"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("不存在的账号应返回 ErrNotFound，得到 %v", err)
	}
}

func TestSetEnabled(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), acct("b@x", pro(0.5, 1))}, "current.gemini", "a@x")
	ctx := context.Background()
	if err := e.p.SetEnabled(ctx, "a@x", false); err != nil {
		t.Fatal(err)
	}
	eq(t, "Store", e.st.account(t, "a@x").Enabled, false)
	eq(t, "account 事件", e.lastDetail(model.EventAccount), "禁用账号 a@x")
	eq(t, "禁用后换号", e.pick(t, gem), "b@x")
	eq(t, "切换原因", e.lastDetail(model.EventSwitch), "Gemini 组：a@x 已禁用，切到 b@x（剩余 50%）")
	e.p.SetEnabled(ctx, "a@x", true)
	eq(t, "account 事件", e.lastDetail(model.EventAccount), "启用账号 a@x")
	if err := e.p.SetEnabled(ctx, "nobody@x", true); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("得到 %v", err)
	}
}

func TestRemoveAccount(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", pro(1, 1)), acct("b@x", pro(1, 1))}, "current.gemini", "a@x", "current.3p", "b@x")
	ctx := context.Background()
	e.p.Report(ctx, model.Attempt{Email: "a@x", Group: p3, Status: 401})
	if err := e.p.RemoveAccount(ctx, "a@x"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.GetAccount(ctx, "a@x"); !errors.Is(err, model.ErrNotFound) {
		t.Fatal("Store 里应已删除")
	}
	if _, ok := e.st.cooldown("a@x", p3); ok {
		t.Fatal("冷却应已删除")
	}
	eq(t, "清掉 current.gemini", e.st.setting("current.gemini"), "")
	eq(t, "current.3p 不变", e.st.setting("current.3p"), "b@x")
	eq(t, "account 事件", e.lastDetail(model.EventAccount), "删除账号 a@x，Gemini 组暂无当前账号")
	s, _ := e.p.State(ctx)
	eq(t, "State 里没有 current.gemini", s.Current[gem], "")
	eqSlice(t, "账号", names(s.Accounts), []string{"b@x"})
	eq(t, "下次请求自动选号", e.pick(t, gem), "b@x")
	if err := e.p.RemoveAccount(ctx, "a@x"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("重复删除应返回 ErrNotFound，得到 %v", err)
	}
}

func TestAddAccountNewAndMerge(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	tok := model.OAuthToken{Email: " New@X ", RefreshToken: rtPrefix + "new@x", AccessToken: atPrefix + "new@x#0", Expiry: t0.Add(time.Hour)}
	v, err := e.p.AddAccount(ctx, tok, "P20 印度")
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "邮箱转小写", v.Email, "new@x")
	eq(t, "启用", v.Enabled, true)
	eq(t, "状态", v.Status, model.StatusActive)
	eq(t, "备注", v.Note, "P20 印度")
	eq(t, "同步 Recheck", e.api.loadCount("new@x"), 1)
	if v.Quota == nil {
		t.Fatal("Recheck 后应有额度")
	}
	eq(t, "事件", e.lastDetail(model.EventAccount), "新增账号 new@x")

	// 已存在：refresh_token、备注为空时保留旧值，access token 更新
	e.p.SetEnabled(ctx, "new@x", false)
	tok2 := model.OAuthToken{Email: "new@x", AccessToken: atPrefix + "new@x#9", Expiry: t0.Add(time.Hour)}
	v, err = e.p.AddAccount(ctx, tok2, "")
	if err != nil {
		t.Fatal(err)
	}
	got := e.st.account(t, "new@x")
	eq(t, "保留 refresh_token", got.RefreshToken, rtPrefix+"new@x")
	eq(t, "更新 access token", got.AccessToken, atPrefix+"new@x#9")
	eq(t, "保留备注", got.Note, "P20 印度")
	eq(t, "保留禁用状态", got.Enabled, false)
	eq(t, "CreatedAt 不变", got.CreatedAt, t0)
	eq(t, "再次 Recheck", e.api.loadCount("new@x"), 2)
	eq(t, "事件", e.lastDetail(model.EventAccount), "更新账号 new@x 的授权")

	if _, err := e.p.AddAccount(ctx, model.OAuthToken{Email: "x@x", AccessToken: "t"}, ""); err == nil {
		t.Fatal("新账号缺少 refresh_token 应报错")
	}
	if _, err := e.p.AddAccount(ctx, model.OAuthToken{RefreshToken: "r"}, ""); err == nil {
		t.Fatal("缺少邮箱应报错")
	}
}

func TestAddAccountRecheckFailureStillAdds(t *testing.T) {
	e := newEnv(t, nil)
	e.api.set(func(f *fakeAPI) { f.caErr["a@x"] = errTemp })
	tok := model.OAuthToken{Email: "a@x", RefreshToken: rtPrefix + "a@x", AccessToken: atPrefix + "a@x#0", Expiry: t0.Add(time.Hour)}
	v, err := e.p.AddAccount(context.Background(), tok, "")
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "状态", v.Status, model.StatusActive)
	eq(t, "状态说明", v.StatusDetail, "上次检查失败："+errTemp.Error())
}

func TestImport(t *testing.T) {
	old := acct("old@x", pro(1, 1))
	old.Note = "旧备注"
	e := newEnv(t, []model.Account{old})
	ctx := context.Background()
	items := []model.ImportItem{
		{Email: "A@x", RefreshToken: rtPrefix + "a@x", Note: "P1"},
		{Email: "old@x", RefreshToken: rtPrefix + "old@x#new"},
		{Email: "b@x", RefreshToken: rtPrefix + "b@x", AccessToken: atPrefix + "b@x#7", AccessExpiry: t0.Add(time.Hour)},
		{Email: "a@x", Note: "P1 改"},
	}
	res, err := e.p.Import(ctx, items)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "结果", res, model.ImportResult{Added: 2, Updated: 2})
	eq(t, "不改调用方的切片", items[0].Email, "A@x")
	got := e.st.account(t, "old@x")
	eq(t, "更新 refresh_token", got.RefreshToken, rtPrefix+"old@x#new")
	eq(t, "保留备注", got.Note, "旧备注")
	a := e.st.account(t, "a@x")
	eq(t, "新账号启用", a.Enabled, true)
	eq(t, "同一批里后面的条目覆盖备注", a.Note, "P1 改")
	eq(t, "导入事件", e.lastDetail(model.EventAccount), "导入账号：新增 2 个，更新 2 个")

	e.p.tasks.Wait()
	for _, email := range []string{"a@x", "old@x", "b@x"} {
		eq(t, email+" 后台 Recheck", e.api.loadCount(email), 1)
	}
	eq(t, "导入的 access token 直接可用", e.api.refreshCount("b@x"), 0)

	_, err = e.p.Import(ctx, []model.ImportItem{{Email: "c@x", RefreshToken: "r"}, {Email: "d@x"}})
	if err == nil {
		t.Fatal("新账号缺少 refresh_token 应报错")
	}
	if _, err := e.st.GetAccount(ctx, "c@x"); !errors.Is(err, model.ErrNotFound) {
		t.Fatal("有一条不合法时整批不生效")
	}
	if _, err := e.p.Import(ctx, []model.ImportItem{{Email: " ", RefreshToken: "r"}}); err == nil {
		t.Fatal("邮箱为空应报错")
	}
}

func TestNaturalCompare(t *testing.T) {
	less := [][2]string{
		{"P2", "P10"}, {"P10", "P19"}, {"P9 印度", "P10 美国"}, {"", "P1"}, {"P", "P1"},
		{"P1", "Pa"}, {"1", "a"}, {"x2y3", "x2y10"}, {"P99999999999999999999", "P100000000000000000000"},
	}
	for _, c := range less {
		if naturalCompare(c[0], c[1]) >= 0 || naturalCompare(c[1], c[0]) <= 0 {
			t.Errorf("应有 %q < %q", c[0], c[1])
		}
	}
	for _, c := range [][2]string{{"P10", "P10"}, {"P02", "P2"}} {
		if naturalCompare(c[0], c[1]) != 0 {
			t.Errorf("应有 %q == %q", c[0], c[1])
		}
	}
}

func TestStateSortsNoteNaturally(t *testing.T) {
	var accs []model.Account
	for _, n := range [][2]string{{"a@x", "P10"}, {"b@x", "P2"}, {"c@x", "P19"}, {"d@x", "P1"}, {"e@x", "P2"}, {"f@x", "P3"}} {
		a := acct(n[0], nil)
		a.Note = n[1]
		accs = append(accs, a)
	}
	accs[5].Status = model.StatusValidationRequired // 非 active 仍排在后面
	e := newEnv(t, accs)
	s, err := e.p.State(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	eqSlice(t, "排序", names(s.Accounts), []string{"d@x", "b@x", "e@x", "a@x", "c@x", "f@x"})
}

func TestValidationErrorsAreErrInvalid(t *testing.T) {
	e := newEnv(t, []model.Account{acct("a@x", nil)})
	ctx := context.Background()
	_, errNoEmail := e.p.Import(ctx, []model.ImportItem{{Email: " ", RefreshToken: "r"}})
	_, errNoRT := e.p.Import(ctx, []model.ImportItem{{Email: "new@x"}})
	_, errAdd := e.p.AddAccount(ctx, model.OAuthToken{Email: "new@x", AccessToken: "t"}, "")
	errThreshold := e.p.SetThreshold(ctx, 0.95)
	for name, err := range map[string]error{"Import 缺邮箱": errNoEmail, "Import 缺 refresh_token": errNoRT, "AddAccount": errAdd, "SetThreshold": errThreshold} {
		if !errors.Is(err, model.ErrInvalid) {
			t.Errorf("%s: 应包装 ErrInvalid，得到 %v", name, err)
		}
	}
	if err := e.p.SetEnabled(ctx, "nobody@x", true); errors.Is(err, model.ErrInvalid) {
		t.Fatal("账号不存在不是参数错误")
	}
}
