package web

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/auth"
	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	testPublicURL = "http://127.0.0.1:18120"
	testHost      = "127.0.0.1:18120"
)

// fakeCtl 记录每次调用，返回预设的结果。
type fakeCtl struct {
	mu        sync.Mutex
	calls     []string
	err       error // 除 AddAccount 外所有方法返回的错误
	state     model.State
	threshold float64
	imported  []model.ImportItem

	addErr   error
	addView  model.AccountView
	addedTok model.OAuthToken
	addNote  string
}

func (f *fakeCtl) record(call string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
	return f.err
}

func (f *fakeCtl) Calls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

func (f *fakeCtl) State(ctx context.Context) (model.State, error) {
	return f.state, f.record("State")
}
func (f *fakeCtl) RefreshQuota(ctx context.Context, email string) error {
	return f.record("RefreshQuota " + email)
}
func (f *fakeCtl) RefreshAll(ctx context.Context) error { return f.record("RefreshAll") }
func (f *fakeCtl) Recheck(ctx context.Context, email string) error {
	return f.record("Recheck " + email)
}
func (f *fakeCtl) SetCurrent(ctx context.Context, email string) error {
	return f.record("SetCurrent " + email)
}
func (f *fakeCtl) SetEnabled(ctx context.Context, email string, enabled bool) error {
	return f.record(fmt.Sprintf("SetEnabled %s %v", email, enabled))
}
func (f *fakeCtl) RemoveAccount(ctx context.Context, email string) error {
	return f.record("RemoveAccount " + email)
}
func (f *fakeCtl) AddAccount(ctx context.Context, tok model.OAuthToken, note string) (model.AccountView, error) {
	f.record("AddAccount " + tok.Email)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.addedTok, f.addNote = tok, note
	return f.addView, f.addErr
}
func (f *fakeCtl) Import(ctx context.Context, items []model.ImportItem) (model.ImportResult, error) {
	f.mu.Lock()
	f.imported = items
	f.mu.Unlock()
	return model.ImportResult{Added: len(items)}, f.record(fmt.Sprintf("Import %d", len(items)))
}
func (f *fakeCtl) SetThreshold(ctx context.Context, v float64) error {
	f.mu.Lock()
	f.threshold = v
	f.mu.Unlock()
	return f.record("SetThreshold")
}

// fakeOAuth 记录授权链接参数和换码参数。
type fakeOAuth struct {
	mu          sync.Mutex
	authArgs    []string // state, verifier, redirectURI, loginHint
	exchanges   int
	exchangeArg []string // code, verifier, redirectURI
	tok         model.OAuthToken
	err         error
}

func (f *fakeOAuth) AuthCodeURL(state, verifier, redirectURI, loginHint string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.authArgs = []string{state, verifier, redirectURI, loginHint}
	return "https://accounts.example.test/auth?state=" + url.QueryEscape(state)
}

func (f *fakeOAuth) Exchange(ctx context.Context, code, verifier, redirectURI string) (model.OAuthToken, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.exchanges++
	f.exchangeArg = []string{code, verifier, redirectURI}
	return f.tok, f.err
}

type testEnv struct {
	srv   *server
	h     http.Handler
	ctl   *fakeCtl
	oauth *fakeOAuth
}

func newEnv(t *testing.T, mod func(*Config)) *testEnv {
	t.Helper()
	ctl := &fakeCtl{}
	oauth := &fakeOAuth{tok: model.OAuthToken{AccessToken: "at", RefreshToken: "rt", Email: "new@example.com"}}
	ctl.addView = model.AccountView{Email: "new@example.com", Status: model.StatusActive, Enabled: true}
	cfg := Config{Ctl: ctl, OAuth: oauth, PublicURL: testPublicURL, CAPEM: []byte("-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n"), ProxyAddr: "127.0.0.1:18121"}
	if mod != nil {
		mod(&cfg)
	}
	s := newServer(cfg)
	return &testEnv{srv: s, h: s.routes(), ctl: ctl, oauth: oauth}
}

// do 发一个请求；mutating 为 true 时带上 X-Agy-Rotate: 1。
func (e *testEnv) do(method, target, body string, mutating bool) *httptest.ResponseRecorder {
	var r io.Reader
	if body != "" {
		r = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, target, r)
	req.Host = testHost
	if mutating {
		req.Header.Set("X-Agy-Rotate", "1")
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func decode[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatalf("响应不是 JSON：%v\n%s", err, rec.Body.String())
	}
	return v
}

// mutatingRoutes 是全部改状态的接口，以及合法的请求体和期望的 Controller 调用。
var mutatingRoutes = []struct {
	method, path, body, call string
}{
	{"POST", "/api/accounts/a@example.com/refresh", "", "RefreshQuota a@example.com"},
	{"POST", "/api/accounts/a@example.com/recheck", "", "Recheck a@example.com"},
	{"POST", "/api/accounts/a@example.com/current", "", "SetCurrent a@example.com"},
	{"POST", "/api/accounts/a@example.com/enabled", `{"enabled":true}`, "SetEnabled a@example.com true"},
	{"POST", "/api/accounts/a@example.com/enabled", `{"enabled":false}`, "SetEnabled a@example.com false"},
	{"DELETE", "/api/accounts/a@example.com", "", "RemoveAccount a@example.com"},
	{"POST", "/api/refresh-all", "", "RefreshAll"},
	{"POST", "/api/settings", `{"threshold":0.15}`, "SetThreshold"},
	{"POST", "/api/import", `[{"email":"b@example.com","refreshToken":"1//x"},{"email":"c@example.com","refreshToken":"1//y"}]`, "Import 2"},
}

func TestMutatingRoutesCallController(t *testing.T) {
	for _, rt := range mutatingRoutes {
		t.Run(rt.call, func(t *testing.T) {
			e := newEnv(t, nil)
			rec := e.do(rt.method, rt.path, rt.body, true)
			if rec.Code != http.StatusOK {
				t.Fatalf("状态码 %d：%s", rec.Code, rec.Body.String())
			}
			if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
				t.Fatalf("Content-Type = %q", ct)
			}
			if got := e.ctl.Calls(); !reflect.DeepEqual(got, []string{rt.call}) {
				t.Fatalf("Controller 调用 = %v，期望 [%s]", got, rt.call)
			}
			switch rt.call {
			case "Import 2":
				res := decode[model.ImportResult](t, rec)
				if res.Added != 2 || e.ctl.imported[1].RefreshToken != "1//y" {
					t.Fatalf("导入结果 %+v，收到 %+v", res, e.ctl.imported)
				}
			case "SetThreshold":
				if e.ctl.threshold != 0.15 {
					t.Fatalf("threshold = %v", e.ctl.threshold)
				}
				fallthrough
			default:
				if got := decode[map[string]bool](t, rec); !got["ok"] {
					t.Fatalf("响应 %s", rec.Body.String())
				}
			}
		})
	}
}

func TestPathEmailIsUnescaped(t *testing.T) {
	e := newEnv(t, nil)
	rec := e.do("POST", "/api/accounts/"+url.PathEscape("a+tag@example.com")+"/refresh", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 %d", rec.Code)
	}
	if got := e.ctl.Calls(); got[0] != "RefreshQuota a+tag@example.com" {
		t.Fatalf("调用 %v", got)
	}
}

func TestState(t *testing.T) {
	e := newEnv(t, nil)
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	e.ctl.state = model.State{
		Now:       now,
		Threshold: 0.1,
		Current:   map[model.Group]string{model.GroupGemini: "a@example.com", model.Group3P: "a@example.com"},
		Accounts: []model.AccountView{{
			Email: "a@example.com", Note: "P1", Status: model.StatusActive, Enabled: true,
			Quota: &model.Quota{FetchedAt: now, Groups: []model.GroupQuota{{Group: model.GroupGemini, DisplayName: "Gemini Models",
				Buckets: []model.Bucket{{BucketID: "gemini-5h", Window: "5h", Remaining: 0.5, ResetTime: now.Add(time.Hour)}}}}},
			CurrentFor:  []model.Group{model.GroupGemini, model.Group3P},
			Requests24h: model.RequestCount{Total: 12, Errors: 1},
		}},
		Events: []model.Event{{ID: 1, Time: now, Kind: model.EventSwitch, Group: model.GroupGemini, Detail: "换号"}},
	}
	rec := e.do("GET", "/api/state", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 %d：%s", rec.Code, rec.Body.String())
	}
	if got := decode[model.State](t, rec); !reflect.DeepEqual(got, e.ctl.state) {
		t.Fatalf("State 往返不一致：\n%+v\n%+v", got, e.ctl.state)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q", cc)
	}
}

func TestHealthz(t *testing.T) {
	e := newEnv(t, nil)
	rec := e.do("GET", "/healthz", "", false)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"ok":true}` {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
}

func TestAdminAuthProtectsDashboard(t *testing.T) {
	hash, err := auth.HashPassword("admin-password")
	if err != nil {
		t.Fatal(err)
	}
	am, err := auth.New(hash)
	if err != nil {
		t.Fatal(err)
	}
	e := newEnv(t, func(c *Config) { c.AdminAuth = am })
	if rec := e.do("GET", "/api/state", "", false); rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登录状态码 %d", rec.Code)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"password":"admin-password"}`))
	req.Host = testHost
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("登录状态码 %d：%s", rec.Code, rec.Body.String())
	}
	cookies := rec.Result().Cookies()
	if len(cookies) != 2 {
		t.Fatalf("登录 cookie 数量 %d", len(cookies))
	}
	req = httptest.NewRequest(http.MethodGet, "/api/state", nil)
	req.Host = testHost
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec = httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("登录后状态码 %d：%s", rec.Code, rec.Body.String())
	}
}

func TestHostWhitelist(t *testing.T) {
	e := newEnv(t, nil)
	cases := map[string]int{
		"127.0.0.1:18120":    http.StatusOK,
		"localhost:18120":    http.StatusOK,
		"LOCALHOST:18120":    http.StatusOK,
		"evil.example:18120": http.StatusForbidden,
		"127.0.0.1:18121":    http.StatusForbidden,
		"127.0.0.1":          http.StatusForbidden,
		"":                   http.StatusForbidden,
	}
	for host, want := range cases {
		req := httptest.NewRequest("GET", "/healthz", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("Host %q：状态码 %d，期望 %d", host, rec.Code, want)
		}
		if rec.Header().Get("X-Frame-Options") != "DENY" {
			t.Errorf("Host %q：缺少安全响应头", host)
		}
	}
	// 被拒的 Host 不能调到 Controller。
	req := httptest.NewRequest("POST", "/api/refresh-all", nil)
	req.Host = "evil.example:18120"
	req.Header.Set("X-Agy-Rotate", "1")
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || len(e.ctl.Calls()) != 0 {
		t.Fatalf("状态码 %d，调用 %v", rec.Code, e.ctl.Calls())
	}
}

func TestAllowedHostsOverride(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.AllowedHosts = []string{"dash.internal:8080"} })
	for host, want := range map[string]int{"dash.internal:8080": 200, "127.0.0.1:18120": 403} {
		req := httptest.NewRequest("GET", "/healthz", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("Host %q：状态码 %d，期望 %d", host, rec.Code, want)
		}
	}
}

func TestDefaultHosts(t *testing.T) {
	cases := map[string][]string{
		"http://127.0.0.1:18120": {"127.0.0.1:18120", "localhost:18120", "127.0.0.1:18120"},
		"http://box.lan:9000/":   {"box.lan:9000", "localhost:9000", "127.0.0.1:9000"},
		"http://[::1]:18120":     {"[::1]:18120", "localhost:18120", "127.0.0.1:18120"},
		"http://localhost":       {"localhost", "localhost", "127.0.0.1"},
		"":                       nil,
		"not a url with no host": nil,
	}
	for in, want := range cases {
		if got := defaultHosts(in); !reflect.DeepEqual(got, want) {
			t.Errorf("defaultHosts(%q) = %v，期望 %v", in, got, want)
		}
	}
}

func TestMutationsRequireHeaderAndMethod(t *testing.T) {
	e := newEnv(t, nil)
	for _, rt := range append(mutatingRoutes, struct{ method, path, body, call string }{"POST", "/api/login", `{}`, ""}) {
		if rec := e.do(rt.method, rt.path, rt.body, false); rec.Code != http.StatusForbidden {
			t.Errorf("%s %s 不带 X-Agy-Rotate：状态码 %d，期望 403", rt.method, rt.path, rec.Code)
		}
		// 头的值必须是 1。
		req := httptest.NewRequest(rt.method, rt.path, strings.NewReader(rt.body))
		req.Host = testHost
		req.Header.Set("X-Agy-Rotate", "true")
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s %s X-Agy-Rotate=true：状态码 %d，期望 403", rt.method, rt.path, rec.Code)
		}
		if rec := e.do("GET", rt.path, "", true); rec.Code != http.StatusMethodNotAllowed {
			t.Errorf("GET %s：状态码 %d，期望 405", rt.path, rec.Code)
		}
	}
	if calls := e.ctl.Calls(); len(calls) != 0 {
		t.Fatalf("被拒的请求调到了 Controller：%v", calls)
	}
	if e.oauth.authArgs != nil {
		t.Fatal("被拒的 /api/login 生成了授权链接")
	}
}

func TestControllerErrors(t *testing.T) {
	cases := []struct {
		err  error
		code int
		warn bool // 是否记告警日志
	}{
		{fmt.Errorf("pool: %w", model.ErrNotFound), http.StatusNotFound, false},
		{fmt.Errorf("%w: 账号邮箱为空", model.ErrInvalid), http.StatusBadRequest, false},
		{fmt.Errorf("%w，这个号的订阅是「Google AI Pro · Trial」", model.ErrNotPaid), http.StatusBadRequest, false},
		{&model.APIError{Op: "retrieveUserQuotaSummary", Status: 500, Message: "boom"}, http.StatusBadGateway, true},
		{errors.New("磁盘满了"), http.StatusInternalServerError, true},
	}
	for _, c := range cases {
		var logs bytes.Buffer
		e := newEnv(t, func(cfg *Config) { cfg.Log = slog.New(slog.NewTextHandler(&logs, nil)) })
		e.ctl.err = c.err
		for _, rt := range mutatingRoutes {
			rec := e.do(rt.method, rt.path, rt.body, true)
			if rec.Code != c.code {
				t.Errorf("%v：%s %s 状态码 %d，期望 %d", c.err, rt.method, rt.path, rec.Code, c.code)
				continue
			}
			if got := decode[map[string]string](t, rec); got["error"] != c.err.Error() {
				t.Errorf("错误体 %v", got)
			}
		}
		if rec := e.do("GET", "/api/state", "", false); rec.Code != c.code {
			t.Errorf("%v：/api/state 状态码 %d", c.err, rec.Code)
		}
		if warned := strings.Contains(logs.String(), "level=WARN"); warned != c.warn {
			t.Errorf("%v：告警日志 = %v，期望 %v\n%s", c.err, warned, c.warn, logs.String())
		}
	}
}

// TestImportInvalidIsBadRequest 是回归测试：Controller 用 ErrInvalid 报参数错误时回 400 和中文说明，而不是 500。
func TestImportInvalidIsBadRequest(t *testing.T) {
	e := newEnv(t, nil)
	e.ctl.err = fmt.Errorf("%w: 账号邮箱为空", model.ErrInvalid)
	rec := e.do("POST", "/api/import", `[{"email":"","refreshToken":"x"}]`, true)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("状态码 %d，期望 400：%s", rec.Code, rec.Body.String())
	}
	if got := decode[map[string]string](t, rec)["error"]; !strings.Contains(got, "账号邮箱为空") {
		t.Fatalf("错误说明 %q", got)
	}
}

// TestUpstreamBodyNotExposed 检查上游原始响应体只进日志，不出现在返回给浏览器的错误里。
func TestUpstreamBodyNotExposed(t *testing.T) {
	const rawBody = "<html>upstream-raw-body</html>"
	upstream := &model.APIError{Op: "loadCodeAssist", Status: 500, Reason: "INTERNAL", Body: rawBody}

	var logs bytes.Buffer
	e := newEnv(t, func(cfg *Config) { cfg.Log = slog.New(slog.NewTextHandler(&logs, nil)) })
	e.ctl.err = fmt.Errorf("检查 a@example.com 失败：%w", upstream)
	rec := e.do("POST", "/api/accounts/a@example.com/recheck", "", true)
	got := decode[map[string]string](t, rec)["error"]
	if rec.Code != http.StatusBadGateway || strings.Contains(got, "upstream-raw-body") {
		t.Fatalf("%d %q", rec.Code, got)
	}
	if want := "检查 a@example.com 失败：loadCodeAssist: HTTP 500 INTERNAL"; got != want {
		t.Fatalf("错误说明 %q，期望 %q", got, want)
	}
	if !strings.Contains(logs.String(), "upstream-raw-body") {
		t.Fatalf("日志里没有完整错误：%s", logs.String())
	}

	// 添加账号时换码失败：回调页和轮询结果都不能带原始响应体。
	e = newEnv(t, nil)
	e.oauth.err = &model.APIError{Op: "token", Status: 400, Reason: "invalid_request", Body: rawBody}
	state, _ := e.startLogin(t, `{}`)
	page := e.callback("state=" + url.QueryEscape(state) + "&code=x").Body.String()
	_, st := e.loginStatus(t, state)
	if strings.Contains(page, "upstream-raw-body") || strings.Contains(st.Error, "upstream-raw-body") || !strings.Contains(st.Error, "HTTP 400 invalid_request") {
		t.Fatalf("回调页或轮询结果带了原始响应体：%q\n%s", st.Error, page)
	}
}

func TestBodyValidation(t *testing.T) {
	big := `{"threshold":0.1,"pad":"` + strings.Repeat("x", maxBody) + `"}`
	bigImport := `[{"email":"a@example.com","refreshToken":"` + strings.Repeat("x", maxImportBody) + `"}]`
	okImport := `[{"email":"a@example.com","refreshToken":"` + strings.Repeat("x", 2<<20) + `"}]`
	cases := []struct {
		path, body string
		code       int
	}{
		{"/api/accounts/a@example.com/enabled", `{}`, 400},
		{"/api/accounts/a@example.com/enabled", `{"enabled":"yes"}`, 400},
		{"/api/accounts/a@example.com/enabled", ``, 400},
		{"/api/settings", `{}`, 400},
		{"/api/settings", `{"threshold":-0.1}`, 400},
		{"/api/settings", `{"threshold":0.95}`, 400},
		{"/api/settings", `not json`, 400},
		{"/api/settings", big, 413},
		{"/api/import", `[]`, 400},
		{"/api/import", `{"email":"a"}`, 400},
		{"/api/import", bigImport, 413},
		{"/api/import", okImport, 200}, // 2MB 超过普通上限，但在导入上限内
		{"/api/login", big, 413},
	}
	for _, c := range cases {
		e := newEnv(t, nil)
		rec := e.do("POST", c.path, c.body, true)
		if rec.Code != c.code {
			t.Errorf("%s %.40q：状态码 %d，期望 %d（%s）", c.path, c.body, rec.Code, c.code, rec.Body.String())
		}
		if c.code != 200 && len(e.ctl.Calls()) != 0 {
			t.Errorf("%s：非法请求调到了 Controller", c.path)
		}
	}
}

func TestIndexAndStatic(t *testing.T) {
	e := newEnv(t, nil)
	rec := e.do("GET", "/", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 %d", rec.Code)
	}
	h := rec.Header()
	if ct := h.Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("Content-Type = %q", ct)
	}
	if c := h.Get("Content-Security-Policy"); !strings.Contains(c, "default-src 'none'") || !strings.Contains(c, "script-src 'self'") {
		t.Fatalf("CSP = %q", c)
	}
	if h.Get("X-Content-Type-Options") != "nosniff" || h.Get("X-Frame-Options") != "DENY" {
		t.Fatalf("缺少安全响应头：%v", h)
	}
	body := rec.Body.String()
	for _, want := range []string{"agy acp --cloud_code_endpoint http://127.0.0.1:18121", "agy-rotate ca trust", `href="/ca.pem"`, "/static/app.js", "/static/style.css"} {
		if !strings.Contains(body, want) {
			t.Errorf("首页缺少 %q", want)
		}
	}
	if strings.Contains(body, "<script>") || strings.Contains(body, "style=") {
		t.Error("首页有内联脚本或样式，会被 CSP 拦截")
	}

	for path, ct := range map[string]string{"/static/app.js": "javascript", "/static/style.css": "text/css"} {
		rec := e.do("GET", path, "", false)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), ct) {
			t.Errorf("%s：%d %q", path, rec.Code, rec.Header().Get("Content-Type"))
		}
	}
	for _, path := range []string{"/static/index.html", "/static/result.html", "/static/missing.js", "/nope", "/api/nope"} {
		if rec := e.do("GET", path, "", false); rec.Code != http.StatusNotFound {
			t.Errorf("%s：状态码 %d，期望 404", path, rec.Code)
		}
	}
}

func TestCAPEM(t *testing.T) {
	e := newEnv(t, nil)
	rec := e.do("GET", "/ca.pem", "", false)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/x-pem-file" {
		t.Fatalf("%d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if rec.Body.String() != string(e.srv.cfg.CAPEM) {
		t.Fatalf("证书内容不一致")
	}
	e = newEnv(t, func(c *Config) { c.CAPEM = nil })
	if rec := e.do("GET", "/ca.pem", "", false); rec.Code != http.StatusNotFound {
		t.Fatalf("没有 CA 时状态码 %d", rec.Code)
	}
}

// TestStaticJSSendsCSRFHeader 检查前端只通过 api() 发请求，且 api() 总是带 X-Agy-Rotate: 1；
// 同时确认没有用 innerHTML 之类的方式拼接 HTML。
func TestStaticJSSendsCSRFHeader(t *testing.T) {
	b, err := staticFS.ReadFile("static/app.js")
	if err != nil {
		t.Fatal(err)
	}
	js := string(b)
	if n := strings.Count(js, "fetch("); n != 1 {
		t.Fatalf("app.js 里有 %d 处 fetch(，应当只在 api() 里调用一次", n)
	}
	start := strings.Index(js, "async function api(")
	call := strings.Index(js, "fetch(")
	end := strings.Index(js[call:], "});")
	if start < 0 || call < start || end < 0 {
		t.Fatal("找不到 api() 里的 fetch 调用")
	}
	if !strings.Contains(js[call:call+end], "'X-Agy-Rotate': '1'") {
		t.Fatalf("fetch 调用没带 X-Agy-Rotate：%s", js[call:call+end])
	}
	for _, bad := range []string{"XMLHttpRequest", "sendBeacon", "innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval("} {
		if strings.Contains(js, bad) {
			t.Errorf("app.js 不应使用 %s", bad)
		}
	}
	// 页面里不能有会被 CSP 拦截的内联事件处理器。
	html, _ := staticFS.ReadFile("static/index.html")
	if regexp.MustCompile(`\son[a-z]+=`).Match(html) {
		t.Error("index.html 有内联事件处理器")
	}
}

// TestUnusableSectionMarkup 检查“不可用账号”折叠区：首页有默认隐藏的折叠区和切换按钮，
// 前端把不可用账号渲染进去，并把展开状态记在 localStorage。
func TestUnusableSectionMarkup(t *testing.T) {
	e := newEnv(t, nil)
	page := e.do("GET", "/", "", false).Body.String()
	for _, want := range []string{
		`<tbody id="unusable-head" class="group-head" hidden>`,
		`id="unusable-toggle"`,
		`aria-expanded="false" aria-controls="unusable"`,
		`<tbody id="unusable" class="unusable" hidden></tbody>`,
	} {
		if !strings.Contains(page, want) {
			t.Errorf("首页缺少 %q", want)
		}
	}
	js, _ := staticFS.ReadFile("static/app.js")
	for _, want := range []string{
		"accounts.filter((a) => !isUsable(a))",
		"$('unusable').replaceChildren(",
		"$('unusable-head').hidden = unusable.length === 0",
		"localStorage.getItem(UNUSABLE_OPEN_KEY)",
		"localStorage.setItem(UNUSABLE_OPEN_KEY",
		"$('unusable-toggle').addEventListener('click', toggleUnusable)",
	} {
		if !strings.Contains(string(js), want) {
			t.Errorf("app.js 缺少 %q", want)
		}
	}
	css, _ := staticFS.ReadFile("static/style.css")
	if !strings.Contains(string(css), ".accounts tbody.group-head td::before { content: none; }") {
		t.Error("窄屏卡片布局没有处理折叠区标题行")
	}
}

// TestExpiredQuotaBarUsesBucketRemaining 检查分组摘要与进度条共用 bucketRemaining，
// 避免已过重置时间的 0% 窗口在摘要显示 100%、在进度条里仍显示 0%。
func TestExpiredQuotaBarUsesBucketRemaining(t *testing.T) {
	js, err := staticFS.ReadFile("static/app.js")
	if err != nil {
		t.Fatal(err)
	}
	src := string(js)
	for _, want := range []string{
		"function bucketRemaining(bucket, timestamp = now())",
		"if (!Number.isNaN(reset) && reset <= timestamp) return 1;",
		"bucketRemaining(bucket, timestamp)",
		"const value = bucketRemaining(bucket, timestamp);",
	} {
		if !strings.Contains(src, want) {
			t.Errorf("app.js 缺少过期窗口进度条处理 %q", want)
		}
	}
}

// TestQuotaBarWidthAllowedByCSP 检查进度条宽度经 CSSOM 设置：
// CSP 的 style-src 'self' 会拦截 setAttribute('style', ...)，进度条会一直满格。
func TestQuotaBarWidthAllowedByCSP(t *testing.T) {
	js, err := staticFS.ReadFile("static/app.js")
	if err != nil {
		t.Fatal(err)
	}
	src := string(js)
	for _, want := range []string{
		"node.style.setProperty(name, v)",
		"class:'quota-fill',style:{width:",
	} {
		if !strings.Contains(src, want) {
			t.Errorf("app.js 缺少 %q", want)
		}
	}
	if strings.Contains(src, "style:`") || strings.Contains(src, "style:'") {
		t.Error("app.js 不能用字符串设置 style，会被 CSP 拦截")
	}
}

func TestIndexAuthEnabledFlag(t *testing.T) {
	local := newEnv(t, nil)
	page := local.do("GET", "/", "", false).Body.String()
	if !strings.Contains(page, `<body data-auth-enabled="false">`) {
		t.Errorf("本机模式首页缺少 data-auth-enabled=false")
	}
	if !strings.Contains(page, `id="btn-logout" class="button ghost" hidden`) {
		t.Errorf("本机模式应隐藏退出登录按钮")
	}

	hash, err := auth.HashPassword("admin-password")
	if err != nil {
		t.Fatal(err)
	}
	am, err := auth.New(hash)
	if err != nil {
		t.Fatal(err)
	}
	authed := newEnv(t, func(c *Config) { c.AdminAuth = am })
	loginReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"password":"admin-password"}`))
	loginReq.Host = testHost
	loginRec := httptest.NewRecorder()
	authed.h.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("登录失败：%d %s", loginRec.Code, loginRec.Body.String())
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Host = testHost
	for _, c := range loginRec.Result().Cookies() {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	authed.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("认证模式首页状态码 %d", rec.Code)
	}
	authedPage := rec.Body.String()
	if !strings.Contains(authedPage, `<body data-auth-enabled="true">`) {
		t.Errorf("认证模式首页缺少 data-auth-enabled=true")
	}
	if !strings.Contains(authedPage, `id="btn-logout" class="button ghost">退出登录</button>`) {
		t.Errorf("认证模式应显示退出登录按钮")
	}

	js, _ := staticFS.ReadFile("static/app.js")
	for _, want := range []string{
		"document.body?.dataset.authEnabled !== 'false'",
		"if (!authEnabled()) return true;",
		"if (!authEnabled()) { machines = []; sessions = []; renderMachines(); renderMetrics(); return; }",
	} {
		if !strings.Contains(string(js), want) {
			t.Errorf("app.js 缺少本机模式免认证检查 %q", want)
		}
	}
}

// TestMachineTelemetryUIAndOverviewRefresh 检查机器列表与 model.Machine JSON 字段名一致，
// 且概览页/机器页在定时轮询、切回标签页与视图切换时会按认证开关刷新机器和会话指标。
func TestMachineTelemetryUIAndOverviewRefresh(t *testing.T) {
	raw, err := json.Marshal(model.Machine{
		ID:            "m1",
		Name:          "studio",
		Enabled:       true,
		LastSeenAt:    time.Date(2026, 12, 25, 3, 0, 0, 0, time.UTC),
		LastIP:        "203.0.113.7",
		ClientVersion: "v1.2.3",
	})
	if err != nil {
		t.Fatal(err)
	}
	var encoded map[string]any
	if err := json.Unmarshal(raw, &encoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"lastSeenAt", "clientVersion", "lastIp"} {
		if _, ok := encoded[key]; !ok {
			t.Fatalf("model.Machine JSON 缺少字段 %q：%s", key, string(raw))
		}
	}

	js, err := staticFS.ReadFile("static/app.js")
	if err != nil {
		t.Fatal(err)
	}
	src := string(js)
	for _, want := range []string{
		"machine.last_seen_at || machine.lastSeenAt",
		"machine.client_version || machine.clientVersion || '—'",
		"machine.lastIp || machine.last_ip || machine.lastIP || '—'",
		"if (!force && loadingMachines) return;",
		"const seq = ++machinesSeq;",
		"if (seq !== machinesSeq) return;",
		"if (seq === machinesSeq) loadingMachines = false;",
		"if (nextMachines) machines = nextMachines;",
		"if (nextSessions) sessions = nextSessions;",
		"function shouldRefreshMachines() { return authEnabled() && authReady && (activeView === 'overview' || activeView === 'machines'); }",
		"activeView = valid;",
		"if(refresh && shouldRefreshMachines()) loadMachines();",
		"openView(initial || 'overview', false);",
		"if(await ensureAuth()){authReady=true;await Promise.all([loadState(),loadMachines()]);}",
		"if(shouldRefreshMachines())loadMachines(false);",
		"setInterval(refresh,POLL_MS); document.addEventListener('visibilitychange',refresh);",
	} {
		if !strings.Contains(src, want) {
			t.Errorf("app.js 缺少 %q", want)
		}
	}
}
