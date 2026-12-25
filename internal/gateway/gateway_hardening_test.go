package gateway

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/certs"
	"github.com/riba2534/agy-rotate/internal/lease"
	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/proxy"
)

type syncMachines struct {
	mu      sync.Mutex
	byHash  map[string]model.Machine
	touched int
}

func newSyncMachines() *syncMachines {
	return &syncMachines{byHash: map[string]model.Machine{}}
}

func (f *syncMachines) CreateMachine(_ context.Context, m model.Machine) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.byHash[m.TokenHash] = m
	return nil
}

func (f *syncMachines) GetMachineByTokenHash(_ context.Context, h string) (model.Machine, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m, ok := f.byHash[h]
	if !ok {
		return model.Machine{}, model.ErrNotFound
	}
	return m, nil
}

func (f *syncMachines) TouchMachine(_ context.Context, _, _, _ string, _ time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.touched++
	return nil
}

func (f *syncMachines) addMachine(token string) model.Machine {
	m := model.Machine{ID: "m1", Name: "node", Enabled: true, TokenHash: MachineTokenHash(token)}
	f.mu.Lock()
	f.byHash[m.TokenHash] = m
	f.mu.Unlock()
	return m
}

func (f *syncMachines) touchCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.touched
}

type capturedUpstreamReq struct {
	targetHost string
	requestURI string
	path       string
	rawQuery   string
	forceQuery bool
	header     http.Header
	body       string
}

type gatewayHarness struct {
	gw       *Gateway
	machines *syncMachines
	token    string
	mu       sync.Mutex
	reqs     []capturedUpstreamReq
}

func newGatewayHarness(t *testing.T, allowed []string, upstream http.HandlerFunc) *gatewayHarness {
	t.Helper()
	h := &gatewayHarness{
		machines: newSyncMachines(),
		token:    machinePrefix + "hardening-token",
	}
	h.machines.addMachine(h.token)

	var (
		hostMu   sync.Mutex
		lastHost string
	)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		hostMu.Lock()
		th := lastHost
		hostMu.Unlock()
		h.mu.Lock()
		h.reqs = append(h.reqs, capturedUpstreamReq{
			targetHost: th,
			requestURI: r.RequestURI,
			path:       r.URL.Path,
			rawQuery:   r.URL.RawQuery,
			forceQuery: r.URL.ForceQuery,
			header:     r.Header.Clone(),
			body:       string(body),
		})
		h.mu.Unlock()
		r.Body = io.NopCloser(strings.NewReader(string(body)))
		upstream(w, r)
	}))
	t.Cleanup(up.Close)

	sessions, err := lease.New(lease.Config{Base: fakeRotator{}, Idle: time.Minute, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	g, err := New(Config{
		Rotator:       fakeRotator{},
		Sessions:      sessions,
		Machines:      h.machines,
		AllowedHosts:  allowed,
		PublicEnabled: true,
		Log:           slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	g.proxy = proxy.New(proxy.Config{
		Rotator: sessions,
		Log:     slog.New(slog.DiscardHandler),
		UpstreamURL: func(host string) string {
			hostMu.Lock()
			lastHost = host
			hostMu.Unlock()
			return up.URL
		},
	})
	h.gw = g
	return h
}

func (h *gatewayHarness) captured() []capturedUpstreamReq {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]capturedUpstreamReq, len(h.reqs))
	copy(out, h.reqs)
	return out
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func newTunnelGateway(t *testing.T, dial func(context.Context, string, string) (net.Conn, error)) (*Gateway, string) {
	t.Helper()
	machines := newSyncMachines()
	token := machinePrefix + "tunnel-token"
	machines.addMachine(token)
	g, err := New(Config{
		Rotator:       fakeRotator{},
		Machines:      machines,
		PublicEnabled: true,
		Log:           slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	g.dial = dial
	return g, token
}

func newTunnelRequest(t *testing.T, ctx context.Context, baseURL, token string, body io.Reader) *http.Request {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/gateway/v1/tunnel", body)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = -1
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Agy-Session", "tunnel-s1")
	req.Header.Set("X-Agy-Tunnel-Addr", "www.googleapis.com:443")
	return req
}

func startTestServer(t *testing.T, handler http.Handler, readTimeout, writeTimeout time.Duration, enableHTTP2 bool) (*httptest.Server, *http.Client) {
	t.Helper()
	srv := httptest.NewUnstartedServer(handler)
	srv.Config.ReadTimeout = readTimeout
	srv.Config.WriteTimeout = writeTimeout
	if enableHTTP2 {
		srv.EnableHTTP2 = true
		srv.StartTLS()
		t.Cleanup(srv.Close)
		client := srv.Client()
		t.Cleanup(client.CloseIdleConnections)
		return srv, client
	}
	srv.Start()
	t.Cleanup(srv.Close)
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	t.Cleanup(client.CloseIdleConnections)
	return srv, client
}

func TestNewValidatesAllowedHosts(t *testing.T) {
	badHosts := []string{
		"https://daily-cloudcode-pa.googleapis.com",
		"cloudcode-pa.googleapis.com:443",
		"bad host",
		"a/b",
		"",
		"   ",
		"127.0.0.1",
		"[::1]",
		"-bad.googleapis.com",
		"bad..googleapis.com",
		"cloudcode-pa.googleapis.com.",
		"bad\nhost",
	}
	for _, host := range badHosts {
		_, err := New(Config{
			Rotator:      fakeRotator{},
			Machines:     newSyncMachines(),
			AllowedHosts: []string{host},
		})
		if err == nil {
			t.Errorf("AllowedHosts=[%q] 应被拒绝，但初始化成功", host)
		}
	}

	g, err := New(Config{
		Rotator:      fakeRotator{},
		Machines:     newSyncMachines(),
		AllowedHosts: []string{"  CloudCode-PA.GoogleAPIs.com ", certs.DailyHost},
	})
	if err != nil {
		t.Fatalf("合法 AllowedHosts 初始化失败: %v", err)
	}
	if !g.allowed["cloudcode-pa.googleapis.com"] || !g.allowed[certs.DailyHost] {
		t.Fatalf("allowed=%v", g.allowed)
	}
}

func TestForwardLongLivedSSEClearsDeadlines(t *testing.T) {
	runSSE := func(t *testing.T, enableHTTP2 bool) {
		release := make(chan struct{})
		var once sync.Once
		unblock := func() { once.Do(func() { close(release) }) }
		t.Cleanup(unblock)

		h := newGatewayHarness(t, []string{certs.DailyHost}, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			_, _ = io.WriteString(w, "data: 1\n\n")
			flusher.Flush()
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
			time.Sleep(110 * time.Millisecond)
			_, _ = io.WriteString(w, "data: 2\n\n")
			flusher.Flush()
		})

		srv, client := startTestServer(t, h.gw.Handler(), 80*time.Millisecond, 80*time.Millisecond, enableHTTP2)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/gateway/v1/forward", strings.NewReader(`{"model":"gemini"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+h.token)
		req.Header.Set("X-Agy-Session", "sse-s1")
		req.Header.Set("X-Agy-Target-Host", certs.DailyHost)
		req.Header.Set("X-Agy-Target-Path", "/v1internal:streamGenerateContent?alt=sse")

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("SSE 请求失败: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("status=%d body=%q", resp.StatusCode, b)
		}
		if enableHTTP2 && resp.ProtoMajor != 2 {
			t.Fatalf("Proto=%s, want HTTP/2", resp.Proto)
		}

		// 验证第 1 块在上游放行第 2 块之前就已实时到达客户端。
		br := bufio.NewReader(resp.Body)
		first := make(chan string, 1)
		go func() {
			line, _ := br.ReadString('\n')
			first <- line
		}()
		select {
		case line := <-first:
			if line != "data: 1\n" {
				t.Fatalf("first=%q, want %q", line, "data: 1\n")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("上游放行第二块前未收到第一块 SSE 数据")
		}

		unblock()
		rest, err := io.ReadAll(br)
		if err != nil {
			t.Fatalf("读取剩余 SSE 响应失败: %v", err)
		}
		if string(rest) != "\ndata: 2\n\n" {
			t.Fatalf("rest=%q, want %q", string(rest), "\ndata: 2\n\n")
		}
	}

	t.Run("HTTP/1.1 实时流式输出不被 WriteTimeout 截断", func(t *testing.T) { runSSE(t, false) })
	t.Run("HTTP/2 TLS 实时流式输出不被 WriteTimeout 截断", func(t *testing.T) { runSSE(t, true) })

	t.Run("慢链路请求体不被 ReadTimeout 截断", func(t *testing.T) {
		h := newGatewayHarness(t, []string{certs.DailyHost}, func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			_, _ = w.Write(b)
		})
		srv, client := startTestServer(t, h.gw.Handler(), 80*time.Millisecond, 80*time.Millisecond, false)

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		pr, pw := io.Pipe()
		stopPipe := context.AfterFunc(ctx, func() { _ = pw.Close(); _ = pr.Close() })
		defer stopPipe()
		go func() {
			_, _ = io.WriteString(pw, `{"part":1,`)
			time.Sleep(120 * time.Millisecond)
			_, _ = io.WriteString(pw, `"part2":2}`)
			_ = pw.Close()
		}()

		req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/gateway/v1/forward", pr)
		if err != nil {
			t.Fatal(err)
		}
		req.ContentLength = -1
		req.Header.Set("Authorization", "Bearer "+h.token)
		req.Header.Set("X-Agy-Session", "slow-body-s1")
		req.Header.Set("X-Agy-Target-Host", certs.DailyHost)
		req.Header.Set("X-Agy-Target-Path", "/v1internal:generateContent")

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("慢请求体转发失败: %v", err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("读取响应失败: %v", err)
		}
		if resp.StatusCode != http.StatusOK || string(body) != `{"part":1,"part2":2}` {
			t.Fatalf("status=%d body=%q", resp.StatusCode, body)
		}
	})
}

func TestTunnelLongLivedStreamAndLifecycle(t *testing.T) {
	runEcho := func(t *testing.T, enableHTTP2 bool) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				go func(conn net.Conn) {
					defer conn.Close()
					_, _ = io.Copy(conn, conn)
				}(c)
			}
		}()

		var (
			mu         sync.Mutex
			dialedAddr string
		)
		g, token := newTunnelGateway(t, func(ctx context.Context, network, addr string) (net.Conn, error) {
			mu.Lock()
			dialedAddr = addr
			mu.Unlock()
			var d net.Dialer
			return d.DialContext(ctx, network, ln.Addr().String())
		})
		srv, client := startTestServer(t, g.Handler(), 80*time.Millisecond, 80*time.Millisecond, enableHTTP2)

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		pr, pw := io.Pipe()
		stopPipe := context.AfterFunc(ctx, func() { _ = pw.Close(); _ = pr.Close() })
		defer stopPipe()
		t.Cleanup(func() { _ = pw.Close(); _ = pr.Close() })

		resp, err := client.Do(newTunnelRequest(t, ctx, srv.URL, token, pr))
		if err != nil {
			t.Fatalf("建立隧道失败: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("status=%d body=%q", resp.StatusCode, b)
		}
		if enableHTTP2 && resp.ProtoMajor != 2 {
			t.Fatalf("Proto=%s, want HTTP/2", resp.Proto)
		}

		br := bufio.NewReader(resp.Body)
		for i, msg := range []string{"ping-1\n", "ping-2\n", "ping-3\n"} {
			if i > 0 {
				time.Sleep(100 * time.Millisecond)
			}
			if _, err := io.WriteString(pw, msg); err != nil {
				t.Fatalf("写入第 %d 块失败: %v", i+1, err)
			}
			line, err := br.ReadString('\n')
			if err != nil {
				t.Fatalf("读取第 %d 块回显失败: %v", i+1, err)
			}
			if line != msg {
				t.Fatalf("第 %d 块回显 %q, want %q", i+1, line, msg)
			}
		}
		_ = pw.Close()
		if rest, err := io.ReadAll(br); err != nil || len(rest) != 0 {
			t.Fatalf("隧道关闭后残留 rest=%q err=%v", rest, err)
		}

		mu.Lock()
		gotDial := dialedAddr
		mu.Unlock()
		if gotDial != "www.googleapis.com:443" {
			t.Fatalf("dialedAddr=%q, want www.googleapis.com:443", gotDial)
		}
	}

	t.Run("HTTP/1.1 双向回显清除读写超时", func(t *testing.T) { runEcho(t, false) })
	t.Run("HTTP/2 TLS 双向回显清除读写超时", func(t *testing.T) { runEcho(t, true) })

	t.Run("上游先 EOF 且客户端请求体未关闭时及时结束", func(t *testing.T) {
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
			_, _ = io.WriteString(c, "upstream-eof\n")
			_ = c.Close()
		}()

		g, token := newTunnelGateway(t, func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, ln.Addr().String())
		})
		handlerDone := make(chan struct{})
		wrapped := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(handlerDone)
			g.Handler().ServeHTTP(w, r)
		})
		srv, client := startTestServer(t, wrapped, 5*time.Second, 5*time.Second, false)

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		pr, pw := io.Pipe()
		stopPipe := context.AfterFunc(ctx, func() { _ = pw.Close(); _ = pr.Close() })
		defer stopPipe()
		t.Cleanup(func() { _ = pw.Close(); _ = pr.Close() })

		resp, err := client.Do(newTunnelRequest(t, ctx, srv.URL, token, pr))
		if err != nil {
			t.Fatalf("建立隧道失败: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status=%d, want 200", resp.StatusCode)
		}

		bodyCh := make(chan string, 1)
		errCh := make(chan error, 1)
		go func() {
			b, err := io.ReadAll(resp.Body)
			if err != nil {
				errCh <- err
				return
			}
			bodyCh <- string(b)
		}()
		select {
		case err := <-errCh:
			t.Fatalf("读取响应失败: %v", err)
		case body := <-bodyCh:
			if body != "upstream-eof\n" {
				t.Fatalf("body=%q, want %q", body, "upstream-eof\n")
			}
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("上游关闭后客户端响应体卡死未返回 EOF")
		}
		select {
		case <-handlerDone:
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("上游关闭后服务端 tunnel handler 卡死未退出")
		}
	})

	runCancel := func(t *testing.T, enableHTTP2 bool) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ln.Close() })

		accepted := make(chan struct{})
		releasePeer := make(chan struct{})
		defer close(releasePeer)
		go func() {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
			close(accepted)
			// 静默上游保持连接打开不回写也不主动关闭，直到测试清理。
			<-releasePeer
		}()

		upClosed := make(chan struct{})
		g, token := newTunnelGateway(t, func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			c, err := d.DialContext(ctx, network, ln.Addr().String())
			if err != nil {
				return nil, err
			}
			return &closeTrackingConn{Conn: c, closed: upClosed}, nil
		})
		handlerDone := make(chan struct{})
		wrapped := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(handlerDone)
			g.Handler().ServeHTTP(w, r)
		})
		srv, client := startTestServer(t, wrapped, 5*time.Second, 5*time.Second, enableHTTP2)

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		pr, pw := io.Pipe()
		stopPipe := context.AfterFunc(ctx, func() { _ = pw.CloseWithError(context.Canceled); _ = pr.Close() })
		defer stopPipe()
		t.Cleanup(func() { _ = pw.Close(); _ = pr.Close() })

		resp, err := client.Do(newTunnelRequest(t, ctx, srv.URL, token, pr))
		if err != nil {
			t.Fatalf("建立隧道失败: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status=%d, want 200", resp.StatusCode)
		}
		select {
		case <-accepted:
		case <-time.After(2 * time.Second):
			t.Fatal("上游未收到隧道连接")
		}

		cancel()
		select {
		case <-upClosed:
		case <-time.After(2 * time.Second):
			t.Fatal("取消请求后静默上游连接未被及时关闭")
		}
		select {
		case <-handlerDone:
		case <-time.After(2 * time.Second):
			t.Fatal("取消请求后服务端 tunnel handler 未及时退出")
		}
	}
	t.Run("HTTP/1.1 上游静默时取消请求立即关闭上游", func(t *testing.T) { runCancel(t, false) })
	t.Run("HTTP/2 TLS 上游静默时取消请求立即关闭上游", func(t *testing.T) { runCancel(t, true) })

	t.Run("HTTP/1.1 隧道关闭后同一客户端后续请求不受影响", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				go func(conn net.Conn) {
					defer conn.Close()
					_, _ = io.Copy(conn, conn)
				}(c)
			}
		}()

		g, token := newTunnelGateway(t, func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, ln.Addr().String())
		})
		srv, client := startTestServer(t, g.Handler(), 5*time.Second, 5*time.Second, false)

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		resp1, err := client.Do(newTunnelRequest(t, ctx, srv.URL, token, strings.NewReader("first-tunnel\n")))
		if err != nil {
			t.Fatalf("第一次隧道失败: %v", err)
		}
		body1, err := io.ReadAll(resp1.Body)
		_ = resp1.Body.Close()
		if err != nil || resp1.StatusCode != http.StatusOK || string(body1) != "first-tunnel\n" {
			t.Fatalf("第一次隧道响应异常: status=%d body=%q err=%v", resp1.StatusCode, string(body1), err)
		}
		if !resp1.Close {
			t.Fatalf("HTTP/1.1 隧道响应应设置 Connection: close")
		}

		hbReq, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/gateway/v1/heartbeat", nil)
		if err != nil {
			t.Fatal(err)
		}
		hbReq.Header.Set("Authorization", "Bearer "+token)
		hbResp, err := client.Do(hbReq)
		if err != nil {
			t.Fatalf("隧道后的 heartbeat 失败: %v", err)
		}
		_ = hbResp.Body.Close()
		if hbResp.StatusCode != http.StatusOK {
			t.Fatalf("隧道后的 heartbeat status=%d, want 200", hbResp.StatusCode)
		}

		resp2, err := client.Do(newTunnelRequest(t, ctx, srv.URL, token, strings.NewReader("second-tunnel\n")))
		if err != nil {
			t.Fatalf("第二次隧道失败: %v", err)
		}
		body2, err := io.ReadAll(resp2.Body)
		_ = resp2.Body.Close()
		if err != nil || resp2.StatusCode != http.StatusOK || string(body2) != "second-tunnel\n" {
			t.Fatalf("第二次隧道响应异常: status=%d body=%q err=%v", resp2.StatusCode, string(body2), err)
		}
	})

	t.Run("HTTP/1.1 建连失败且请求体未关闭时立即返回 502", func(t *testing.T) {
		g, token := newTunnelGateway(t, func(context.Context, string, string) (net.Conn, error) {
			return nil, errors.New("dial refused")
		})
		handlerDone := make(chan struct{})
		wrapped := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(handlerDone)
			g.Handler().ServeHTTP(w, r)
		})
		// 使用较长的 ReadTimeout，确保不会靠超时碰巧解阻塞。
		srv, client := startTestServer(t, wrapped, 10*time.Second, 10*time.Second, false)

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		pr, pw := io.Pipe()
		stopPipe := context.AfterFunc(ctx, func() { _ = pw.Close(); _ = pr.Close() })
		defer stopPipe()
		t.Cleanup(func() { _ = pw.Close(); _ = pr.Close() })

		type result struct {
			status int
			body   string
			err    error
		}
		resCh := make(chan result, 1)
		go func() {
			resp, err := client.Do(newTunnelRequest(t, ctx, srv.URL, token, pr))
			if err != nil {
				resCh <- result{err: err}
				return
			}
			defer resp.Body.Close()
			b, err := io.ReadAll(resp.Body)
			resCh <- result{status: resp.StatusCode, body: string(b), err: err}
		}()

		select {
		case res := <-resCh:
			if res.err != nil {
				t.Fatalf("请求失败: %v", res.err)
			}
			if res.status != http.StatusBadGateway || !strings.Contains(res.body, "tunnel connection failed") {
				t.Fatalf("status=%d body=%q, want 502", res.status, res.body)
			}
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("HTTP/1.1 隧道建连失败时 502 响应卡死")
		}
		select {
		case <-handlerDone:
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("HTTP/1.1 隧道建连失败后 handler 未及时退出")
		}
	})
}

type closeTrackingConn struct {
	net.Conn
	once   sync.Once
	closed chan struct{}
}

func (c *closeTrackingConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.Conn.Close()
}

func (c *closeTrackingConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

type noFlushResponseWriter struct {
	hdr http.Header
}

func (w *noFlushResponseWriter) Header() http.Header         { return w.hdr }
func (w *noFlushResponseWriter) Write(p []byte) (int, error) { return len(p), nil }
func (w *noFlushResponseWriter) WriteHeader(int)             {}

type errFlushResponseWriter struct {
	noFlushResponseWriter
	flushErr error
}

func (w *errFlushResponseWriter) FlushError() error { return w.flushErr }

func TestTunnelFlushWriterErrorPropagation(t *testing.T) {
	wantErr := errors.New("broken pipe")
	ew := &errFlushResponseWriter{noFlushResponseWriter: noFlushResponseWriter{hdr: http.Header{}}, flushErr: wantErr}
	tw := tunnelFlushWriter{ResponseWriter: ew, controller: http.NewResponseController(ew)}
	if _, err := tw.Write([]byte("hi")); !errors.Is(err, wantErr) {
		t.Fatalf("err=%v, want %v", err, wantErr)
	}

	nw := &noFlushResponseWriter{hdr: http.Header{}}
	tw2 := tunnelFlushWriter{ResponseWriter: nw, controller: http.NewResponseController(nw)}
	if n, err := tw2.Write([]byte("hi")); err != nil || n != 2 {
		t.Fatalf("n=%d err=%v, want 2 nil", n, err)
	}
}

type deadlineErrResponseWriter struct {
	*httptest.ResponseRecorder
	fullDuplexErr error
	readErr       error
	writeErr      error
}

func (w *deadlineErrResponseWriter) EnableFullDuplex() error          { return w.fullDuplexErr }
func (w *deadlineErrResponseWriter) SetReadDeadline(time.Time) error  { return w.readErr }
func (w *deadlineErrResponseWriter) SetWriteDeadline(time.Time) error { return w.writeErr }

func TestClearStreamDeadlinesErrors(t *testing.T) {
	t.Run("forward 遇到非 ErrNotSupported 错误返回 500 且不转发", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			readErr  error
			writeErr error
		}{
			{name: "read deadline error", readErr: errors.New("read deadline broken")},
			{name: "write deadline error", writeErr: errors.New("write deadline broken")},
		} {
			t.Run(tc.name, func(t *testing.T) {
				h := newGatewayHarness(t, []string{certs.DailyHost}, func(w http.ResponseWriter, r *http.Request) {
					_, _ = io.WriteString(w, "ok")
				})
				req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader(`{}`))
				req.Header.Set("Authorization", "Bearer "+h.token)
				req.Header.Set("X-Agy-Session", "s-deadline")
				req.Header.Set("X-Agy-Target-Host", certs.DailyHost)
				req.Header.Set("X-Agy-Target-Path", "/v1internal:generateContent")

				w := &deadlineErrResponseWriter{
					ResponseRecorder: httptest.NewRecorder(),
					readErr:          tc.readErr,
					writeErr:         tc.writeErr,
				}
				h.gw.Handler().ServeHTTP(w, req)
				if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "could not clear stream deadlines") {
					t.Fatalf("status=%d body=%q, want 500", w.Code, w.Body.String())
				}
				if len(h.captured()) != 0 {
					t.Fatalf("清除超时失败后不应转发上游，收到 %d 次", len(h.captured()))
				}
			})
		}
	})

	t.Run("tunnel 遇到非 ErrNotSupported 错误返回 500 并关闭上游连接", func(t *testing.T) {
		upClosed := make(chan struct{})
		g, token := newTunnelGateway(t, func(context.Context, string, string) (net.Conn, error) {
			c1, c2 := net.Pipe()
			t.Cleanup(func() { _ = c2.Close() })
			return &closeTrackingConn{Conn: c1, closed: upClosed}, nil
		})
		req := httptest.NewRequest(http.MethodPost, "/gateway/v1/tunnel", strings.NewReader(""))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Agy-Session", "s-tunnel-deadline")
		req.Header.Set("X-Agy-Tunnel-Addr", "www.googleapis.com:443")

		w := &deadlineErrResponseWriter{
			ResponseRecorder: httptest.NewRecorder(),
			writeErr:         errors.New("write deadline broken"),
		}
		g.Handler().ServeHTTP(w, req)
		if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "could not clear tunnel deadlines") {
			t.Fatalf("status=%d body=%q, want 500", w.Code, w.Body.String())
		}
		if w.Header().Get("Connection") != "close" {
			t.Fatalf("HTTP/1.1 失败时应设置 Connection: close，得到 %q", w.Header().Get("Connection"))
		}
		select {
		case <-upClosed:
		case <-time.After(time.Second):
			t.Fatal("清除隧道超时失败后未关闭上游连接")
		}
	})
}

func TestForwardMultiTargetHostRouting(t *testing.T) {
	allowed := []string{certs.DailyHost, "cloudcode-pa.googleapis.com"}
	h := newGatewayHarness(t, allowed, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	})

	do := func(targetHost string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+h.token)
		req.Header.Set("X-Agy-Session", "s-multi")
		req.Header.Set("X-Agy-Target-Host", targetHost)
		req.Header.Set("X-Agy-Target-Path", "/v1internal:loadCodeAssist")
		rr := httptest.NewRecorder()
		h.gw.Handler().ServeHTTP(rr, req)
		return rr
	}

	if rr := do("cloudcode-pa.googleapis.com"); rr.Code != http.StatusOK {
		t.Fatalf("cloudcode-pa status=%d body=%s", rr.Code, rr.Body.String())
	}
	if rr := do("  CloudCode-PA.GoogleAPIs.com "); rr.Code != http.StatusOK {
		t.Fatalf("mixed-case cloudcode-pa status=%d body=%s", rr.Code, rr.Body.String())
	}
	if rr := do(certs.DailyHost); rr.Code != http.StatusOK {
		t.Fatalf("daily status=%d body=%s", rr.Code, rr.Body.String())
	}
	if rr := do("evil.googleapis.com"); rr.Code != http.StatusForbidden {
		t.Fatalf("disallowed host status=%d, want 403", rr.Code)
	}
	if rr := do(""); rr.Code != http.StatusForbidden {
		t.Fatalf("empty host status=%d, want 403", rr.Code)
	}

	reqs := h.captured()
	if len(reqs) != 3 {
		t.Fatalf("captured=%d, want 3", len(reqs))
	}
	wantHosts := []string{"cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com", certs.DailyHost}
	for i, want := range wantHosts {
		if reqs[i].targetHost != want {
			t.Errorf("req[%d].targetHost=%q, want %q", i, reqs[i].targetHost, want)
		}
	}

	t.Run("默认 UpstreamURL 发出真实 HTTPS 目标主机权威", func(t *testing.T) {
		machines := newSyncMachines()
		token := machinePrefix + "authority-token"
		machines.addMachine(token)
		sessions, err := lease.New(lease.Config{Base: fakeRotator{}, Idle: time.Minute, Log: slog.New(slog.DiscardHandler)})
		if err != nil {
			t.Fatal(err)
		}
		g, err := New(Config{
			Rotator:       fakeRotator{},
			Sessions:      sessions,
			Machines:      machines,
			AllowedHosts:  allowed,
			PublicEnabled: true,
			Log:           slog.New(slog.DiscardHandler),
		})
		if err != nil {
			t.Fatal(err)
		}

		var gotReq *http.Request
		// 不替换 UpstreamURL，直接用捕获 Transport 验证默认 "https://"+host 权威。
		g.proxy = proxy.New(proxy.Config{
			Rotator: sessions,
			Log:     slog.New(slog.DiscardHandler),
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				gotReq = r.Clone(r.Context())
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
				}, nil
			}),
		})

		req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Agy-Session", "s-auth")
		req.Header.Set("X-Agy-Target-Host", "cloudcode-pa.googleapis.com")
		req.Header.Set("X-Agy-Target-Path", "/v1internal:loadCodeAssist")
		rr := httptest.NewRecorder()
		g.Handler().ServeHTTP(rr, req)
		if rr.Code != http.StatusOK || gotReq == nil {
			t.Fatalf("status=%d body=%q gotReq=%v", rr.Code, rr.Body.String(), gotReq)
		}
		if gotReq.URL.Scheme != "https" || gotReq.URL.Host != "cloudcode-pa.googleapis.com" {
			t.Fatalf("outbound URL=%s, want https://cloudcode-pa.googleapis.com/...", gotReq.URL.String())
		}
	})
}

func TestForwardPathValidationAndRawPathPreservation(t *testing.T) {
	h := newGatewayHarness(t, []string{certs.DailyHost}, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	})

	badPaths := []string{
		"",
		"v1internal:generateContent",
		"https://evil.example/v1",
		"//evil",
		"//evil.example/x",
		"/../etc",
		"/a/b/../c",
		"/a/./b",
		"/.",
		"/..",
		"/%2e%2e/x",
		"/%2E%2E/x",
		"/.%2e/x",
		"/%2e/x",
		"/%2f..",
		"/a%2fb",
		"/%2Fetc",
		"/%5c..",
		`/a\b`,
		"/a\nb",
		"/a\rb",
		"/a\x00b",
		"/a\x7fb",
		"/a%0ab",
		"/a%00b",
		"/v1internal:generateContent#frag",
		"/v1internal:generateContent?a=1 b",
		"/v1internal%ZZbad",
		"/healthz",
		"/healthz?x=1",
		"/HEALTHZ",
		"/healthz/",
		"/%68ealthz",
	}
	for _, p := range badPaths {
		req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+h.token)
		req.Header.Set("X-Agy-Session", "s-path")
		req.Header.Set("X-Agy-Target-Host", certs.DailyHost)
		req.Header.Set("X-Agy-Target-Path", p)
		rr := httptest.NewRecorder()
		h.gw.Handler().ServeHTTP(rr, req)
		if rr.Code != http.StatusBadRequest {
			t.Errorf("path=%q status=%d, want 400 (body=%s)", p, rr.Code, rr.Body.String())
		}
	}
	if n := len(h.captured()); n != 0 {
		t.Fatalf("非法路径不应转发到上游，收到 %d 次", n)
	}
	if tc := h.machines.touchCount(); tc != 0 {
		t.Fatalf("非法路径不应触发 TouchMachine，调用了 %d 次", tc)
	}

	// 合法转义（例如 %3A）与末尾空查询分隔符 ? 应原样保留，不得发生二次编码或丢失。
	goodPaths := []struct {
		raw        string
		wantURI    string
		wantPath   string
		wantQ      string
		wantForceQ bool
	}{
		{
			raw:      "/v1internal%3AstreamGenerateContent?alt=sse&trace=1",
			wantURI:  "/v1internal%3AstreamGenerateContent?alt=sse&trace=1",
			wantPath: "/v1internal:streamGenerateContent",
			wantQ:    "alt=sse&trace=1",
		},
		{
			raw:      "/v1internal:loadCodeAssist?foo=bar&x=1",
			wantURI:  "/v1internal:loadCodeAssist?foo=bar&x=1",
			wantPath: "/v1internal:loadCodeAssist",
			wantQ:    "foo=bar&x=1",
		},
		{
			raw:        "/v1internal:loadCodeAssist?",
			wantURI:    "/v1internal:loadCodeAssist?",
			wantPath:   "/v1internal:loadCodeAssist",
			wantQ:      "",
			wantForceQ: true,
		},
	}
	for _, tc := range goodPaths {
		req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+h.token)
		req.Header.Set("X-Agy-Session", "s-path")
		req.Header.Set("X-Agy-Target-Host", certs.DailyHost)
		req.Header.Set("X-Agy-Target-Path", tc.raw)
		rr := httptest.NewRecorder()
		h.gw.Handler().ServeHTTP(rr, req)
		if rr.Code != http.StatusOK {
			t.Fatalf("path=%q status=%d body=%s", tc.raw, rr.Code, rr.Body.String())
		}
	}

	reqs := h.captured()
	if len(reqs) != len(goodPaths) {
		t.Fatalf("captured=%d, want %d", len(reqs), len(goodPaths))
	}
	for i, tc := range goodPaths {
		got := reqs[i]
		if got.requestURI != tc.wantURI {
			t.Errorf("req[%d].requestURI=%q, want %q", i, got.requestURI, tc.wantURI)
		}
		if strings.Contains(got.requestURI, "%253A") {
			t.Errorf("req[%d].requestURI 发生了二次编码: %q", i, got.requestURI)
		}
		if got.path != tc.wantPath || got.rawQuery != tc.wantQ || got.forceQuery != tc.wantForceQ {
			t.Errorf("req[%d] path=%q query=%q forceQuery=%v, want %q %q %v",
				i, got.path, got.rawQuery, got.forceQuery, tc.wantPath, tc.wantQ, tc.wantForceQ)
		}
	}
}

// 清洗请求头不能把浏览器特征删掉，否则网页请求会绕过 proxy 的拦截，消耗账号池额度。
func TestForwardRejectsBrowserRequests(t *testing.T) {
	h := newGatewayHarness(t, []string{certs.DailyHost}, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	})
	for k, v := range map[string]string{
		"Origin":         "https://evil.example",
		"Sec-Fetch-Site": "cross-site",
		"sec-fetch-mode": "no-cors",
	} {
		req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+h.token)
		req.Header.Set("X-Agy-Session", "s-browser")
		req.Header.Set("X-Agy-Target-Host", certs.DailyHost)
		req.Header.Set("X-Agy-Target-Path", "/v1internal:generateContent")
		req.Header[k] = []string{v}
		rr := httptest.NewRecorder()
		h.gw.Handler().ServeHTTP(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Errorf("%s: status=%d body=%s, want 403", k, rr.Code, rr.Body.String())
		}
	}
	if n := len(h.captured()); n != 0 {
		t.Fatalf("浏览器请求不应转发到上游，收到 %d 次", n)
	}
}

func TestForwardHeaderSanitization(t *testing.T) {
	h := newGatewayHarness(t, []string{certs.DailyHost}, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok")
	})

	req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader(`{"ok":true}`))
	req.Header.Set("Authorization", "Bearer "+h.token)
	req.Header.Set("X-Agy-Session", "s-hdr")
	req.Header.Set("X-Agy-Target-Host", certs.DailyHost)
	req.Header.Set("X-Agy-Target-Path", "/v1internal:generateContent")
	req.Header.Set("X-Agy-Client-Version", "1.2.3")
	req.Header.Set("X-Agy-Extra", "internal")
	req.Header.Set("X-Request-ID", "req-99")
	req.Header.Set("Cookie", "session=secret")
	req.Header.Set("X-Forwarded-For", "1.2.3.4")
	req.Header.Set("X-Forwarded-Host", "spoof.example")
	req.Header.Set("Forwarded", "for=1.2.3.4")
	req.Header.Set("X-Real-IP", "5.6.7.8")
	req.Header.Set("Proxy-Authorization", "Basic secret")
	req.Header.Set("Connection", "keep-alive, X-Secret-Hop")
	req.Header.Set("Keep-Alive", "timeout=5")
	req.Header.Set("X-Secret-Hop", "must-strip")
	req.Header["x-agy-lower"] = []string{"internal-lower"}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "agy-test/1.0")
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("X-Custom-Allowed", "preserve")

	rr := httptest.NewRecorder()
	h.gw.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}

	reqs := h.captured()
	if len(reqs) != 1 {
		t.Fatalf("captured=%d, want 1", len(reqs))
	}
	got := reqs[0].header

	// 上游 Authorization 必须来自账号池，不能透传机器 token。
	if auth := got.Get("Authorization"); auth != "Bearer token" {
		t.Fatalf("Authorization=%q, want Bearer token", auth)
	}
	stripped := []string{
		"Cookie",
		"X-Forwarded-For", "X-Forwarded-Host", "Forwarded", "X-Real-IP",
		"Proxy-Authorization", "Connection", "Keep-Alive", "X-Secret-Hop",
		"X-Agy-Session", "X-Agy-Target-Host", "X-Agy-Target-Path",
		"X-Agy-Client-Version", "X-Agy-Extra", "X-Agy-Lower", "X-Request-ID",
	}
	for _, k := range stripped {
		if v := got.Get(k); v != "" {
			t.Errorf("请求头 %s 应被清洗，仍收到 %q", k, v)
		}
	}
	kept := map[string]string{
		"Content-Type":     "application/json",
		"User-Agent":       "agy-test/1.0",
		"Accept":           "text/event-stream",
		"X-Custom-Allowed": "preserve",
	}
	for k, want := range kept {
		if v := got.Get(k); v != want {
			t.Errorf("请求头 %s=%q, want %q", k, v, want)
		}
	}
}

type countingRotator struct {
	fakeRotator
	picks atomic.Int64
}

func (r *countingRotator) Pick(ctx context.Context, g model.Group, exclude []string) (model.Lease, error) {
	r.picks.Add(1)
	return r.fakeRotator.Pick(ctx, g, exclude)
}

func TestForwardMaxBodyReturns413(t *testing.T) {
	const maxBody = 64
	machines := newSyncMachines()
	token := machinePrefix + "maxbody-token"
	machines.addMachine(token)

	var (
		upMu     sync.Mutex
		upBodies []string
	)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		upMu.Lock()
		upBodies = append(upBodies, string(b))
		upMu.Unlock()
		_, _ = w.Write(b)
	}))
	t.Cleanup(up.Close)

	rot := &countingRotator{}
	sessions, err := lease.New(lease.Config{Base: rot, Idle: time.Minute, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	g, err := New(Config{
		Rotator:       rot,
		Sessions:      sessions,
		Machines:      machines,
		AllowedHosts:  []string{certs.DailyHost},
		MaxBody:       maxBody,
		PublicEnabled: true,
		Log:           slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatal(err)
	}
	g.proxy = proxy.New(proxy.Config{
		Rotator:     sessions,
		Log:         slog.New(slog.DiscardHandler),
		UpstreamURL: func(string) string { return up.URL },
	})

	srv, client := startTestServer(t, g.Handler(), 5*time.Second, 5*time.Second, false)

	doForward := func(body io.Reader, chunked bool) (int, []byte) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, srv.URL+"/gateway/v1/forward", body)
		if err != nil {
			t.Fatal(err)
		}
		if chunked {
			req.ContentLength = -1
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Agy-Session", "s-maxbody")
		req.Header.Set("X-Agy-Target-Host", certs.DailyHost)
		req.Header.Set("X-Agy-Target-Path", "/v1internal:generateContent")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, b
	}

	overBody := `{"p":"` + strings.Repeat("a", maxBody+1-len(`{"p":""}`)) + `"}`
	exactBody := `{"p":"` + strings.Repeat("a", maxBody-len(`{"p":""}`)) + `"}`
	if len(overBody) != maxBody+1 || len(exactBody) != maxBody {
		t.Fatalf("unexpected fixture lengths: over=%d exact=%d", len(overBody), len(exactBody))
	}

	// 1. 超过配置 MaxBody（65 字节）应返回 413，不调用 Rotator.Pick，不转发上游，也不误报 64MB。
	code, respBody := doForward(strings.NewReader(overBody), false)
	if code != http.StatusRequestEntityTooLarge {
		t.Fatalf("65-byte body status=%d body=%s, want 413", code, respBody)
	}
	var env struct {
		Error struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Status  string `json:"status"`
		} `json:"error"`
	}
	if err := json.Unmarshal(respBody, &env); err != nil {
		t.Fatalf("invalid json error body %q: %v", respBody, err)
	}
	if env.Error.Code != http.StatusRequestEntityTooLarge || env.Error.Status != "INVALID_ARGUMENT" {
		t.Fatalf("unexpected error envelope: %+v", env.Error)
	}
	if strings.Contains(env.Error.Message, "64MB") {
		t.Fatalf("gateway MaxBody=64 不应误报 64MB: %q", env.Error.Message)
	}
	if got := rot.picks.Load(); got != 0 {
		t.Fatalf("超限请求不应调用 Rotator.Pick，实际调用 %d 次", got)
	}
	upMu.Lock()
	if len(upBodies) != 0 {
		upMu.Unlock()
		t.Fatalf("超限请求不应到达上游，收到 %d 次", len(upBodies))
	}
	upMu.Unlock()

	// 2. 恰好等于配置 MaxBody（64 字节）应正常转发并返回 200。
	code, respBody = doForward(strings.NewReader(exactBody), false)
	if code != http.StatusOK || string(respBody) != exactBody {
		t.Fatalf("64-byte body status=%d body=%q, want 200 %q", code, respBody, exactBody)
	}
	if got := rot.picks.Load(); got != 1 {
		t.Fatalf("合法请求后 Rotator.Pick=%d, want 1", got)
	}
	upMu.Lock()
	if len(upBodies) != 1 || upBodies[0] != exactBody {
		upMu.Unlock()
		t.Fatalf("upstream bodies=%v, want [%q]", upBodies, exactBody)
	}
	upMu.Unlock()

	// 3. chunked 流式 65 字节同样返回 413 且不再触发 Rotator.Pick。
	code, respBody = doForward(struct{ io.Reader }{strings.NewReader(overBody)}, true)
	if code != http.StatusRequestEntityTooLarge {
		t.Fatalf("chunked 65-byte body status=%d body=%s, want 413", code, respBody)
	}
	if got := rot.picks.Load(); got != 1 {
		t.Fatalf("chunked 超限请求不应调用 Rotator.Pick，实际累计 %d 次", got)
	}
}
