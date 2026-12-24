package web

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/riba2534/agy-rotate/internal/auth"
)

type authLoginResponse struct {
	OK   bool   `json:"ok"`
	CSRF string `json:"csrf"`
}

func newAuthedEnv(t *testing.T, password string) *testEnv {
	t.Helper()
	hash, err := auth.HashPassword(password)
	if err != nil {
		t.Fatal(err)
	}
	am, err := auth.New(hash)
	if err != nil {
		t.Fatal(err)
	}
	return newEnv(t, func(c *Config) { c.AdminAuth = am })
}

func cookieByName(cookies []*http.Cookie, name string) *http.Cookie {
	for _, c := range cookies {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func doAuthReq(e *testEnv, method, target string, cookies []*http.Cookie, csrf string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	req.Host = testHost
	for _, c := range cookies {
		req.AddCookie(c)
	}
	if csrf != "" {
		req.Header.Set("X-Agy-CSRF", csrf)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func postAuthLogin(t *testing.T, e *testEnv, password string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	payload, err := json.Marshal(map[string]string{"password": password})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewReader(payload))
	req.Host = testHost
	req.RemoteAddr = "127.0.0.1:41000"
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func mustAuthLogin(t *testing.T, e *testEnv, password string, cookies ...*http.Cookie) (authLoginResponse, []*http.Cookie) {
	t.Helper()
	rec := postAuthLogin(t, e, password, cookies...)
	if rec.Code != http.StatusOK {
		t.Fatalf("登录失败：%d %s", rec.Code, rec.Body.String())
	}
	return decode[authLoginResponse](t, rec), rec.Result().Cookies()
}

func TestAuthLoginReturnsCSRFAndAcceptsMutation(t *testing.T) {
	e := newAuthedEnv(t, "admin-password")
	resp, cookies := mustAuthLogin(t, e, "admin-password")
	sid, csrfCookie := cookieByName(cookies, "agy_rotate_session"), cookieByName(cookies, "agy_rotate_csrf")
	if !resp.OK || resp.CSRF == "" || sid == nil || !sid.HttpOnly || csrfCookie == nil || csrfCookie.Value != resp.CSRF {
		t.Fatalf("登录响应或 cookie 异常：resp=%+v sid=%+v csrfCookie=%+v", resp, sid, csrfCookie)
	}

	if rec := doAuthReq(e, http.MethodGet, "/api/auth/me", cookies, ""); rec.Code != http.StatusOK || decode[authLoginResponse](t, rec).CSRF != resp.CSRF {
		t.Fatalf("/api/auth/me 异常：%d %s", rec.Code, rec.Body.String())
	}
	if got := doAuthReq(e, http.MethodPost, "/api/refresh-all", cookies, "").Code; got != http.StatusForbidden {
		t.Fatalf("缺少 CSRF 头状态码 %d，期望 403", got)
	}
	if rec := doAuthReq(e, http.MethodPost, "/api/refresh-all", cookies, resp.CSRF); rec.Code != http.StatusOK {
		t.Fatalf("携带登录响应 csrf 调 /api/refresh-all 失败：%d %s", rec.Code, rec.Body.String())
	}
	if calls := e.ctl.Calls(); len(calls) != 1 || calls[0] != "RefreshAll" {
		t.Fatalf("Controller 调用 = %v，期望 [RefreshAll]", calls)
	}
	if rec := doAuthReq(e, http.MethodPost, "/api/auth/logout", cookies, resp.CSRF); rec.Code != http.StatusOK {
		t.Fatalf("退出登录失败：%d %s", rec.Code, rec.Body.String())
	}
	if got := doAuthReq(e, http.MethodGet, "/api/state", cookies, "").Code; got != http.StatusUnauthorized {
		t.Fatalf("退出后访问 /api/state 状态码 %d，期望 401", got)
	}
}

func TestAuthReloginRotatesSessionAndReturnsNewCSRF(t *testing.T) {
	e := newAuthedEnv(t, "admin-password")
	resp1, cookies1 := mustAuthLogin(t, e, "admin-password")
	resp2, cookies2 := mustAuthLogin(t, e, "admin-password", cookies1...)

	sid1, sid2 := cookieByName(cookies1, "agy_rotate_session"), cookieByName(cookies2, "agy_rotate_session")
	csrf2Cookie := cookieByName(cookies2, "agy_rotate_csrf")
	if resp2.CSRF == "" || resp2.CSRF == resp1.CSRF || csrf2Cookie == nil || csrf2Cookie.Value != resp2.CSRF || sid1 == nil || sid2 == nil || sid1.Value == sid2.Value {
		t.Fatalf("重复登录未正确轮换会话与 CSRF：resp1=%+v resp2=%+v", resp1, resp2)
	}
	for _, path := range []string{"/api/state", "/api/auth/me"} {
		if got := doAuthReq(e, http.MethodGet, path, cookies1, "").Code; got != http.StatusUnauthorized {
			t.Fatalf("旧会话仍可访问 %s：%d", path, got)
		}
	}
	if got := doAuthReq(e, http.MethodPost, "/api/refresh-all", cookies2, resp1.CSRF).Code; got != http.StatusForbidden {
		t.Fatalf("新会话携带旧 CSRF 状态码 %d，期望 403", got)
	}
	if rec := doAuthReq(e, http.MethodPost, "/api/refresh-all", cookies2, resp2.CSRF); rec.Code != http.StatusOK {
		t.Fatalf("新会话携带新 CSRF 失败：%d %s", rec.Code, rec.Body.String())
	}
}

func TestAuthFailedReloginPreservesExistingSession(t *testing.T) {
	e := newAuthedEnv(t, "admin-password")
	_, cookies1 := mustAuthLogin(t, e, "admin-password")

	badRec := postAuthLogin(t, e, "wrong-password", cookies1...)
	if badRec.Code != http.StatusUnauthorized || len(badRec.Result().Cookies()) != 0 {
		t.Fatalf("错误密码重登结果异常：%d cookies=%v", badRec.Code, badRec.Result().Cookies())
	}
	if got := doAuthReq(e, http.MethodGet, "/api/state", cookies1, "").Code; got != http.StatusOK {
		t.Fatalf("失败重登后原会话失效：%d", got)
	}
}

func TestAuthMeConcurrentWithReloginNeverReturnsEmptyCSRF(t *testing.T) {
	e := newAuthedEnv(t, "admin-password")
	resp1, cookies1 := mustAuthLogin(t, e, "admin-password")

	stop := make(chan struct{})
	var stopOnce sync.Once
	stopAll := func() { stopOnce.Do(func() { close(stop) }) }
	errCh := make(chan error, 1)
	var wg sync.WaitGroup
	t.Cleanup(func() { stopAll(); wg.Wait() })

	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					rec := doAuthReq(e, http.MethodGet, "/api/auth/me", cookies1, "")
					switch rec.Code {
					case http.StatusUnauthorized:
						return
					case http.StatusOK:
						var me authLoginResponse
						if err := json.Unmarshal(rec.Body.Bytes(), &me); err != nil {
							select {
							case errCh <- err:
							default:
							}
							return
						}
						if !me.OK || me.CSRF != resp1.CSRF {
							select {
							case errCh <- fmt.Errorf("/api/auth/me 返回异常 200 响应：%+v", me):
							default:
							}
							return
						}
					default:
						select {
						case errCh <- fmt.Errorf("/api/auth/me 意外状态码 %d", rec.Code):
						default:
						}
						return
					}
				}
			}
		}()
	}

	mustAuthLogin(t, e, "admin-password", cookies1...)
	stopAll()
	wg.Wait()

	select {
	case err := <-errCh:
		t.Fatal(err)
	default:
	}
	if got := doAuthReq(e, http.MethodGet, "/api/auth/me", cookies1, "").Code; got != http.StatusUnauthorized {
		t.Fatalf("重登后旧会话 /api/auth/me 状态码 %d，期望 401", got)
	}
}
