package main

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/riba2534/agy-rotate/internal/client"
)

// 保存在客户端配置里的代理要真的用上，没配置时保持直连。
func TestClientStatusUpstreamProxy(t *testing.T) {
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/gateway/v1/heartbeat" || r.Header.Get("Authorization") != "Bearer token" {
			t.Errorf("未使用机器 token 发送心跳：%s %s", r.Method, r.URL.Path)
		}
		io.WriteString(w, `{"ok":true,"machine_id":"m1"}`)
	}))
	t.Cleanup(gateway.Close)
	var tunnels atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			t.Errorf("代理收到 %s", r.Method)
			return
		}
		tunnels.Add(1)
		up, err := net.Dial("tcp", r.Host)
		if err != nil {
			t.Error(err)
			return
		}
		defer up.Close()
		conn, _, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
		go io.Copy(up, conn)
		io.Copy(conn, up)
	}))
	t.Cleanup(proxy.Close)

	t.Setenv("AGY_ROTATE_CLIENT_DIR", t.TempDir())
	for _, tc := range []struct {
		proxy string
		want  int32
	}{{"", 0}, {proxy.URL, 1}} {
		if err := client.Save(client.Config{Server: gateway.URL, MachineID: "m1", UpstreamProxy: tc.proxy}, "token"); err != nil {
			t.Fatal(err)
		}
		if err := cmdClientStatus(t.Context()); err != nil {
			t.Fatal(err)
		}
		if n := tunnels.Load(); n != tc.want {
			t.Errorf("proxy=%q 时代理收到 %d 次，应为 %d", tc.proxy, n, tc.want)
		}
	}
}

func TestClientInstallUpstreamProxyNeedsHTTPS(t *testing.T) {
	var hits atomic.Int32
	gateway := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	t.Cleanup(gateway.Close)
	err := cmdClientInstall(t.Context(), []string{"--server", gateway.URL, "--token", "t", "--upstream-proxy", "http://127.0.0.1:7890"})
	if err == nil || !strings.Contains(err.Error(), "HTTPS") || hits.Load() != 0 {
		t.Fatalf("err=%v hits=%d", err, hits.Load())
	}
}

// 手写进 .env 的代理在重新 setup 后要保留，且不能写进权限更宽的 compose.yaml。
func TestSetupKeepsUpstreamProxy(t *testing.T) {
	dir := t.TempDir()
	const proxy = "http://alice:secret@proxy.example.test:7890"
	env := map[string]string{"AGY_ROTATE_CLIENT_ID": "id", "AGY_ROTATE_CLIENT_SECRET": "s", "AGY_ROTATE_UPSTREAM_PROXY": proxy}
	if err := writeEnvFile(filepath.Join(dir, ".env"), env); err != nil {
		t.Fatal(err)
	}
	if err := cmdSetup(t.Context(), []string{"--dir", dir}); err != nil {
		t.Fatal(err)
	}
	if got := readEnvFile(filepath.Join(dir, ".env"))["AGY_ROTATE_UPSTREAM_PROXY"]; got != proxy {
		t.Errorf(".env 里是 %q", got)
	}
	compose, err := os.ReadFile(filepath.Join(dir, "compose.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(compose), "alice") {
		t.Error("compose.yaml 里出现了代理密码")
	}
}

func TestSetupKeepsRiskyCompat(t *testing.T) {
	dir := t.TempDir()
	env := map[string]string{
		"AGY_ROTATE_CLIENT_ID":     "id",
		"AGY_ROTATE_CLIENT_SECRET": "s",
		"AGY_ROTATE_RISKY_COMPAT":  "true",
	}
	if err := writeEnvFile(filepath.Join(dir, ".env"), env); err != nil {
		t.Fatal(err)
	}
	if err := cmdSetup(t.Context(), []string{"--dir", dir}); err != nil {
		t.Fatal(err)
	}
	if got := readEnvFile(filepath.Join(dir, ".env"))["AGY_ROTATE_RISKY_COMPAT"]; got != "true" {
		t.Errorf(".env 里是 %q，期望 true", got)
	}
}
