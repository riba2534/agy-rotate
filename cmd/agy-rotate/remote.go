package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/deploy"
	"github.com/riba2534/agy-rotate/internal/certs"
	"github.com/riba2534/agy-rotate/internal/client"
	"github.com/riba2534/agy-rotate/internal/upstream"
)

func cmdClient(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("用法：agy-rotate client install|uninstall|status")
	}
	switch args[0] {
	case "install":
		return cmdClientInstall(ctx, args[1:])
	case "uninstall":
		return cmdClientUninstall(ctx)
	case "status":
		return cmdClientStatus(ctx, args[1:])
	default:
		return fmt.Errorf("未知 client 操作 %q", args[0])
	}
}

func cmdClientInstall(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("client install", flag.ContinueOnError)
	server := fs.String("server", strings.TrimRight(os.Getenv("AGY_ROTATE_REMOTE_SERVER"), "/"), "中心网关地址")
	token := fs.String("token", "", "一次性注册 token")
	stdin := fs.Bool("token-stdin", false, "从标准输入读取一次性注册 token")
	name := fs.String("name", "", "机器名称")
	real := fs.String("real", "", "原版 agy 路径")
	dir := fs.String("dir", shimDir(), "shim 安装目录")
	endpoint := fs.Bool("endpoint", false, "终端通过 CLOUD_CODE_URL 接入本地 agent，跳过 CA 安装")
	upstreamProxy := fs.String("upstream-proxy", "", "连接中心网关的上游代理地址（写入客户端配置，支持 http/https/socks5/socks5h，direct 表示直连）")
	fallbackProxy := fs.String("fallback-proxy", "", "连接中心网关的备用上游代理地址（写入客户端配置，direct 清除）")
	if err := fs.Parse(args); err != nil {
		return err
	}
	*server = strings.TrimRight(strings.TrimSpace(*server), "/")
	if *server == "" {
		return errors.New("client install: 需要 --server")
	}
	var persistedUpstream upstream.Config
	if existingCfg, err := client.LoadConfig(); err == nil && sameGatewayServer(existingCfg.Server, *server) {
		persistedUpstream = upstream.Config{Primary: existingCfg.UpstreamProxy, Fallback: existingCfg.FallbackProxy}
	}
	upstreamCfg := resolveUpstreamConfig(persistedUpstream, fs, *upstreamProxy, *fallbackProxy)
	parsedUpstream, err := upstream.Parse(upstreamCfg)
	if err != nil {
		return fmt.Errorf("client install: 上游代理配置无效：%w", err)
	}
	if err := validateGatewayServerURL("client install", *server, parsedUpstream.Primary, parsedUpstream.Fallback); err != nil {
		return err
	}
	hc := remoteHTTPClientFromParsed("client install", parsedUpstream)
	if *stdin {
		b, err := io.ReadAll(io.LimitReader(os.Stdin, 16<<10))
		if err != nil {
			return err
		}
		*token = strings.TrimSpace(string(b))
	}
	if strings.TrimSpace(*token) == "" {
		return errors.New("client install: 需要 --token 或 --token-stdin")
	}
	if *name == "" {
		*name, _ = os.Hostname()
	}
	path := filepath.Join(*dir, "agy")
	realAgy, err := shimRealAgy(path, *real)
	if err != nil {
		return err
	}
	var out struct {
		MachineID    string `json:"machine_id"`
		MachineToken string `json:"machine_token"`
	}
	if err := remoteRegister(ctx, hc, *server, *token, *name, &out); err != nil {
		return err
	}
	if out.MachineID == "" || out.MachineToken == "" {
		return errors.New("client install: 注册响应缺少 machine_id 或 machine_token")
	}
	savedCfg := client.Config{Server: *server, MachineID: out.MachineID, Name: *name}
	if parsedUpstream.Primary != nil {
		savedCfg.UpstreamProxy = parsedUpstream.Primary.String()
		if parsedUpstream.Fallback != nil {
			savedCfg.FallbackProxy = parsedUpstream.Fallback.String()
		}
	}
	if err := client.Save(savedCfg, out.MachineToken); err != nil {
		return err
	}
	mode := "direct"
	if *endpoint {
		mode = deploy.TerminalModeEndpoint
	} else {
		if _, err := certs.LoadOrCreate(client.Dir()); err != nil {
			return err
		}
		if err := prepareClientCABundle(client.Dir()); err != nil {
			fmt.Fprintf(os.Stderr, "警告：无法生成客户端 CA bundle：%v\n", err)
		}
		if err := trustClientCA(filepath.Join(client.Dir(), "ca.pem")); err != nil {
			fmt.Fprintf(os.Stderr, "警告：无法自动信任本机 CA：%v\n请手动信任 %s\n", err, filepath.Join(client.Dir(), "ca.pem"))
		}
	}
	binary, err := os.Executable()
	if err != nil {
		return err
	}
	script, err := deploy.Shim(deploy.ShimParams{RealAgy: realAgy, ProxyAddr: proxyAddr(), TerminalMode: mode, RemoteMode: true, ClientConfigDir: client.Dir(), AgentBinary: binary})
	if err != nil {
		return err
	}
	if _, err := os.Stat(path); err == nil && !isOurShim(path) {
		return fmt.Errorf("%s 已存在且不是 agy-rotate 生成的", path)
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(*dir, 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		return err
	}
	fmt.Printf("已注册机器 %s，配置保存在 %s\n已安装远程 agy shim %s\n", out.MachineID, client.Dir(), path)
	return nil
}

// prepareClientCABundle 为无法写入系统信任库的 macOS 客户端准备一个
// 包含系统根证书和 agy-rotate 本地 CA 的 PEM bundle。shim 只在远程模式
// 下使用它，不影响原版 agy 的其他直接连接。
func prepareClientCABundle(dir string) error {
	ca, err := os.ReadFile(filepath.Join(dir, "ca.pem"))
	if err != nil {
		return err
	}
	paths := []string{
		"/etc/ssl/cert.pem",
		"/etc/ssl/certs/ca-certificates.crt",
		"/etc/pki/tls/certs/ca-bundle.crt",
	}
	var roots []byte
	for _, path := range paths {
		roots, err = os.ReadFile(path)
		if err == nil && len(roots) > 0 {
			break
		}
	}
	if len(roots) == 0 {
		return fmt.Errorf("找不到系统 CA bundle")
	}
	bundle := make([]byte, 0, len(roots)+len(ca)+1)
	bundle = append(bundle, roots...)
	if bundle[len(bundle)-1] != '\n' {
		bundle = append(bundle, '\n')
	}
	bundle = append(bundle, ca...)
	return os.WriteFile(filepath.Join(dir, "ca-bundle.pem"), bundle, 0o600)
}

func remoteRegister(ctx context.Context, hc *http.Client, server, token, name string, out any) error {
	b, _ := json.Marshal(map[string]string{"token": strings.TrimSpace(token), "name": strings.TrimSpace(name)})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(server, "/")+"/gateway/v1/register", bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := hc.Do(req)
	if err != nil {
		return fmt.Errorf("连接中心网关失败：%w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("注册失败：HTTP %d %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("注册响应格式错误：%w", err)
	}
	return nil
}

func cmdClientUninstall(_ context.Context) error {
	path := filepath.Join(shimDir(), "agy")
	if isOurShim(path) {
		if err := os.Remove(path); err != nil {
			return err
		}
		fmt.Println("已删除", path)
	}
	if err := client.Clear(); err != nil {
		return err
	}
	fmt.Println("已清理远程客户端配置")
	return nil
}

func cmdClientStatus(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("client status", flag.ContinueOnError)
	upstreamProxy := fs.String("upstream-proxy", "", "连接中心网关的上游代理地址（支持 http/https/socks5/socks5h，direct 表示直连）")
	fallbackProxy := fs.String("fallback-proxy", "", "连接中心网关的备用上游代理地址（direct 清除）")
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfg, token, err := client.Load()
	if err != nil {
		return fmt.Errorf("读取客户端配置：%w", err)
	}
	upstreamCfg := resolveUpstreamConfig(upstream.Config{Primary: cfg.UpstreamProxy, Fallback: cfg.FallbackProxy}, fs, *upstreamProxy, *fallbackProxy)
	parsedUpstream, err := upstream.Parse(upstreamCfg)
	if err != nil {
		return fmt.Errorf("client status: 上游代理配置无效：%w", err)
	}
	if err := validateGatewayServerURL("client status", cfg.Server, parsedUpstream.Primary, parsedUpstream.Fallback); err != nil {
		return err
	}
	hc := remoteHTTPClientFromParsed("client status", parsedUpstream)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.Server+"/gateway/v1/health", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("中心网关不可用：HTTP %d %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	fmt.Printf("中心：%s\n机器：%s\n状态：%s\n", cfg.Server, cfg.MachineID, strings.TrimSpace(string(raw)))
	return nil
}

func cmdAgent(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("agent", flag.ContinueOnError)
	server := fs.String("server", "", "中心网关地址")
	tokenFile := fs.String("token-file", "", "机器 token 文件")
	session := fs.String("session", "", "会话 ID")
	listen := fs.String("listen", "127.0.0.1:0", "本地监听地址")
	caDir := fs.String("ca-dir", client.Dir(), "本地 CA 和客户端配置目录")
	upstreamProxy := fs.String("upstream-proxy", "", "连接中心网关的上游代理地址（支持 http/https/socks5/socks5h，direct 表示直连）")
	fallbackProxy := fs.String("fallback-proxy", "", "连接中心网关的备用上游代理地址（direct 清除）")
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfg, cfgErr := client.LoadConfig()
	*server = strings.TrimRight(strings.TrimSpace(*server), "/")
	serverExplicit := *server != ""
	var persistedUpstream upstream.Config
	useDefaultToken := false
	if cfgErr == nil {
		if !serverExplicit {
			*server = cfg.Server
			useDefaultToken = true
		} else if sameGatewayServer(*server, cfg.Server) {
			useDefaultToken = true
		}
		if sameGatewayServer(*server, cfg.Server) {
			persistedUpstream = upstream.Config{Primary: cfg.UpstreamProxy, Fallback: cfg.FallbackProxy}
		}
	}
	var token string
	tokenPath := strings.TrimSpace(*tokenFile)
	if tokenPath != "" {
		if b, err := os.ReadFile(tokenPath); err == nil {
			token = strings.TrimSpace(string(b))
		}
	} else if useDefaultToken {
		if b, err := os.ReadFile(client.TokenPath()); err == nil {
			token = strings.TrimSpace(string(b))
		}
	}
	if *server == "" || token == "" {
		if !serverExplicit && cfgErr != nil {
			return fmt.Errorf("读取客户端配置：%w", cfgErr)
		}
		return errors.New("agent: 缺少 server 或 token")
	}
	listenAddr := normalizeAgentListen(*listen)
	upstreamCfg := resolveUpstreamConfig(persistedUpstream, fs, *upstreamProxy, *fallbackProxy)
	parsedUpstream, err := upstream.Parse(upstreamCfg, listenAddr)
	if err != nil {
		return fmt.Errorf("agent: 上游代理配置无效：%w", err)
	}
	if err := validateGatewayServerURL("agent", *server, parsedUpstream.Primary, parsedUpstream.Fallback); err != nil {
		return err
	}
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return err
	}
	lnStarted := false
	defer func() {
		if !lnStarted {
			_ = ln.Close()
		}
	}()
	// 绑定实际端口后把真实监听地址（如 :0 分配端口）纳入自回环避让集合。
	parsedUpstream, err = upstream.Parse(upstreamCfg, listenAddr, ln.Addr().String())
	if err != nil {
		return fmt.Errorf("agent: 上游代理配置无效：%w", err)
	}
	agentHTTP := newAgentHTTPClient(parsedUpstream)
	if *session == "" {
		var err error
		*session, err = client.NewSessionID()
		if err != nil {
			return err
		}
	}
	a, err := client.NewAgent(client.AgentConfig{Server: *server, Token: token, Session: *session, Listen: ln.Addr().String(), CADir: *caDir, HTTP: agentHTTP})
	if err != nil {
		return err
	}
	lnStarted = true
	return a.ServeListener(ctx, ln)
}

func normalizeAgentListen(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "127.0.0.1:0"
	}
	return raw
}

func newAgentHTTPClient(parsed upstream.Parsed) *http.Client {
	var tr http.RoundTripper = &http.Transport{
		Proxy:                 nil,
		ForceAttemptHTTP2:     true,
		ResponseHeaderTimeout: 10 * time.Minute,
		IdleConnTimeout:       90 * time.Second,
	}
	if parsed.Primary != nil {
		tr = parsed.NewTransport(10 * time.Minute)
	}
	return &http.Client{
		Timeout:       0,
		Transport:     tr,
		CheckRedirect: gatewayRedirectPolicy("agent", parsed.Primary, parsed.Fallback),
	}
}

var remoteHTTP = &http.Client{
	Timeout:       60 * time.Second,
	Transport:     &http.Transport{Proxy: nil, ForceAttemptHTTP2: true},
	CheckRedirect: gatewayRedirectPolicy("client", nil, nil),
}

func gatewayRedirectPolicy(cmd string, primary, fallback *url.URL) func(req *http.Request, via []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		for _, prev := range via {
			if strings.EqualFold(prev.URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
				return errors.New("拒绝从 HTTPS 降级重定向到明文 HTTP")
			}
		}
		if err := validateGatewayServerURL(cmd, req.URL.String(), primary, fallback); err != nil {
			return fmt.Errorf("拒绝不安全的网关重定向：%w", err)
		}
		return nil
	}
}

func sameGatewayServer(a, b string) bool {
	ca := canonicalGatewayServer(a)
	return ca != "" && ca == canonicalGatewayServer(b)
}

func canonicalGatewayServer(raw string) string {
	u, err := url.Parse(strings.TrimRight(strings.TrimSpace(raw), "/"))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return scheme + "://" + host + strings.TrimRight(u.EscapedPath(), "/")
}

// validateGatewayServerURL 校验中心网关地址：仅在直连或全部上游代理均指向字面回环 IP
// （127.0.0.0/8 或 [::1]）时允许 http://localhost / http://127.0.0.1 / http://[::1]，
// 经由非回环 IP 代理（含域名或 .localhost 代理）或访问远程网关时一律强制 HTTPS。
func validateGatewayServerURL(cmd, raw string, primary, fallback *url.URL) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Hostname() == "" {
		return fmt.Errorf("%s: 无效的中心网关地址", cmd)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		hasNonLiteralLoopbackProxy := (primary != nil && !upstream.IsLiteralLoopbackURL(primary)) || (fallback != nil && !upstream.IsLiteralLoopbackURL(fallback))
		if hasNonLiteralLoopbackProxy {
			return fmt.Errorf("%s: 经由非本机回环 IP 上游代理访问中心网关时必须使用 HTTPS", cmd)
		}
		if !upstream.IsLiteralLoopbackURL(u) && !strings.EqualFold(strings.TrimSuffix(u.Hostname(), "."), "localhost") {
			return fmt.Errorf("%s: 远程网关必须使用 HTTPS", cmd)
		}
		return nil
	default:
		return fmt.Errorf("%s: 远程网关必须使用 HTTPS", cmd)
	}
}

func remoteHTTPClientFromParsed(cmd string, parsed upstream.Parsed) *http.Client {
	if parsed.Primary == nil {
		return remoteHTTP
	}
	hc := parsed.NewHTTPClient(60 * time.Second)
	hc.CheckRedirect = gatewayRedirectPolicy(cmd, parsed.Primary, parsed.Fallback)
	return hc
}

func remoteHTTPClient(cfg upstream.Config) (*http.Client, error) {
	parsed, err := upstream.Parse(cfg)
	if err != nil {
		return nil, fmt.Errorf("上游代理配置无效：%w", err)
	}
	return remoteHTTPClientFromParsed("client", parsed), nil
}

func trustClientCA(path string) error {
	switch runtime.GOOS {
	case "darwin":
		home, err := os.UserHomeDir()
		if err != nil {
			return err
		}
		return exec.Command("security", "add-trusted-cert", "-d", "-r", "trustRoot", "-k", filepath.Join(home, "Library", "Keychains", "login.keychain-db"), path).Run()
	case "linux":
		if _, err := os.Stat("/usr/local/share/ca-certificates"); err != nil {
			return errors.New("没有系统 CA 目录，需要手动安装")
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		dst := "/usr/local/share/ca-certificates/agy-rotate-client.crt"
		if err := os.WriteFile(dst, b, 0o644); err != nil {
			return err
		}
		return exec.Command("update-ca-certificates").Run()
	default:
		return errors.New("当前操作系统不支持自动信任 CA")
	}
}
