package client

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestAgentForwardHeadersAndStreaming(t *testing.T) {
	var got http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		if r.URL.Path != "/gateway/v1/forward" {
			t.Errorf("path %s", r.URL.Path)
		}
		b, _ := io.ReadAll(r.Body)
		if string(b) != `{"x":1}` {
			t.Errorf("body %q", b)
		}
		w.Header().Set("X-Test", "ok")
		w.WriteHeader(202)
		_, _ = io.WriteString(w, "part1")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		_, _ = io.WriteString(w, "part2")
	}))
	defer srv.Close()
	a, err := NewAgent(AgentConfig{Server: srv.URL, Token: "agy_machine_t", Session: "agy-session", CADir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:1/v1internal:generateContent", strings.NewReader(`{"x":1}`))
	req.Header.Set("Authorization", "old")
	rr := httptest.NewRecorder()
	a.forward(rr, req, "daily-cloudcode-pa.googleapis.com")
	if rr.Code != 202 || rr.Body.String() != "part1part2" || rr.Header().Get("X-Test") != "ok" {
		t.Fatalf("response %d %q %#v", rr.Code, rr.Body.String(), rr.Header())
	}
	if got.Get("Authorization") != "Bearer agy_machine_t" || got.Get("X-Agy-Session") != "agy-session" || got.Get("X-Agy-Target-Host") != "daily-cloudcode-pa.googleapis.com" {
		t.Fatalf("headers %#v", got)
	}
	if got.Get("X-Agy-Target-Path") != "/v1internal:generateContent" {
		t.Fatalf("target path %q", got.Get("X-Agy-Target-Path"))
	}
}

func TestAgentRejectsLargeBody(t *testing.T) {
	a, err := NewAgent(AgentConfig{Server: "http://example.test", Token: "t", Session: "s", CADir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:1/", strings.NewReader(strings.Repeat("x", maxBody+1)))
	rr := httptest.NewRecorder()
	a.forward(rr, req, "daily-cloudcode-pa.googleapis.com")
	if rr.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status %d", rr.Code)
	}
}

func TestAgentContextShutdown(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer srv.Close()
	a, err := NewAgent(AgentConfig{Server: srv.URL, Token: "t", Session: "s", Listen: "127.0.0.1:0", CADir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := a.ListenAndServe(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestSingleConnListenerWaitsForConnectionClose(t *testing.T) {
	left, right := net.Pipe()
	defer right.Close()
	l := newSingleConnListener(left)
	first, err := l.Accept()
	if err != nil {
		t.Fatal(err)
	}
	second := make(chan error, 1)
	go func() {
		_, err := l.Accept()
		second <- err
	}()
	select {
	case err := <-second:
		t.Fatalf("second Accept returned before the connection closed: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	_ = first.Close()
	select {
	case err := <-second:
		if err == nil {
			t.Fatal("second Accept unexpectedly succeeded")
		}
	case <-time.After(time.Second):
		t.Fatal("second Accept did not unblock after connection close")
	}
}

func TestAgentCONNECTForward(t *testing.T) {
	central := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/gateway/v1/forward" || r.Header.Get("X-Agy-Target-Host") != "daily-cloudcode-pa.googleapis.com" {
			t.Fatalf("unexpected gateway request %s %#v", r.URL, r.Header)
		}
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer central.Close()
	a, err := NewAgent(AgentConfig{Server: central.URL, Token: "agy_machine_t", Session: "agy-session", CADir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	proxy := httptest.NewServer(a)
	defer proxy.Close()
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(a.ca.CertPEM()) {
		t.Fatal("append agent CA")
	}
	proxyURL, _ := url.Parse(proxy.URL)
	client := &http.Client{Transport: &http.Transport{
		Proxy:           http.ProxyURL(proxyURL),
		TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
	}}
	resp, err := client.Post("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusAccepted || string(b) != `{"ok":true}` {
		t.Fatalf("response %d %q", resp.StatusCode, b)
	}
}

func TestAgentForwardAbortsTruncatedStream(t *testing.T) {
	central := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Error("gateway ResponseWriter does not support hijack")
			return
		}
		conn, brw, err := hj.Hijack()
		if err != nil {
			t.Errorf("hijack gateway conn: %v", err)
			return
		}
		// 写出不完整的 chunked 流并直接断开，模拟网关/上游在流式响应中途断连。
		_, _ = brw.WriteString("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n5\r\npart1\r\n")
		_ = brw.Flush()
		_ = conn.Close()
	}))
	defer central.Close()

	a, err := NewAgent(AgentConfig{Server: central.URL, Token: "agy_machine_t", Session: "agy-session", CADir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	agentSrv := httptest.NewServer(a)
	defer agentSrv.Close()

	resp, err := agentSrv.Client().Post(agentSrv.URL+"/v1internal:streamGenerateContent", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err == nil {
		t.Fatalf("expected truncated stream read error, got nil (body=%q)", body)
	}
	if string(body) != "part1" {
		t.Fatalf("expected first chunk before abort, got %q", body)
	}
}

func startCentral(t *testing.T, http2 bool, h http.Handler) (*httptest.Server, *http.Client) {
	t.Helper()
	s := httptest.NewUnstartedServer(h)
	if http2 {
		s.EnableHTTP2 = true
		s.Config.HTTP2 = &http.HTTP2Config{MaxReadFrameSize: 16 << 10, MaxReceiveBufferPerStream: 64 << 10, MaxReceiveBufferPerConnection: 64 << 10}
		s.StartTLS()
	} else {
		s.Start()
	}
	tr := s.Client().Transport.(*http.Transport).Clone()
	tr.ForceAttemptHTTP2 = http2
	hc := &http.Client{Transport: tr}
	t.Cleanup(func() { hc.CloseIdleConnections(); s.Close() })
	return s, hc
}

func startDuplex(t *testing.T, w http.ResponseWriter, r *http.Request, http2 bool) *http.ResponseController {
	if (http2 && r.ProtoMajor != 2) || (!http2 && r.ProtoMajor != 1) {
		t.Errorf("unexpected proto HTTP/%d (http2=%v)", r.ProtoMajor, http2)
	}
	rc := http.NewResponseController(w)
	if err := rc.EnableFullDuplex(); err != nil {
		t.Errorf("EnableFullDuplex: %v", err)
		return nil
	}
	if r.ProtoMajor == 1 {
		w.Header().Set("Connection", "close")
	}
	w.WriteHeader(http.StatusOK)
	_ = rc.Flush()
	return rc
}

func dialCONNECT(t *testing.T, addr, target string) *net.TCPConn {
	t.Helper()
	raw, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	c := raw.(*net.TCPConn)
	t.Cleanup(func() { _ = c.Close() })
	_ = c.SetDeadline(time.Now().Add(2 * time.Second))
	_, _ = fmt.Fprintf(c, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target)
	var hdr bytes.Buffer
	for b := make([]byte, 1); !bytes.HasSuffix(hdr.Bytes(), []byte("\r\n\r\n")); {
		if _, err := c.Read(b); err != nil {
			t.Fatalf("read CONNECT header: %v", err)
		}
		hdr.WriteByte(b[0])
	}
	_ = c.SetDeadline(time.Time{})
	if !strings.HasPrefix(hdr.String(), "HTTP/1.1 200 ") {
		t.Fatalf("CONNECT response: %q", hdr.String())
	}
	return c
}

func readExpect(r io.Reader, want string) error {
	if c, ok := r.(net.Conn); ok {
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		defer c.SetReadDeadline(time.Time{})
	}
	buf := make([]byte, len(want))
	if _, err := io.ReadFull(r, buf); err != nil || string(buf) != want {
		return fmt.Errorf("got %q err=%v, want %q", buf, err, want)
	}
	return nil
}

func waitDone(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatalf("timeout waiting for %s", what)
	}
}

func assertClosed(t *testing.T, conns ...net.Conn) {
	t.Helper()
	for _, c := range conns {
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, err := c.Read(make([]byte, 64))
		var ne net.Error
		if err == nil || (errors.As(err, &ne) && ne.Timeout()) {
			t.Fatalf("expected conn closed, got err=%v", err)
		}
	}
}

func TestAgentCancelTearsDownActiveConnections(t *testing.T) {
	for _, http2 := range []bool{false, true} {
		t.Run(map[bool]string{false: "http1", true: "http2"}[http2], func(t *testing.T) {
			fwdDone, bidiReady, relayDone := make(chan struct{}, 2), make(chan struct{}), make(chan struct{})
			var relayBodyErr error
			central, hc := startCentral(t, http2, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/gateway/v1/tunnel" {
					defer close(relayDone)
					rc := startDuplex(t, w, r, http2)
					if rc == nil {
						return
					}
					_, _ = io.WriteString(w, "ready")
					_ = rc.Flush()
					if err := readExpect(r.Body, "hello"); err != nil {
						t.Errorf("read greeting: %v", err)
						return
					}
					close(bidiReady)
					_, relayBodyErr = io.Copy(io.Discard, r.Body)
					return
				}
				defer func() { fwdDone <- struct{}{} }()
				_, _ = io.Copy(io.Discard, r.Body)
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, "part1")
				_ = http.NewResponseController(w).Flush()
				select {
				case <-r.Context().Done():
				case <-t.Context().Done():
				}
			}))

			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			a, err := NewAgent(AgentConfig{Server: central.URL, Token: "agy_machine_t", Session: "agy-session", CADir: t.TempDir(), HTTP: hc})
			if err != nil {
				_ = ln.Close()
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			serveDone, serveErr := make(chan struct{}), error(nil)
			go func() { serveErr = a.serve(ctx, ln); close(serveDone) }()
			t.Cleanup(func() { cancel(); <-serveDone })
			addr := ln.Addr().String()

			// 1) 空闲 MITM TLS 连接 + 2) MITM 流式转发 + 3) 直连流式 forward
			pool := x509.NewCertPool()
			pool.AppendCertsFromPEM(a.ca.CertPEM())
			idleTLS := tls.Client(dialCONNECT(t, addr, "daily-cloudcode-pa.googleapis.com:443"), &tls.Config{ServerName: "daily-cloudcode-pa.googleapis.com", RootCAs: pool, MinVersion: tls.VersionTLS12})
			if err := idleTLS.Handshake(); err != nil {
				t.Fatalf("MITM handshake: %v", err)
			}
			proxyURL, _ := url.Parse("http://" + addr)
			openStream := func(tr *http.Transport, u string) io.ReadCloser {
				t.Cleanup(tr.CloseIdleConnections)
				resp, err := (&http.Client{Transport: tr}).Post(u, "application/json", strings.NewReader(`{}`))
				if err != nil || readExpect(resp.Body, "part1") != nil {
					t.Fatalf("stream %s: err=%v", u, err)
				}
				t.Cleanup(func() { _ = resp.Body.Close() })
				return resp.Body
			}
			mitmBody := openStream(&http.Transport{Proxy: http.ProxyURL(proxyURL), TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}, "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent")
			fwdBody := openStream(&http.Transport{}, "http://"+addr+"/v1internal:streamGenerateContent")

			// 4) 原始 TCP tunnel()
			targetLn, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = targetLn.Close() })
			peerClosed := make(chan struct{})
			go func() {
				if c, err := targetLn.Accept(); err == nil {
					defer func() { _ = c.Close(); close(peerClosed) }()
					_, _ = io.WriteString(c, "hi")
					_, _ = io.Copy(io.Discard, c)
				}
			}()
			rawConn := dialCONNECT(t, addr, targetLn.Addr().String())
			if err := readExpect(rawConn, "hi"); err != nil {
				t.Fatal(err)
			}

			// 5) 中心中继 relayTunnel()
			relayConn := dialCONNECT(t, addr, "www.googleapis.com:443")
			if err := readExpect(relayConn, "ready"); err != nil {
				t.Fatal(err)
			}
			_, _ = io.WriteString(relayConn, "hello")
			waitDone(t, bidiReady, "relay ready")

			// 取消 ctx：serve 立刻返回，所有活动连接与上游流被关闭。
			cancel()
			waitDone(t, serveDone, "agent serve exit")
			if serveErr != nil {
				t.Fatalf("serve error: %v", serveErr)
			}
			waitDone(t, fwdDone, "first forward cancel")
			waitDone(t, fwdDone, "second forward cancel")
			waitDone(t, peerClosed, "raw tunnel peer close")
			waitDone(t, relayDone, "relay gateway cancel")
			if relayBodyErr == nil {
				t.Fatal("expected aborted relay request body on cancel")
			}
			assertClosed(t, idleTLS, rawConn, relayConn)
			for _, body := range []io.ReadCloser{mitmBody, fwdBody} {
				if _, err := io.ReadAll(body); err == nil {
					t.Fatal("expected streaming forward abort after cancel")
				}
			}
		})
	}
}

func TestAgentRelayTunnelLifecycle(t *testing.T) {
	startRelay := func(t *testing.T, http2 bool, h http.HandlerFunc) (*net.TCPConn, <-chan struct{}) {
		t.Helper()
		central, hc := startCentral(t, http2, h)
		a, err := NewAgent(AgentConfig{Server: central.URL, Token: "agy_machine_t", Session: "agy-session", CADir: t.TempDir(), HTTP: hc})
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		var once sync.Once
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer once.Do(func() { close(done) })
			a.ServeHTTP(w, r)
		}))
		t.Cleanup(s.Close)
		return dialCONNECT(t, strings.TrimPrefix(s.URL, "http://"), "www.googleapis.com:443"), done
	}

	for _, http2 := range []bool{false, true} {
		proto := map[bool]string{false: "http1", true: "http2"}[http2]

		t.Run("upstream_first_close/"+proto, func(t *testing.T) {
			c, done := startRelay(t, http2, func(w http.ResponseWriter, r *http.Request) {
				rc := startDuplex(t, w, r, http2)
				if rc == nil || readExpect(r.Body, "ping") != nil {
					t.Errorf("duplex/ping failed")
					return
				}
				_, _ = io.WriteString(w, "upstream-done")
				_ = rc.Flush()
				_ = rc.SetReadDeadline(time.Now())
			})
			_, _ = io.WriteString(c, "ping")
			_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
			if got, err := io.ReadAll(c); err != nil || string(got) != "upstream-done" {
				t.Fatalf("read response: %q err=%v", got, err)
			}
			waitDone(t, done, "upload cleanup")
		})

		t.Run("non_200_cleans_up_upload/"+proto, func(t *testing.T) {
			gotInit, send502 := make(chan struct{}), make(chan struct{})
			c, done := startRelay(t, http2, func(w http.ResponseWriter, r *http.Request) {
				if err := readExpect(r.Body, "init"); err != nil {
					t.Errorf("read init: %v", err)
					return
				}
				close(gotInit)
				select {
				case <-send502:
				case <-r.Context().Done():
					return
				case <-t.Context().Done():
					return
				}
				if r.ProtoMajor == 1 {
					w.Header().Set("Connection", "close")
				}
				http.Error(w, "bad gateway", http.StatusBadGateway)
			})
			_, _ = io.WriteString(c, "init")
			waitDone(t, gotInit, "init")
			chunk := bytes.Repeat([]byte("a"), 32<<10)
			for i := range 512 {
				_ = c.SetWriteDeadline(time.Now().Add(50 * time.Millisecond))
				if _, err := c.Write(chunk); err != nil {
					var ne net.Error
					if !errors.As(err, &ne) || !ne.Timeout() {
						t.Fatalf("write before 502: %v", err)
					}
					break
				}
				if i == 511 {
					t.Fatal("did not saturate upload backpressure")
				}
			}
			close(send502)
			assertClosed(t, c)
			waitDone(t, done, "upload cleanup after 502")
		})

		t.Run("client_half_close/"+proto, func(t *testing.T) {
			uploadEOF, sendTail := make(chan struct{}), make(chan struct{})
			c, done := startRelay(t, http2, func(w http.ResponseWriter, r *http.Request) {
				rc := startDuplex(t, w, r, http2)
				if rc == nil {
					return
				}
				_, _ = io.WriteString(w, "head:")
				_ = rc.Flush()
				if body, err := io.ReadAll(r.Body); err != nil || string(body) != "req-payload" {
					t.Errorf("upload body: %q err=%v", body, err)
					return
				}
				close(uploadEOF)
				select {
				case <-sendTail:
				case <-r.Context().Done():
					t.Errorf("canceled after clean half-close")
					return
				case <-t.Context().Done():
					return
				}
				_, _ = io.WriteString(w, "delayed-final-bytes")
				_ = rc.Flush()
			})
			_, _ = io.WriteString(c, "req-payload")
			if err := c.CloseWrite(); err != nil {
				t.Fatalf("CloseWrite: %v", err)
			}
			waitDone(t, uploadEOF, "clean upload EOF")
			close(sendTail)
			_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
			if got, err := io.ReadAll(c); err != nil || string(got) != "head:delayed-final-bytes" {
				t.Fatalf("delayed tail: %q err=%v", got, err)
			}
			waitDone(t, done, "relayTunnel exit after half-close")
		})
	}
}
