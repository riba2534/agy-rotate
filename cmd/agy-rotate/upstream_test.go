package main

import (
	"context"
	"encoding/json"
	"flag"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/riba2534/agy-rotate/internal/client"
	"github.com/riba2534/agy-rotate/internal/upstream"
)

func unsetEnv(t *testing.T, keys ...string) {
	t.Helper()
	for _, k := range keys {
		orig, had := os.LookupEnv(k)
		if err := os.Unsetenv(k); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if had {
				_ = os.Setenv(k, orig)
			} else {
				_ = os.Unsetenv(k)
			}
		})
	}
}

func TestSetupUpstreamProxyEnvPersistenceAndIsolation(t *testing.T) {
	// 彻底隔离 PATH/HOME/OAuth profile，确保测试纯离线不触发真实网络探测。
	t.Setenv("HOME", t.TempDir())
	t.Setenv("PATH", t.TempDir())
	t.Setenv("AGY_ROTATE_CLIENT_SECRET", "test-secret")
	t.Setenv("AGY_ROTATE_CLIENT_ID", "test-client-id")
	unsetEnv(t, "AGY_ROTATE_UPSTREAM_PROXY", "AGY_ROTATE_FALLBACK_PROXY")
	dir := filepath.Join(t.TempDir(), "deploy")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	// 预先写入含完整 profile 的 .env，避免 setup 走补齐分支。
	if err := writeEnvFile(filepath.Join(dir, ".env"), map[string]string{
		"AGY_ROTATE_CLIENT_ID":     "test-client-id",
		"AGY_ROTATE_CLIENT_SECRET": "test-secret",
	}); err != nil {
		t.Fatal(err)
	}

	// 1. 写入带凭据和 $ 符号的上游代理及备用代理：
	// 必须落在 0600 .env 中，且绝不泄露到 0644 compose.yaml。
	err := cmdSetup(context.Background(), []string{
		"-dir", dir,
		"-upstream-proxy", "http://alice:p$ss@127.0.0.1:19852",
		"-fallback-proxy", "socks5h://127.0.0.1:7890",
	})
	if err != nil {
		t.Fatalf("cmdSetup failed: %v", err)
	}
	envPath := filepath.Join(dir, ".env")
	info, err := os.Stat(envPath)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf(".env perm = %04o, want 0600", perm)
	}
	env := readEnvFile(envPath)
	if got := env["AGY_ROTATE_UPSTREAM_PROXY"]; got != "http://alice:p$ss@127.0.0.1:19852" {
		t.Fatalf("AGY_ROTATE_UPSTREAM_PROXY = %q", got)
	}
	if got := env["AGY_ROTATE_FALLBACK_PROXY"]; got != "socks5h://127.0.0.1:7890" {
		t.Fatalf("AGY_ROTATE_FALLBACK_PROXY = %q", got)
	}
	composeRaw, err := os.ReadFile(filepath.Join(dir, "compose.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(composeRaw), "p$ss") || strings.Contains(string(composeRaw), "19852") || strings.Contains(string(composeRaw), "AGY_ROTATE_UPSTREAM_PROXY") {
		t.Fatalf("compose.yaml must not contain upstream proxy or credentials: %s", composeRaw)
	}

	// 2. 不带代理参数重跑 setup：保留 .env 中已有配置
	if err := cmdSetup(context.Background(), []string{"-dir", dir}); err != nil {
		t.Fatalf("re-run cmdSetup failed: %v", err)
	}
	env = readEnvFile(envPath)
	if got := env["AGY_ROTATE_UPSTREAM_PROXY"]; got != "http://alice:p$ss@127.0.0.1:19852" {
		t.Fatalf("re-run lost primary proxy: %q", got)
	}
	if got := env["AGY_ROTATE_FALLBACK_PROXY"]; got != "socks5h://127.0.0.1:7890" {
		t.Fatalf("re-run lost fallback proxy: %q", got)
	}

	// 3. 显式传入 -upstream-proxy direct：清除主/备配置
	if err := cmdSetup(context.Background(), []string{"-dir", dir, "-upstream-proxy", "direct"}); err != nil {
		t.Fatalf("clear upstream proxy failed: %v", err)
	}
	env = readEnvFile(envPath)
	if _, ok := env["AGY_ROTATE_UPSTREAM_PROXY"]; ok {
		t.Fatalf("primary proxy should be cleared: %#v", env)
	}
	if _, ok := env["AGY_ROTATE_FALLBACK_PROXY"]; ok {
		t.Fatalf("fallback proxy should be cleared when primary cleared: %#v", env)
	}

	// 4. 禁止自回环与仅配置备用代理
	if err := cmdSetup(context.Background(), []string{"-dir", dir, "-proxy-port", "18121", "-upstream-proxy", "http://127.0.0.1:18121"}); err == nil {
		t.Fatal("expected error for self-loop proxy port")
	}
	if err := cmdSetup(context.Background(), []string{"-dir", dir, "-fallback-proxy", "http://127.0.0.1:7890"}); err == nil {
		t.Fatal("expected error for fallback without primary")
	}
}

func TestResolveUpstreamConfigPrecedenceAndDirectOverride(t *testing.T) {
	t.Run("CLI --upstream-proxy direct 清除环境变量继承的备用代理", func(t *testing.T) {
		t.Setenv("AGY_ROTATE_UPSTREAM_PROXY", "http://127.0.0.1:19852")
		t.Setenv("AGY_ROTATE_FALLBACK_PROXY", "socks5h://127.0.0.1:7890")
		fs := flag.NewFlagSet("test", flag.ContinueOnError)
		p := fs.String("upstream-proxy", "", "")
		f := fs.String("fallback-proxy", "", "")
		if err := fs.Parse([]string{"-upstream-proxy", "direct"}); err != nil {
			t.Fatal(err)
		}
		got := resolveUpstreamConfig(upstream.Config{}, fs, *p, *f)
		primary, fallback, err := upstream.ParseConfig(got)
		if err != nil || primary != nil || fallback != nil {
			t.Fatalf("got=%+v parsed=(%v, %v, %v); want clean direct mode", got, primary, fallback, err)
		}
	})

	t.Run("CLI 同时传 direct 与 fallback 仍被 ParseConfig 拒绝", func(t *testing.T) {
		unsetEnv(t, "AGY_ROTATE_UPSTREAM_PROXY", "AGY_ROTATE_FALLBACK_PROXY")
		fs := flag.NewFlagSet("test", flag.ContinueOnError)
		p := fs.String("upstream-proxy", "", "")
		f := fs.String("fallback-proxy", "", "")
		if err := fs.Parse([]string{"-upstream-proxy", "direct", "-fallback-proxy", "socks5h://127.0.0.1:7890"}); err != nil {
			t.Fatal(err)
		}
		got := resolveUpstreamConfig(upstream.Config{}, fs, *p, *f)
		if _, _, err := upstream.ParseConfig(got); err == nil {
			t.Fatal("expected error when both direct primary and explicit fallback are passed")
		}
	})

	t.Run("环境变量 direct 或显式空串均覆盖持久化代理为直连并清除备用代理", func(t *testing.T) {
		for _, envVal := range []string{"direct", ""} {
			t.Run("val="+envVal, func(t *testing.T) {
				t.Setenv("AGY_ROTATE_UPSTREAM_PROXY", envVal)
				unsetEnv(t, "AGY_ROTATE_FALLBACK_PROXY")
				fs := flag.NewFlagSet("test", flag.ContinueOnError)
				p := fs.String("upstream-proxy", "", "")
				f := fs.String("fallback-proxy", "", "")
				if err := fs.Parse(nil); err != nil {
					t.Fatal(err)
				}
				got := resolveUpstreamConfig(upstream.Config{
					Primary:  "http://127.0.0.1:19852",
					Fallback: "socks5h://127.0.0.1:7890",
				}, fs, *p, *f)
				primary, fallback, err := upstream.ParseConfig(got)
				if err != nil || primary != nil || fallback != nil {
					t.Fatalf("val=%q got=%+v parsed=(%v, %v, %v); want clean direct mode", envVal, got, primary, fallback, err)
				}
			})
		}
	})

	t.Run("环境变量未设置时保留持久化代理", func(t *testing.T) {
		unsetEnv(t, "AGY_ROTATE_UPSTREAM_PROXY", "AGY_ROTATE_FALLBACK_PROXY")
		fs := flag.NewFlagSet("test", flag.ContinueOnError)
		p := fs.String("upstream-proxy", "", "")
		f := fs.String("fallback-proxy", "", "")
		if err := fs.Parse(nil); err != nil {
			t.Fatal(err)
		}
		got := resolveUpstreamConfig(upstream.Config{
			Primary:  "http://127.0.0.1:19852",
			Fallback: "socks5h://127.0.0.1:7890",
		}, fs, *p, *f)
		if got.Primary != "http://127.0.0.1:19852" || got.Fallback != "socks5h://127.0.0.1:7890" {
			t.Fatalf("unset env must preserve persisted proxies: %+v", got)
		}
	})
}

func TestClientInstallPersistsProxyForStatusAndDirectOverride(t *testing.T) {
	home := t.TempDir()
	clientDir := filepath.Join(home, "client-cfg")
	shimOutDir := filepath.Join(home, "bin")
	realAgy := filepath.Join(home, "real-agy")
	if err := os.WriteFile(realAgy, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("AGY_ROTATE_CLIENT_DIR", clientDir)
	unsetEnv(t, "AGY_ROTATE_UPSTREAM_PROXY", "AGY_ROTATE_FALLBACK_PROXY")

	// 模拟中心网关
	var directHealthHits atomic.Int32
	gatewaySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/gateway/v1/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"machine_id":    "m-proxy-test",
				"machine_token": "agy_machine_testtoken",
			})
		case "/gateway/v1/health":
			directHealthHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"ok":true}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(gatewaySrv.Close)

	// 模拟明文 HTTP 上游代理（转发给中心网关并计数）
	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		req, err := http.NewRequestWithContext(r.Context(), r.Method, r.URL.String(), r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		req.Header = r.Header.Clone()
		resp, err := (&http.Client{Transport: &http.Transport{Proxy: nil}}).Do(req)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	}))
	t.Cleanup(proxySrv.Close)

	// 1. client install -endpoint 携带代理注册并持久化到 0600 config.json
	err := cmdClientInstall(context.Background(), []string{
		"-server", gatewaySrv.URL,
		"-token", "boot-tok",
		"-name", "test-node",
		"-real", realAgy,
		"-dir", shimOutDir,
		"-endpoint",
		"-upstream-proxy", proxySrv.URL,
	})
	if err != nil {
		t.Fatalf("cmdClientInstall failed: %v", err)
	}
	if proxyHits.Load() != 1 {
		t.Fatalf("register should route via proxy: proxyHits=%d", proxyHits.Load())
	}
	saved, _, err := client.Load()
	if err != nil {
		t.Fatalf("client.Load failed: %v", err)
	}
	if saved.UpstreamProxy != proxySrv.URL {
		t.Fatalf("saved UpstreamProxy = %q, want %q", saved.UpstreamProxy, proxySrv.URL)
	}

	// 2. 不传任何参数、不设环境变量，client status 自动复用持久化代理
	if err := cmdClientStatus(context.Background(), nil); err != nil {
		t.Fatalf("cmdClientStatus via persisted proxy failed: %v", err)
	}
	if proxyHits.Load() != 2 {
		t.Fatalf("status should reuse persisted proxy: proxyHits=%d", proxyHits.Load())
	}

	// 2b. 对同一中心网关重跑 client install（不传代理参数）：保留已保存代理并通过代理注册
	err = cmdClientInstall(context.Background(), []string{
		"-server", gatewaySrv.URL,
		"-token", "boot-tok-2",
		"-name", "test-node",
		"-real", realAgy,
		"-dir", shimOutDir,
		"-endpoint",
	})
	if err != nil {
		t.Fatalf("re-install against same server failed: %v", err)
	}
	if proxyHits.Load() != 3 {
		t.Fatalf("same-server re-install should reuse persisted proxy: proxyHits=%d", proxyHits.Load())
	}
	saved, _, err = client.Load()
	if err != nil || saved.UpstreamProxy != proxySrv.URL {
		t.Fatalf("same-server re-install lost saved proxy: cfg=%+v err=%v", saved, err)
	}

	// 2c. 删除默认 machine.token 后，client.LoadConfig 仍可独立读取持久化代理供 agent --token-file 复用
	if err := os.Remove(client.TokenPath()); err != nil {
		t.Fatal(err)
	}
	cfgOnly, err := client.LoadConfig()
	if err != nil || cfgOnly.UpstreamProxy != proxySrv.URL {
		t.Fatalf("client.LoadConfig without machine.token failed: cfg=%+v err=%v", cfgOnly, err)
	}
	if err := client.Save(saved, "agy_machine_testtoken"); err != nil {
		t.Fatal(err)
	}

	// 3. 显式传 -upstream-proxy direct 绕过持久化代理直连
	if err := cmdClientStatus(context.Background(), []string{"-upstream-proxy", "direct"}); err != nil {
		t.Fatalf("cmdClientStatus direct override failed: %v", err)
	}
	if proxyHits.Load() != 3 || directHealthHits.Load() != 2 {
		t.Fatalf("direct override should bypass proxy: proxyHits=%d directHealthHits=%d", proxyHits.Load(), directHealthHits.Load())
	}
}

func TestValidateGatewayServerURLAndHTTPSDowngradeRejection(t *testing.T) {
	localProxy, _ := upstream.ParseProxyURL("http://127.0.0.1:19852")
	dotLocalProxy, _ := upstream.ParseProxyURL("http://proxy.localhost:19852")
	remoteProxy, _ := upstream.ParseProxyURL("http://proxy.corp.example:8080")

	if err := validateGatewayServerURL("client install", "http://127.0.0.1:18120", localProxy, nil); err != nil {
		t.Fatalf("loopback server + literal loopback proxy should be allowed: %v", err)
	}
	if err := validateGatewayServerURL("client install", "http://127.0.0.1:18120", remoteProxy, nil); err == nil {
		t.Fatal("plaintext loopback server with non-local primary proxy must be rejected")
	}
	if err := validateGatewayServerURL("client install", "http://127.0.0.1:18120", dotLocalProxy, nil); err == nil {
		t.Fatal("plaintext loopback server with .localhost proxy must be rejected")
	}
	if err := validateGatewayServerURL("client install", "http://localhost:18120", localProxy, remoteProxy); err == nil {
		t.Fatal("plaintext loopback server with non-local fallback proxy must be rejected")
	}
	if err := validateGatewayServerURL("client install", "http://[fe80::1%25eth0.localhost]:18120", nil, nil); err == nil {
		t.Fatal("non-loopback IPv6 gateway with .localhost zone must be rejected")
	}
	if err := validateGatewayServerURL("client install", "http://0.0.0.0:18120", nil, nil); err == nil {
		t.Fatal("unspecified 0.0.0.0 plaintext gateway must be rejected")
	}
	if err := validateGatewayServerURL("client install", "https://gateway.example.test", remoteProxy, nil); err != nil {
		t.Fatalf("HTTPS server with non-local proxy should be allowed: %v", err)
	}

	// 验证 gatewayRedirectPolicy 覆盖全部重定向跳：
	// 1. HTTPS -> HTTP 降级
	policy := gatewayRedirectPolicy("client install", nil, nil)
	reqHTTP, _ := http.NewRequest(http.MethodGet, "http://gateway.example.test/downgraded", nil)
	reqHTTPS, _ := http.NewRequest(http.MethodGet, "https://gateway.example.test/start", nil)
	reqLocalHTTP, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:18120/start", nil)
	if err := policy(reqHTTP, []*http.Request{reqHTTPS}); err == nil {
		t.Fatal("expected error on HTTPS->HTTP downgrade redirect")
	}
	// 2. HTTP 回环 -> 远程明文 HTTP（防 307/308 重放 bootstrap token）
	if err := policy(reqHTTP, []*http.Request{reqLocalHTTP}); err == nil {
		t.Fatal("expected error on loopback HTTP -> remote HTTP redirect")
	}
	// 3. HTTP 回环 -> HTTPS -> HTTP 回环（中间 HTTPS 跳后再次降级）
	if err := policy(reqLocalHTTP, []*http.Request{reqLocalHTTP, reqHTTPS}); err == nil {
		t.Fatal("expected error on HTTP->HTTPS->HTTP downgrade redirect")
	}
	// 4. 直连模式 agentHTTP 也必须挂载 gatewayRedirectPolicy
	directAgentHC := newAgentHTTPClient(upstream.Parsed{})
	if directAgentHC.CheckRedirect == nil {
		t.Fatal("direct-mode agent HTTP client must enforce CheckRedirect")
	}
	if err := directAgentHC.CheckRedirect(reqHTTP, []*http.Request{reqHTTPS}); err == nil {
		t.Fatal("direct-mode agent HTTP client must reject HTTPS->HTTP downgrade")
	}
}

func TestSameGatewayServerAndAgentExplicitServerTokenIsolation(t *testing.T) {
	if !sameGatewayServer("HTTPS://Gateway.Example.Test:443/agy/", "https://gateway.example.test/agy") {
		t.Fatal("equivalent HTTPS URLs differing only in case/default port/trailing slash must match")
	}
	if !sameGatewayServer("http://127.0.0.1:80/", "http://127.0.0.1") {
		t.Fatal("equivalent HTTP URLs with default port 80 must match")
	}
	if sameGatewayServer("https://gateway.example.test:8443", "https://gateway.example.test") {
		t.Fatal("different ports must not match")
	}

	// 当 config.json 不存在但存在孤立默认 machine.token 时，显式指定 --server 不得静默复用该 token
	home := t.TempDir()
	clientDir := filepath.Join(home, "client-cfg")
	if err := os.MkdirAll(clientDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(clientDir, "machine.token"), []byte("orphaned-secret-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("AGY_ROTATE_CLIENT_DIR", clientDir)
	unsetEnv(t, "AGY_ROTATE_UPSTREAM_PROXY", "AGY_ROTATE_FALLBACK_PROXY")

	if err := cmdAgent(context.Background(), []string{"-server", "https://other.example.test"}); err == nil {
		t.Fatal("explicit --server without matching config.json must not inherit orphaned default machine.token")
	}
	if got := normalizeAgentListen(""); got != "127.0.0.1:0" {
		t.Fatalf("normalizeAgentListen(\"\") = %q, want 127.0.0.1:0", got)
	}
	if got := normalizeAgentListen("   "); got != "127.0.0.1:0" {
		t.Fatalf("normalizeAgentListen(\"   \") = %q, want 127.0.0.1:0", got)
	}
}

func TestRemoteHTTPClientPreservesDefaultWhenUnset(t *testing.T) {
	hc, err := remoteHTTPClient(upstream.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if hc != remoteHTTP {
		t.Fatal("unset upstream config must preserve default remoteHTTP client")
	}
	hcDirect, err := remoteHTTPClient(upstream.Config{Primary: "direct"})
	if err != nil {
		t.Fatal(err)
	}
	if hcDirect != remoteHTTP {
		t.Fatal("direct upstream config must preserve default remoteHTTP client")
	}
	if _, err := remoteHTTPClient(upstream.Config{Fallback: "http://127.0.0.1:7890"}); err == nil {
		t.Fatal("expected error when only fallback is configured")
	}
	hcProxy, err := remoteHTTPClient(upstream.Config{Primary: "http://127.0.0.1:19852"})
	if err != nil || hcProxy == nil || hcProxy == remoteHTTP {
		t.Fatalf("expected dedicated client when proxy configured, got %v, err=%v", hcProxy, err)
	}
}
