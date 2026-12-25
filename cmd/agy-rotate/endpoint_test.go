package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/riba2534/agy-rotate/deploy"
)

func TestShimKeepsHomebrewLink(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("AGY_ROTATE_PROXY", "127.0.0.1:0")
	bin := filepath.Join(home, "bin")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(bin, "agy")
	t.Setenv("PATH", shimDir()+":"+bin)
	shim := filepath.Join(shimDir(), "agy")
	for _, version := range []string{"v1", "v2"} {
		target := filepath.Join(home, "Caskroom", version, "agy")
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte("#!/bin/sh\necho "+version+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if version == "v2" {
			if err := os.Remove(link); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		if version == "v1" {
			if err := cmdShim(t.Context(), []string{"install"}); err != nil {
				t.Fatal(err)
			}
			if err := cmdShim(t.Context(), []string{"install", "--dir", filepath.Dir(target), "--real", link, "--force"}); err == nil {
				t.Fatal("应拒绝覆盖软链指向的原版 agy")
			}
		}
		sp, ok := readShim(shim)
		if !ok || sp.RealAgy != link || sp.TerminalMode != "direct" {
			t.Fatalf("包装脚本未保留稳定路径：%+v", sp)
		}
		out, err := exec.Command(shim).CombinedOutput()
		if err != nil || strings.TrimSpace(string(out)) != version {
			t.Fatalf("升级前后应跟随软链：%q %v", out, err)
		}
	}
}

func TestShimConflictFollowsOnlySourceLinks(t *testing.T) {
	dir := t.TempDir()
	target, middle := filepath.Join(dir, "binary"), filepath.Join(dir, "middle")
	source, alias := filepath.Join(dir, "source"), filepath.Join(dir, "alias")
	if err := os.WriteFile(target, []byte("fixture"), 0o755); err != nil {
		t.Fatal(err)
	}
	for dst, to := range map[string]string{source: "middle", middle: "binary", alias: "binary"} {
		if err := os.Symlink(to, dst); err != nil {
			t.Fatal(err)
		}
	}
	hard := filepath.Join(dir, "hard")
	if err := os.Link(target, hard); err != nil {
		t.Fatal(err)
	}
	for _, dst := range []string{source, middle, target, hard} {
		if _, err := shimRealAgy(dst, source); err == nil {
			t.Fatalf("未识别冲突：%s", dst)
		}
	}
	if got, err := shimRealAgy(alias, source); err != nil || got != source {
		t.Fatalf("独立软链不应影响原路径：%s %v", got, err)
	}
}

func TestEndpointInstallAndDoctor(t *testing.T) {
	for _, mode := range []string{"local", "custom-dir", "remote", "default"} {
		t.Run(mode, func(t *testing.T) {
			var probes atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodConnect:
					probes.Add(1)
					w.WriteHeader(http.StatusForbidden)
				case r.URL.Path == "/api/state":
					w.WriteHeader(http.StatusUnauthorized)
				case r.URL.Path == "/gateway/v1/register":
					fmt.Fprint(w, `{"machine_id":"fixture","machine_token":"unused-fixture"}`)
				case r.URL.Path != "/healthz":
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("AGY_ROTATE_PROXY", srv.Listener.Addr().String())
			t.Setenv("AGY_ROTATE_SERVER", srv.URL)
			dir := shimDir()
			if mode == "custom-dir" {
				dir = filepath.Join(home, "bin")
			}
			t.Setenv("PATH", dir)
			real := filepath.Join(home, "agy")
			if err := os.Symlink("/bin/sh", real); err != nil {
				t.Fatal(err)
			}
			args := []string{"install", "--dir", dir, "--real", real}
			want := deploy.TerminalModeEndpoint
			if mode == "default" {
				want = "direct"
			} else {
				args = append(args, "--endpoint")
			}
			if mode == "remote" {
				cfg := filepath.Join(home, "client")
				t.Setenv("AGY_ROTATE_CLIENT_DIR", cfg)
				// 如误入 CA 分支，先让 LoadOrCreate 失败，绝不触及系统信任库。
				if err := os.MkdirAll(filepath.Join(cfg, "ca.pem"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := cmdClient(t.Context(), append(args, "--server", srv.URL, "--name", "fake", "--token", "unused-fixture")); err != nil {
					t.Fatal(err)
				}
				for _, file := range []string{"ca.key", "ca-bundle.pem"} {
					if _, err := os.Stat(filepath.Join(cfg, file)); !os.IsNotExist(err) {
						t.Fatalf("不应生成 %s：%v", file, err)
					}
				}
			} else if err := cmdShim(t.Context(), args); err != nil {
				t.Fatal(err)
			}
			shim := filepath.Join(dir, "agy")
			before, ok := readShim(shim)
			if !ok || before.TerminalMode != want || before.RemoteMode != (mode == "remote") || before.RealAgy != real {
				t.Fatalf("安装参数不符：%+v", before)
			}
			if err := refreshShimMode(t.Context()); err != nil {
				t.Fatal(err)
			}
			if after, ok := readShim(shim); !ok || before != after {
				t.Fatalf("CA 刷新改变了模式：%+v", after)
			}
			if err := cmdDoctor(t.Context(), nil); err != nil {
				t.Fatal(err)
			}
			var expected int32
			if mode == "default" {
				expected = 3 // 安装、刷新、doctor
			}
			if got := probes.Load(); got != expected {
				t.Fatalf("CA CONNECT 次数 = %d，期望 %d", got, expected)
			}
		})
	}
}

func TestDoctorCustomProxyShimOverridesDefaultEndpoint(t *testing.T) {
	var probes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodConnect:
			probes.Add(1)
			w.WriteHeader(http.StatusForbidden)
		case r.URL.Path == "/api/state":
			w.WriteHeader(http.StatusUnauthorized)
		case r.URL.Path != "/healthz":
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("AGY_ROTATE_PROXY", srv.Listener.Addr().String())
	t.Setenv("AGY_ROTATE_SERVER", srv.URL)

	real := filepath.Join(home, "agy")
	if err := os.Symlink("/bin/sh", real); err != nil {
		t.Fatal(err)
	}
	defaultDir := shimDir()
	customDir := filepath.Join(home, "custom-bin")
	if err := os.MkdirAll(defaultDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(customDir, 0o755); err != nil {
		t.Fatal(err)
	}
	epScript, err := deploy.Shim(deploy.ShimParams{RealAgy: real, ProxyAddr: srv.Listener.Addr().String(), TerminalMode: deploy.TerminalModeEndpoint})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(defaultDir, "agy"), []byte(epScript), 0o755); err != nil {
		t.Fatal(err)
	}
	proxyScript, err := deploy.Shim(deploy.ShimParams{RealAgy: real, ProxyAddr: srv.Listener.Addr().String(), TerminalMode: "proxy"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(customDir, "agy"), []byte(proxyScript), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("PATH", customDir+string(os.PathListSeparator)+defaultDir)
	if err := cmdDoctor(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	if probes.Load() == 0 {
		t.Fatal("PATH 中的 proxy 包装脚本覆盖默认 endpoint 时，doctor 不应跳过 CA 检查")
	}
}

func TestRefreshShimModeSkipsRemoteShim(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("AGY_ROTATE_PROXY", "127.0.0.1:0")
	if err := os.MkdirAll(shimDir(), 0o755); err != nil {
		t.Fatal(err)
	}
	want := deploy.ShimParams{
		RealAgy:         "/bin/sh",
		ProxyAddr:       "127.0.0.1:18121",
		TerminalMode:    "direct",
		RemoteMode:      true,
		ClientConfigDir: filepath.Join(home, "client"),
		AgentBinary:     "/bin/sh",
	}
	script, err := deploy.Shim(want)
	if err != nil {
		t.Fatal(err)
	}
	shimPath := filepath.Join(shimDir(), "agy")
	if err := os.WriteFile(shimPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := refreshShimMode(t.Context()); err != nil {
		t.Fatal(err)
	}
	got, ok := readShim(shimPath)
	if !ok || got != want {
		t.Fatalf("refreshShimMode 不应覆盖远程包装脚本：got=%+v want=%+v", got, want)
	}
}
