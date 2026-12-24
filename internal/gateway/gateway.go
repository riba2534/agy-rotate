// Package gateway 暴露中心 agy-rotate 的远程流式转发接口。
package gateway

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/certs"
	"github.com/riba2534/agy-rotate/internal/lease"
	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/proxy"
)

const (
	defaultMaxBody = 64 << 20
	machinePrefix  = "agy_machine_"
)

// MachineRegistry 是中心机器和 token 的最小持久化接口。internal/store.Store 已实现。
type MachineRegistry interface {
	CreateMachine(context.Context, model.Machine) error
	GetMachineByTokenHash(context.Context, string) (model.Machine, error)
	TouchMachine(context.Context, string, string, string, time.Time) error
}

// SettingsStore 用于保存可轮换的中心网关设置，例如一次性注册 token。
type SettingsStore interface {
	GetSetting(context.Context, string) (string, error)
	SetSetting(context.Context, string, string) error
}

// Config 是远程网关配置。
type Config struct {
	Rotator        model.Rotator
	Sessions       *lease.Scheduler
	Machines       MachineRegistry
	Settings       SettingsStore
	BootstrapToken string
	AllowedHosts   []string
	MaxBody        int64
	SessionIdle    time.Duration
	PublicEnabled  bool
	Log            *slog.Logger
}

type Gateway struct {
	cfg     Config
	proxy   http.Handler
	allowed map[string]bool
	log     *slog.Logger
	dial    func(ctx context.Context, network, addr string) (net.Conn, error) // 隧道用；测试注入
}

// New 返回可挂载到 Web 服务的网关 handler。
func New(cfg Config) (*Gateway, error) {
	if cfg.Rotator == nil {
		return nil, errors.New("gateway: 缺少账号池")
	}
	if cfg.Machines == nil {
		return nil, errors.New("gateway: 缺少机器注册表")
	}
	if cfg.MaxBody <= 0 {
		cfg.MaxBody = defaultMaxBody
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.DiscardHandler)
	}
	if cfg.SessionIdle <= 0 {
		cfg.SessionIdle = 30 * time.Minute
	}
	if len(cfg.AllowedHosts) == 0 {
		cfg.AllowedHosts = []string{certs.DailyHost}
	}
	allowed := make(map[string]bool, len(cfg.AllowedHosts))
	for _, h := range cfg.AllowedHosts {
		allowed[strings.ToLower(strings.TrimSpace(h))] = true
	}
	sessions := cfg.Sessions
	if sessions == nil {
		var err error
		sessions, err = lease.New(lease.Config{Base: cfg.Rotator, Idle: cfg.SessionIdle, Log: cfg.Log})
		if err != nil {
			return nil, err
		}
	}
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	return &Gateway{cfg: cfg, allowed: allowed, log: cfg.Log, dial: dialer.DialContext,
		proxy: proxy.New(proxy.Config{Rotator: sessions, MaxTries: 12, Log: cfg.Log})}, nil
}

// Handler 返回 /gateway/v1/* 路由。
func (g *Gateway) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /gateway/v1/health", g.health)
	mux.HandleFunc("POST /gateway/v1/register", g.register)
	mux.HandleFunc("POST /gateway/v1/heartbeat", g.heartbeat)
	mux.HandleFunc("POST /gateway/v1/forward", g.forward)
	mux.HandleFunc("POST /gateway/v1/tunnel", g.tunnel)
	return mux
}

func (g *Gateway) health(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "remote": g.cfg.PublicEnabled})
}

type registerRequest struct{ Token, Name string }
type registerResponse struct {
	MachineID    string `json:"machine_id"`
	MachineToken string `json:"machine_token"`
}

func (g *Gateway) register(w http.ResponseWriter, r *http.Request) {
	bootstrap, err := g.bootstrapToken(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "bootstrap token unavailable")
		return
	}
	if bootstrap == "" {
		writeError(w, http.StatusNotFound, "remote registration disabled")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var body registerRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid registration body")
		return
	}
	if !secureEqual(body.Token, bootstrap) {
		writeError(w, http.StatusUnauthorized, "invalid bootstrap token")
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = "unnamed"
	}
	now := time.Now().UTC()
	machineID, err := randomID(16)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create machine id")
		return
	}
	token, err := NewMachineToken()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not create machine token")
		return
	}
	hash := MachineTokenHash(token)
	m := model.Machine{ID: machineID, Name: name, TokenHash: hash, TokenPrefix: token[:min(24, len(token))], Enabled: true,
		CreatedAt: now, LastIP: remoteIP(r), ClientVersion: r.Header.Get("X-Agy-Client-Version")}
	if err := g.cfg.Machines.CreateMachine(r.Context(), m); err != nil {
		writeError(w, http.StatusConflict, "machine registration failed")
		return
	}
	if g.cfg.Settings != nil {
		// Settings-backed bootstrap tokens are one-time. A static environment
		// token remains available for backwards-compatible local deployments.
		_ = g.cfg.Settings.SetSetting(r.Context(), "gateway.bootstrap_token", "")
	}
	writeJSON(w, http.StatusCreated, registerResponse{MachineID: machineID, MachineToken: token})
}

func (g *Gateway) bootstrapToken(ctx context.Context) (string, error) {
	if g.cfg.Settings != nil {
		v, err := g.cfg.Settings.GetSetting(ctx, "gateway.bootstrap_token")
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(v), nil
	}
	return strings.TrimSpace(g.cfg.BootstrapToken), nil
}

func (g *Gateway) heartbeat(w http.ResponseWriter, r *http.Request) {
	m, ok := g.authenticate(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "invalid machine token")
		return
	}
	if err := g.cfg.Machines.TouchMachine(r.Context(), m.ID, remoteIP(r), r.Header.Get("X-Agy-Client-Version"), time.Now().UTC()); err != nil {
		writeError(w, http.StatusInternalServerError, "machine heartbeat failed")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "machine_id": m.ID})
}

func (g *Gateway) forward(w http.ResponseWriter, r *http.Request) {
	m, ok := g.authenticate(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "invalid machine token")
		return
	}
	if !g.cfg.PublicEnabled {
		writeError(w, http.StatusForbidden, "remote gateway disabled")
		return
	}
	host := strings.ToLower(strings.TrimSpace(r.Header.Get("X-Agy-Target-Host")))
	if !g.allowed[host] {
		writeError(w, http.StatusForbidden, "target host is not allowed")
		return
	}
	path := r.Header.Get("X-Agy-Target-Path")
	if !validPath(path) {
		writeError(w, http.StatusBadRequest, "target path must be relative")
		return
	}
	session := strings.TrimSpace(r.Header.Get("X-Agy-Session"))
	if session == "" || len(session) > 128 {
		writeError(w, http.StatusBadRequest, "invalid session id")
		return
	}
	if err := g.cfg.Machines.TouchMachine(r.Context(), m.ID, remoteIP(r), r.Header.Get("X-Agy-Client-Version"), time.Now().UTC()); err != nil {
		writeError(w, http.StatusUnauthorized, "machine is unavailable")
		return
	}
	// 网关和看板共用一个 http.Server，它的 WriteTimeout 按整个响应计时，会切断长时间的流式回答。
	if err := http.NewResponseController(w).SetWriteDeadline(time.Time{}); err != nil && !errors.Is(err, http.ErrNotSupported) {
		writeError(w, http.StatusInternalServerError, "could not clear write deadline")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, g.cfg.MaxBody)
	// proxy.Handler 要求本机 Host，并从相对路径转发到 Cloud Code。所有原始请求头保留，
	// Authorization 会由 proxy.forward 删除并替换为账号池 token。
	rr := r.Clone(lease.WithIdentity(r.Context(), lease.Identity{MachineID: m.ID, SessionID: session}))
	rr.URL.Path, rr.URL.RawPath, rr.URL.RawQuery = splitPath(path)
	rr.RequestURI = path
	rr.Host = "127.0.0.1:18121"
	rr.Header = r.Header.Clone()
	for _, k := range []string{"Authorization", "X-Agy-Target-Host", "X-Agy-Target-Path", "X-Agy-Session", "X-Agy-Client-Version", "X-Request-ID"} {
		rr.Header.Del(k)
	}
	g.proxy.ServeHTTP(w, rr)
}

// tunnel 为远程客户端提供受限的原始 TLS 隧道。只有 certs.TunnelHosts
// 中的域名可以使用，避免把中心网关变成任意 TCP 转发器。
func (g *Gateway) tunnel(w http.ResponseWriter, r *http.Request) {
	m, ok := g.authenticate(r)
	if !ok || !g.cfg.PublicEnabled {
		writeError(w, http.StatusUnauthorized, "invalid machine token")
		return
	}
	addr := strings.TrimSpace(r.Header.Get("X-Agy-Tunnel-Addr"))
	host, port, err := net.SplitHostPort(addr)
	if err != nil || port != "443" || !slices.Contains(certs.TunnelHosts, strings.ToLower(host)) {
		writeError(w, http.StatusForbidden, "tunnel target is not allowed")
		return
	}
	session := strings.TrimSpace(r.Header.Get("X-Agy-Session"))
	if session == "" || len(session) > 128 {
		writeError(w, http.StatusBadRequest, "invalid session id")
		return
	}
	if err := g.cfg.Machines.TouchMachine(r.Context(), m.ID, remoteIP(r), r.Header.Get("X-Agy-Client-Version"), time.Now().UTC()); err != nil {
		writeError(w, http.StatusUnauthorized, "machine is unavailable")
		return
	}
	up, err := g.dial(r.Context(), "tcp", addr)
	if err != nil {
		writeError(w, http.StatusBadGateway, "tunnel connection failed")
		return
	}
	defer up.Close()
	rc := http.NewResponseController(w)
	if err := rc.EnableFullDuplex(); err != nil {
		writeError(w, http.StatusInternalServerError, "full duplex is unavailable")
		return
	}
	// 隧道的请求体和响应体都会持续到连接结束，读写都不能受 http.Server 的整体超时限制。
	if err := errors.Join(rc.SetReadDeadline(time.Time{}), rc.SetWriteDeadline(time.Time{})); err != nil {
		writeError(w, http.StatusInternalServerError, "could not clear tunnel deadlines")
		return
	}
	// 客户端断开后关闭上游，否则不响应半关闭的上游会让隧道一直挂着。
	defer context.AfterFunc(r.Context(), func() { _ = up.Close() })()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.WriteHeader(http.StatusOK)
	_ = rc.Flush()
	copyDone := make(chan struct{})
	go func() {
		_, _ = io.Copy(up, r.Body)
		if half, ok := up.(interface{ CloseWrite() error }); ok {
			_ = half.CloseWrite()
		}
		close(copyDone)
	}()
	_, _ = io.Copy(tunnelFlushWriter{ResponseWriter: w, controller: rc}, up)
	// 上游已结束：让还在等客户端数据的上行立即返回，客户端才能收到断开。
	_ = rc.SetReadDeadline(time.Now())
	<-copyDone
}

type tunnelFlushWriter struct {
	http.ResponseWriter
	controller *http.ResponseController
}

func (w tunnelFlushWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	_ = w.controller.Flush()
	return n, err
}

func (g *Gateway) authenticate(r *http.Request) (model.Machine, bool) {
	const prefix = "Bearer "
	raw := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(raw, prefix) {
		return model.Machine{}, false
	}
	token := strings.TrimSpace(strings.TrimPrefix(raw, prefix))
	if !strings.HasPrefix(token, machinePrefix) || len(token) > 256 {
		return model.Machine{}, false
	}
	m, err := g.cfg.Machines.GetMachineByTokenHash(r.Context(), MachineTokenHash(token))
	return m, err == nil && m.Enabled
}

// MachineTokenHash 返回机器 token 的不可逆哈希，持久化时使用。
func MachineTokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// NewMachineToken 生成只应返回一次的机器 token。
func NewMachineToken() (string, error) {
	raw, err := randomID(32)
	if err != nil {
		return "", err
	}
	return machinePrefix + raw, nil
}

func secureEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func randomID(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func remoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

func validPath(path string) bool {
	return path != "" && strings.HasPrefix(path, "/") && !strings.Contains(path, "\\") && !strings.Contains(path, "\x00")
}

func splitPath(path string) (string, string, string) {
	if i := strings.IndexByte(path, '?'); i >= 0 {
		return path[:i], "", path[i+1:]
	}
	return path, "", ""
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}
