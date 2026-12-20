package web

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// startLogin 调 POST /api/login，返回 state。
func (e *testEnv) startLogin(t *testing.T, body string) (state, authURL string) {
	t.Helper()
	rec := e.do("POST", "/api/login", body, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/login：%d %s", rec.Code, rec.Body.String())
	}
	got := decode[map[string]string](t, rec)
	if got["state"] == "" || got["url"] == "" {
		t.Fatalf("响应 %v", got)
	}
	return got["state"], got["url"]
}

func (e *testEnv) loginStatus(t *testing.T, state string) (int, loginStatus) {
	t.Helper()
	rec := e.do("GET", "/api/login/"+url.PathEscape(state), "", false)
	if rec.Code != http.StatusOK {
		return rec.Code, loginStatus{}
	}
	return rec.Code, decode[loginStatus](t, rec)
}

func (e *testEnv) callback(query string) *httptest.ResponseRecorder {
	return e.do("GET", "/oauth-callback?"+query, "", false)
}

func TestLoginFlow(t *testing.T) {
	e := newEnv(t, nil)
	state, authURL := e.startLogin(t, `{"hint":" p@example.com ","note":" P20 印度 "}`)
	if !strings.Contains(authURL, url.QueryEscape(state)) {
		t.Fatalf("授权链接 %q 不含 state", authURL)
	}
	args := e.oauth.authArgs
	if args[0] != state || len(args[1]) < 43 || args[2] != testPublicURL+"/oauth-callback" || args[3] != "p@example.com" {
		t.Fatalf("AuthCodeURL 参数 %q", args)
	}
	verifier := args[1]

	if code, st := e.loginStatus(t, state); code != 200 || st.Done {
		t.Fatalf("回调前：%d %+v", code, st)
	}

	rec := e.callback("state=" + url.QueryEscape(state) + "&code=4%2Fabc")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "new@example.com") || !strings.Contains(rec.Body.String(), "可用") {
		t.Fatalf("回调：%d %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("回调页 Content-Type = %q", ct)
	}
	ex := e.oauth.exchangeArg
	if ex[0] != "4/abc" || ex[1] != verifier || ex[2] != testPublicURL+"/oauth-callback" {
		t.Fatalf("Exchange 参数 %q", ex)
	}
	if e.ctl.addedTok.RefreshToken != "rt" || e.ctl.addNote != "P20 印度" {
		t.Fatalf("AddAccount 收到 %+v %q", e.ctl.addedTok, e.ctl.addNote)
	}

	code, st := e.loginStatus(t, state)
	if code != 200 || !st.Done || st.Error != "" || st.Account == nil || st.Account.Email != "new@example.com" {
		t.Fatalf("回调后：%d %+v", code, st)
	}

	// 同一个 state 只能用一次。
	if rec := e.callback("state=" + url.QueryEscape(state) + "&code=again"); rec.Code != http.StatusBadRequest {
		t.Fatalf("重复回调状态码 %d", rec.Code)
	}
	if e.oauth.exchanges != 1 {
		t.Fatalf("Exchange 调用了 %d 次", e.oauth.exchanges)
	}
	// 重复回调不影响已有结果。
	if _, st := e.loginStatus(t, state); st.Account == nil {
		t.Fatalf("重复回调覆盖了结果：%+v", st)
	}
}

func TestLoginStatesAreRandom(t *testing.T) {
	e := newEnv(t, nil)
	s1, _ := e.startLogin(t, `{}`)
	v1 := e.oauth.authArgs[1]
	s2, _ := e.startLogin(t, `{}`)
	v2 := e.oauth.authArgs[1]
	if s1 == s2 || v1 == v2 || s1 == v1 || len(s1) < 32 {
		t.Fatalf("state/verifier 不够随机：%q %q %q %q", s1, s2, v1, v2)
	}
}

func TestLoginUnknownState(t *testing.T) {
	e := newEnv(t, nil)
	e.startLogin(t, `{}`)
	for _, q := range []string{"state=forged&code=x", "code=x", ""} {
		rec := e.callback(q)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "无效") {
			t.Errorf("%q：%d %s", q, rec.Code, rec.Body.String())
		}
	}
	if e.oauth.exchanges != 0 || len(e.ctl.Calls()) != 0 {
		t.Fatal("非法 state 调到了 Exchange 或 Controller")
	}
	if code, _ := e.loginStatus(t, "forged"); code != http.StatusNotFound {
		t.Fatalf("未知 state 查询状态码 %d", code)
	}
}

func TestLoginExpires(t *testing.T) {
	e := newEnv(t, nil)
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	e.srv.now = func() time.Time { return now }
	state, _ := e.startLogin(t, `{}`)

	now = now.Add(loginTTL - time.Second)
	if code, _ := e.loginStatus(t, state); code != http.StatusOK {
		t.Fatalf("未过期时查询状态码 %d", code)
	}
	now = now.Add(time.Second)
	if code, _ := e.loginStatus(t, state); code != http.StatusNotFound {
		t.Fatalf("过期后查询状态码 %d", code)
	}
	if rec := e.callback("state=" + url.QueryEscape(state) + "&code=x"); rec.Code != http.StatusBadRequest {
		t.Fatalf("过期后回调状态码 %d", rec.Code)
	}
	if e.oauth.exchanges != 0 {
		t.Fatal("过期 state 调到了 Exchange")
	}
	if len(e.srv.logins) != 0 {
		t.Fatalf("过期会话没有清理：%d", len(e.srv.logins))
	}
}

func TestLoginCallbackFailures(t *testing.T) {
	cases := []struct {
		name     string
		query    string
		setup    func(*testEnv)
		code     int
		errPart  string
		exchange int
		add      bool
	}{
		{name: "用户取消", query: "&error=access_denied", code: 400, errPart: "已取消授权"},
		{name: "其他错误", query: "&error=server_error", code: 400, errPart: "server_error"},
		{name: "缺少授权码", query: "", code: 400, errPart: "没有授权码"},
		{
			name: "换码失败", query: "&code=bad", code: 502, errPart: "换取令牌失败", exchange: 1,
			setup: func(e *testEnv) { e.oauth.err = &model.APIError{Op: "token", Status: 400, Reason: "invalid_grant"} },
		},
		{
			name: "加入账号池失败", query: "&code=ok", code: 500, errPart: "加入账号池失败", exchange: 1, add: true,
			setup: func(e *testEnv) { e.ctl.addErr = io.ErrUnexpectedEOF },
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t, nil)
			if c.setup != nil {
				c.setup(e)
			}
			state, _ := e.startLogin(t, `{}`)
			rec := e.callback("state=" + url.QueryEscape(state) + c.query)
			if rec.Code != c.code || !strings.Contains(rec.Body.String(), c.errPart) {
				t.Fatalf("回调：%d %s", rec.Code, rec.Body.String())
			}
			if e.oauth.exchanges != c.exchange {
				t.Fatalf("Exchange 调用 %d 次，期望 %d", e.oauth.exchanges, c.exchange)
			}
			if added := len(e.ctl.Calls()) > 0; added != c.add {
				t.Fatalf("AddAccount 调用 = %v，期望 %v", added, c.add)
			}
			code, st := e.loginStatus(t, state)
			if code != 200 || !st.Done || !strings.Contains(st.Error, c.errPart) || st.Account != nil {
				t.Fatalf("轮询结果：%d %+v", code, st)
			}
			// 失败后 state 也作废。
			if rec := e.callback("state=" + url.QueryEscape(state) + "&code=retry"); rec.Code != http.StatusBadRequest {
				t.Fatalf("失败后重用 state：%d", rec.Code)
			}
		})
	}
}

// TestLoginConcurrentCallbacks 并发重放同一个回调，只能有一个走到 Exchange。
func TestLoginConcurrentCallbacks(t *testing.T) {
	e := newEnv(t, nil)
	state, _ := e.startLogin(t, `{}`)
	var wg sync.WaitGroup
	codes := make([]int, 8)
	for i := range codes {
		wg.Go(func() {
			codes[i] = e.callback("state=" + url.QueryEscape(state) + "&code=x").Code
		})
	}
	wg.Wait()
	ok := 0
	for _, c := range codes {
		if c == http.StatusOK {
			ok++
		}
	}
	if ok != 1 || e.oauth.exchanges != 1 {
		t.Fatalf("成功 %d 次，Exchange %d 次：%v", ok, e.oauth.exchanges, codes)
	}
}

// TestLoginOverHTTP 用真实 HTTP 连接（随机端口）走一遍添加账号流程，覆盖默认 Host 白名单。
func TestLoginOverHTTP(t *testing.T) {
	ctl := &fakeCtl{addView: model.AccountView{Email: "new@example.com", Status: model.StatusValidationRequired}}
	oauth := &fakeOAuth{tok: model.OAuthToken{Email: "new@example.com", AccessToken: "ya29.secret-at", RefreshToken: "1//secret-rt"}}
	ts := httptest.NewUnstartedServer(nil)
	ts.Config.Handler = New(Config{Ctl: ctl, OAuth: oauth, PublicURL: "http://" + ts.Listener.Addr().String()})
	ts.Start()
	defer ts.Close()

	req, _ := http.NewRequest("POST", ts.URL+"/api/login", strings.NewReader(`{"note":"n"}`))
	req.Header.Set("X-Agy-Rotate", "1")
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/login：%d", resp.StatusCode)
	}
	state := oauth.authArgs[0]
	if oauth.authArgs[2] != ts.URL+"/oauth-callback" {
		t.Fatalf("redirect_uri = %q", oauth.authArgs[2])
	}

	get := func(path string) (int, string) {
		resp, err := ts.Client().Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	code, page := get("/oauth-callback?state=" + url.QueryEscape(state) + "&code=c")
	if code != http.StatusOK || !strings.Contains(page, "需验证") {
		t.Fatalf("回调页：%d %s", code, page)
	}
	code, status := get("/api/login/" + url.PathEscape(state))
	if code != http.StatusOK || !strings.Contains(status, `"done":true`) {
		t.Fatalf("轮询：%d %s", code, status)
	}
	// 令牌和 PKCE verifier 不能出现在任何响应里。
	for _, secret := range []string{"secret-at", "secret-rt", oauth.exchangeArg[1]} {
		if strings.Contains(page, secret) || strings.Contains(status, secret) {
			t.Fatalf("响应泄露了 %q", secret)
		}
	}
}
