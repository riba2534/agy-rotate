package client

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
