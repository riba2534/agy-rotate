package proxy

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/certs"
	"github.com/riba2534/agy-rotate/internal/lease"
	"github.com/riba2534/agy-rotate/internal/model"
)

// fakeRotator 按 accounts 顺序挑第一个不在 exclude 里的账号，令牌为 "tok-"+email。
type fakeRotator struct {
	mu       sync.Mutex
	accounts []string
	pickErr  error                    // 非 nil 时 Pick 直接返回它
	reportFn func(model.Attempt) bool // nil 时返回 true
	excludes [][]string
	groups   []model.Group
	forced   []string
	reports  []model.Attempt
}

func (f *fakeRotator) Pick(_ context.Context, g model.Group, exclude []string) (model.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.excludes = append(f.excludes, slices.Clone(exclude))
	f.groups = append(f.groups, g)
	if f.pickErr != nil {
		return model.Lease{}, f.pickErr
	}
	for _, e := range f.accounts {
		if !slices.Contains(exclude, e) {
			return model.Lease{Email: e, AccessToken: "tok-" + e, Project: "proj-" + e}, nil
		}
	}
	return model.Lease{}, model.ErrNoAccount
}

func (f *fakeRotator) Token(_ context.Context, email string, force bool) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if force {
		f.forced = append(f.forced, email)
		return "tok-" + email + "-new", nil
	}
	return "tok-" + email, nil
}

func (f *fakeRotator) Report(_ context.Context, a model.Attempt) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reports = append(f.reports, a)
	return f.reportFn == nil || f.reportFn(a)
}

func (f *fakeRotator) snapshot() (excludes [][]string, reports []model.Attempt) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.excludes), slices.Clone(f.reports)
}

// waitReports 等到收到 n 次 Report：成功的尝试在响应体写完后才回报，可能晚于下游读完。
func (f *fakeRotator) waitReports(t *testing.T, n int) []model.Attempt {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		_, reports := f.snapshot()
		if len(reports) >= n || time.Now().After(deadline) {
			return reports
		}
		time.Sleep(5 * time.Millisecond)
	}
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// upstreamReq 是假上游收到的一个请求。
type upstreamReq struct {
	host   string // UpstreamURL 收到的主机
	uri    string
	header http.Header
	body   string
}

type harness struct {
	rot    *fakeRotator
	srv    *httptest.Server // 代理
	logs   *syncBuffer
	client *http.Client // 不走代理，endpoint 模式用

	mu   sync.Mutex
	reqs []upstreamReq
}

// newHarness 起一个假上游和代理。upstream 拿到的请求已被记录到 h.reqs。
func newHarness(t *testing.T, rot *fakeRotator, upstream http.HandlerFunc, mod func(*Config)) *harness {
	t.Helper()
	h := &harness{rot: rot, logs: &syncBuffer{}}
	var host string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		h.mu.Lock()
		h.reqs = append(h.reqs, upstreamReq{host: host, uri: r.RequestURI, header: r.Header.Clone(), body: string(body)})
		h.mu.Unlock()
		r.Body = io.NopCloser(bytes.NewReader(body))
		upstream(w, r)
	}))
	t.Cleanup(up.Close)
	cfg := Config{
		Rotator: rot,
		Log:     slog.New(slog.NewTextHandler(h.logs, nil)),
		UpstreamURL: func(hst string) string {
			h.mu.Lock()
			host = hst
			h.mu.Unlock()
			return up.URL
		},
	}
	if mod != nil {
		mod(&cfg)
	}
	h.srv = httptest.NewServer(New(cfg))
	t.Cleanup(h.srv.Close)
	tr := &http.Transport{Proxy: nil}
	t.Cleanup(tr.CloseIdleConnections)
	h.client = &http.Client{Transport: tr}
	return h
}

func (h *harness) upstreamReqs() []upstreamReq {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.reqs)
}

// post 以 endpoint 模式发一个推理请求，返回状态码和响应体。
func (h *harness) post(t *testing.T, path, body string) (int, string) {
	t.Helper()
	resp, err := h.client.Post(h.srv.URL+path, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

// accountOf 从 Authorization 推出请求使用的账号。
func accountOf(h http.Header) string {
	return strings.TrimPrefix(h.Get("Authorization"), "Bearer tok-")
}

const (
	streamPath = "/v1internal:streamGenerateContent?alt=sse"
	claudeBody = `{"model":"claude-opus-5-5","project":"agy-proj","request":{"contents":"secret-prompt"}}`
	no429Body  = `{"error":{"code":429,"message":"Resource has been exhausted","status":"RESOURCE_EXHAUSTED"}}`
)

func TestEndpointForwardsToDaily(t *testing.T) {
	rot := &fakeRotator{accounts: []string{"a@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Up", "1")
		io.WriteString(w, `{"ok":"up"}`)
	}, nil)

	code, body := h.post(t, "/v1internal:loadCodeAssist?x=1", `{"cloudaicompanionProject":"agy-proj","metadata":{"ideType":"ANTIGRAVITY"}}`)
	if code != 200 || body != `{"ok":"up"}` {
		t.Fatalf("得到 %d %s", code, body)
	}
	got := h.upstreamReqs()[0]
	if got.host != certs.DailyHost || got.uri != "/v1internal:loadCodeAssist?x=1" {
		t.Errorf("转发到 %s%s，期望 %s/v1internal:loadCodeAssist?x=1", got.host, got.uri, certs.DailyHost)
	}
	if got.header.Get("Authorization") != "Bearer tok-a@x" {
		t.Errorf("Authorization = %q", got.header.Get("Authorization"))
	}
	if want := `{"cloudaicompanionProject":"proj-a@x","metadata":{"ideType":"ANTIGRAVITY"}}`; got.body != want {
		t.Errorf("请求体 %s，期望 %s", got.body, want)
	}
	reports := rot.waitReports(t, 1)
	if len(reports) != 1 || reports[0].Group != "" || reports[0].Method != "loadCodeAssist" || reports[0].Via != "endpoint" || reports[0].Status != 200 {
		t.Errorf("Report = %+v", reports)
	}
	if rot.groups[0] != "" {
		t.Errorf("非推理请求的分组应为空，得到 %q", rot.groups[0])
	}

	code, body = h.post(t, "/healthz", "")
	if code != 200 || body != `{"ok":true}` {
		t.Errorf("/healthz 得到 %d %s", code, body)
	}
}

func TestEndpointRejectsBrowserAndForeignHost(t *testing.T) {
	rot := &fakeRotator{accounts: []string{"a@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {}, nil)
	cases := map[string]func(*http.Request){
		"Origin":         func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") },
		"Sec-Fetch-Site": func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") },
		"Sec-Fetch-Mode": func(r *http.Request) { r.Header.Set("Sec-Fetch-Mode", "no-cors") },
		"外部 Host":        func(r *http.Request) { r.Host = "evil.example:18121" },
		"Host 无端口":       func(r *http.Request) { r.Host = "127.0.0.1" },
	}
	for name, mod := range cases {
		req, _ := http.NewRequest("POST", h.srv.URL+streamPath, strings.NewReader(claudeBody))
		mod(req)
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("%s：得到 %d，期望 403", name, resp.StatusCode)
		}
	}
	for _, host := range []string{"localhost:18121", "[::1]:18121"} {
		req, _ := http.NewRequest("GET", h.srv.URL+"/healthz", nil)
		req.Host = host
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Errorf("Host %s 得到 %d，期望 200", host, resp.StatusCode)
		}
	}

	// 绝对 URL 的明文代理请求
	proxyURL, _ := url.Parse(h.srv.URL)
	c := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}
	resp, err := c.Get("http://example.com/x")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("绝对 URL 得到 %d，期望 400", resp.StatusCode)
	}
	if excludes, _ := rot.snapshot(); len(excludes) != 0 {
		t.Errorf("被拒绝的请求不应选号，Pick 调用了 %d 次", len(excludes))
	}
}

// newMITMHarness 起一个带本地 CA 的代理，返回信任该 CA 的证书池。
func newMITMHarness(t *testing.T, rot *fakeRotator, upstream http.HandlerFunc) (*harness, *x509.CertPool) {
	t.Helper()
	ca, err := certs.LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM(ca.CertPEM())
	return newHarness(t, rot, upstream, func(c *Config) { c.CA = ca }), roots
}

func TestMITMRewritesRequest(t *testing.T) {
	rot := &fakeRotator{accounts: []string{"a@x"}}
	h, roots := newMITMHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "data: ok\n\n")
	})
	proxyURL, _ := url.Parse(h.srv.URL)
	tr := &http.Transport{Proxy: http.ProxyURL(proxyURL), TLSClientConfig: &tls.Config{RootCAs: roots}, ForceAttemptHTTP2: true}
	t.Cleanup(tr.CloseIdleConnections)
	client := &http.Client{Transport: tr}

	var zbody bytes.Buffer
	zw := gzip.NewWriter(&zbody)
	io.WriteString(zw, `{"model":"claude-opus-5-5","project":"agy-proj","request":{"contents":"<secret-prompt>"}}`)
	zw.Close()

	var reused []bool
	for range 2 {
		trace := &httptrace.ClientTrace{GotConn: func(i httptrace.GotConnInfo) { reused = append(reused, i.Reused) }}
		req, _ := http.NewRequestWithContext(httptrace.WithClientTrace(context.Background(), trace),
			"POST", "https://daily-cloudcode-pa.googleapis.com"+streamPath, bytes.NewReader(zbody.Bytes()))
		req.Header.Set("Authorization", "Bearer agy-own-token")
		req.Header.Set("Content-Encoding", "gzip")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || string(b) != "data: ok\n\n" || resp.Proto != "HTTP/1.1" {
			t.Fatalf("得到 %s %d %q", resp.Proto, resp.StatusCode, b)
		}
	}
	if !slices.Equal(reused, []bool{false, true}) {
		t.Errorf("第二个请求应复用同一条 MITM 连接，GotConn.Reused = %v", reused)
	}

	reqs := h.upstreamReqs()
	if len(reqs) != 2 {
		t.Fatalf("上游收到 %d 个请求，期望 2", len(reqs))
	}
	got := reqs[0]
	if got.host != certs.DailyHost || got.uri != streamPath {
		t.Errorf("转发到 %s%s", got.host, got.uri)
	}
	if got.header.Get("Authorization") != "Bearer tok-a@x" {
		t.Errorf("Authorization 没有被替换：%q", got.header.Get("Authorization"))
	}
	if got.header.Get("Content-Encoding") != "" {
		t.Errorf("Content-Encoding 应被去掉，得到 %q", got.header.Get("Content-Encoding"))
	}
	if want := `{"model":"claude-opus-5-5","project":"proj-a@x","request":{"contents":"<secret-prompt>"}}`; got.body != want {
		t.Errorf("请求体 %s，期望 %s", got.body, want)
	}
	reports := rot.waitReports(t, 2)
	if len(reports) != 2 || reports[0].Via != "mitm" || reports[0].Group != model.Group3P || reports[0].Model != "claude-opus-5-5" {
		t.Errorf("Report = %+v", reports)
	}
	logs := h.logs.String()
	if !strings.Contains(logs, "via=mitm") || !strings.Contains(logs, "account=a@x") {
		t.Errorf("日志缺少字段：%s", logs)
	}
	for _, secret := range []string{"tok-", "agy-own-token", "secret-prompt"} {
		if strings.Contains(logs, secret) {
			t.Errorf("日志里出现了 %q：%s", secret, logs)
		}
	}
}

// MITM 连接里的请求行写成 opaque 或绝对形式时，不能把池里账号的令牌发到别的主机。
func TestMITMRejectsNonOriginForm(t *testing.T) {
	rot := &fakeRotator{accounts: []string{"a@x"}}
	h, roots := newMITMHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "ok")
	})
	// do 在一条新的 MITM 连接里发一个原样的请求行，返回状态码。
	do := func(requestURI string) int {
		conn, err := net.Dial("tcp", h.srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(5 * time.Second))
		io.WriteString(conn, "CONNECT "+certs.DailyHost+":443 HTTP/1.1\r\nHost: "+certs.DailyHost+":443\r\n\r\n")
		br := bufio.NewReader(conn)
		if resp, err := http.ReadResponse(br, nil); err != nil || resp.StatusCode != 200 {
			t.Fatalf("CONNECT 得到 %v %v", resp, err)
		}
		tc := tls.Client(conn, &tls.Config{RootCAs: roots, ServerName: certs.DailyHost})
		io.WriteString(tc, "POST "+requestURI+" HTTP/1.1\r\nHost: "+certs.DailyHost+"\r\nContent-Length: 2\r\n\r\n{}")
		resp, err := http.ReadResponse(bufio.NewReader(tc), nil)
		if err != nil {
			t.Fatalf("%s：%v", requestURI, err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}

	for _, uri := range []string{"https:.evil.example/x", "https:@evil.example/x", "https://evil.example/x"} {
		if code := do(uri); code != http.StatusBadRequest {
			t.Errorf("%s：得到 %d，期望 400", uri, code)
		}
	}
	if n := len(h.upstreamReqs()); n != 0 {
		t.Fatalf("非 origin-form 请求被转发了 %d 次", n)
	}
	if code := do("/v1internal:loadCodeAssist"); code != 200 {
		t.Fatalf("origin-form 请求得到 %d，期望 200", code)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// send 只取下游请求的路径和查询，主机永远来自 UpstreamURL。
func TestSendKeepsUpstreamHost(t *testing.T) {
	var hosts []string
	p := New(Config{Rotator: &fakeRotator{}, Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		hosts = append(hosts, r.URL.Host)
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: http.NoBody}, nil
	})}).(*proxy)
	upstream, _ := url.Parse(p.cfg.UpstreamURL(certs.DailyHost))
	for _, raw := range []string{"https:.evil.example/x", "https:@evil.example/x", "//evil.example/x?a=b"} {
		u, err := url.ParseRequestURI(raw)
		if err != nil {
			t.Fatal(err)
		}
		c := &call{p: p, r: &http.Request{Method: "POST", URL: u}, host: certs.DailyHost, upstream: upstream, header: http.Header{}}
		resp, err := c.send(context.Background(), "tok", "")
		if err != nil {
			t.Errorf("%s：%v", raw, err)
			continue
		}
		resp.Body.Close()
	}
	for _, h := range hosts {
		if h != certs.DailyHost {
			t.Errorf("请求发到了 %s", h)
		}
	}
	if len(hosts) != 3 {
		t.Errorf("发出了 %d 个请求，期望 3", len(hosts))
	}
}

// 声明很大的 Content-Length 只发 1 字节，不能按声明值预分配内存。
func TestReadRequestBodyCapsPrealloc(t *testing.T) {
	r := httptest.NewRequest("POST", "/", strings.NewReader("x"))
	r.ContentLength = maxRequestBody
	body, _, err := readRequestBody(r)
	if err != nil || string(body) != "x" {
		t.Fatalf("得到 %q %v", body, err)
	}
	if cap(body) > 2*maxPrealloc {
		t.Fatalf("按声明的 Content-Length 预分配了 %d 字节", cap(body))
	}
}

func TestTunnelNonMITMHost(t *testing.T) {
	ca, err := certs.LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "from target")
	}))
	t.Cleanup(target.Close)
	var mu sync.Mutex
	var dialed []string
	rot := &fakeRotator{accounts: []string{"a@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {}, func(c *Config) {
		c.CA = ca
		c.Dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
			mu.Lock()
			dialed = append(dialed, addr)
			mu.Unlock()
			var d net.Dialer
			return d.DialContext(ctx, network, target.Listener.Addr().String())
		}
	})

	proxyURL, _ := url.Parse(h.srv.URL)
	// httptest 的证书对 example.com 有效：能验证通过说明证书来自目标，没有被 MITM。
	tr := target.Client().Transport.(*http.Transport).Clone()
	tr.Proxy = http.ProxyURL(proxyURL)
	t.Cleanup(tr.CloseIdleConnections)
	resp, err := (&http.Client{Transport: tr}).Get("https://example.com/hello")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(b) != "from target" {
		t.Fatalf("得到 %q", b)
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(dialed, []string{"example.com:443"}) {
		t.Errorf("Dial 收到 %v", dialed)
	}
	if excludes, _ := rot.snapshot(); len(excludes) != 0 {
		t.Error("隧道不应选号")
	}
}

// 目标关闭连接后，代理也要关闭客户端一侧，客户端读到 EOF 而不是一直挂着。
func TestTunnelClosesBothEnds(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		io.WriteString(c, "bye")
		c.Close()
	}()
	h := newHarness(t, &fakeRotator{}, func(w http.ResponseWriter, r *http.Request) {}, func(c *Config) {
		c.Dial = func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, ln.Addr().String())
		}
	})

	conn, err := net.Dial("tcp", h.srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	io.WriteString(conn, "CONNECT other.example:443 HTTP/1.1\r\nHost: other.example:443\r\n\r\n")
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("CONNECT 得到 %v %v", resp, err)
	}
	rest, err := io.ReadAll(br)
	if err != nil {
		t.Fatalf("应读到 EOF，得到 %v", err)
	}
	if string(rest) != "bye" {
		t.Fatalf("得到 %q", rest)
	}
}

func TestUnauthorizedForceRefresh(t *testing.T) {
	rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		if accountOf(r.Header) != "a@x-new" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		io.WriteString(w, "ok")
	}, nil)

	if code, body := h.post(t, streamPath, claudeBody); code != 200 || body != "ok" {
		t.Fatalf("得到 %d %s", code, body)
	}
	reports := rot.waitReports(t, 1)
	excludes, _ := rot.snapshot()
	if !slices.Equal(rot.forced, []string{"a@x"}) {
		t.Errorf("Token(force) 调用 %v", rot.forced)
	}
	if len(excludes) != 1 {
		t.Errorf("401 重发不应换号，Pick 调用了 %d 次", len(excludes))
	}
	if len(reports) != 1 || reports[0].Status != 200 || reports[0].Email != "a@x" || reports[0].Try != 1 {
		t.Errorf("Report = %+v", reports)
	}
	if n := len(h.upstreamReqs()); n != 2 {
		t.Errorf("上游收到 %d 个请求，期望 2", n)
	}
}

func TestRateLimitSwitchesAccount(t *testing.T) {
	const hinted = `{"error":{"code":429,"message":"You have exhausted your capacity on this model. Your quota will reset after 2h3m4s.","status":"RESOURCE_EXHAUSTED"}}`
	rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		if accountOf(r.Header) == "a@x" {
			// 上游错误体用 gzip 编码，Report 里应是解压后的内容。
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusTooManyRequests)
			zw := gzip.NewWriter(w)
			io.WriteString(zw, hinted)
			zw.Close()
			return
		}
		io.WriteString(w, "data: from b\n\n")
	}, nil)

	if code, body := h.post(t, streamPath, claudeBody); code != 200 || body != "data: from b\n\n" {
		t.Fatalf("得到 %d %s", code, body)
	}
	reports := rot.waitReports(t, 2)
	excludes, _ := rot.snapshot()
	if len(excludes) != 2 || !slices.Equal(excludes[1], []string{"a@x"}) {
		t.Errorf("Pick 的 exclude = %v", excludes)
	}
	if len(reports) != 2 {
		t.Fatalf("Report = %+v", reports)
	}
	a := reports[0]
	if a.Email != "a@x" || a.Group != model.Group3P || a.Model != "claude-opus-5-5" || a.Method != "streamGenerateContent" ||
		a.Via != "endpoint" || a.Status != 429 || a.Try != 1 || a.Duration <= 0 || a.Err != "" ||
		http.Header(a.Header).Get("Content-Type") != "application/json" || string(a.Body) != hinted {
		t.Errorf("第一次 Attempt 字段不对：%+v body=%s", a, a.Body)
	}
	if b := reports[1]; b.Email != "b@x" || b.Status != 200 || b.Try != 2 || b.Body != nil {
		t.Errorf("第二次 Attempt 字段不对：%+v", b)
	}
	for _, r := range h.upstreamReqs() {
		if !strings.Contains(r.body, `"project":"proj-`+accountOf(r.header)+`"`) {
			t.Errorf("每次重放应改写成当前账号的 project：%s", r.body)
		}
	}
}

func TestStopsAfterTwoNoHint429(t *testing.T) {
	rot := &fakeRotator{accounts: []string{"a@x", "b@x", "c@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Account", accountOf(r.Header))
		w.WriteHeader(http.StatusTooManyRequests)
		io.WriteString(w, no429Body)
	}, nil)

	resp, err := h.client.Post(h.srv.URL+streamPath, "application/json", strings.NewReader(claudeBody))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 429 || string(b) != no429Body || resp.Header.Get("X-Account") != "b@x" {
		t.Fatalf("应原样返回第二个账号的 429，得到 %d %s %v", resp.StatusCode, b, resp.Header)
	}
	if excludes, _ := rot.snapshot(); len(excludes) != 2 {
		t.Errorf("两个无提示 429 后应停止，Pick 调用了 %d 次", len(excludes))
	}
}

func TestCapacityNotSwitched(t *testing.T) {
	const capacity = `{"error":{"code":503,"message":"No capacity available for model","status":"UNAVAILABLE","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"MODEL_CAPACITY_EXHAUSTED"}]}}`
	rot := &fakeRotator{accounts: []string{"a@x", "b@x"}, reportFn: func(model.Attempt) bool { return false }}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		io.WriteString(w, capacity)
	}, nil)

	if code, body := h.post(t, streamPath, claudeBody); code != 503 || body != capacity {
		t.Fatalf("得到 %d %s", code, body)
	}
	if excludes, _ := rot.snapshot(); len(excludes) != 1 {
		t.Errorf("Report 返回 false 时不应换号，Pick 调用了 %d 次", len(excludes))
	}
}

func TestPickErrors(t *testing.T) {
	t.Run("ErrNoAccount", func(t *testing.T) {
		h := newHarness(t, &fakeRotator{}, func(w http.ResponseWriter, r *http.Request) {}, nil)
		code, body := h.post(t, streamPath, claudeBody)
		if want := `{"error":{"code":503,"message":"agy-rotate: 没有可用账号","status":"UNAVAILABLE"}}`; code != 503 || body != want {
			t.Fatalf("得到 %d %s", code, body)
		}
	})
	t.Run("其他错误", func(t *testing.T) {
		rot := &fakeRotator{pickErr: errors.New("oauth2: dial tcp: i/o timeout")}
		h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {}, nil)
		code, body := h.post(t, streamPath, claudeBody)
		if want := `{"error":{"code":502,"message":"agy-rotate: 获取令牌失败","status":"UNAVAILABLE"}}`; code != 502 || body != want {
			t.Fatalf("得到 %d %s", code, body)
		}
		if !strings.Contains(h.logs.String(), "i/o timeout") {
			t.Error("错误细节应写进日志")
		}
	})
	t.Run("之前有上游响应", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x"}}
		h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Retry-After", "30")
			w.WriteHeader(http.StatusTooManyRequests)
			io.WriteString(w, "from a")
		}, nil)
		if code, body := h.post(t, streamPath, claudeBody); code != 429 || body != "from a" {
			t.Fatalf("应写回最后一次上游响应，得到 %d %s", code, body)
		}
	})
}

// failToken 让使用指定令牌的请求遇到网络错误。
type failToken struct {
	tokens []string
	next   http.RoundTripper
}

func (f failToken) RoundTrip(r *http.Request) (*http.Response, error) {
	if slices.Contains(f.tokens, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")) {
		return nil, errors.New("connection reset by peer")
	}
	return f.next.RoundTrip(r)
}

func TestNetworkError(t *testing.T) {
	ok := func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") }
	t.Run("换号一次成功", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h := newHarness(t, rot, ok, func(c *Config) { c.Transport = failToken{[]string{"tok-a@x"}, http.DefaultTransport} })
		if code, body := h.post(t, streamPath, claudeBody); code != 200 || body != "ok" {
			t.Fatalf("得到 %d %s", code, body)
		}
		reports := rot.waitReports(t, 2)
		if len(reports) != 2 || reports[0].Status != 0 || !strings.Contains(reports[0].Err, "connection reset") || reports[1].Status != 200 {
			t.Errorf("Report = %+v", reports)
		}
	})
	t.Run("最多重试一次", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x", "b@x", "c@x"}}
		h := newHarness(t, rot, ok, func(c *Config) {
			c.Transport = failToken{[]string{"tok-a@x", "tok-b@x", "tok-c@x"}, http.DefaultTransport}
		})
		if code, _ := h.post(t, streamPath, claudeBody); code != 502 {
			t.Fatalf("得到 %d，期望 502", code)
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 2 {
			t.Errorf("Pick 调用了 %d 次，期望 2", len(excludes))
		}
	})
}

func TestMaxTries(t *testing.T) {
	rot := &fakeRotator{accounts: []string{"a@x", "b@x", "c@x", "d@x", "e@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "30") // 有等待提示，不触发 429 停止条件
		w.WriteHeader(http.StatusTooManyRequests)
		io.WriteString(w, accountOf(r.Header))
	}, func(c *Config) { c.MaxTries = 3 })

	if code, body := h.post(t, streamPath, claudeBody); code != 429 || body != "c@x" {
		t.Fatalf("得到 %d %s", code, body)
	}
	if excludes, _ := rot.snapshot(); len(excludes) != 3 {
		t.Errorf("MaxTries=3 时 Pick 调用了 %d 次", len(excludes))
	}
}

// 上游写出第一块后停住，下游应在上游结束前就读到它。
func TestStreamsSSE(t *testing.T) {
	release := make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock() // 失败时先放行上游，否则 t.Cleanup 里关闭服务器会一直等它
	rot := &fakeRotator{accounts: []string{"a@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: 1\n\n")
		w.(http.Flusher).Flush()
		<-release
		io.WriteString(w, "data: 2\n\n")
	}, nil)

	resp, err := h.client.Post(h.srv.URL+streamPath, "application/json", strings.NewReader(claudeBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	first := make(chan string, 1)
	br := bufio.NewReader(resp.Body)
	go func() {
		line, _ := br.ReadString('\n')
		first <- line
	}()
	select {
	case line := <-first:
		if line != "data: 1\n" {
			t.Fatalf("第一块 %q", line)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("上游结束前没有读到第一块")
	}
	if _, reports := rot.snapshot(); len(reports) != 0 {
		t.Error("流结束前不应 Report")
	}
	unblock()
	rest, _ := io.ReadAll(br)
	if string(rest) != "\ndata: 2\n\n" || resp.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("剩余 %q", rest)
	}
}

func TestClientCancelCancelsUpstream(t *testing.T) {
	started, canceled := make(chan struct{}), make(chan struct{})
	rot := &fakeRotator{accounts: []string{"a@x"}}
	h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-r.Context().Done():
			close(canceled)
		case <-time.After(5 * time.Second):
		}
	}, nil)

	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "POST", h.srv.URL+streamPath, strings.NewReader(claudeBody))
	go func() {
		<-started
		cancel()
	}()
	if _, err := h.client.Do(req); err == nil {
		t.Fatal("取消后请求应失败")
	}
	select {
	case <-canceled:
	case <-time.After(3 * time.Second):
		t.Fatal("客户端断开后上游请求没有被取消")
	}
}

type errBodyReader struct {
	data []byte
	err  error
	read bool
}

func (r *errBodyReader) Read(p []byte) (int, error) {
	if !r.read && len(r.data) > 0 {
		r.read = true
		n := copy(p, r.data)
		r.data = r.data[n:]
		return n, nil
	}
	return 0, r.err
}

func (r *errBodyReader) Close() error { return nil }

func TestTruncatedErrorBodyPreservesHTTPStatus(t *testing.T) {
	t.Run("503 错误体中断与完整 503 保持同等上报和尝试次数", func(t *testing.T) {
		runCase := func(rt http.RoundTripper) (int, string, int, []model.Attempt) {
			t.Helper()
			rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
			// 仅 429/401/Status==0 换号，503 不换号（与真实 pool.Report 一致）
			rot.reportFn = func(a model.Attempt) bool {
				return a.Status == 0 || a.Status == http.StatusTooManyRequests || a.Status == http.StatusUnauthorized
			}
			h := newHarness(t, rot, nil, func(c *Config) { c.Transport = rt })
			code, body := h.post(t, streamPath, claudeBody)
			excludes, reports := rot.snapshot()
			return code, body, len(excludes), reports
		}

		completeCode, _, completePicks, completeReports := runCase(roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusServiceUnavailable,
				Header:     http.Header{"Content-Type": {"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"error":{"code":503,"status":"UNAVAILABLE","message":"overload"}}`)),
			}, nil
		}))
		truncCode, truncBody, truncPicks, truncReports := runCase(roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusServiceUnavailable,
				Header:     http.Header{"Content-Type": {"application/json"}},
				Body:       &errBodyReader{data: []byte(`{"error":`), err: io.ErrUnexpectedEOF},
			}, nil
		}))

		if truncCode != completeCode || truncCode != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, complete=%d, want 503", truncCode, completeCode)
		}
		if truncPicks != completePicks || truncPicks != 1 {
			t.Fatalf("Pick calls=%d, complete=%d, want 1（不得误判网络错误并重放生成请求）", truncPicks, completePicks)
		}
		if len(truncReports) != len(completeReports) || len(truncReports) != 1 || truncReports[0].Status != http.StatusServiceUnavailable {
			t.Fatalf("reports=%+v, complete=%+v", truncReports, completeReports)
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(truncBody), &parsed); err != nil {
			t.Fatalf("下游应收到合法 JSON 错误体，得到 %q: %v", truncBody, err)
		}
	})

	t.Run("429 错误体中断保留状态码、Retry-After 并按 429 换号", func(t *testing.T) {
		var calls int
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h := newHarness(t, rot, nil, func(c *Config) {
			c.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				if calls == 1 {
					return &http.Response{
						StatusCode: http.StatusTooManyRequests,
						Header:     http.Header{"Retry-After": {"45"}, "Content-Type": {"application/json"}},
						Body:       &errBodyReader{data: []byte(`{"error":`), err: io.ErrUnexpectedEOF},
					}, nil
				}
				return &http.Response{
					StatusCode: http.StatusTooManyRequests,
					Header:     http.Header{"Retry-After": {"60"}, "Content-Type": {"application/json"}},
					Body:       &errBodyReader{data: []byte(`{"error":`), err: io.ErrUnexpectedEOF},
				}, nil
			})
		})
		resp, err := h.client.Post(h.srv.URL+streamPath, "application/json", strings.NewReader(claudeBody))
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("status=%d, want 429", resp.StatusCode)
		}
		if got := resp.Header.Get("Retry-After"); got != "60" {
			t.Fatalf("Retry-After=%q, want 60", got)
		}
		var parsed map[string]any
		if err := json.Unmarshal(b, &parsed); err != nil {
			t.Fatalf("invalid json body %q: %v", b, err)
		}
		_, reports := rot.snapshot()
		if len(reports) != 2 || reports[0].Status != http.StatusTooManyRequests || reports[1].Status != http.StatusTooManyRequests {
			t.Fatalf("reports=%+v", reports)
		}
	})

	t.Run("超过 1MiB 的 gzip 错误体被截断时不输出损坏的 gzip 流", func(t *testing.T) {
		var zbuf bytes.Buffer
		zw := gzip.NewWriter(&zbuf)
		// 写入不可压缩的随机数据使压缩后也超过 1MiB
		chunk := make([]byte, maxErrorBody+64*1024)
		if _, err := rand.Read(chunk); err != nil {
			t.Fatal(err)
		}
		_, _ = zw.Write(chunk)
		_ = zw.Close()
		if zbuf.Len() <= maxErrorBody {
			t.Fatalf("test fixture compressed too small: %d", zbuf.Len())
		}
		rot := &fakeRotator{accounts: []string{"a@x"}}
		rot.reportFn = func(model.Attempt) bool { return false }
		h := newHarness(t, rot, nil, func(c *Config) {
			c.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusServiceUnavailable,
					Header:     http.Header{"Content-Encoding": {"gzip"}, "Content-Type": {"application/json"}},
					Body:       io.NopCloser(bytes.NewReader(zbuf.Bytes())),
				}, nil
			})
		})
		resp, err := h.client.Post(h.srv.URL+streamPath, "application/json", strings.NewReader(claudeBody))
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, want 503", resp.StatusCode)
		}
		if ce := resp.Header.Get("Content-Encoding"); ce != "" {
			t.Fatalf("truncated gzip response must not retain Content-Encoding=%q", ce)
		}
		var parsed map[string]any
		if err := json.Unmarshal(b, &parsed); err != nil {
			t.Fatalf("expected valid synthetic JSON, got %q: %v", b, err)
		}
	})

	t.Run("截断、空体与校验失败的 gzip 错误体 decoded 分类安全", func(t *testing.T) {
		// 1. 中途截断的 gzip 保留已解压前缀
		var zbuf bytes.Buffer
		zw := gzip.NewWriter(&zbuf)
		_, _ = io.WriteString(zw, `{"error":{"message":"quota reset in 42s"}}`)
		_ = zw.Flush()
		f := &failure{
			status: http.StatusTooManyRequests,
			header: http.Header{"Content-Encoding": {"gzip"}},
			raw:    zbuf.Bytes(),
		}
		if dec := string(f.decoded()); !strings.Contains(dec, "quota reset in 42s") {
			t.Fatalf("decoded() = %q, want decompressed prefix", dec)
		}
		// 2. 合法但内容为空的 gzip 体应返回空切片，而非原始 gzip 二进制
		var emptyGzip bytes.Buffer
		ezw := gzip.NewWriter(&emptyGzip)
		_ = ezw.Close()
		emptyF := &failure{
			status: http.StatusServiceUnavailable,
			header: http.Header{"Content-Encoding": {"gzip"}},
			raw:    emptyGzip.Bytes(),
		}
		if dec := emptyF.decoded(); len(dec) != 0 {
			t.Fatalf("valid empty gzip should decode to empty, got %x", dec)
		}
		// 3. gzip CRC32 校验损坏即使能解出前缀（如伪造 TOS_VIOLATION）也必须返回 nil
		var badCRC bytes.Buffer
		czw := gzip.NewWriter(&badCRC)
		_, _ = io.WriteString(czw, `{"error":{"reason":"TOS_VIOLATION"}}`)
		_ = czw.Close()
		corrupt := bytes.Clone(badCRC.Bytes())
		corrupt[len(corrupt)-5] ^= 0xff // 破坏 CRC32
		crcF := &failure{
			status: http.StatusForbidden,
			header: http.Header{"Content-Encoding": {"gzip"}},
			raw:    corrupt,
		}
		if dec := crcF.decoded(); len(dec) != 0 {
			t.Fatalf("gzip checksum error must decode to nil, got %q", dec)
		}
		// 3b. 解压后超过 64KiB 且尾部 CRC32 损坏的 gzip 流也必须返回 nil（不能因 64KiB 截断跳过尾部校验）
		var bigBadCRC bytes.Buffer
		bzw := gzip.NewWriter(&bigBadCRC)
		_, _ = io.WriteString(bzw, `{"error":{"reason":"TOS_VIOLATION","pad":"`+strings.Repeat("a", maxReportBody+4096)+`"}}`)
		_ = bzw.Close()
		bigCorrupt := bytes.Clone(bigBadCRC.Bytes())
		bigCorrupt[len(bigCorrupt)-5] ^= 0xff
		bigF := &failure{
			status: http.StatusForbidden,
			header: http.Header{"Content-Encoding": {"gzip"}},
			raw:    bigCorrupt,
		}
		if dec := bigF.decoded(); len(dec) != 0 {
			t.Fatalf(">64KiB gzip checksum error must decode to nil, got len=%d", len(dec))
		}
		// 3c. 解压长度恰好为 maxErrorBody+1 且截去 gzip 尾部校验块（同时触发超预算与 ErrUnexpectedEOF），必须返回 nil
		var overBudget bytes.Buffer
		ozw := gzip.NewWriter(&overBudget)
		prefix := `{"error":{"reason":"TOS_VIOLATION","pad":"`
		suffix := `"}}`
		padLen := maxErrorBody + 1 - len(prefix) - len(suffix)
		_, _ = io.WriteString(ozw, prefix+strings.Repeat("b", padLen)+suffix)
		_ = ozw.Close()
		overTrunc := overBudget.Bytes()[:overBudget.Len()-4] // 截去尾部 4 字节 ISIZE，触发最后读同时返回第 maxErrorBody+1 字节与 ErrUnexpectedEOF
		overF := &failure{
			status: http.StatusForbidden,
			header: http.Header{"Content-Encoding": {"gzip"}},
			raw:    overTrunc,
		}
		if dec := overF.decoded(); len(dec) != 0 {
			t.Fatalf("exact maxErrorBody+1 truncated gzip must decode to nil, got len=%d", len(dec))
		}
		// 4. Transport 自动解压抛出 gzip.ErrChecksum 或 flate.CorruptInputError 也必须返回 nil
		for _, rerr := range []error{gzip.ErrChecksum, flate.CorruptInputError(12)} {
			autoF := &failure{
				status:  http.StatusForbidden,
				header:  http.Header{},
				raw:     []byte(`{"error":{"reason":"TOS_VIOLATION"}}`),
				readErr: rerr,
			}
			if dec := autoF.decoded(); len(dec) != 0 {
				t.Fatalf("readErr=%v must decode to nil, got %q", rerr, dec)
			}
		}
		// 5. 完全损坏的 gzip 头不得原样返回二进制
		bad := &failure{
			status: http.StatusTooManyRequests,
			header: http.Header{"Content-Encoding": {"gzip"}},
			raw:    []byte{0x1f, 0x8b, 0x08, 0xff},
		}
		if len(bad.decoded()) != 0 {
			t.Fatalf("corrupt gzip should decode to empty, got %x", bad.decoded())
		}
	})

	t.Run("合成错误响应保留语义头并移除实体头", func(t *testing.T) {
		rec := httptest.NewRecorder()
		f := &failure{
			status: http.StatusUnauthorized,
			header: http.Header{
				"Www-Authenticate": {"Bearer error=\"invalid_token\""},
				"Retry-After":      {"15"},
				"Content-Encoding": {"gzip"},
				"Content-Digest":   {"sha-256=:deadbeef:"},
				"Repr-Digest":      {"sha-256=:deadbeef:"},
				"Digest":           {"sha-256=deadbeef"},
				"Etag":             {`"abc"`},
			},
			readErr: io.ErrUnexpectedEOF,
		}
		f.writeTo(rec)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("code=%d, want 401", rec.Code)
		}
		if got := rec.Header().Get("Content-Type"); !strings.HasPrefix(got, "application/json") {
			t.Fatalf("Content-Type=%q, want application/json", got)
		}
		if got := rec.Header().Get("WWW-Authenticate"); got != `Bearer error="invalid_token"` {
			t.Fatalf("WWW-Authenticate=%q", got)
		}
		if got := rec.Header().Get("Retry-After"); got != "15" {
			t.Fatalf("Retry-After=%q", got)
		}
		for _, stripped := range []string{"Content-Encoding", "ETag", "Content-Digest", "Repr-Digest", "Digest"} {
			if got := rec.Header().Get(stripped); got != "" {
				t.Fatalf("%s should be stripped, got %q", stripped, got)
			}
		}
	})

	t.Run("读取错误体期间下游取消不计入账号失败", func(t *testing.T) {
		started, handlerDone := make(chan struct{}), make(chan struct{})
		var startOnce sync.Once
		rot := &fakeRotator{accounts: []string{"a@x"}}
		p := New(Config{
			Rotator: rot,
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				pr, pw := io.Pipe()
				go func() {
					startOnce.Do(func() { close(started) })
					<-r.Context().Done()
					pw.CloseWithError(r.Context().Err())
				}()
				return &http.Response{
					StatusCode: http.StatusServiceUnavailable,
					Header:     http.Header{"Content-Type": {"application/json"}},
					Body:       pr,
				}, nil
			}),
		})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer close(handlerDone)
			p.ServeHTTP(w, r)
		}))
		defer srv.Close()
		ctx, cancel := context.WithCancel(context.Background())
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+streamPath, strings.NewReader(claudeBody))
		go func() {
			<-started
			cancel()
		}()
		_, _ = srv.Client().Do(req)
		select {
		case <-handlerDone:
		case <-time.After(3 * time.Second):
			t.Fatal("handler 未在取消后及时结束")
		}
		if _, reports := rot.snapshot(); len(reports) != 0 {
			t.Fatalf("下游断开不应上报账号失败，reports=%+v", reports)
		}
	})
}

func TestForwardRequestBodyLimitsAndErrors(t *testing.T) {
	type rpcErrEnvelope struct {
		Error struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Status  string `json:"status"`
		} `json:"error"`
	}

	t.Run("MaxBytesReader 超限返回 413 且不选号不转发，恰好等于上限成功", func(t *testing.T) {
		const limit = 64
		rot := &fakeRotator{accounts: []string{"a@x"}}
		var (
			upMu    sync.Mutex
			upCalls int
			upBody  string
		)
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			upMu.Lock()
			upCalls++
			upBody = string(b)
			upMu.Unlock()
			_, _ = w.Write(b)
		}))
		t.Cleanup(up.Close)

		p := New(Config{
			Rotator:     rot,
			Log:         slog.New(slog.DiscardHandler),
			UpstreamURL: func(string) string { return up.URL },
		})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.Body = http.MaxBytesReader(w, r.Body, limit)
			p.ServeHTTP(w, r)
		}))
		t.Cleanup(srv.Close)
		client := &http.Client{Transport: &http.Transport{Proxy: nil}}
		t.Cleanup(client.CloseIdleConnections)

		overPayload := `{"p":"` + strings.Repeat("a", limit+1-len(`{"p":""}`)) + `"}`
		if len(overPayload) != limit+1 {
			t.Fatalf("len(overPayload)=%d, want %d", len(overPayload), limit+1)
		}
		resp, err := client.Post(srv.URL+streamPath, "application/json", strings.NewReader(overPayload))
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("limit+1 status=%d body=%s, want 413", resp.StatusCode, b)
		}
		var env rpcErrEnvelope
		if err := json.Unmarshal(b, &env); err != nil {
			t.Fatalf("invalid json error body %q: %v", b, err)
		}
		if env.Error.Code != http.StatusRequestEntityTooLarge || env.Error.Status != "INVALID_ARGUMENT" {
			t.Fatalf("unexpected error envelope: %+v", env.Error)
		}
		if strings.Contains(env.Error.Message, "64MB") {
			t.Fatalf("小上限被拒绝时不应误报 64MB: %q", env.Error.Message)
		}
		if !strings.Contains(env.Error.Message, "64 字节") {
			t.Fatalf("message=%q, want 64 字节 limit", env.Error.Message)
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 0 {
			t.Fatalf("超限请求不应调用 Rotator.Pick，调用了 %d 次", len(excludes))
		}
		upMu.Lock()
		gotCalls := upCalls
		upMu.Unlock()
		if gotCalls != 0 {
			t.Fatalf("超限请求不应转发到上游，收到 %d 次", gotCalls)
		}

		exactPayload := `{"p":"` + strings.Repeat("a", limit-len(`{"p":""}`)) + `"}`
		if len(exactPayload) != limit {
			t.Fatalf("len(exactPayload)=%d, want %d", len(exactPayload), limit)
		}
		resp, err = client.Post(srv.URL+streamPath, "application/json", strings.NewReader(exactPayload))
		if err != nil {
			t.Fatal(err)
		}
		b, _ = io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || string(b) != exactPayload {
			t.Fatalf("exact limit status=%d body=%q, want 200 %q", resp.StatusCode, b, exactPayload)
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 1 {
			t.Fatalf("exact limit Pick calls=%d, want 1", len(excludes))
		}
		upMu.Lock()
		gotCalls, gotBody := upCalls, upBody
		upMu.Unlock()
		if gotCalls != 1 || gotBody != exactPayload {
			t.Fatalf("upstream calls=%d body=%q, want 1 %q", gotCalls, gotBody, exactPayload)
		}
	})

	t.Run("普通请求体读取错误仍返回 400 且不选号", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x"}}
		var upCalls int
		p := New(Config{
			Rotator: rot,
			Log:     slog.New(slog.DiscardHandler),
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				upCalls++
				return nil, errors.New("unexpected upstream call")
			}),
		})
		req := httptest.NewRequest(http.MethodPost, streamPath, &errBodyReader{data: []byte(`{"x":`), err: io.ErrUnexpectedEOF})
		req.Host = "127.0.0.1:18121"
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status=%d body=%s, want 400", rec.Code, rec.Body.String())
		}
		var env rpcErrEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("invalid json %q: %v", rec.Body.String(), err)
		}
		if env.Error.Message != "agy-rotate: 读取请求体失败" {
			t.Fatalf("message=%q, want agy-rotate: 读取请求体失败", env.Error.Message)
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 0 || upCalls != 0 {
			t.Fatalf("读取错误不应选号或转发: picks=%d upstream=%d", len(excludes), upCalls)
		}
	})

	t.Run("畸形 gzip 请求体仍返回 400 且不选号", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x"}}
		var upCalls int
		p := New(Config{
			Rotator: rot,
			Log:     slog.New(slog.DiscardHandler),
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				upCalls++
				return nil, errors.New("unexpected upstream call")
			}),
		})
		req := httptest.NewRequest(http.MethodPost, streamPath, bytes.NewReader([]byte{0x1f, 0x8b, 0x08, 0xff, 0x00}))
		req.Host = "127.0.0.1:18121"
		req.Header.Set("Content-Encoding", "gzip")
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status=%d body=%s, want 400", rec.Code, rec.Body.String())
		}
		var env rpcErrEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("invalid json %q: %v", rec.Body.String(), err)
		}
		if env.Error.Message != "agy-rotate: 读取请求体失败" {
			t.Fatalf("message=%q, want agy-rotate: 读取请求体失败", env.Error.Message)
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 0 || upCalls != 0 {
			t.Fatalf("畸形 gzip 不应选号或转发: picks=%d upstream=%d", len(excludes), upCalls)
		}
	})

	t.Run("gzip 解压后超过 64MB 仍返回 413 且不选号", func(t *testing.T) {
		var zbuf bytes.Buffer
		zw, err := gzip.NewWriterLevel(&zbuf, gzip.BestSpeed)
		if err != nil {
			t.Fatal(err)
		}
		zeros := make([]byte, 1<<20)
		for range maxRequestBody / len(zeros) {
			if _, err := zw.Write(zeros); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := zw.Write([]byte{'x'}); err != nil {
			t.Fatal(err)
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		if zbuf.Len() >= maxRequestBody {
			t.Fatalf("compressed fixture too large: %d", zbuf.Len())
		}

		rot := &fakeRotator{accounts: []string{"a@x"}}
		var upCalls int
		p := New(Config{
			Rotator: rot,
			Log:     slog.New(slog.DiscardHandler),
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				upCalls++
				return nil, errors.New("unexpected upstream call")
			}),
		})
		req := httptest.NewRequest(http.MethodPost, streamPath, bytes.NewReader(zbuf.Bytes()))
		req.Host = "127.0.0.1:18121"
		req.Header.Set("Content-Encoding", "gzip")
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, req)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("status=%d body=%s, want 413", rec.Code, rec.Body.String())
		}
		var env rpcErrEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("invalid json %q: %v", rec.Body.String(), err)
		}
		if env.Error.Message != "agy-rotate: 请求体超过 64MB" {
			t.Fatalf("message=%q, want agy-rotate: 请求体超过 64MB", env.Error.Message)
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 0 || upCalls != 0 {
			t.Fatalf("解压超限不应选号或转发: picks=%d upstream=%d", len(excludes), upCalls)
		}
	})

	t.Run("bodyTooLargeMessage 准确格式化不同单位上限", func(t *testing.T) {
		cases := []struct {
			limit int64
			want  string
		}{
			{limit: 0, want: "请求体超过大小限制"},
			{limit: -1, want: "请求体超过大小限制"},
			{limit: 64, want: "请求体超过 64 字节"},
			{limit: 4 << 10, want: "请求体超过 4KB"},
			{limit: 16 << 20, want: "请求体超过 16MB"},
			{limit: 64 << 20, want: "请求体超过 64MB"},
			{limit: (1 << 20) + 1, want: "请求体超过 1048577 字节"},
		}
		for _, tc := range cases {
			if got := bodyTooLargeMessage(tc.limit); got != tc.want {
				t.Errorf("bodyTooLargeMessage(%d) = %q, want %q", tc.limit, got, tc.want)
			}
		}
	})
}

func TestLoadCodeAssistIneligibleFallback(t *testing.T) {
	const loadPath = "/v1internal:loadCodeAssist"
	const ineligibleJSONA = `{"currentTier":{"id":"standard-tier"},"paidTier":{"id":"g1-ultra-tier"},"allowedTiers":[{"id":"standard-tier"}],"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","reasonMessage":"not available in your location","tierId":"free-tier"}],"cloudaicompanionProject":"proj-a"}`
	const ineligibleJSONB = `{"currentTier":{"id":"standard-tier"},"paidTier":{"id":"g1-ultra-tier"},"allowedTiers":[{"id":"standard-tier"}],"ineligibleTiers":[{"reasonCode":"GEO_RESTRICTED","reasonMessage":"geo restricted","tierId":"free-tier"}],"cloudaicompanionProject":"proj-b"}`
	const cleanJSON = `{"currentTier":{"id":"free-tier"},"paidTier":{"id":"g1-ultra-tier"},"allowedTiers":[{"id":"free-tier"},{"id":"standard-tier"}],"cloudaicompanionProject":"proj-clean"}`

	gzipBytes := func(t *testing.T, s string) []byte {
		t.Helper()
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		if _, err := io.WriteString(zw, s); err != nil {
			t.Fatal(err)
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}

	t.Run("首个账号返回地区级 ineligibleTiers 时自动尝试池内下一个可用账号", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"hk@x", "us@x"}}
		h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
				w.Header().Set("X-Account", "hk")
				_, _ = io.WriteString(w, ineligibleJSONA)
				return
			}
			w.Header().Set("X-Account", "us")
			_, _ = io.WriteString(w, cleanJSON)
		}, nil)
		code, body := h.post(t, loadPath, `{"metadata":{"ideType":"ANTIGRAVITY"}}`)
		if code != http.StatusOK || body != cleanJSON {
			t.Fatalf("got %d %q, want 200 %q", code, body, cleanJSON)
		}
		excludes, reports := rot.snapshot()
		if len(excludes) != 2 || !slices.Equal(excludes[1], []string{"hk@x"}) {
			t.Fatalf("excludes=%v, want retry excluding hk@x", excludes)
		}
		if len(reports) != 2 || reports[0].Status != http.StatusOK || reports[1].Status != http.StatusOK {
			t.Fatalf("both attempts should report 200 without penalizing hk@x: %+v", reports)
		}
	})

	t.Run("gzip 压缩的地区级 ineligibleTiers 同样触发换号并原样透传干净账号响应", func(t *testing.T) {
		inGz := gzipBytes(t, ineligibleJSONA)
		okGz := gzipBytes(t, cleanJSON)
		rot := &fakeRotator{accounts: []string{"hk@x", "us@x"}}
		h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "gzip")
			if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
				_, _ = w.Write(inGz)
				return
			}
			_, _ = w.Write(okGz)
		}, nil)
		req, _ := http.NewRequest(http.MethodPost, h.srv.URL+loadPath, strings.NewReader(`{}`))
		req.Header.Set("Accept-Encoding", "gzip")
		resp, err := (&http.Client{Transport: &http.Transport{DisableCompression: true}}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != "gzip" || !bytes.Equal(raw, okGz) {
			t.Fatalf("status=%d ce=%q len=%d want=%d", resp.StatusCode, resp.Header.Get("Content-Encoding"), len(raw), len(okGz))
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 2 {
			t.Fatalf("expected 2 picks, got %d", len(excludes))
		}
	})

	t.Run("全部账号均带地区级 ineligibleTiers 时原样返回最后一次真实 200", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.Header.Get("Authorization") == "Bearer tok-a@x" {
				w.Header().Set("X-From", "a")
				_, _ = io.WriteString(w, ineligibleJSONA)
				return
			}
			w.Header().Set("X-From", "b")
			_, _ = io.WriteString(w, ineligibleJSONB)
		}, nil)
		resp, err := http.Post(h.srv.URL+loadPath, "application/json", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get("X-From") != "b" || string(body) != ineligibleJSONB {
			t.Fatalf("got %d from=%q body=%q, want 200 from=b %q", resp.StatusCode, resp.Header.Get("X-From"), body, ineligibleJSONB)
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 3 { // a@x -> b@x -> ErrNoAccount
			t.Fatalf("expected 3 Pick calls (2 accounts + exhaustion), got %d", len(excludes))
		}
	})

	t.Run("非地区级原因、人工验证挑战及已允许 free-tier 均原样透传不换号", func(t *testing.T) {
		cases := []struct {
			name    string
			payload string
		}{
			{"验证挑战必须保留", `{"ineligibleTiers":[{"reasonCode":"VALIDATION_REQUIRED","validationUrl":"https://accounts.google.com/verify"}]}`},
			{"仅地区码但带验证链接必须保留", `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier","validationUrl":"https://accounts.google.com/verify"}]}`},
			{"带验证链接的混合项必须保留", `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"},{"reasonCode":"VALIDATION_REQUIRED","validationUrl":"https://accounts.google.com/verify"}]}`},
			{"地区与封禁混合项（地区在前）必须保留", `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"},{"reasonCode":"ACCOUNT_SUSPENDED"}]}`},
			{"地区与封禁混合项（封禁在前）必须保留", `{"ineligibleTiers":[{"reasonCode":"ACCOUNT_SUSPENDED"},{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"}]}`},
			{"地区与条款违规混合项必须保留", `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION"},{"reasonCode":"TOS_VIOLATION"}]}`},
			{"封禁与条款状态不静默替号", `{"ineligibleTiers":[{"reasonCode":"ACCOUNT_SUSPENDED"}]}`},
			{"TOS 违规不静默替号", `{"ineligibleTiers":[{"reasonCode":"TOS_VIOLATION"}]}`},
			{"客户端版本过旧", `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_CLIENT","reasonMessage":"old client"}]}`},
			{"仅 reasonMessage", `{"ineligibleTiers":[{"reasonMessage":"old client"}]}`},
			{"未知 reasonCode", `{"ineligibleTiers":[{"reasonCode":"UNKNOWN_CLIENT_REASON"}]}`},
			{"空 ineligibleTiers", `{"currentTier":{"id":"free-tier"},"ineligibleTiers":[]}`},
			{"allowedTiers 已含 free-tier", `{"allowedTiers":[{"id":"free-tier"}],"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"other"}]}`},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
				h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
					_, _ = io.WriteString(w, tc.payload)
				}, nil)
				code, body := h.post(t, loadPath, `{}`)
				if code != http.StatusOK || body != tc.payload {
					t.Fatalf("got %d %q, want 200 %q", code, body, tc.payload)
				}
				if excludes, _ := rot.snapshot(); len(excludes) != 1 {
					t.Fatalf("%s should not switch accounts, picks=%d", tc.name, len(excludes))
				}
			})
		}
	})

	t.Run("后续账号返回错误或畸形响应时均保底返回首个账号的完整 200", func(t *testing.T) {
		corruptGz := append([]byte(nil), gzipBytes(t, cleanJSON)...)
		corruptGz[len(corruptGz)-1] ^= 0xff

		var hugeGz bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&hugeGz, gzip.BestCompression)
		_, _ = zw.Write([]byte(`{"pad":"` + strings.Repeat("a", maxErrorBody+4096) + `"}`))
		_ = zw.Close()

		cases := []struct {
			name    string
			setup   func(t *testing.T) (*harness, *fakeRotator)
			wantSts []int
		}{
			{
				name: "HTTP 503",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "bad@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
						w.WriteHeader(http.StatusServiceUnavailable)
						_, _ = io.WriteString(w, `{"error":{"status":"UNAVAILABLE"}}`)
					}, nil)
					return h, rot
				},
				wantSts: []int{200, 503},
			},
			{
				name: "网络错误",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "bad@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						w.Header().Set("X-Winner", "hk")
						_, _ = io.WriteString(w, ineligibleJSONA)
					}, func(c *Config) { c.Transport = failToken{[]string{"tok-bad@x"}, http.DefaultTransport} })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "MaxTries 末次读体截断",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "broken@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					var calls atomic.Int32
					rt := roundTripFunc(func(r *http.Request) (*http.Response, error) {
						if calls.Add(1) == 1 {
							return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": []string{"application/json"}, "X-Winner": []string{"hk"}}, Body: io.NopCloser(strings.NewReader(ineligibleJSONA)), Request: r}, nil
						}
						return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: &errBodyReader{data: []byte(`{"partial":`), err: io.ErrUnexpectedEOF}, Request: r}, nil
					})
					h := newHarness(t, rot, nil, func(c *Config) { c.MaxTries = 2; c.Transport = rt })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "截断 JSON 响应体",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "bad@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
						_, _ = io.WriteString(w, `{"partial":`)
					}, func(c *Config) { c.MaxTries = 2 })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "空响应体",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "empty@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
					}, func(c *Config) { c.MaxTries = 2 })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "HTML 错误页",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "html@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
						_, _ = io.WriteString(w, `<html>bad gateway</html>`)
					}, func(c *Config) { c.MaxTries = 2 })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "top-level null",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "null@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
						_, _ = io.WriteString(w, "null")
					}, func(c *Config) { c.MaxTries = 2 })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "非 JSON 空白前缀",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "vspace@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
						_, _ = io.WriteString(w, "\v{}")
					}, func(c *Config) { c.MaxTries = 2 })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "重试返回超大响应超过校验上限",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "huge@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
						_, _ = io.WriteString(w, `{"pad":"`+strings.Repeat("x", maxErrorBody+4096)+`"}`)
					}, func(c *Config) { c.MaxTries = 2 })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "损坏 gzip 校验和",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "corrupt@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
						w.Header().Set("Content-Encoding", "gzip")
						_, _ = w.Write(corruptGz)
					}, func(c *Config) { c.MaxTries = 2 })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
			{
				name: "gzip 解压体积超过校验上限",
				setup: func(t *testing.T) (*harness, *fakeRotator) {
					rot := &fakeRotator{accounts: []string{"hk@x", "bomb@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
					h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Authorization") == "Bearer tok-hk@x" {
							w.Header().Set("X-Winner", "hk")
							_, _ = io.WriteString(w, ineligibleJSONA)
							return
						}
						w.Header().Set("Content-Encoding", "gzip")
						_, _ = w.Write(hugeGz.Bytes())
					}, func(c *Config) { c.MaxTries = 2 })
					return h, rot
				},
				wantSts: []int{200, 0},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				h, rot := tc.setup(t)
				req, _ := http.NewRequest(http.MethodPost, h.srv.URL+loadPath, strings.NewReader(`{}`))
				req.Header.Set("Accept-Encoding", "gzip")
				resp, err := (&http.Client{Transport: &http.Transport{DisableCompression: true}}).Do(req)
				if err != nil {
					t.Fatal(err)
				}
				body, _ := io.ReadAll(resp.Body)
				resp.Body.Close()
				if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Winner") != "hk" || resp.Header.Get("Content-Encoding") != "" || string(body) != ineligibleJSONA {
					t.Fatalf("%s: got status=%d winner=%q ce=%q body=%q, want 200 hk %q", tc.name, resp.StatusCode, resp.Header.Get("X-Winner"), resp.Header.Get("Content-Encoding"), body, ineligibleJSONA)
				}
				_, reports := rot.snapshot()
				if len(reports) != len(tc.wantSts) {
					t.Fatalf("%s: reports=%+v, want statuses %v", tc.name, reports, tc.wantSts)
				}
				for i, want := range tc.wantSts {
					if reports[i].Status != want {
						t.Fatalf("%s: report[%d].Status=%d, want %d", tc.name, i, reports[i].Status, want)
					}
				}
			})
		}
	})

	t.Run("单账号 200 读体截断返回 502（含 MaxTries=1），且 429 后读体失败保留 429 与 Retry-After", func(t *testing.T) {
		for _, maxTries := range []int{1, 3} {
			rot := &fakeRotator{accounts: []string{"only@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
			rt := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       &errBodyReader{data: []byte(`{"partial":`), err: io.ErrUnexpectedEOF},
					Request:    r,
				}, nil
			})
			h := newHarness(t, rot, nil, func(c *Config) { c.MaxTries = maxTries; c.Transport = rt })
			code, body := h.post(t, loadPath, `{}`)
			if code != http.StatusBadGateway || !strings.Contains(body, "上游网络错误") {
				t.Fatalf("MaxTries=%d truncated 200 got %d %q, want 502 上游网络错误", maxTries, code, body)
			}
		}

		// 首次畸形 JSON（无 lastIneligible）保持原样透传
		for _, rawBody := range []string{"", "<html>ok</html>", "null"} {
			rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
			h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, rawBody)
			}, nil)
			code, body := h.post(t, loadPath, `{}`)
			if code != http.StatusOK || body != rawBody {
				t.Fatalf("first-attempt passthrough for %q got %d %q", rawBody, code, body)
			}
			if excludes, _ := rot.snapshot(); len(excludes) != 1 {
				t.Fatalf("first-attempt malformed %q should not switch accounts, picks=%d", rawBody, len(excludes))
			}
		}

		// 429 后连续两次 200 读体失败，最终仍保底返回 429 及 Retry-After
		rot := &fakeRotator{accounts: []string{"r429@x", "eof1@x", "eof2@x"}}
		var calls atomic.Int32
		rt := roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if calls.Add(1) == 1 {
				return &http.Response{
					StatusCode: http.StatusTooManyRequests,
					Header:     http.Header{"Retry-After": []string{"42"}},
					Body:       io.NopCloser(strings.NewReader(`{"error":{"status":"RESOURCE_EXHAUSTED"}}`)),
					Request:    r,
				}, nil
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       &errBodyReader{data: []byte(`{"partial":`), err: io.ErrUnexpectedEOF},
				Request:    r,
			}, nil
		})
		h := newHarness(t, rot, nil, func(c *Config) { c.MaxTries = 3; c.Transport = rt })
		resp, err := http.Post(h.srv.URL+loadPath, "application/json", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusTooManyRequests || resp.Header.Get("Retry-After") != "42" || calls.Load() != 3 {
			t.Fatalf("got status=%d Retry-After=%q calls=%d, want 429 Retry-After=42 calls=3", resp.StatusCode, resp.Header.Get("Retry-After"), calls.Load())
		}
	})

	t.Run("超过 maxErrorBody 的 200 loadCodeAssist 响应完整流式透传不截断", func(t *testing.T) {
		large := `{"pad":"` + strings.Repeat("x", maxErrorBody+4096) + `"}`
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h := newHarness(t, rot, func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, large)
		}, nil)
		code, body := h.post(t, loadPath, `{}`)
		if code != http.StatusOK || body != large {
			t.Fatalf("oversized loadCodeAssist truncated: status=%d len=%d want=%d", code, len(body), len(large))
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 1 {
			t.Fatalf("oversized 200 should not switch accounts, picks=%d", len(excludes))
		}
	})

	t.Run("读取 200 loadCodeAssist 响应体中断时按网络错误重试", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}, reportFn: func(a model.Attempt) bool { return a.Status == 0 }}
		var calls atomic.Int32
		rt := roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if calls.Add(1) == 1 {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       &errBodyReader{data: []byte(`{"partial":`), err: io.ErrUnexpectedEOF},
					Request:    r,
				}, nil
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(cleanJSON)),
				Request:    r,
			}, nil
		})
		h := newHarness(t, rot, nil, func(c *Config) { c.Transport = rt })
		code, body := h.post(t, loadPath, `{}`)
		if code != http.StatusOK || body != cleanJSON {
			t.Fatalf("got %d %q, want 200 %q", code, body, cleanJSON)
		}
		if excludes, _ := rot.snapshot(); len(excludes) != 2 {
			t.Fatalf("read error should retry on next account, picks=%d", len(excludes))
		}
	})

	t.Run("远程网关模式下 loadCodeAssist 回退不破坏既有会话租约", func(t *testing.T) {
		rot := &fakeRotator{accounts: []string{"hk@x", "us@x"}}
		leaser := &fakeAccountLeaser{}
		sched, err := lease.New(lease.Config{
			Base:     rot,
			Accounts: leaser,
		})
		if err != nil {
			t.Fatal(err)
		}
		id := lease.Identity{MachineID: "m1", SessionID: "s1"}
		ctx := lease.WithIdentity(context.Background(), id)
		// 先为远程会话建立 Gemini 分组租约（绑定到 hk@x）。
		gotLease, err := sched.Pick(ctx, model.GroupGemini, nil)
		if err != nil || gotLease.Email != "hk@x" {
			t.Fatalf("initial session lease = %+v, %v; want hk@x", gotLease, err)
		}

		var genAuth string
		p := New(Config{
			Rotator: sched,
			Log:     slog.New(slog.DiscardHandler),
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if strings.HasSuffix(r.URL.Path, ":loadCodeAssist") {
					body := ineligibleJSONA
					if r.Header.Get("Authorization") == "Bearer tok-us@x" {
						body = cleanJSON
					}
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(body)),
						Request:    r,
					}, nil
				}
				genAuth = r.Header.Get("Authorization")
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
					Request:    r,
				}, nil
			}),
		})

		req := httptest.NewRequest(http.MethodPost, loadPath, strings.NewReader(`{}`)).WithContext(ctx)
		req.Host = "127.0.0.1:18121"
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Body.String() != cleanJSON {
			t.Fatalf("remote loadCodeAssist got %d %q, want 200 %q", rec.Code, rec.Body.String(), cleanJSON)
		}
		picksBeforeGen, _ := rot.snapshot()

		// 紧接着的生成请求必须经 LeaseFor 复用既有租约（不触发新的 Base.Pick），保持绑定到 hk@x。
		genReq := httptest.NewRequest(http.MethodPost, "/v1internal:generateContent", strings.NewReader(`{"model":"gemini-2.5-pro"}`)).WithContext(ctx)
		genReq.Host = "127.0.0.1:18121"
		genRec := httptest.NewRecorder()
		p.ServeHTTP(genRec, genReq)
		if genRec.Code != http.StatusOK || genAuth != "Bearer tok-hk@x" {
			t.Fatalf("existing lease must stay pinned to hk@x: status=%d auth=%q", genRec.Code, genAuth)
		}
		picksAfterGen, _ := rot.snapshot()
		if len(picksAfterGen) != len(picksBeforeGen) || leaser.calls.Load() != 1 {
			t.Fatalf("expected LeaseFor reuse without fresh Pick: picks %d->%d, leaseForCalls=%d", len(picksBeforeGen), len(picksAfterGen), leaser.calls.Load())
		}
	})
}

type fakeAccountLeaser struct {
	calls atomic.Int32
}

func (l *fakeAccountLeaser) LeaseFor(_ context.Context, email string, _ model.Group) (model.Lease, error) {
	l.calls.Add(1)
	return model.Lease{Email: email, AccessToken: "tok-" + email, Project: "proj-" + email}, nil
}
