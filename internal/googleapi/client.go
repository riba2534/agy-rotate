// Package googleapi 是账号池调用的 Google 接口层：OAuth 令牌（刷新、授权码换取）、
// Cloud Code 的 loadCodeAssist 和额度汇总，以及从本机 agy 二进制里找出 OAuth client secret。
package googleapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/riba2534/agy-rotate/internal/model"
)

// ClientID 是 agy 内置的公开桌面 OAuth client；agy 登录得到的 refresh_token 只能用它刷新。
const ClientID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"

// Scopes 与 agy 登录拿到的令牌 scope 完全一致。
var Scopes = []string{
	"openid",
	"https://www.googleapis.com/auth/aicode",
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/experimentsandconfigs",
}

const (
	cliVersion       = "1.5.30" // User-Agent 里呈现的 agy 版本
	defaultExpiresIn = 3599     // 令牌响应没有 expires_in 时按这个秒数算
	maxErrorBody     = 2 << 10  // APIError.Body 最多保留的字节数
	maxErrorRead     = 64 << 10 // 非 2xx 响应体最多读取的字节数
	maxBody          = 8 << 20  // 2xx 响应体最多读取的字节数
	redacted         = "[REDACTED]"
)

// Client 调用 Google OAuth 与 Cloud Code 接口。New 之后各字段可以覆盖（测试指向 httptest）。
type Client struct {
	// ClientID is the OAuth client ID used for token and authorization requests.
	// Empty keeps the built-in agy-compatible client ID.
	ClientID     string
	HTTP         *http.Client // 默认 30s 超时、不走环境代理
	ClientSecret string
	TokenURL     string // 默认 https://oauth2.googleapis.com/token
	AuthURL      string // 默认 https://accounts.google.com/o/oauth2/v2/auth
	CloudBase    string // 默认 https://daily-cloudcode-pa.googleapis.com
	UserAgent    string // 默认 CLIUserAgent()
}

var (
	_ model.GoogleAPI = (*Client)(nil)
	_ model.OAuthFlow = (*Client)(nil)
)

// New 返回使用默认地址的客户端。
func New(clientSecret string) *Client {
	return &Client{
		ClientID:     ClientID,
		HTTP:         newHTTPClient(),
		ClientSecret: clientSecret,
		TokenURL:     "https://oauth2.googleapis.com/token",
		AuthURL:      "https://accounts.google.com/o/oauth2/v2/auth",
		CloudBase:    "https://daily-cloudcode-pa.googleapis.com",
		UserAgent:    CLIUserAgent(),
	}
}

// newHTTPClient 返回 30 秒超时的客户端。不走环境代理：agy 的 HTTPS_PROXY 指向的正是本程序的代理。
func newHTTPClient() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	return &http.Client{Timeout: 30 * time.Second, Transport: tr}
}

// CLIUserAgent 返回 agy CLI 的 User-Agent，Cloud Code 请求用它呈现与 agy 一致的身份。
func CLIUserAgent() string {
	return fmt.Sprintf("antigravity/cli/%s (aidev_client; os_type=%s; arch=%s; auth_method=consumer; host_path=unknown/unknown)",
		cliVersion, runtime.GOOS, runtime.GOARCH)
}

// NewPKCE 生成 OAuth state 和 PKCE code_verifier，都是 URL 安全的随机串。

func (c *Client) oauthClientID() string {
	if strings.TrimSpace(c.ClientID) != "" {
		return strings.TrimSpace(c.ClientID)
	}
	return ClientID
}

// NewWithOAuthProfile creates a client with the ID and secret discovered from a native agy installation.
func NewWithOAuthProfile(clientID, clientSecret string) *Client {
	c := New(clientSecret)
	if strings.TrimSpace(clientID) != "" {
		c.ClientID = strings.TrimSpace(clientID)
	}
	return c
}

func NewPKCE() (state, verifier string) {
	return randomString(16), randomString(32)
}

func randomString(n int) string {
	b := make([]byte, n)
	rand.Read(b) // Go 1.24 起失败时直接终止进程，不会返回错误
	return base64.RawURLEncoding.EncodeToString(b)
}

// AuthCodeURL 生成授权链接（PKCE S256、access_type=offline、prompt=consent）。
func (c *Client) AuthCodeURL(state, verifier, redirectURI, loginHint string) string {
	sum := sha256.Sum256([]byte(verifier))
	v := url.Values{
		"response_type":         {"code"},
		"client_id":             {c.oauthClientID()},
		"redirect_uri":          {redirectURI},
		"state":                 {state},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(sum[:])},
		"code_challenge_method": {"S256"},
		"access_type":           {"offline"},
		"prompt":                {"consent"},
		"scope":                 {strings.Join(Scopes, " ")},
	}
	if loginHint != "" {
		v.Set("login_hint", loginHint)
	}
	return c.AuthURL + "?" + v.Encode()
}

// Refresh 用 refresh_token 换新的 access token。
func (c *Client) Refresh(ctx context.Context, refreshToken string) (model.OAuthToken, error) {
	return c.token(ctx, url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {refreshToken},
	}, refreshToken)
}

// Exchange 用授权码换令牌。Google 没有返回 refresh_token 或 id_token 里没有邮箱时报错。
func (c *Client) Exchange(ctx context.Context, code, verifier, redirectURI string) (model.OAuthToken, error) {
	tok, err := c.token(ctx, url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"code_verifier": {verifier},
		"redirect_uri":  {redirectURI},
	}, code, verifier)
	switch {
	case err != nil:
		return model.OAuthToken{}, err
	case tok.RefreshToken == "":
		return model.OAuthToken{}, errors.New("token: Google 没有返回 refresh_token")
	case tok.Email == "":
		return model.OAuthToken{}, errors.New("token: id_token 里没有邮箱")
	}
	return tok, nil
}

// token 向 TokenURL 发 form 请求。secrets 是表单里的敏感值，出错时从响应体里抹掉。
func (c *Client) token(ctx context.Context, form url.Values, secrets ...string) (model.OAuthToken, error) {
	form.Set("client_id", c.oauthClientID())
	form.Set("client_secret", c.ClientSecret)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return model.OAuthToken{}, fmt.Errorf("token: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	body, err := c.do(req, "token", append(secrets, c.ClientSecret)...)
	if err != nil {
		return model.OAuthToken{}, err
	}
	var r struct {
		AccessToken  string  `json:"access_token"`
		RefreshToken string  `json:"refresh_token"`
		ExpiresIn    float64 `json:"expires_in"`
		IDToken      string  `json:"id_token"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return model.OAuthToken{}, fmt.Errorf("token: 解析响应：%w", err)
	}
	if r.AccessToken == "" {
		return model.OAuthToken{}, errors.New("token: 响应里没有 access_token")
	}
	if r.ExpiresIn <= 0 {
		r.ExpiresIn = defaultExpiresIn
	}
	return model.OAuthToken{
		AccessToken:  r.AccessToken,
		RefreshToken: r.RefreshToken,
		Expiry:       time.Now().Add(time.Duration(r.ExpiresIn * float64(time.Second))),
		Email:        emailFromIDToken(r.IDToken),
	}, nil
}

// emailFromIDToken 从 id_token 的 payload 里取邮箱并转小写。id_token 直接来自 Google 的 TLS 响应，不校验签名。
func emailFromIDToken(idToken string) string {
	parts := strings.Split(idToken, ".")
	if len(parts) < 2 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return ""
	}
	var claims struct {
		Email string `json:"email"`
	}
	if json.Unmarshal(payload, &claims) != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(claims.Email))
}

// do 发送请求并返回 2xx 响应体；非 2xx 返回 *model.APIError。
// secrets 是请求里带的令牌等敏感值，会从错误里抹掉，防止上游回显后进入错误文本。
func (c *Client) do(req *http.Request, op string, secrets ...string) ([]byte, error) {
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", op, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorRead))
		return nil, newAPIError(op, resp.StatusCode, string(raw), secrets)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBody))
	if err != nil {
		return nil, fmt.Errorf("%s: 读取响应：%w", op, err)
	}
	return body, nil
}

// newAPIError 解析错误体后，把 secrets 从 Reason、Message、Body 里全部抹掉，最后再截断 Body
// （先截断可能留下半截令牌）。解析出的字段已还原 JSON 转义，原文匹配即可；Body 用 secretPattern 覆盖各种编码。
func newAPIError(op string, status int, body string, secrets []string) *model.APIError {
	reason, message := parseErrorBody(body)
	for _, v := range secrets {
		if v == "" {
			continue
		}
		re := secretPattern(v)
		reason = re.ReplaceAllLiteralString(reason, redacted)
		message = re.ReplaceAllLiteralString(message, redacted)
		body = re.ReplaceAllLiteralString(body, redacted)
	}
	return &model.APIError{Op: op, Status: status, Reason: reason, Message: message, Body: model.Truncate(body, maxErrorBody)}
}

// parseErrorBody 解析两种错误体：OAuth 的 {"error":"invalid_grant","error_description":"..."}，
// 以及 Google RPC 的 {"error":{"status":...,"message":...,"details":[...]}}（reason 优先取 ErrorInfo.reason）。
func parseErrorBody(body string) (reason, message string) {
	var w struct {
		Error       json.RawMessage `json:"error"`
		Description string          `json:"error_description"`
	}
	if json.Unmarshal([]byte(body), &w) != nil || len(w.Error) == 0 {
		return "", ""
	}
	var code string
	if json.Unmarshal(w.Error, &code) == nil {
		return code, w.Description
	}
	var rpc struct {
		Status  string `json:"status"`
		Message string `json:"message"`
		Details []struct {
			Type   string `json:"@type"`
			Reason string `json:"reason"`
		} `json:"details"`
	}
	if json.Unmarshal(w.Error, &rpc) != nil {
		return "", ""
	}
	for _, d := range rpc.Details {
		if strings.HasSuffix(d.Type, "google.rpc.ErrorInfo") && d.Reason != "" {
			return d.Reason, rpc.Message
		}
	}
	return rpc.Status, rpc.Message
}

// secretPattern 匹配 v 在原始响应体里的各种写法：每个字符可以是原文、URL 编码（%2F）
// 或 JSON 的 \u002f 转义，"/" 还可以是 JSON 的 \/；十六进制不区分大小写。
func secretPattern(v string) *regexp.Regexp {
	var b strings.Builder
	for _, r := range v {
		b.WriteString("(?:" + regexp.QuoteMeta(string(r)))
		if r < utf8.RuneSelf {
			fmt.Fprintf(&b, `|%%(?i:%02x)|\\u00(?i:%02x)`, r, r)
		}
		if r == '/' {
			b.WriteString(`|\\/`)
		}
		b.WriteString(")")
	}
	return regexp.MustCompile(b.String())
}
