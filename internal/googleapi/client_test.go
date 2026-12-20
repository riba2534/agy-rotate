package googleapi

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/riba2534/agy-rotate/internal/model"
)

// newTestClient 返回指向 httptest 服务端的客户端：TokenURL 为 /token，CloudBase 为服务端根地址。
func newTestClient(t *testing.T, h http.HandlerFunc) *Client {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	c := New("GOCSPX-test-client-secret")
	c.TokenURL = srv.URL + "/token"
	c.CloudBase = srv.URL
	return c
}

func idToken(email string) string {
	payload, _ := json.Marshal(map[string]string{"email": email, "sub": "1"})
	return "eyJhbGciOiJSUzI1NiJ9." + base64.RawURLEncoding.EncodeToString(payload) + ".sig"
}

// readForm 校验令牌请求的方法和 Content-Type，返回解析后的表单。
func readForm(t *testing.T, r *http.Request) url.Values {
	t.Helper()
	if r.Method != http.MethodPost || r.URL.Path != "/token" {
		t.Errorf("请求 = %s %s，期望 POST /token", r.Method, r.URL.Path)
	}
	if ct := r.Header.Get("Content-Type"); ct != "application/x-www-form-urlencoded" {
		t.Errorf("Content-Type = %q", ct)
	}
	if err := r.ParseForm(); err != nil {
		t.Fatal(err)
	}
	return r.PostForm
}

func writeJSON(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	io.WriteString(w, body)
}

func TestNewDefaults(t *testing.T) {
	c := New("s")
	if c.ClientSecret != "s" || c.TokenURL != "https://oauth2.googleapis.com/token" ||
		c.AuthURL != "https://accounts.google.com/o/oauth2/v2/auth" ||
		c.CloudBase != "https://daily-cloudcode-pa.googleapis.com" || c.UserAgent != CLIUserAgent() {
		t.Fatalf("默认值不对：%+v", c)
	}
	if c.HTTP.Timeout != 30*time.Second {
		t.Errorf("Timeout = %v", c.HTTP.Timeout)
	}
	tr, ok := c.HTTP.Transport.(*http.Transport)
	if !ok || tr.Proxy != nil {
		t.Errorf("Transport 应为 Proxy=nil 的 *http.Transport，得到 %#v", c.HTTP.Transport)
	}
}

func TestCLIUserAgent(t *testing.T) {
	want := "antigravity/cli/1.5.30 (aidev_client; os_type=" + runtime.GOOS + "; arch=" + runtime.GOARCH +
		"; auth_method=consumer; host_path=unknown/unknown)"
	if got := CLIUserAgent(); got != want {
		t.Errorf("CLIUserAgent() = %q，期望 %q", got, want)
	}
}

func TestNewPKCE(t *testing.T) {
	s1, v1 := NewPKCE()
	s2, v2 := NewPKCE()
	if s1 == s2 || v1 == v2 || s1 == v1 {
		t.Fatal("每次生成的 state/verifier 应不同")
	}
	// RFC 7636：verifier 43~128 个 unreserved 字符
	if len(v1) < 43 || len(v1) > 128 {
		t.Errorf("verifier 长度 %d", len(v1))
	}
	for _, s := range []string{s1, v1} {
		if url.QueryEscape(s) != s || strings.Contains(s, "=") {
			t.Errorf("%q 不是 URL 安全的串", s)
		}
	}
}

func TestAuthCodeURL(t *testing.T) {
	c := New("s")
	state, verifier := NewPKCE()
	raw := c.AuthCodeURL(state, verifier, "http://127.0.0.1:18120/oauth-callback", "User@Example.com")
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	if u.Scheme+"://"+u.Host+u.Path != c.AuthURL {
		t.Errorf("地址 = %s", raw)
	}
	sum := sha256.Sum256([]byte(verifier))
	q := u.Query()
	want := map[string]string{
		"response_type":         "code",
		"client_id":             ClientID,
		"redirect_uri":          "http://127.0.0.1:18120/oauth-callback",
		"state":                 state,
		"code_challenge":        base64.RawURLEncoding.EncodeToString(sum[:]),
		"code_challenge_method": "S256",
		"access_type":           "offline",
		"prompt":                "consent",
		"scope":                 strings.Join(Scopes, " "),
		"login_hint":            "User@Example.com",
	}
	for k, v := range want {
		if got := q.Get(k); got != v {
			t.Errorf("%s = %q，期望 %q", k, got, v)
		}
	}
	if len(q) != len(want) {
		t.Errorf("参数多了：%v", q)
	}
	if strings.Contains(raw, verifier) {
		t.Error("授权链接里不能出现 verifier 原文")
	}

	u2, _ := url.Parse(c.AuthCodeURL(state, verifier, "http://x/cb", ""))
	if u2.Query().Has("login_hint") {
		t.Error("loginHint 为空时不应带 login_hint")
	}
}

func TestScopes(t *testing.T) {
	want := []string{"openid", "aicode", "cloud-platform", "userinfo.email", "userinfo.profile", "cclog", "experimentsandconfigs"}
	if len(Scopes) != len(want) {
		t.Fatalf("Scopes = %v", Scopes)
	}
	for i, s := range Scopes {
		if !strings.HasSuffix(s, want[i]) {
			t.Errorf("Scopes[%d] = %q，期望以 %q 结尾", i, s, want[i])
		}
	}
}

func TestRefresh(t *testing.T) {
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		f := readForm(t, r)
		want := map[string]string{
			"grant_type":    "refresh_token",
			"refresh_token": "1//rt-old",
			"client_id":     ClientID,
			"client_secret": "GOCSPX-test-client-secret",
		}
		for k, v := range want {
			if f.Get(k) != v {
				t.Errorf("%s = %q，期望 %q", k, f.Get(k), v)
			}
		}
		writeJSON(w, 200, `{"access_token":"ya29.new","expires_in":1800,"refresh_token":"1//rt-new","id_token":"`+idToken("A@B.com")+`"}`)
	})
	before := time.Now()
	tok, err := c.Refresh(context.Background(), "1//rt-old")
	if err != nil {
		t.Fatal(err)
	}
	if tok.AccessToken != "ya29.new" || tok.RefreshToken != "1//rt-new" || tok.Email != "a@b.com" {
		t.Errorf("tok = %+v", tok)
	}
	if d := tok.Expiry.Sub(before); d < 1800*time.Second || d > 1801*time.Second {
		t.Errorf("Expiry 偏差 %v", d)
	}
}

func TestRefreshDefaultsAndMissingFields(t *testing.T) {
	body := `{"access_token":"ya29.x"}`
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, body) })

	before := time.Now()
	tok, err := c.Refresh(context.Background(), "1//rt")
	if err != nil {
		t.Fatal(err)
	}
	if d := tok.Expiry.Sub(before); d < 3599*time.Second || d > 3600*time.Second {
		t.Errorf("缺 expires_in 时应按 3599 秒，偏差 %v", d)
	}
	if tok.RefreshToken != "" || tok.Email != "" {
		t.Errorf("没有返回的字段应为空：%+v", tok)
	}

	body = `{"token_type":"Bearer"}`
	if _, err := c.Refresh(context.Background(), "1//rt"); err == nil {
		t.Error("缺 access_token 应报错")
	}
	body = `not json`
	if _, err := c.Refresh(context.Background(), "1//rt"); err == nil {
		t.Error("响应不是 JSON 应报错")
	}
}

func TestRefreshInvalidGrant(t *testing.T) {
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 400, `{"error":"invalid_grant","error_description":"Token has been expired or revoked."}`)
	})
	_, err := c.Refresh(context.Background(), "1//rt")
	var ae *model.APIError
	if !errors.As(err, &ae) {
		t.Fatalf("应返回 *model.APIError，得到 %T %v", err, err)
	}
	if ae.Op != "token" || ae.Status != 400 || ae.Reason != "invalid_grant" || ae.Message != "Token has been expired or revoked." {
		t.Errorf("ae = %+v", ae)
	}
	if st, ok := model.StatusForError(err); !ok || st != model.StatusReauthRequired {
		t.Errorf("StatusForError = %v %v", st, ok)
	}
}

func TestExchange(t *testing.T) {
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		f := readForm(t, r)
		want := map[string]string{
			"grant_type":    "authorization_code",
			"code":          "4/0Acode",
			"code_verifier": "verifier-123",
			"redirect_uri":  "http://127.0.0.1:18120/oauth-callback",
			"client_id":     ClientID,
			"client_secret": "GOCSPX-test-client-secret",
		}
		for k, v := range want {
			if f.Get(k) != v {
				t.Errorf("%s = %q，期望 %q", k, f.Get(k), v)
			}
		}
		writeJSON(w, 200, `{"access_token":"ya29.a","refresh_token":"1//rt","expires_in":3599,"id_token":"`+idToken(" Foo.Bar@Gmail.COM ")+`"}`)
	})
	tok, err := c.Exchange(context.Background(), "4/0Acode", "verifier-123", "http://127.0.0.1:18120/oauth-callback")
	if err != nil {
		t.Fatal(err)
	}
	if tok.Email != "foo.bar@gmail.com" || tok.AccessToken != "ya29.a" || tok.RefreshToken != "1//rt" {
		t.Errorf("tok = %+v", tok)
	}
}

func TestExchangeIncomplete(t *testing.T) {
	cases := map[string]string{
		"没有 refresh_token": `{"access_token":"ya29.a","id_token":"` + idToken("a@b.com") + `"}`,
		"没有 id_token":      `{"access_token":"ya29.a","refresh_token":"1//rt"}`,
		"id_token 没有邮箱":    `{"access_token":"ya29.a","refresh_token":"1//rt","id_token":"` + idToken("") + `"}`,
		"id_token 格式错误":    `{"access_token":"ya29.a","refresh_token":"1//rt","id_token":"garbage"}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, body) })
			if _, err := c.Exchange(context.Background(), "code", "v", "http://x/cb"); err == nil {
				t.Error("应报错")
			}
		})
	}
}

// echoed 取出请求里的全部敏感值：表单解码后的各字段和 Bearer 令牌。
func echoed(r *http.Request) (raw string, vals []string) {
	b, _ := io.ReadAll(r.Body)
	form, _ := url.ParseQuery(string(b))
	for _, v := range form {
		vals = append(vals, v[0])
	}
	if tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
		vals = append(vals, tok)
	}
	return string(b), vals
}

// 上游把请求参数回显到错误体里时（原文、URL 编码、JSON 的 \/ 和 \u002F 转义），
// 错误文本、Reason、Message、Body 都不能带出令牌。
func TestErrorsNeverContainSecrets(t *testing.T) {
	handlers := map[string]http.HandlerFunc{
		"纯文本回显": func(w http.ResponseWriter, r *http.Request) {
			raw, vals := echoed(r)
			w.WriteHeader(400)
			io.WriteString(w, "raw="+raw+" vals="+strings.Join(vals, " "))
		},
		"JSON 编码回显": func(w http.ResponseWriter, r *http.Request) {
			raw, vals := echoed(r)
			msg, _ := json.Marshal("bad request: " + raw + " " + strings.Join(vals, " "))
			writeJSON(w, 400, `{"error":{"code":400,"message":`+string(msg)+`,"status":"INVALID_ARGUMENT"}}`)
		},
		"RPC message 里 \\/ 转义": func(w http.ResponseWriter, r *http.Request) {
			_, vals := echoed(r)
			msg := strings.ReplaceAll(strings.Join(vals, " "), "/", `\/`)
			writeJSON(w, 400, `{"error":{"code":400,"message":"bad: `+msg+`","status":"INVALID_ARGUMENT"}}`)
		},
		"OAuth error 字段里 \\u002F 转义": func(w http.ResponseWriter, r *http.Request) {
			_, vals := echoed(r)
			reason := strings.ReplaceAll(vals[0], "/", `\/`)
			desc := strings.ReplaceAll(strings.Join(vals, " "), "/", `\u002F`)
			writeJSON(w, 400, `{"error":"`+reason+`","error_description":"`+desc+`"}`)
		},
	}
	secrets := []string{"1//0gRefreshSecret", "ya29.Access/Secret", "GOCSPX-test-client-secret", "4/0AuthCodeSecret", "VerifierSecret_123"}
	calls := map[string]func(*Client) error{
		"Refresh": func(c *Client) error { _, err := c.Refresh(context.Background(), secrets[0]); return err },
		"Exchange": func(c *Client) error {
			_, err := c.Exchange(context.Background(), secrets[3], secrets[4], "http://x/cb")
			return err
		},
		"LoadCodeAssist": func(c *Client) error { _, err := c.LoadCodeAssist(context.Background(), secrets[1]); return err },
		"QuotaSummary":   func(c *Client) error { _, err := c.QuotaSummary(context.Background(), secrets[1], "p"); return err },
	}
	for hname, h := range handlers {
		for name, call := range calls {
			c := newTestClient(t, h)
			err := call(c)
			var ae *model.APIError
			if !errors.As(err, &ae) {
				t.Fatalf("%s/%s：应返回 *model.APIError，得到 %v", hname, name, err)
			}
			if !strings.Contains(ae.Body, redacted) {
				t.Errorf("%s/%s：回显的敏感值应被替换，Body = %q", hname, name, ae.Body)
			}
			for _, s := range secrets {
				variants := []string{s, url.QueryEscape(s),
					strings.ReplaceAll(s, "/", `\/`), strings.ReplaceAll(s, "/", `\u002F`), strings.ReplaceAll(s, "/", `\u002f`)}
				for _, text := range []string{err.Error(), ae.Reason, ae.Message, ae.Body} {
					for _, v := range variants {
						if strings.Contains(text, v) {
							t.Errorf("%s/%s：错误里出现了 %q：%q", hname, name, v, text)
						}
					}
				}
			}
		}
	}
}

// 先脱敏再截断：令牌跨在 2KB 截断点上时，Body 里也不能留下半截令牌。
func TestErrorBodyRedactedBeforeTruncate(t *testing.T) {
	const rt = "1//0gRefreshSecretAcrossTheCut"
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		io.WriteString(w, strings.Repeat("x", maxErrorBody-8)+rt+" tail")
	})
	_, err := c.Refresh(context.Background(), rt)
	var ae *model.APIError
	if !errors.As(err, &ae) {
		t.Fatal(err)
	}
	if strings.Contains(ae.Body, rt[:8]) || !strings.HasSuffix(ae.Body, redacted[:8]) {
		t.Errorf("Body 结尾 = %q", ae.Body[len(ae.Body)-16:])
	}
}

func TestErrorBodyTruncated(t *testing.T) {
	long := strings.Repeat("额", 2000) // 6000 字节，截断点落在多字节字符中间
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 502, long) })
	_, err := c.Refresh(context.Background(), "1//rt")
	var ae *model.APIError
	if !errors.As(err, &ae) {
		t.Fatal(err)
	}
	if len(ae.Body) > maxErrorBody || len(ae.Body) < maxErrorBody-3 || !utf8.ValidString(ae.Body) {
		t.Errorf("Body 长度 %d，合法 UTF-8 = %v", len(ae.Body), utf8.ValidString(ae.Body))
	}
	if ae.Status != 502 || ae.Reason != "" {
		t.Errorf("ae = %+v", ae)
	}
}

func TestNetworkError(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close() // 连接被拒绝
	c := New("s")
	c.TokenURL = srv.URL + "/token"
	c.CloudBase = srv.URL
	_, err := c.Refresh(context.Background(), "1//rt-net")
	var ae *model.APIError
	if err == nil || errors.As(err, &ae) || !strings.HasPrefix(err.Error(), "token: ") {
		t.Errorf("网络错误应带 Op 前缀且不是 APIError：%v", err)
	}
	if strings.Contains(err.Error(), "1//rt-net") {
		t.Error("网络错误里出现了 refresh_token")
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := c.LoadCodeAssist(ctx, "ya29.x"); !errors.Is(err, context.Canceled) {
		t.Errorf("ctx 取消后应返回 context.Canceled，得到 %v", err)
	}
}
