package proxy

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"crypto/x509"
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
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/certs"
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
