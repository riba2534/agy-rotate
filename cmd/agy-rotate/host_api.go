package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/riba2534/agy-rotate/internal/fsutil"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

func serverURL() string {
	if value := strings.TrimSpace(os.Getenv("AGY_ROTATE_SERVER")); value != "" {
		return strings.TrimRight(value, "/")
	}
	if value := deploymentEnvValue("AGY_ROTATE_PUBLIC_URL"); value != "" {
		return strings.TrimRight(value, "/")
	}
	if value := deploymentComposeValue("AGY_ROTATE_PUBLIC_URL"); strings.HasPrefix(value, "http://") || strings.HasPrefix(value, "https://") {
		return strings.TrimRight(value, "/")
	}
	return fmt.Sprintf("http://127.0.0.1:%d", defaultWebPort)
}

func proxyAddr() string {
	if value := strings.TrimSpace(os.Getenv("AGY_ROTATE_PROXY")); value != "" {
		return value
	}
	if value := deploymentEnvValue("AGY_ROTATE_PROXY_ADDR"); value != "" {
		return value
	}
	if value := deploymentProxyAddr(); value != "" {
		return value
	}
	return fmt.Sprintf("127.0.0.1:%d", defaultProxyPort)
}

// deploymentEnvValue lets host-side commands discover a service created by
// `agy-rotate setup` even when the Compose environment is not exported into
// the current shell. Explicit AGY_ROTATE_* variables still take precedence.
func deploymentEnvValue(key string) string {
	path := filepath.Join(homeDir(), ".config", "agy-rotate-docker", ".env")
	return strings.TrimSpace(readEnvFile(path)[key])
}

func deploymentProxyAddr() string {
	_, port, err := net.SplitHostPort(deploymentComposeValue("AGY_ROTATE_PROXY_LISTEN"))
	if err != nil || port == "" {
		return ""
	}
	return net.JoinHostPort("127.0.0.1", port)
}

// deploymentComposeValue 从 compose.yaml 读取一个环境变量，只认 setup 模板写出的 `KEY: value` 形式。
func deploymentComposeValue(key string) string {
	raw, err := os.ReadFile(filepath.Join(homeDir(), ".config", "agy-rotate-docker", "compose.yaml"))
	if err != nil {
		return ""
	}
	for line := range strings.Lines(string(raw)) {
		k, v, ok := strings.Cut(strings.TrimSpace(line), ":")
		if ok && k == key {
			v, _, _ = strings.Cut(v, " #")
			return strings.Trim(strings.TrimSpace(v), "\"'")
		}
	}
	return ""
}

// localHTTP 访问本机服务，不走环境变量里的代理。
var localHTTP = &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{Proxy: nil}}

// apiCall 调用看板 API。改状态的请求带 X-Agy-Rotate 头；非 2xx 时返回服务端的中文错误。
func apiCall(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, serverURL()+path, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if method != http.MethodGet {
		req.Header.Set("X-Agy-Rotate", "1")
	}
	resp, err := localHTTP.Do(req)
	if err != nil {
		return fmt.Errorf("连接 agy-rotate 服务失败（%s）：%w", serverURL(), err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode/100 != 2 {
		var e struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &e) == nil && e.Error != "" {
			return fmt.Errorf("%s %s：HTTP %d %s", method, path, resp.StatusCode, e.Error)
		}
		return fmt.Errorf("%s %s：HTTP %d", method, path, resp.StatusCode)
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func homeDir() string {
	h, err := os.UserHomeDir()
	if err != nil {
		return "."
	}
	return h
}

func readEnvFile(path string) map[string]string {
	env := map[string]string{}
	f, err := os.Open(path)
	if err != nil {
		return env
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok {
			env[strings.TrimSpace(k)] = strings.ReplaceAll(strings.TrimSpace(v), "$$", "$")
		}
	}
	return env
}

func writeEnvFile(path string, env map[string]string) error {
	var b strings.Builder
	b.WriteString("# 由 agy-rotate setup 生成，含 client secret，权限 0600\n")
	for _, k := range slices.Sorted(maps.Keys(env)) {
		// 该文件同时被 Docker Compose 当作项目 .env 和 env_file 读取。
		// Compose 会把单个 $ 当成变量插值，所有值统一写成 $$，
		// 容器收到的才是原始 client secret 和密码哈希。
		fmt.Fprintf(&b, "%s=%s\n", k, strings.ReplaceAll(env[k], "$", "$$"))
	}
	return fsutil.WriteFile(path, []byte(b.String()), 0o600)
}
