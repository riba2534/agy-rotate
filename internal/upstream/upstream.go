// Package upstream 提供统一的上游代理配置、校验、HTTP Transport 与 CONNECT 隧道拨号器。
// 未配置代理时严格保持 Proxy: nil 直连（不读取环境变量，避免回环到 agy 自身的 HTTPS_PROXY）；
// 显式配置代理时严格经代理出网，绝不静默回退直连；配置备用代理时仅在主通道尚未建立可用连接且未读取/
// 写出请求前的拨号、代理握手或 TLS 阶段回退，绝不重放已发出的请求，也不截断建连成功后的长流式响应。
package upstream

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxConnectResponseBytes = 1 << 20
	maxInterimResponses     = 8
	defaultHandshakeTimeout = 15 * time.Second
)

// Config 描述主/备上游代理配置。空值（或 direct/none）表示直连（Proxy: nil）。
type Config struct {
	Primary  string // 例如 http://127.0.0.1:19852、https://...、socks5://...、socks5h://...
	Fallback string // 可选备用代理，仅在主代理预写建连/握手失败时回退
}

// IsDirectValue 判断原始代理配置值是否显式表示直连（空串、direct 或 none）。
func IsDirectValue(raw string) bool {
	raw = strings.Trim(raw, " ")
	return raw == "" || strings.EqualFold(raw, "direct") || strings.EqualFold(raw, "none")
}

// IsLoopbackURL 返回已校验的代理 URL 是否指向本机回环或未指定地址（用于 Docker 桥接网络提示）。
func IsLoopbackURL(u *url.URL) bool {
	if u == nil {
		return false
	}
	return isLoopbackHost(u.Hostname())
}

// IsLiteralLoopbackURL 仅在 URL 主机为字面回环 IP（127.0.0.0/8 或 ::1，不含区域标识与域名）时返回 true，
// 适用于需要静态保证绝不触发 DNS 解析离开本机回环的安全策略校验。
func IsLiteralLoopbackURL(u *url.URL) bool {
	if u == nil {
		return false
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" || strings.Contains(host, "%") {
		return false
	}
	addr, err := netip.ParseAddr(host)
	return err == nil && addr.Zone() == "" && addr.Unmap().IsLoopback()
}

// SafeAddress 返回仅含协议与主机端口的脱敏地址（不包含用户名、密码、路径或查询参数），用于日志输出。
func SafeAddress(u *url.URL) string {
	if u == nil {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// Redact 脱敏代理地址中的凭据（含仅用户名）与查询/片段，便于安全写入日志或错误信息。
func Redact(raw string) string {
	raw = strings.Trim(raw, " ")
	if raw == "" {
		return ""
	}
	if scheme, _, ok := strings.Cut(raw, "://"); ok && scheme != "" {
		u, err := url.Parse(raw)
		if err == nil && u.Scheme != "" && u.Host != "" &&
			!strings.Contains(u.Path, "@") && !strings.Contains(u.RawQuery, "@") && !strings.Contains(u.Fragment, "@") {
			if u.User != nil {
				return u.Scheme + "://***@" + u.Host + u.Path
			}
			return u.Scheme + "://" + u.Host + u.Path
		}
		// 若 URL 畸形或 @ 出现在路径/查询/片段中，无法安全界定凭据边界，统一脱敏整段 authority 及后续内容。
		return scheme + "://***"
	}
	if strings.ContainsAny(raw, "@?#") {
		return "***"
	}
	return raw
}

// ParseProxyURL 校验并规范化上游代理 URL；空串、direct 或 none 表示直连返回 nil, nil。
// avoidListen 为本程序自身监听地址列表（如 127.0.0.1:18121），命中时拒绝以防自回环。
func ParseProxyURL(raw string, avoidListen ...string) (*url.URL, error) {
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return nil, errors.New("上游代理地址包含控制字符")
		}
	}
	raw = strings.Trim(raw, " ")
	if IsDirectValue(raw) {
		return nil, nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, errors.New("无效的上游代理地址")
	}
	if (u.User == nil && strings.Contains(raw, "@")) || strings.Count(raw, "@") > 1 {
		return nil, errors.New("无效的上游代理地址（凭据中的特殊字符需先做 URL 编码）")
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, fmt.Errorf("不支持的上游代理协议 %q（仅支持 http、https、socks5、socks5h）", u.Scheme)
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return nil, errors.New("上游代理地址不能包含路径、查询参数或片段")
	}
	host := strings.TrimSpace(u.Hostname())
	port := strings.TrimSpace(u.Port())
	if host == "" || port == "" {
		return nil, errors.New("上游代理地址必须包含主机和端口")
	}
	if strings.Contains(host, "%") {
		return nil, errors.New("上游代理地址不支持 IPv6 区域标识")
	}
	p, err := strconv.ParseUint(port, 10, 16)
	if err != nil || p == 0 {
		return nil, errors.New("上游代理地址端口无效")
	}
	canonPort := strconv.FormatUint(p, 10)
	if port != canonPort {
		return nil, errors.New("上游代理地址端口格式无效")
	}
	safeAddr := scheme + "://" + net.JoinHostPort(host, canonPort)
	if isNonCanonicalNumericIPv4(host) {
		return nil, fmt.Errorf("上游代理地址 %s 包含非规范数字 IP 主机名", safeAddr)
	}
	if (scheme == "socks5" || scheme == "socks5h") && u.User != nil {
		user := u.User.Username()
		pass, _ := u.User.Password()
		if len(user) == 0 || len(user) > 255 || len(pass) == 0 || len(pass) > 255 {
			return nil, fmt.Errorf("上游代理地址 %s 的 SOCKS5 用户名和密码长度均须为 1-255 字节", safeAddr)
		}
	}
	u.Scheme = scheme
	u.Host = net.JoinHostPort(host, canonPort)
	u.Path = ""
	for _, self := range avoidListen {
		if sameListenAddr(u.Host, self) {
			return nil, fmt.Errorf("上游代理地址 %s 与本机监听地址 %s 冲突（会造成回环）", u.Host, self)
		}
	}
	return u, nil
}

// isNonCanonicalNumericIPv4 识别 127.1、2130706433、0x7f000001、0177.0.0.1 等 inet_aton 形式，
// 防止绕过本机回环自检。合法的标准点分十进制 IPv4/IPv6 会先通过 netip.ParseAddr 放行。
func isNonCanonicalNumericIPv4(host string) bool {
	if _, err := netip.ParseAddr(host); err == nil {
		return false
	}
	trimmed := strings.TrimSuffix(host, ".")
	if trimmed == "" {
		return true
	}
	parts := strings.Split(trimmed, ".")
	for _, part := range parts {
		if part == "" {
			return false
		}
		if _, err := strconv.ParseUint(part, 0, 32); err != nil {
			return false
		}
	}
	return true
}

var (
	interfaceAddrs = net.InterfaceAddrs
	lookupHostIPs  = func(ctx context.Context, host string) ([]netip.Addr, error) {
		return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	}
)

func sameListenAddr(proxyAddr, listenAddr string) bool {
	ha, pa, erra := net.SplitHostPort(strings.TrimSpace(proxyAddr))
	hb, pb, errb := net.SplitHostPort(strings.TrimSpace(listenAddr))
	if erra != nil || errb != nil {
		return false
	}
	p1, e1 := strconv.ParseUint(pa, 10, 16)
	p2, e2 := strconv.ParseUint(pb, 10, 16)
	if e1 != nil || e2 != nil || p1 == 0 || p1 != p2 {
		return false
	}
	na := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(ha)), ".")
	nb := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(hb)), ".")
	if na == nb {
		return true
	}
	if ipa, err1 := parseCanonicalIP(ha); err1 == nil {
		if ipb, err2 := parseCanonicalIP(hb); err2 == nil && ipa == ipb {
			return true
		}
		if isUnspecifiedHost(hb) && (ipa.IsLoopback() || matchesLocalInterface(ipa)) {
			return true
		}
	}
	return isLoopbackHost(ha) && (isLoopbackHost(hb) || isUnspecifiedHost(hb))
}

func checkPeerNotSelf(ctx context.Context, conn net.Conn, avoid []string) error {
	if len(avoid) == 0 || conn == nil || conn.RemoteAddr() == nil {
		return nil
	}
	peer := conn.RemoteAddr().String()
	peerHost, peerPortStr, peerErr := net.SplitHostPort(strings.TrimSpace(peer))
	peerIP, peerIPErr := parseCanonicalIP(peerHost)
	peerPort, peerPortErr := strconv.ParseUint(peerPortStr, 10, 16)
	for _, self := range avoid {
		if sameListenAddr(peer, self) {
			_ = conn.Close()
			return fmt.Errorf("上游代理实际连接地址 %s 与本机监听地址 %s 冲突（会造成回环）", peer, self)
		}
		if peerErr != nil || peerIPErr != nil || peerPortErr != nil || peerPort == 0 {
			continue
		}
		selfHost, selfPortStr, err := net.SplitHostPort(strings.TrimSpace(self))
		if err != nil {
			continue
		}
		selfPort, err := strconv.ParseUint(selfPortStr, 10, 16)
		if err != nil || selfPort != peerPort {
			continue
		}
		if isUnspecifiedHost(selfHost) || isLoopbackHost(selfHost) {
			continue
		}
		if _, err := parseCanonicalIP(selfHost); err == nil {
			continue
		}
		// 本机监听使用主机名绑定且端口与代理实际对端一致时，解析监听主机名防 IP 别名自回环。
		lookupCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
		ips, lerr := lookupHostIPs(lookupCtx, selfHost)
		cancel()
		if lerr != nil {
			continue
		}
		for _, ip := range ips {
			if ip.WithZone("").Unmap() == peerIP {
				_ = conn.Close()
				return fmt.Errorf("上游代理实际连接地址 %s 与本机监听地址 %s 冲突（会造成回环）", peer, self)
			}
		}
	}
	return nil
}

func isUnspecifiedHost(h string) bool {
	h = strings.TrimSpace(h)
	if h == "" {
		return true
	}
	if addr, err := parseCanonicalIP(h); err == nil {
		return addr.IsUnspecified()
	}
	return false
}

// matchesLocalInterface 检查代理目标 IP 是否命中本机任意网卡地址。
// Go 的 net.Listen("tcp", "0.0.0.0:port") 等通配符监听在双栈主机上可同时接管 IPv4/IPv6，
// 因此不对 0.0.0.0 做 IPv4-only 假设。
func matchesLocalInterface(proxyIP netip.Addr) bool {
	addrs, err := interfaceAddrs()
	if err != nil {
		return false
	}
	for _, a := range addrs {
		var ip net.IP
		switch v := a.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		}
		if ip == nil {
			continue
		}
		if localIP, ok := netip.AddrFromSlice(ip); ok && localIP.Unmap() == proxyIP {
			return true
		}
	}
	return false
}

func parseCanonicalIP(h string) (netip.Addr, error) {
	addr, err := netip.ParseAddr(strings.TrimSpace(h))
	if err != nil {
		return netip.Addr{}, err
	}
	return addr.WithZone("").Unmap(), nil
}

func isLoopbackHost(h string) bool {
	h = strings.TrimSpace(h)
	if h == "" {
		return false
	}
	// 先解析 IP 字面量（含带区域标识的 IPv6），避免 [fe80::1%eth0.localhost] 命中 .localhost 后缀。
	if addr, err := parseCanonicalIP(h); err == nil {
		return addr.IsLoopback() || addr.IsUnspecified()
	}
	if strings.Contains(h, "%") {
		return false
	}
	h = strings.TrimSuffix(strings.ToLower(h), ".")
	return h == "localhost" || strings.HasSuffix(h, ".localhost")
}

type dialBudgetKey struct{}

// dialBudget 在不取消 req.Context() 的前提下把主代理的预建连预算穿透给 http.Transport 的
// DialContext/DialTLSContext（不受 net/http context.WithoutCancel 清除 deadline 的影响）。
// 一旦 GotConn 触发即置 active=false，避免后续 HTTP/2 GOAWAY 重连继承过期截止时间。
type dialBudget struct {
	deadline time.Time
	active   atomic.Bool
}

func withDialBudget(ctx context.Context, b *dialBudget) context.Context {
	return context.WithValue(ctx, dialBudgetKey{}, b)
}

func dialBudgetFromContext(ctx context.Context) (time.Time, bool) {
	if ctx == nil {
		return time.Time{}, false
	}
	b, ok := ctx.Value(dialBudgetKey{}).(*dialBudget)
	if !ok || b == nil || !b.active.Load() || b.deadline.IsZero() {
		return time.Time{}, false
	}
	return b.deadline, true
}

// Parsed 保存已完成校验的主/备上游代理配置与本机监听避让地址，便于单次解析后复用。
type Parsed struct {
	Primary          *url.URL
	Fallback         *url.URL
	avoid            []string
	handshakeTimeout time.Duration
}

func (p Parsed) timeout() time.Duration {
	if p.handshakeTimeout > 0 {
		return p.handshakeTimeout
	}
	return defaultHandshakeTimeout
}

// Parse 校验主/备上游代理配置组合并返回可复用的 Parsed 对象。
// 禁止仅配置备用代理而不配置主代理（否则会优先直连）。
func Parse(cfg Config, avoidListen ...string) (Parsed, error) {
	primaryURL, err := ParseProxyURL(cfg.Primary, avoidListen...)
	if err != nil {
		return Parsed{}, fmt.Errorf("主上游代理：%w", err)
	}
	fallbackURL, err := ParseProxyURL(cfg.Fallback, avoidListen...)
	if err != nil {
		return Parsed{}, fmt.Errorf("备用上游代理：%w", err)
	}
	if primaryURL == nil && fallbackURL != nil {
		return Parsed{}, errors.New("配置备用上游代理时必须同时配置主上游代理")
	}
	var avoid []string
	for _, addr := range avoidListen {
		if addr = strings.TrimSpace(addr); addr != "" {
			avoid = append(avoid, addr)
		}
	}
	return Parsed{Primary: primaryURL, Fallback: fallbackURL, avoid: avoid, handshakeTimeout: defaultHandshakeTimeout}, nil
}

// ParseConfig 校验主/备上游代理配置组合。禁止仅配置备用代理而不配置主代理（否则会优先直连）。
func ParseConfig(cfg Config, avoidListen ...string) (primaryURL, fallbackURL *url.URL, err error) {
	p, err := Parse(cfg, avoidListen...)
	if err != nil {
		return nil, nil, err
	}
	return p.Primary, p.Fallback, nil
}

// NewTransport 根据已校验配置构造上游 HTTP RoundTripper。
// 主备代理同时配置时，仅在主通道尚未建立可用连接且未读取/写出请求（拨号/CONNECT/SOCKS5/TLS 失败）时自动回退到备用通道。
func (p Parsed) NewTransport(responseHeaderTimeout time.Duration) http.RoundTripper {
	opts := dialOpts{avoid: p.avoid, handshakeTimeout: p.timeout()}
	withFallback := p.Fallback != nil
	primary := buildHTTPTransport(p.Primary, responseHeaderTimeout, nil, opts, withFallback)
	if !withFallback {
		return primary
	}
	fallback := buildHTTPTransport(p.Fallback, responseHeaderTimeout, nil, opts, true)
	return &fallbackRoundTripper{primary: primary, fallback: fallback, handshakeTimeout: p.timeout()}
}

// NewHTTPClient 构造带统一上游代理的 http.Client。
func (p Parsed) NewHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, Transport: p.NewTransport(timeout)}
}

// NewDialer 构造用于原始 TCP/TLS 隧道（如 proxy.Config.Dial / gateway.Config.Dial）的拨号函数。
func (p Parsed) NewDialer() func(ctx context.Context, network, addr string) (net.Conn, error) {
	opts := dialOpts{avoid: p.avoid, handshakeTimeout: p.timeout()}
	primaryDial := buildDialFunc(p.Primary, nil, opts)
	if p.Fallback == nil {
		return primaryDial
	}
	fallbackDial := buildDialFunc(p.Fallback, nil, opts)
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		pCtx := ctx
		var cancel context.CancelFunc
		if budget := primaryConnectBudget(ctx, p.timeout()); budget > 0 {
			pCtx, cancel = context.WithTimeout(ctx, budget)
			defer cancel()
		}
		conn, err := primaryDial(pCtx, network, addr)
		if err == nil || ctx.Err() != nil {
			return conn, err
		}
		return fallbackDial(ctx, network, addr)
	}
}

// NewTransport 根据 Config 构造上游 HTTP RoundTripper。
func NewTransport(cfg Config, responseHeaderTimeout time.Duration, avoidListen ...string) (http.RoundTripper, error) {
	p, err := Parse(cfg, avoidListen...)
	if err != nil {
		return nil, err
	}
	return p.NewTransport(responseHeaderTimeout), nil
}

// NewHTTPClient 构造带统一上游代理的 http.Client。
func NewHTTPClient(cfg Config, timeout time.Duration, avoidListen ...string) (*http.Client, error) {
	p, err := Parse(cfg, avoidListen...)
	if err != nil {
		return nil, err
	}
	return p.NewHTTPClient(timeout), nil
}

// NewDialer 构造用于原始 TCP/TLS 隧道的拨号函数。
func NewDialer(cfg Config, avoidListen ...string) (func(ctx context.Context, network, addr string) (net.Conn, error), error) {
	p, err := Parse(cfg, avoidListen...)
	if err != nil {
		return nil, err
	}
	return p.NewDialer(), nil
}

type dialOpts struct {
	avoid            []string
	handshakeTimeout time.Duration
}

func (o dialOpts) timeout() time.Duration {
	if o.handshakeTimeout > 0 {
		return o.handshakeTimeout
	}
	return defaultHandshakeTimeout
}

func newBaseHTTPTransport(responseHeaderTimeout time.Duration, opts dialOpts) *http.Transport {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	return &http.Transport{
		Proxy:                 nil,
		DialContext:           boundedTCPDial(dialer, opts, false),
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: responseHeaderTimeout,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   16,
	}
}

func boundedTCPDial(base *net.Dialer, opts dialOpts, checkSelf bool) func(ctx context.Context, network, addr string) (net.Conn, error) {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		dl := handshakeDeadline(ctx, opts.timeout())
		dialCtx, cancel := context.WithDeadline(ctx, dl)
		defer cancel()
		conn, err := base.DialContext(dialCtx, network, addr)
		if err != nil {
			return nil, err
		}
		if checkSelf {
			if err := checkPeerNotSelf(dialCtx, conn, opts.avoid); err != nil {
				return nil, err
			}
		}
		return conn, nil
	}
}

func cloneTargetTLSConfig(tr *http.Transport, addr string) (*tls.Config, error) {
	var cfg *tls.Config
	if tr.TLSClientConfig != nil {
		cfg = tr.TLSClientConfig.Clone()
	} else {
		cfg = &tls.Config{}
	}
	if cfg.ServerName == "" {
		host, _, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		cfg.ServerName = host
	}
	// 严格以 http.Transport 初始化后的 HTTP/2 状态为准：当 HTTP/2 未启用
	// （如 GODEBUG=http2client=0 或显式清空 TLSNextProto）时移除 "h2"，避免协商错协议。
	if tr.TLSNextProto["h2"] == nil && len(cfg.NextProtos) > 0 {
		filtered := make([]string, 0, len(cfg.NextProtos))
		for _, p := range cfg.NextProtos {
			if p != "h2" {
				filtered = append(filtered, p)
			}
		}
		cfg.NextProtos = filtered
	}
	return cfg, nil
}

func cloneProxyTLSConfig(base *tls.Config, serverName string) *tls.Config {
	var cfg *tls.Config
	if base != nil {
		cfg = base.Clone()
	} else {
		cfg = &tls.Config{}
	}
	if cfg.ServerName == "" {
		cfg.ServerName = serverName
	}
	return cfg
}

func attachBoundedTLSDialer(tr *http.Transport, dialTunnel func(ctx context.Context, network, addr string) (net.Conn, error), opts dialOpts, trackWrites bool) {
	tr.DialTLSContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		dl := handshakeDeadline(ctx, opts.timeout())
		hsCtx, cancel := context.WithDeadline(ctx, dl)
		defer cancel()
		conn, err := dialTunnel(hsCtx, network, addr)
		if err != nil {
			return nil, err
		}
		var rawCounter *writeCountingConn
		tlsUnder := conn
		if trackWrites {
			rawCounter = &writeCountingConn{Conn: conn, gated: true}
			tlsUnder = rawCounter
		}
		tlsCfg, err := cloneTargetTLSConfig(tr, addr)
		if err != nil {
			conn.Close()
			return nil, err
		}
		tc := tls.Client(tlsUnder, tlsCfg)
		if err := tc.HandshakeContext(hsCtx); err != nil {
			conn.Close()
			return nil, err
		}
		// HTTP/2 必须返回原 *tls.Conn 以触发 http.Transport 的 TLSNextProto["h2"] 升级，
		// 且 HTTP/2 由 ClientTrace 逐流判定写头状态，不依赖底层字节计数；
		// HTTP/1.1 包装外层 tlsWriteGateConn，仅在应用层 Write 期间计数，忽略 TLS close_notify 等控制帧。
		if trackWrites && tc.ConnectionState().NegotiatedProtocol != "h2" {
			return &tlsWriteGateConn{Conn: tc, raw: rawCounter}, nil
		}
		return tc, nil
	}
}

type writeCountingConn struct {
	net.Conn
	written    atomic.Int64
	gated      bool
	inAppWrite atomic.Int32
}

func (c *writeCountingConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	if n > 0 && (!c.gated || c.inAppWrite.Load() > 0) {
		c.written.Add(int64(n))
	}
	return n, err
}

// tlsWriteGateConn 仅用于 HTTP/1.1 TLS 连接：把应用层 Write 标记透传给底层 writeCountingConn，
// 并在并发 Close 时先关闭底层连接再交由 tls.Conn.Close，彻底消除 close_notify 控制帧误计入请求字节的窗口。
type tlsWriteGateConn struct {
	*tls.Conn
	raw    *writeCountingConn
	mu     sync.Mutex
	closed bool
}

func (c *tlsWriteGateConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return 0, net.ErrClosed
	}
	c.raw.inAppWrite.Add(1)
	c.mu.Unlock()
	defer c.raw.inAppWrite.Add(-1)
	return c.Conn.Write(p)
}

func (c *tlsWriteGateConn) Close() error {
	c.mu.Lock()
	alreadyClosed := c.closed
	c.closed = true
	inFlight := c.raw.inAppWrite.Load() > 0
	c.mu.Unlock()
	if alreadyClosed {
		return net.ErrClosed
	}
	if inFlight {
		// 存在进行中的 Write（含刚过锁但尚未进入 tls.Conn 内部锁的窗口）时，先关闭底层连接，
		// 既可立即打断阻塞写，也保证后续 tls.Conn.Close() 无法向线缆写出任何 close_notify 字节。
		_ = c.raw.Close()
	}
	return c.Conn.Close()
}

func (c *tlsWriteGateConn) NetConn() net.Conn {
	return c.raw
}

func wrapWriteCountingDial(dial func(ctx context.Context, network, addr string) (net.Conn, error), enable bool) func(ctx context.Context, network, addr string) (net.Conn, error) {
	if !enable {
		return dial
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return &writeCountingConn{Conn: conn}, nil
	}
}

func underlyingWritten(c net.Conn) (int64, bool) {
	for c != nil {
		if wc, ok := c.(*writeCountingConn); ok {
			return wc.written.Load(), true
		}
		if unwrapper, ok := c.(interface{ NetConn() net.Conn }); ok {
			c = unwrapper.NetConn()
			continue
		}
		break
	}
	return 0, false
}

func isH2Conn(c net.Conn) bool {
	for c != nil {
		if cs, ok := c.(interface{ ConnectionState() tls.ConnectionState }); ok {
			return cs.ConnectionState().NegotiatedProtocol == "h2"
		}
		if unwrapper, ok := c.(interface{ NetConn() net.Conn }); ok {
			c = unwrapper.NetConn()
			continue
		}
		break
	}
	return false
}

func buildHTTPTransport(proxyURL *url.URL, responseHeaderTimeout time.Duration, proxyTLSConfig *tls.Config, opts dialOpts, trackWrites bool) http.RoundTripper {
	if proxyURL == nil {
		tr := newBaseHTTPTransport(responseHeaderTimeout, opts)
		baseDial := tr.DialContext
		tr.DialContext = wrapWriteCountingDial(baseDial, trackWrites)
		attachBoundedTLSDialer(tr, baseDial, opts, trackWrites)
		return tr
	}
	switch proxyURL.Scheme {
	case "socks5", "socks5h":
		// 对 socks5/socks5h 使用有界握手的自定义 DialContext 与 DialTLSContext，避免 Go 标准库
		// http.ProxyURL 在静默 SOCKS5 代理上脱离请求取消信号导致 goroutine 和连接泄漏。
		tr := newBaseHTTPTransport(responseHeaderTimeout, opts)
		rawTunnel := buildDialFunc(proxyURL, proxyTLSConfig, opts)
		tr.DialContext = wrapWriteCountingDial(rawTunnel, trackWrites)
		attachBoundedTLSDialer(tr, rawTunnel, opts, trackWrites)
		return tr
	case "http", "https":
		// 对 https 目标改由自定义 DialTLSContext 完成有界 HTTP CONNECT 隧道与内层 TLS（保留 HTTP/2 ALPN），
		// 避免标准库硬编码 1 分钟 CONNECT 超时阻塞回退；对明文 http 目标仍由标准库经 http.ProxyURL
		// 发送 absolute-URI 代理请求，并在建连阶段校验真实对端防 DNS 别名自回环。
		httpTr := newBaseHTTPTransport(responseHeaderTimeout, opts)
		plainDial := boundedTCPDial(&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}, opts, true)
		httpTr.DialContext = wrapWriteCountingDial(plainDial, trackWrites)
		httpTr.Proxy = http.ProxyURL(proxyURL)
		if proxyURL.Scheme == "https" {
			httpTr.ForceAttemptHTTP2 = false
			httpTr.DialTLSContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
				dl := handshakeDeadline(ctx, opts.timeout())
				hsCtx, cancel := context.WithDeadline(ctx, dl)
				defer cancel()
				rawConn, err := plainDial(hsCtx, network, addr)
				if err != nil {
					return nil, err
				}
				var rawCounter *writeCountingConn
				tlsUnder := rawConn
				if trackWrites {
					rawCounter = &writeCountingConn{Conn: rawConn, gated: true}
					tlsUnder = rawCounter
				}
				tlsCfg := cloneProxyTLSConfig(proxyTLSConfig, proxyURL.Hostname())
				tlsCfg.NextProtos = []string{"http/1.1"}
				tc := tls.Client(tlsUnder, tlsCfg)
				if err := tc.HandshakeContext(hsCtx); err != nil {
					rawConn.Close()
					return nil, err
				}
				if trackWrites {
					return &tlsWriteGateConn{Conn: tc, raw: rawCounter}, nil
				}
				return tc, nil
			}
		}
		httpsTr := newBaseHTTPTransport(responseHeaderTimeout, opts)
		rawTunnel := buildDialFunc(proxyURL, proxyTLSConfig, opts)
		httpsTr.DialContext = wrapWriteCountingDial(rawTunnel, trackWrites)
		attachBoundedTLSDialer(httpsTr, rawTunnel, opts, trackWrites)
		return &httpProxyTransport{httpTr: httpTr, httpsTr: httpsTr}
	default:
		return newBaseHTTPTransport(responseHeaderTimeout, opts)
	}
}

type httpProxyTransport struct {
	httpTr  *http.Transport
	httpsTr *http.Transport
}

func (t *httpProxyTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL != nil && strings.EqualFold(req.URL.Scheme, "https") {
		return t.httpsTr.RoundTrip(req)
	}
	return t.httpTr.RoundTrip(req)
}

func (t *httpProxyTransport) CloseIdleConnections() {
	t.httpTr.CloseIdleConnections()
	t.httpsTr.CloseIdleConnections()
}

// fallbackRoundTripper 仅在主通道尚未建立可用连接且未读取/写出任何请求字节前（拨号、代理 CONNECT/SOCKS5、TLS 握手失败）
// 自动回退到备用通道；一旦连接已建立或已有字节写出，绝不重放到备用通道。
// 主通道预建连预算只作用于 DialContext/DialTLSContext，不取消调用方的 req.Context()，
// 避免与 GotConn 产生 TOCTOU 竞态或截断正常长流式响应。
type fallbackRoundTripper struct {
	primary          http.RoundTripper
	fallback         http.RoundTripper
	handshakeTimeout time.Duration
}

func (rt *fallbackRoundTripper) CloseIdleConnections() {
	type idleCloser interface{ CloseIdleConnections() }
	if c, ok := rt.primary.(idleCloser); ok {
		c.CloseIdleConnections()
	}
	if c, ok := rt.fallback.(idleCloser); ok {
		c.CloseIdleConnections()
	}
}

// attemptWriteTracker 精确追踪单条通道（主代理或备用代理）在一次 RoundTrip 中是否已有请求字节写出：
//   - HTTP/2 按 ClientTrace 逐流判定写头状态，避免受同一复用连接上其他并发流写字节影响；
//   - HTTP/1.1 按底层 writeCountingConn 实际线缆字节增量判定，避免缓冲写头回调（WroteHeaderField）
//     在真正 Flush 失败（0 字节写出）时误判为已写出。
type attemptWriteTracker struct {
	mu             sync.Mutex
	gotConn        bool
	wrote          bool
	everWrote      bool
	lastReused     bool
	lastIsH2       bool
	lastConn       net.Conn
	lastWritten    int64
	hasLastWritten bool
	budget         *dialBudget
}

func (t *attemptWriteTracker) checkH1WireWriteLocked() {
	if !t.lastIsH2 && t.lastConn != nil && t.hasLastWritten {
		if cur, ok := underlyingWritten(t.lastConn); ok && cur > t.lastWritten {
			t.everWrote = true
		}
	}
}

func (t *attemptWriteTracker) trace() *httptrace.ClientTrace {
	return &httptrace.ClientTrace{
		GetConn: func(string) {
			t.mu.Lock()
			t.checkH1WireWriteLocked()
			// 仅当上一轮命中连接池里的陈旧复用连接且确认当前请求未写出（HTTP/1.1 零字节写出，
			// HTTP/2 未进入流写头阶段），才允许在 http.Transport 内部淘汰重试新拨号失败后继续回退；
			// 若已有字节写出（含携带 Idempotency-Key 被 stdlib 重试的 POST），绝不回退重放。
			if t.lastReused && !t.everWrote && (t.lastIsH2 || t.hasLastWritten) {
				t.gotConn = false
				t.wrote = false
				t.lastReused = false
				t.lastIsH2 = false
				t.lastConn = nil
				t.hasLastWritten = false
				if t.budget != nil {
					t.budget.active.Store(true)
				}
			}
			t.mu.Unlock()
		},
		GotConn: func(info httptrace.GotConnInfo) {
			t.mu.Lock()
			t.gotConn = true
			t.lastReused = info.Reused
			t.lastIsH2 = isH2Conn(info.Conn)
			t.lastConn = info.Conn
			if t.lastIsH2 {
				t.lastWritten, t.hasLastWritten = 0, false
			} else {
				t.lastWritten, t.hasLastWritten = underlyingWritten(info.Conn)
			}
			if t.budget != nil {
				t.budget.active.Store(false)
			}
			t.mu.Unlock()
		},
		WroteHeaderField: func(string, []string) {
			t.mu.Lock()
			if t.lastIsH2 {
				t.everWrote = true
				t.wrote = true
			}
			t.mu.Unlock()
		},
		WroteHeaders: func() {
			t.mu.Lock()
			if t.lastIsH2 {
				t.everWrote = true
				t.wrote = true
			}
			t.mu.Unlock()
		},
		WroteRequest: func(info httptrace.WroteRequestInfo) {
			t.mu.Lock()
			if t.lastIsH2 {
				t.everWrote = true
				t.wrote = true
			} else if info.Err == nil {
				t.wrote = true
			}
			t.mu.Unlock()
		},
	}
}

func (t *attemptWriteTracker) wroteAnyBytes() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.checkH1WireWriteLocked()
	return t.everWrote || (t.lastIsH2 && t.wrote) || (!t.hasLastWritten && t.wrote)
}

func (t *attemptWriteTracker) disqualifiedForFallback() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.checkH1WireWriteLocked()
	// 复用连接在 GotConn 后立即收到服务端空闲关闭（errServerClosedIdle / GOAWAY）且确认零字节写出时，
	// Go 可能不触发第二次 GetConn 直接返回错误；此时仍可安全回退到备用通道。
	staleUntouched := t.lastReused && !t.everWrote && ((t.lastIsH2 && !t.wrote) || (!t.lastIsH2 && t.hasLastWritten))
	return t.everWrote || (!staleUntouched && (t.gotConn || t.wrote))
}

func (rt *fallbackRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	origCtx := req.Context()
	var budget *dialBudget
	if d := primaryConnectBudget(origCtx, rt.handshakeTimeout); d > 0 {
		budget = &dialBudget{deadline: time.Now().Add(d)}
		budget.active.Store(true)
	}
	primaryTracker := &attemptWriteTracker{budget: budget}

	pCtx := httptrace.WithClientTrace(origCtx, primaryTracker.trace())
	if budget != nil {
		pCtx = withDialBudget(pCtx, budget)
	}
	req1 := req.Clone(pCtx)
	req1.Trailer = req.Trailer
	var bodyGuard *unreadBodyGuard
	if req.Body != nil && req.Body != http.NoBody && req.GetBody == nil {
		// 对不可重建的流式请求体（如 /gateway/v1/tunnel 的 io.PipeReader），暂缓 transport
		// 在建连失败或复用连接 GOAWAY/空闲淘汰时的自动 Close；仅在底层管道完全未读且未写出时允许重绕。
		bodyGuard = &unreadBodyGuard{rc: req.Body}
		req1.Body = bodyGuard.newAttempt()
		req1.GetBody = func() (io.ReadCloser, error) {
			if primaryTracker.wroteAnyBytes() || !bodyGuard.canReuse() {
				return nil, errors.New("upstream: request body cannot be rewound")
			}
			return bodyGuard.newAttempt(), nil
		}
	}

	resp, err := rt.primary.RoundTrip(req1)
	if err == nil {
		if bodyGuard != nil {
			bodyGuard.release()
		}
		return resp, nil
	}
	if origCtx.Err() != nil || primaryTracker.disqualifiedForFallback() {
		if bodyGuard != nil {
			bodyGuard.release()
		}
		return nil, err
	}

	fbCtx := origCtx
	var fallbackTracker *attemptWriteTracker
	if bodyGuard != nil {
		fallbackTracker = &attemptWriteTracker{}
		fbCtx = httptrace.WithClientTrace(origCtx, fallbackTracker.trace())
	}
	req2 := req.Clone(fbCtx)
	req2.Trailer = req.Trailer
	if req.Body != nil && req.Body != http.NoBody {
		if bodyGuard != nil {
			if !bodyGuard.canReuse() {
				bodyGuard.release()
				return nil, err
			}
			req2.Body = bodyGuard.newAttempt()
			req2.GetBody = func() (io.ReadCloser, error) {
				if fallbackTracker.wroteAnyBytes() || !bodyGuard.canReuse() {
					return nil, errors.New("upstream: request body cannot be rewound")
				}
				return bodyGuard.newAttempt(), nil
			}
		} else {
			body, berr := req.GetBody()
			if berr != nil {
				return nil, err
			}
			req2.Body = body
		}
	}
	resp2, err2 := rt.fallback.RoundTrip(req2)
	if bodyGuard != nil {
		bodyGuard.release()
	}
	return resp2, err2
}

func primaryConnectBudget(ctx context.Context, handshakeTimeout time.Duration) time.Duration {
	if handshakeTimeout <= 0 {
		handshakeTimeout = defaultHandshakeTimeout
	}
	budget := handshakeTimeout / 2
	if dl, ok := ctx.Deadline(); ok {
		rem := time.Until(dl)
		if rem <= 0 {
			return 0
		}
		half := rem / 2
		if half <= 0 {
			half = rem
		}
		if budget <= 0 || half < budget {
			budget = half
		}
	}
	return budget
}

// unreadBodyGuard 包装不可重建的请求体：在尚未读取任何字节前按尝试隔离 Close，
// 允许预写建连失败或复用 HTTP/2 连接 GOAWAY 重试时无损复用底层 ReadCloser；
// 仅追踪最新活跃尝试（active），避免旧尝试的关闭状态在双工重试成功后误关活跃上传管道。
type unreadBodyGuard struct {
	rc          io.ReadCloser
	mu          sync.Mutex
	active      *guardAttempt
	readStarted bool
	passthrough bool
	closed      bool
}

type guardAttempt struct {
	g      *unreadBodyGuard
	closed atomic.Bool
}

func (g *unreadBodyGuard) newAttempt() io.ReadCloser {
	g.mu.Lock()
	a := &guardAttempt{g: g}
	g.active = a
	g.mu.Unlock()
	return a
}

func (a *guardAttempt) Read(p []byte) (int, error) {
	if a.closed.Load() {
		return 0, io.ErrClosedPipe
	}
	a.g.mu.Lock()
	if a.g.closed || a.closed.Load() || a.g.active != a {
		a.g.mu.Unlock()
		return 0, io.ErrClosedPipe
	}
	a.g.readStarted = true
	a.g.mu.Unlock()
	return a.g.rc.Read(p)
}

func (a *guardAttempt) Close() error {
	if !a.closed.CompareAndSwap(false, true) {
		return nil
	}
	a.g.mu.Lock()
	if a.g.active != a {
		a.g.mu.Unlock()
		return nil
	}
	if !a.g.passthrough && !a.g.readStarted {
		a.g.mu.Unlock()
		return nil
	}
	if a.g.closed {
		a.g.mu.Unlock()
		return nil
	}
	a.g.closed = true
	a.g.mu.Unlock()
	return a.g.rc.Close()
}

func (g *unreadBodyGuard) release() {
	g.mu.Lock()
	g.passthrough = true
	needClose := g.active != nil && g.active.closed.Load() && !g.closed
	if needClose {
		g.closed = true
	}
	g.mu.Unlock()
	if needClose {
		_ = g.rc.Close()
	}
}

func (g *unreadBodyGuard) canReuse() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return !g.readStarted && !g.closed
}

func handshakeDeadline(ctx context.Context, handshakeTimeout time.Duration) time.Time {
	if handshakeTimeout <= 0 {
		handshakeTimeout = defaultHandshakeTimeout
	}
	dl := time.Now().Add(handshakeTimeout)
	if ctxDL, ok := ctx.Deadline(); ok && ctxDL.Before(dl) {
		dl = ctxDL
	}
	if hintDL, ok := dialBudgetFromContext(ctx); ok && hintDL.Before(dl) {
		dl = hintDL
	}
	return dl
}

func buildDialFunc(proxyURL *url.URL, proxyTLSConfig *tls.Config, opts dialOpts) func(ctx context.Context, network, addr string) (net.Conn, error) {
	base := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	if proxyURL == nil {
		return boundedTCPDial(base, opts, false)
	}
	switch proxyURL.Scheme {
	case "http", "https":
		return func(ctx context.Context, network, addr string) (net.Conn, error) {
			if !strings.HasPrefix(network, "tcp") {
				return nil, fmt.Errorf("HTTP 代理不支持网络类型 %q", network)
			}
			return dialHTTPConnect(ctx, base, proxyURL, proxyTLSConfig, opts, addr)
		}
	case "socks5", "socks5h":
		return func(ctx context.Context, network, addr string) (net.Conn, error) {
			if !strings.HasPrefix(network, "tcp") {
				return nil, fmt.Errorf("SOCKS5 代理不支持网络类型 %q", network)
			}
			return dialSOCKS5(ctx, base, proxyURL, opts, addr)
		}
	default:
		return func(context.Context, string, string) (net.Conn, error) {
			return nil, fmt.Errorf("不支持的上游代理协议 %q", proxyURL.Scheme)
		}
	}
}

func normalizeTargetAddr(targetAddr string) (host string, port uint16, canonical string, err error) {
	for i := 0; i < len(targetAddr); i++ {
		b := targetAddr[i]
		if b <= 0x20 || b >= 0x7f || b == '/' || b == '?' || b == '#' || b == '@' || b == '\\' {
			return "", 0, "", fmt.Errorf("无效的目标地址 %q", targetAddr)
		}
	}
	host, portStr, err := net.SplitHostPort(targetAddr)
	if err != nil || host == "" {
		return "", 0, "", fmt.Errorf("无效的目标地址 %q", targetAddr)
	}
	p, err := strconv.ParseUint(portStr, 10, 16)
	if err != nil || p == 0 {
		return "", 0, "", fmt.Errorf("无效的目标端口 %q", portStr)
	}
	canonPort := strconv.FormatUint(p, 10)
	return host, uint16(p), net.JoinHostPort(host, canonPort), nil
}

func dialHTTPConnect(ctx context.Context, base *net.Dialer, proxyURL *url.URL, proxyTLSConfig *tls.Config, opts dialOpts, targetAddr string) (net.Conn, error) {
	_, _, canonicalTarget, err := normalizeTargetAddr(targetAddr)
	if err != nil {
		return nil, err
	}
	dl := handshakeDeadline(ctx, opts.timeout())
	hsCtx, cancel := context.WithDeadline(ctx, dl)
	defer cancel()
	rawConn, err := base.DialContext(hsCtx, "tcp", proxyURL.Host)
	if err != nil {
		return nil, err
	}
	if err := checkPeerNotSelf(hsCtx, rawConn, opts.avoid); err != nil {
		return nil, err
	}
	conn := rawConn
	_ = conn.SetDeadline(dl)
	if proxyURL.Scheme == "https" {
		tlsCfg := cloneProxyTLSConfig(proxyTLSConfig, proxyURL.Hostname())
		tlsCfg.NextProtos = []string{"http/1.1"}
		tc := tls.Client(rawConn, tlsCfg)
		if err := tc.HandshakeContext(hsCtx); err != nil {
			rawConn.Close()
			return nil, err
		}
		conn = tc
		_ = conn.SetDeadline(dl)
	}
	stopCancel := context.AfterFunc(hsCtx, func() { _ = conn.SetDeadline(time.Now()) })
	var reqBuf strings.Builder
	fmt.Fprintf(&reqBuf, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n", canonicalTarget, canonicalTarget)
	if proxyURL.User != nil {
		u := proxyURL.User.Username()
		p, _ := proxyURL.User.Password()
		cred := base64.StdEncoding.EncodeToString([]byte(u + ":" + p))
		fmt.Fprintf(&reqBuf, "Proxy-Authorization: Basic %s\r\n", cred)
	}
	reqBuf.WriteString("\r\n")
	if _, err := io.WriteString(conn, reqBuf.String()); err != nil {
		stopCancel()
		conn.Close()
		if hsCtx.Err() != nil {
			return nil, hsCtx.Err()
		}
		return nil, err
	}
	br := bufio.NewReader(io.LimitReader(conn, maxConnectResponseBytes))
	connectReq := &http.Request{Method: http.MethodConnect}
	var resp *http.Response
	for interim := 0; ; interim++ {
		resp, err = http.ReadResponse(br, connectReq)
		if err != nil {
			break
		}
		if resp.StatusCode >= 100 && resp.StatusCode <= 199 && resp.StatusCode != http.StatusSwitchingProtocols {
			if interim >= maxInterimResponses {
				err = errors.New("上游代理返回过多 1xx 临时响应")
				break
			}
			continue
		}
		break
	}
	if !stopCancel() || hsCtx.Err() != nil {
		conn.Close()
		if hsCtx.Err() != nil {
			return nil, hsCtx.Err()
		}
		return nil, context.DeadlineExceeded
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		conn.Close()
		return nil, fmt.Errorf("上游代理 CONNECT %s 失败：HTTP %d", canonicalTarget, resp.StatusCode)
	}
	_ = conn.SetDeadline(time.Time{})
	if n := br.Buffered(); n > 0 {
		head, _ := br.Peek(n)
		buf := append([]byte(nil), head...)
		return newBufferedConn(conn, buf), nil
	}
	return conn, nil
}

// dialSOCKS5 实现最小 RFC 1928 / RFC 1929 SOCKS5 TCP CONNECT（零外部依赖）。
// 非 IP 目标统一发送 ATYP=0x03 域名交由代理端远端解析，避免本地 DNS 泄漏。
func dialSOCKS5(ctx context.Context, base *net.Dialer, proxyURL *url.URL, opts dialOpts, targetAddr string) (net.Conn, error) {
	host, portNum, _, err := normalizeTargetAddr(targetAddr)
	if err != nil {
		return nil, err
	}
	var user, pass string
	if proxyURL.User != nil {
		user = proxyURL.User.Username()
		pass, _ = proxyURL.User.Password()
		if len(user) == 0 || len(user) > 255 || len(pass) == 0 || len(pass) > 255 {
			return nil, errors.New("SOCKS5 用户名和密码长度均须为 1-255 字节")
		}
	}
	dl := handshakeDeadline(ctx, opts.timeout())
	hsCtx, cancel := context.WithDeadline(ctx, dl)
	defer cancel()
	conn, err := base.DialContext(hsCtx, "tcp", proxyURL.Host)
	if err != nil {
		return nil, err
	}
	if err := checkPeerNotSelf(hsCtx, conn, opts.avoid); err != nil {
		return nil, err
	}
	_ = conn.SetDeadline(dl)
	stopCancel := context.AfterFunc(hsCtx, func() { _ = conn.SetDeadline(time.Now()) })
	fail := func(err error) (net.Conn, error) {
		stopCancel()
		conn.Close()
		if hsCtx.Err() != nil {
			return nil, hsCtx.Err()
		}
		return nil, err
	}

	// 1. 认证协商
	methods := []byte{0x00}
	if proxyURL.User != nil {
		methods = append(methods, 0x02)
	}
	greeting := append([]byte{0x05, byte(len(methods))}, methods...)
	if _, err := conn.Write(greeting); err != nil {
		return fail(err)
	}
	var mresp [2]byte
	if _, err := io.ReadFull(conn, mresp[:]); err != nil {
		return fail(err)
	}
	if mresp[0] != 0x05 {
		return fail(fmt.Errorf("SOCKS5 响应版本异常：%d", mresp[0]))
	}
	switch mresp[1] {
	case 0x00:
	case 0x02:
		if proxyURL.User == nil {
			return fail(errors.New("SOCKS5 代理要求用户名密码认证但未提供凭据"))
		}
		auth := make([]byte, 0, 3+len(user)+len(pass))
		auth = append(auth, 0x01, byte(len(user)))
		auth = append(auth, user...)
		auth = append(auth, byte(len(pass)))
		auth = append(auth, pass...)
		if _, err := conn.Write(auth); err != nil {
			return fail(err)
		}
		var aresp [2]byte
		if _, err := io.ReadFull(conn, aresp[:]); err != nil {
			return fail(err)
		}
		if aresp[0] != 0x01 || aresp[1] != 0x00 {
			return fail(errors.New("SOCKS5 认证失败"))
		}
	default:
		return fail(fmt.Errorf("SOCKS5 代理拒绝认证方式：0x%02x", mresp[1]))
	}

	// 2. CONNECT 请求
	req := []byte{0x05, 0x01, 0x00}
	if ip := net.ParseIP(host); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			req = append(req, 0x01)
			req = append(req, ip4...)
		} else {
			req = append(req, 0x04)
			req = append(req, ip.To16()...)
		}
	} else {
		if len(host) > 255 {
			return fail(errors.New("SOCKS5 目标域名过长"))
		}
		req = append(req, 0x03, byte(len(host)))
		req = append(req, host...)
	}
	var pbuf [2]byte
	binary.BigEndian.PutUint16(pbuf[:], portNum)
	req = append(req, pbuf[:]...)
	if _, err := conn.Write(req); err != nil {
		return fail(err)
	}
	var hdr [4]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		return fail(err)
	}
	if hdr[0] != 0x05 || hdr[1] != 0x00 || hdr[2] != 0x00 {
		return fail(fmt.Errorf("SOCKS5 CONNECT 失败：ver=0x%02x code=0x%02x rsv=0x%02x", hdr[0], hdr[1], hdr[2]))
	}
	var skip int
	switch hdr[3] {
	case 0x01:
		skip = 4 + 2
	case 0x04:
		skip = 16 + 2
	case 0x03:
		var l [1]byte
		if _, err := io.ReadFull(conn, l[:]); err != nil {
			return fail(err)
		}
		skip = int(l[0]) + 2
	default:
		return fail(fmt.Errorf("SOCKS5 未知地址类型：0x%02x", hdr[3]))
	}
	if _, err := io.CopyN(io.Discard, conn, int64(skip)); err != nil {
		return fail(err)
	}
	if !stopCancel() || hsCtx.Err() != nil {
		conn.Close()
		if hsCtx.Err() != nil {
			return nil, hsCtx.Err()
		}
		return nil, context.DeadlineExceeded
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, nil
}

type closeWriter interface {
	CloseWrite() error
}

func newBufferedConn(conn net.Conn, head []byte) net.Conn {
	bc := &bufferedConn{Conn: conn, r: io.MultiReader(bytes.NewReader(head), conn)}
	if cw, ok := conn.(closeWriter); ok {
		return &bufferedCloseWriteConn{bufferedConn: bc, cw: cw}
	}
	return bc
}

type bufferedConn struct {
	net.Conn
	rmu sync.Mutex
	r   io.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	c.rmu.Lock()
	defer c.rmu.Unlock()
	return c.r.Read(p)
}

type bufferedCloseWriteConn struct {
	*bufferedConn
	cw closeWriter
}

func (c *bufferedCloseWriteConn) CloseWrite() error { return c.cw.CloseWrite() }
