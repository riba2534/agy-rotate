package client

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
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
