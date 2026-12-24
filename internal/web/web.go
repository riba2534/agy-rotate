// Package web 是本机看板：JSON API、嵌入的前端页面，以及“添加账号”用的 OAuth 回调。
// 只给本机浏览器用：校验 Host 头防 DNS rebinding，改状态的接口要求自定义请求头防 CSRF。
package web

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/auth"
	"github.com/riba2534/agy-rotate/internal/model"
)

//go:embed static
var staticFS embed.FS

// pages 是服务端渲染的两个页面：看板首页和 OAuth 回调结果页。
var pages = template.Must(template.ParseFS(staticFS, "static/*.html"))

const (
	csrfHeader    = "X-Agy-Rotate"
	maxBody       = 1 << 20 // 普通 JSON 请求体上限
	maxImportBody = 4 << 20 // /api/import 请求体上限

	// csp 只允许加载自身的脚本、样式和接口；页面不能被嵌入框架。
	csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
		"connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
)

// Config 是看板的依赖与配置。
type Config struct {
	Ctl          model.Controller
	OAuth        model.OAuthFlow
	PublicURL    string        // 浏览器访问看板的地址，例如 http://127.0.0.1:18120；OAuth redirect_uri = PublicURL + "/oauth-callback"
	CAPEM        []byte        // 本地 CA 证书，供 /ca.pem 下载
	ProxyAddr    string        // 例如 127.0.0.1:18121，仅用于页面上的接入说明
	AllowedHosts []string      // Host 头白名单，默认由 PublicURL 推出 + localhost/127.0.0.1 同端口
	AdminAuth    *auth.Manager // 非空时启用管理员登录和 Cookie 会话
	GatewayAdmin http.Handler  // 可选的机器、会话和网关管理 API
	Gateway      http.Handler  // 可选的远程网关 API，使用机器 token 自己认证
	Log          *slog.Logger
}

type server struct {
	cfg         Config
	log         *slog.Logger
	hosts       map[string]bool
	redirectURI string
	now         func() time.Time // 测试注入

	loginMu sync.Mutex
	logins  map[string]*loginSession // key 为 OAuth state
}

// New 返回看板的 http.Handler。cfg.Ctl 和 cfg.OAuth 必须非空。
func New(cfg Config) http.Handler {
	return newServer(cfg).routes()
}

func newServer(cfg Config) *server {
	log := cfg.Log
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	hosts := cfg.AllowedHosts
	if len(hosts) == 0 {
		hosts = defaultHosts(cfg.PublicURL)
	}
	s := &server{
		cfg:         cfg,
		log:         log,
		hosts:       make(map[string]bool, len(hosts)),
		redirectURI: strings.TrimRight(cfg.PublicURL, "/") + "/oauth-callback",
		now:         time.Now,
		logins:      map[string]*loginSession{},
	}
	for _, h := range hosts {
		s.hosts[strings.ToLower(h)] = true
	}
	return s
}

// defaultHosts 由 PublicURL 推出 Host 白名单：PublicURL 自身的 host，加上同端口的 localhost 和 127.0.0.1。
func defaultHosts(publicURL string) []string {
	u, err := url.Parse(publicURL)
	if err != nil || u.Host == "" {
		return nil
	}
	hosts := []string{u.Host}
	for _, name := range []string{"localhost", "127.0.0.1"} {
		if port := u.Port(); port != "" {
			name = net.JoinHostPort(name, port)
		}
		hosts = append(hosts, name)
	}
	return hosts
}

func (s *server) routes() http.Handler {
	ctl := s.cfg.Ctl
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.index)
	mux.HandleFunc("GET /static/{file}", serveStatic)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("GET /ca.pem", s.caPEM)
	if s.cfg.Gateway != nil {
		mux.Handle("/gateway/", s.cfg.Gateway)
	}
	mux.HandleFunc("GET /api/state", func(w http.ResponseWriter, r *http.Request) {
		st, err := ctl.State(r.Context())
		s.reply(w, r, st, err)
	})
	mux.HandleFunc("GET /api/login/{state}", s.loginStatus)
	mux.HandleFunc("GET /oauth-callback", s.oauthCallback)
	if s.cfg.AdminAuth != nil {
		mux.HandleFunc("GET /login", s.loginPage)
		mux.HandleFunc("POST /api/auth/login", s.authLogin)
		mux.Handle("POST /api/auth/logout", s.authMutation(s.authLogout))
		mux.HandleFunc("GET /api/auth/me", s.authMe)
		if s.cfg.GatewayAdmin != nil {
			mux.Handle("/api/admin/", s.authenticatedAdmin(s.cfg.GatewayAdmin))
		}
	}

	// 以下接口改变状态：只接受 POST/DELETE（方法不对时 ServeMux 回 405），并且必须带 X-Agy-Rotate: 1。
	mutate := func(pattern string, h http.HandlerFunc) {
		if s.cfg.AdminAuth != nil {
			mux.Handle(pattern, s.authMutation(h))
		} else {
			mux.Handle(pattern, requireCSRFHeader(h))
		}
	}
	mutate("POST /api/accounts/{email}/refresh", s.accountAction(ctl.RefreshQuota))
	mutate("POST /api/accounts/{email}/recheck", s.accountAction(ctl.Recheck))
	mutate("POST /api/accounts/{email}/current", s.accountAction(ctl.SetCurrent))
	mutate("DELETE /api/accounts/{email}", s.accountAction(ctl.RemoveAccount))
	mutate("POST /api/accounts/{email}/enabled", s.setEnabled)
	mutate("POST /api/refresh-all", func(w http.ResponseWriter, r *http.Request) {
		s.reply(w, r, nil, ctl.RefreshAll(r.Context()))
	})
	mutate("POST /api/settings", s.setSettings)
	mutate("POST /api/import", s.importAccounts)
	mutate("POST /api/login", s.startLogin)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Content-Security-Policy", csp)
		h.Set("Referrer-Policy", "no-referrer")
		if !s.hosts[strings.ToLower(r.Host)] {
			writeError(w, http.StatusForbidden, "Host 不在白名单里")
			return
		}
		if s.cfg.AdminAuth != nil && !s.publicPath(r.URL.Path) && !s.cfg.AdminAuth.Authorized(r) {
			if strings.HasPrefix(r.URL.Path, "/api/") {
				writeError(w, http.StatusUnauthorized, "请先登录管理后台")
				return
			}
			http.Redirect(w, r, "/login", http.StatusFound)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (s *server) publicPath(path string) bool {
	return path == "/healthz" || path == "/login" || path == "/oauth-callback" || strings.HasPrefix(path, "/gateway/") ||
		path == "/api/auth/login" || path == "/api/auth/me" || strings.HasPrefix(path, "/static/")
}

func (s *server) authenticated(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.AdminAuth == nil || !s.cfg.AdminAuth.Authorized(r) {
			writeError(w, http.StatusUnauthorized, "请先登录管理后台")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *server) authenticatedAdmin(next http.Handler) http.Handler {
	return s.authenticated(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !s.cfg.AdminAuth.CSRFOK(r) {
			writeError(w, http.StatusForbidden, "缺少或无效的 CSRF token")
			return
		}
		next.ServeHTTP(w, r)
	}))
}

func (s *server) authMutation(next http.HandlerFunc) http.Handler {
	return s.authenticated(requireCSRFHeaderWithAuth(s.cfg.AdminAuth, next))
}

// requireCSRFHeader 拒绝没有 X-Agy-Rotate: 1 的请求。浏览器跨站请求带不了自定义头。
func requireCSRFHeader(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(csrfHeader) != "1" {
			writeError(w, http.StatusForbidden, "缺少请求头 "+csrfHeader+": 1")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func requireCSRFHeaderWithAuth(a *auth.Manager, next http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a == nil || !a.CSRFOK(r) {
			writeError(w, http.StatusForbidden, "缺少或无效的 CSRF token")
			return
		}
		next(w, r)
	})
}

func (s *server) index(w http.ResponseWriter, r *http.Request) {
	s.renderPage(w, http.StatusOK, "index.html", struct {
		ProxyAddr   string
		AuthEnabled bool
	}{
		ProxyAddr:   s.cfg.ProxyAddr,
		AuthEnabled: s.cfg.AdminAuth != nil,
	})
}

// serveStatic 只提供嵌入的 JS 和 CSS；HTML 是模板，经 index 渲染后才能访问。
func serveStatic(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("file")
	if !strings.HasSuffix(name, ".js") && !strings.HasSuffix(name, ".css") {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFileFS(w, r, staticFS, "static/"+name)
}

func (s *server) renderPage(w http.ResponseWriter, status int, name string, data any) {
	var buf bytes.Buffer
	if err := pages.ExecuteTemplate(&buf, name, data); err != nil {
		s.log.Error("web: 渲染页面失败", "page", name, "err", err)
		http.Error(w, "页面渲染失败", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	w.Write(buf.Bytes())
}

func (s *server) caPEM(w http.ResponseWriter, r *http.Request) {
	if len(s.cfg.CAPEM) == 0 {
		writeError(w, http.StatusNotFound, "CA 证书不可用")
		return
	}
	w.Header().Set("Content-Type", "application/x-pem-file")
	w.Header().Set("Content-Disposition", `attachment; filename="agy-rotate-ca.pem"`)
	w.Write(s.cfg.CAPEM)
}

// accountAction 把 /api/accounts/{email}/... 接到只需要邮箱的 Controller 方法上。
func (s *server) accountAction(fn func(ctx context.Context, email string) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.reply(w, r, nil, fn(r.Context(), r.PathValue("email")))
	}
}

func (s *server) setEnabled(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	if body.Enabled == nil {
		writeError(w, http.StatusBadRequest, "缺少 enabled 字段")
		return
	}
	s.reply(w, r, nil, s.cfg.Ctl.SetEnabled(r.Context(), r.PathValue("email"), *body.Enabled))
}

func (s *server) setSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Threshold *float64 `json:"threshold"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	if body.Threshold == nil || *body.Threshold < 0 || *body.Threshold > 0.9 {
		writeError(w, http.StatusBadRequest, "threshold 必须在 0 到 0.9 之间")
		return
	}
	s.reply(w, r, nil, s.cfg.Ctl.SetThreshold(r.Context(), *body.Threshold))
}

func (s *server) importAccounts(w http.ResponseWriter, r *http.Request) {
	var items []model.ImportItem
	if !decodeJSON(w, r, maxImportBody, &items) {
		return
	}
	if len(items) == 0 {
		writeError(w, http.StatusBadRequest, "没有要导入的账号")
		return
	}
	res, err := s.cfg.Ctl.Import(r.Context(), items)
	s.reply(w, r, res, err)
}

// reply 写回 Controller 调用的结果：err 非空时按错误类型选状态码；v 为 nil 时写 {"ok":true}。
// 只有服务端或上游的问题（5xx）记告警日志，调用方的问题（404、400）不记。
func (s *server) reply(w http.ResponseWriter, r *http.Request, v any, err error) {
	if err != nil {
		status := http.StatusInternalServerError
		_, upstream := errors.AsType[*model.APIError](err)
		switch {
		case errors.Is(err, model.ErrNotFound):
			status = http.StatusNotFound
		case errors.Is(err, model.ErrInvalid):
			status = http.StatusBadRequest
		case upstream:
			status = http.StatusBadGateway
		}
		if status >= http.StatusInternalServerError {
			s.log.Warn("web: 请求失败", "method", r.Method, "path", r.URL.Path, "err", err)
		}
		writeError(w, status, model.PublicMessage(err))
		return
	}
	if v == nil {
		v = map[string]bool{"ok": true}
	}
	writeJSON(w, http.StatusOK, v)
}

// decodeJSON 读取不超过 limit 字节的 JSON 请求体。失败时已写回错误响应，返回 false。
func decodeJSON(w http.ResponseWriter, r *http.Request, limit int64, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
			writeError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("请求体超过 %d MB", limit>>20))
		} else {
			writeError(w, http.StatusBadRequest, "请求体不是合法的 JSON")
		}
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
