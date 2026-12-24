package proxy

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/riba2534/agy-rotate/internal/certs"
)

func TestWithTargetHostRouting(t *testing.T) {
	var (
		mu    sync.Mutex
		hosts []string
		uris  []string
	)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		uris = append(uris, r.RequestURI)
		mu.Unlock()
		io.WriteString(w, "ok")
	}))
	t.Cleanup(up.Close)

	h := New(Config{
		Rotator: &fakeRotator{accounts: []string{"a@x"}},
		UpstreamURL: func(host string) string {
			mu.Lock()
			hosts = append(hosts, host)
			mu.Unlock()
			return up.URL
		},
	})

	cases := []struct {
		name     string
		ctx      context.Context
		wantHost string
	}{
		{
			name:     "默认走 DailyHost",
			ctx:      context.Background(),
			wantHost: certs.DailyHost,
		},
		{
			name:     "显式指定 cloudcode-pa.googleapis.com",
			ctx:      WithTargetHost(context.Background(), "cloudcode-pa.googleapis.com"),
			wantHost: "cloudcode-pa.googleapis.com",
		},
		{
			name:     "大小写和空白归一化",
			ctx:      WithTargetHost(context.Background(), "  CloudCode-PA.GoogleAPIs.com \t"),
			wantHost: "cloudcode-pa.googleapis.com",
		},
		{
			name:     "空字符串回退到 DailyHost",
			ctx:      WithTargetHost(context.Background(), ""),
			wantHost: certs.DailyHost,
		},
		{
			name:     "纯空白回退到 DailyHost",
			ctx:      WithTargetHost(context.Background(), "   "),
			wantHost: certs.DailyHost,
		},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/v1internal:generateContent?alt=sse", strings.NewReader(`{}`)).WithContext(tc.ctx)
			req.Host = "127.0.0.1:18121"
			req.RequestURI = "/v1internal:generateContent?alt=sse"
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != http.StatusOK || rr.Body.String() != "ok" {
				t.Fatalf("status=%d body=%q", rr.Code, rr.Body.String())
			}
			mu.Lock()
			gotHost := hosts[i]
			gotURI := uris[i]
			mu.Unlock()
			if gotHost != tc.wantHost {
				t.Fatalf("host=%q, want %q", gotHost, tc.wantHost)
			}
			if gotURI != "/v1internal:generateContent?alt=sse" {
				t.Fatalf("uri=%q", gotURI)
			}
		})
	}
}

func TestWithTargetHostDefaultUpstreamAuthority(t *testing.T) {
	var got *http.Request
	// 不覆盖 UpstreamURL，使用默认 "https://"+host 并通过自定义 Transport 捕获真实出站请求。
	h := New(Config{
		Rotator: &fakeRotator{accounts: []string{"a@x"}},
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			got = r.Clone(r.Context())
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader("ok")),
			}, nil
		}),
	})

	cases := []struct {
		name      string
		ctx       context.Context
		targetURI string
		wantHost  string
		wantFQ    bool
	}{
		{
			name:      "默认 DailyHost 权威",
			ctx:       context.Background(),
			targetURI: "/v1internal:loadCodeAssist",
			wantHost:  certs.DailyHost,
		},
		{
			name:      "指定 cloudcode-pa.googleapis.com 权威且保留空查询分隔符",
			ctx:       WithTargetHost(context.Background(), "cloudcode-pa.googleapis.com"),
			targetURI: "/v1internal:loadCodeAssist?",
			wantHost:  "cloudcode-pa.googleapis.com",
			wantFQ:    true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got = nil
			req := httptest.NewRequest(http.MethodPost, tc.targetURI, strings.NewReader(`{}`)).WithContext(tc.ctx)
			req.Host = "127.0.0.1:18121"
			req.RequestURI = tc.targetURI
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != http.StatusOK || got == nil {
				t.Fatalf("status=%d body=%q got=%v", rr.Code, rr.Body.String(), got)
			}
			if got.URL.Scheme != "https" || got.URL.Host != tc.wantHost {
				t.Fatalf("outbound URL=%s, want https://%s", got.URL.String(), tc.wantHost)
			}
			if got.URL.RequestURI() != tc.targetURI || got.URL.ForceQuery != tc.wantFQ {
				t.Fatalf("RequestURI=%q ForceQuery=%v, want %q %v",
					got.URL.RequestURI(), got.URL.ForceQuery, tc.targetURI, tc.wantFQ)
			}
		})
	}
}

func TestWithTargetHostPreservesEmptyReturnAndGuards(t *testing.T) {
	base := context.Background()
	if got := WithTargetHost(base, "   "); got != base {
		t.Fatalf("空白 host 应直接返回原 context")
	}
	if got := targetHost(nil); got != "" {
		t.Fatalf("nil context 应返回空字符串，得到 %q", got)
	}

	// 即使设置了 WithTargetHost，仍然受限于本机 Host、非浏览器与 /healthz 规则。
	h := New(Config{Rotator: &fakeRotator{accounts: []string{"a@x"}}})

	req := httptest.NewRequest(http.MethodPost, "/v1internal:generateContent", strings.NewReader(`{}`)).
		WithContext(WithTargetHost(context.Background(), "cloudcode-pa.googleapis.com"))
	req.Host = "evil.example:18121"
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("非本机 Host 应返回 403，得到 %d", rr.Code)
	}

	healthReq := httptest.NewRequest(http.MethodGet, "/healthz", nil).
		WithContext(WithTargetHost(context.Background(), "cloudcode-pa.googleapis.com"))
	healthReq.Host = "127.0.0.1:18121"
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, healthReq)
	if rr.Code != http.StatusOK || rr.Body.String() != `{"ok":true}` {
		t.Fatalf("/healthz 得到 %d %q", rr.Code, rr.Body.String())
	}
}
