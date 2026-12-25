//go:build unix

package deploy

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// 覆盖安装命令使用的三种默认参数组合，确认默认脚本不包含 endpoint 模式分支。
func TestShimDefaultBytes(t *testing.T) {
	for _, tc := range []struct {
		mode   string
		remote bool
	}{
		{"direct", false},
		{"proxy", false},
		{"direct", true},
	} {
		p := ShimParams{RealAgy: "/opt/homebrew/bin/agy", ProxyAddr: "127.0.0.1:18121", TerminalMode: tc.mode, RemoteMode: tc.remote}
		if tc.remote {
			p.AgentBinary, p.ClientConfigDir = "/opt/bin/agy-rotate", "/tmp/fixture client"
		}
		script, err := Shim(p)
		if err != nil {
			t.Fatal(err)
		}
		for _, forbidden := range []string{"CLOUD_CODE_URL", "--ca-dir"} {
			if strings.Contains(script, forbidden) {
				t.Errorf("默认脚本不应包含 %q：mode=%s remote=%t", forbidden, tc.mode, tc.remote)
			}
		}
		for _, required := range []string{"CLIENT_CA_BUNDLE", "HTTPS_PROXY"} {
			if !strings.Contains(script, required) {
				t.Errorf("默认脚本缺少 %q：mode=%s remote=%t", required, tc.mode, tc.remote)
			}
		}
	}
}

func shimCommand(t *testing.T, remote bool, mode, agy string, args ...string) *exec.Cmd {
	t.Helper()
	dir := t.TempDir()
	write := func(name, body string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		return path
	}
	write("curl", "#!/bin/sh\nexit 0\n")
	write("ca-bundle.pem", "fixture")
	agent := write("agent", `#!/bin/sh
echo "$@" > "$TMPDIR/agent.args"
echo AGY_ROTATE_AGENT_LISTEN=127.0.0.1:4321
exec sleep 15
`)
	script, err := Shim(ShimParams{
		RealAgy: write("fake agy", "#!/bin/sh\n"+agy), ProxyAddr: "127.0.0.1:1234",
		TerminalMode: mode, RemoteMode: remote, ClientConfigDir: dir, AgentBinary: agent,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, write("agy", script), args...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=" + dir + ":/bin:/usr/bin", "TMPDIR=" + dir, "AGY_ROTATE_SESSION_ID=fixture",
		"HTTPS_PROXY=upper", "https_proxy=lower", "NO_PROXY=keep", "no_proxy=keep2", "SSL_CERT_FILE=caller"}
	return cmd
}

func TestShimRoutes(t *testing.T) {
	const agy = `printf '%s|%s|%s|%s|%s|%s|%s' "$*" "$CLOUD_CODE_URL" "$HTTPS_PROXY" "$https_proxy" "$NO_PROXY" "$no_proxy" "${SSL_CERT_FILE##*/}"`
	for _, tc := range []struct {
		name, mode string
		remote     bool
		arg, want  string
		env        []string
	}{
		{"local", "endpoint", false, "run", "run|http://127.0.0.1:1234|upper|lower|keep|keep2|caller", nil},
		{"remote", "endpoint", true, "run", "run|http://127.0.0.1:4321|upper|lower|keep|keep2|caller", nil},
		{"acp", "direct", true, "acp", "acp --cloud_code_endpoint http://127.0.0.1:4321||upper|lower|keep|keep2|ca-bundle.pem", nil},
		{"endpoint-acp", "endpoint", true, "acp", "acp --cloud_code_endpoint http://127.0.0.1:4321||upper|lower|keep|keep2|caller", nil},
		{"login", "direct", true, "login", "login||http://127.0.0.1:4321|http://127.0.0.1:4321|keep|keep2|ca-bundle.pem", nil},
		{"update", "direct", true, "update", "update||http://127.0.0.1:4321|http://127.0.0.1:4321|keep|keep2|ca-bundle.pem", nil},
		{"logout", "direct", true, "logout", "logout||http://127.0.0.1:4321|http://127.0.0.1:4321|keep|keep2|ca-bundle.pem", []string{"AGY_ROTATE_ALLOW_LOGOUT=1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := shimCommand(t, tc.remote, tc.mode, agy, tc.arg)
			cmd.Env = append(cmd.Env, tc.env...)
			if out, err := cmd.CombinedOutput(); err != nil || string(out) != tc.want {
				t.Fatalf("got %q (%v), want %q", out, err, tc.want)
			}
			if tc.remote {
				args, err := os.ReadFile(filepath.Join(cmd.Dir, "agent.args"))
				if err != nil {
					t.Fatalf("读取 agent 参数失败：%v", err)
				}
				got := strings.TrimSpace(string(args))
				base := "agent --session fixture --listen 127.0.0.1:0"
				if tc.mode == "endpoint" {
					prefix := base + " --ca-dir " + filepath.Join(cmd.Dir, "agy-rotate-agent")
					suffix, ok := strings.CutPrefix(got, prefix)
					if !ok || suffix == "" || strings.ContainsAny(suffix, " \t/") {
						t.Fatalf("agent 参数：%q，期望前缀 %q", got, prefix)
					}
				} else if got != base {
					t.Fatalf("agent 参数：%q，期望 %q", got, base)
				}
			}
		})
	}
}

func TestRemoteShimForegroundInterrupt(t *testing.T) {
	// 用独立进程组模拟终端 Ctrl-C。agy 需要时间收尾，期间不能被 shim 补发 TERM。
	cmd := shimCommand(t, true, "direct", `
trap 'echo term >>trace; exit 1' TERM
trap 'sleep 0.1; echo done >>trace; exit 42' INT
echo ready >trace
while :; do sleep 0.1; done
`)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			_ = cmd.Wait()
		}
	}()
	trace := filepath.Join(cmd.Dir, "trace")
	for deadline := time.Now().Add(5 * time.Second); ; {
		if b, _ := os.ReadFile(trace); string(b) == "ready\n" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("模拟 agy 未就绪")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	err := cmd.Wait()
	b, readErr := os.ReadFile(trace)
	if readErr != nil || string(b) != "ready\ndone\n" || cmd.ProcessState.ExitCode() != 42 {
		t.Fatalf("前台进程未正常收尾：%q %v %v", b, err, readErr)
	}
}
