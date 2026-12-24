package gateway

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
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
	testReadTimeout  = 500 * time.Millisecond
	testWriteTimeout = 700 * time.Millisecond
	testChunks       = 16
	testChunkGap     = 100 * time.Millisecond // 总时长约 1.6s，超过两个超时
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

// closeSpy 在中心端关闭上游连接时关闭 closed。
type closeSpy struct {
	*net.TCPConn
	once   sync.Once
	closed chan struct{}
}

func (c *closeSpy) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.TCPConn.Close()
}

// openTunnel 经真实 http.Server 打开隧道，上游连接交给 upstream 处理。
// 返回的 channel 在中心端关闭上游连接时关闭。
func openTunnel(t *testing.T, ctx context.Context, body io.Reader, upstream func(net.Conn)) (*http.Response, <-chan struct{}) {
	t.Helper()
	g, machines := newTestGateway(t)
	token := registerTestMachine(machines)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		upstream(c)
	}()
	closed := make(chan struct{})
	g.dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		c, err := d.DialContext(ctx, network, ln.Addr().String())
		if err != nil {
			return nil, err
		}
		return &closeSpy{TCPConn: c.(*net.TCPConn), closed: closed}, nil
	}
	s := newTimeoutServer(t, g)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.URL+"/gateway/v1/tunnel", body)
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
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp, closed
}

func TestTunnelOutlivesServerTimeouts(t *testing.T) {
	pr, pw := io.Pipe()
	defer pr.Close()
	sent := make(chan int, 1)
	go func() {
		n := writeSlowly(pw, func() {})
		_ = pw.Close()
		sent <- n
	}()
	// 上游原样回写收到的内容，同时覆盖上行和下行。
	resp, _ := openTunnel(t, context.Background(), pr, func(c net.Conn) { _, _ = io.Copy(c, c) })
	body, err := io.ReadAll(resp.Body)
	_ = pr.Close()
	if n := <-sent; err != nil || n != testChunks || len(body) != testChunks {
		t.Fatalf("隧道被截断：上行 %d 下行 %d，应为 %d，err=%v", n, len(body), testChunks, err)
	}
}

func TestTunnelEndsWhenUpstreamCloses(t *testing.T) {
	pr, pw := io.Pipe() // 客户端不发数据，也不关闭请求体
	defer pw.Close()
	resp, _ := openTunnel(t, context.Background(), pr, func(c net.Conn) { _, _ = c.Write([]byte("bye")) })
	done := make(chan string, 1)
	go func() {
		b, _ := io.ReadAll(resp.Body)
		done <- string(b)
	}()
	select {
	case got := <-done:
		if got != "bye" {
			t.Fatalf("收到 %q，应为 bye", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("上游关闭后客户端没有收到断开")
	}
}

func TestTunnelClosesUpstreamWhenClientLeaves(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	release := make(chan struct{})
	defer close(release)
	// 上游收到半关闭后既不发数据也不断开。
	_, closed := openTunnel(t, ctx, pr, func(net.Conn) { <-release })
	cancel()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("客户端断开后没有关闭上游连接")
	}
}
