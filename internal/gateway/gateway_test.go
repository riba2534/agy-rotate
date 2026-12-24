package gateway

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

type fakeRotator struct{}

func (fakeRotator) Pick(context.Context, model.Group, []string) (model.Lease, error) {
	return model.Lease{Email: "a@example.com", AccessToken: "token", Project: "project"}, nil
}
func (fakeRotator) Token(context.Context, string, bool) (string, error) { return "token", nil }
func (fakeRotator) Report(context.Context, model.Attempt) bool          { return false }

type fakeMachines struct {
	byHash  map[string]model.Machine
	created []model.Machine
	touched int
}

func (f *fakeMachines) CreateMachine(_ context.Context, m model.Machine) error {
	f.created = append(f.created, m)
	f.byHash[m.TokenHash] = m
	return nil
}
func (f *fakeMachines) GetMachineByTokenHash(_ context.Context, h string) (model.Machine, error) {
	m, ok := f.byHash[h]
	if !ok {
		return model.Machine{}, model.ErrNotFound
	}
	return m, nil
}
func (f *fakeMachines) TouchMachine(_ context.Context, id, ip, version string, at time.Time) error {
	f.touched++
	return nil
}

func newTestGateway(t *testing.T) (*Gateway, *fakeMachines) {
	t.Helper()
	machines := &fakeMachines{byHash: map[string]model.Machine{}}
	g, err := New(Config{Rotator: fakeRotator{}, Machines: machines, BootstrapToken: "bootstrap", PublicEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	return g, machines
}

func TestHealth(t *testing.T) {
	g, _ := newTestGateway(t)
	rr := httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/gateway/v1/health", nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"ok":true`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
}

func TestRegisterAndAuthenticate(t *testing.T) {
	g, machines := newTestGateway(t)
	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/gateway/v1/register", strings.NewReader(`{"token":"bootstrap","name":"laptop"}`))
	g.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
	if len(machines.created) != 1 || machines.created[0].Name != "laptop" {
		t.Fatalf("machines=%+v", machines.created)
	}
	if machines.created[0].TokenHash == "" {
		t.Fatal("missing token hash")
	}
	rr = httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/gateway/v1/register", strings.NewReader(`{"token":"bad"}`)))
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("bad token status=%d", rr.Code)
	}
}

func TestForwardRejectsInvalidTargetBeforeReadingBody(t *testing.T) {
	g, machines := newTestGateway(t)
	// 注册一个合法机器，返回 token 的哈希只在测试中生成。
	token := machinePrefix + "test-token"
	m := model.Machine{ID: "m1", Enabled: true, TokenHash: MachineTokenHash(token)}
	machines.byHash[m.TokenHash] = m
	req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader("bad"))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Agy-Session", "s1")
	req.Header.Set("X-Agy-Target-Host", "evil.example")
	req.Header.Set("X-Agy-Target-Path", "/x")
	rr := httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
	if machines.touched != 0 {
		t.Fatalf("invalid target touched machine")
	}
}

const (
	testReadTimeout  = 200 * time.Millisecond
	testWriteTimeout = 300 * time.Millisecond
	testChunks       = 12
	testChunkGap     = 75 * time.Millisecond // 总时长约 900ms，超过两个超时
)

// newTimeoutServer 用和 serve 命令相同的方式给整个服务设置读写超时，只是时间缩短。
func newTimeoutServer(t *testing.T, g *Gateway) *httptest.Server {
	t.Helper()
	s := httptest.NewUnstartedServer(g.Handler())
	s.Config.ReadTimeout = testReadTimeout
	s.Config.WriteTimeout = testWriteTimeout
	s.Start()
	t.Cleanup(s.Close)
	return s
}

func registerTestMachine(machines *fakeMachines) string {
	token := machinePrefix + "test-token"
	m := model.Machine{ID: "m1", Enabled: true, TokenHash: MachineTokenHash(token)}
	machines.byHash[m.TokenHash] = m
	return token
}

// writeSlowly 分块写满 testChunks 个字节，返回写入成功的字节数。
func writeSlowly(w io.Writer, flush func()) int {
	for i := range testChunks {
		if _, err := w.Write([]byte("x")); err != nil {
			return i
		}
		flush()
		time.Sleep(testChunkGap)
	}
	return testChunks
}

func TestForwardStreamOutlivesServerTimeouts(t *testing.T) {
	g, machines := newTestGateway(t)
	token := registerTestMachine(machines)
	g.proxy = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
		rc := http.NewResponseController(w)
		writeSlowly(w, func() { _ = rc.Flush() })
	})
	s := newTimeoutServer(t, g)

	req, err := http.NewRequest(http.MethodPost, s.URL+"/gateway/v1/forward", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Agy-Session", "s1")
	req.Header.Set("X-Agy-Target-Host", "daily-cloudcode-pa.googleapis.com")
	req.Header.Set("X-Agy-Target-Path", "/v1internal:streamGenerateContent?alt=sse")
	resp, err := s.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil || len(body) != testChunks {
		t.Fatalf("流式响应被截断：收到 %d/%d 字节，err=%v", len(body), testChunks, err)
	}
}

func TestTunnelOutlivesServerTimeouts(t *testing.T) {
	g, machines := newTestGateway(t)
	token := registerTestMachine(machines)
	// 上游原样回写收到的内容，同时覆盖上行和下行。
	up, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer up.Close()
	go func() {
		c, err := up.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = io.Copy(c, c)
	}()
	g.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, up.Addr().String())
	}
	s := newTimeoutServer(t, g)

	pr, pw := io.Pipe()
	sent := make(chan int, 1)
	go func() {
		n := writeSlowly(pw, func() {})
		_ = pw.Close()
		sent <- n
	}()
	req, err := http.NewRequest(http.MethodPost, s.URL+"/gateway/v1/tunnel", pr)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Agy-Session", "s1")
	req.Header.Set("X-Agy-Tunnel-Addr", "www.googleapis.com:443")
	resp, err := s.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	_ = pr.Close()
	if n := <-sent; err != nil || n != testChunks || len(body) != testChunks {
		t.Fatalf("隧道被截断：上行 %d 下行 %d，应为 %d，err=%v", n, len(body), testChunks, err)
	}
}
