package proxy

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/textproto"
	"net/url"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	maxRequestBody = 64 << 20 // 请求体上限（解压后）
	maxReportBody  = 64 << 10 // 回报给账号池用于判断的错误响应体上限
	maxErrorBody   = 1 << 20  // 非 2xx 响应体缓冲上限，超出部分丢弃（Google 的错误体只有几 KB）
	maxPrealloc    = 1 << 20  // 按 Content-Length 预分配的上限：声明值不可信，不够时 ReadFrom 再扩容
	maxNetRetries  = 1        // 网络错误后最多换号重试的次数
)

var errBodyTooLarge = errors.New("请求体超过 64MB")

// call 是一个下游请求的转发过程：请求体只读一次，每次尝试按租到的账号改写后重放。
type call struct {
	p        *proxy
	r        *http.Request
	host     string
	upstream *url.URL // UpstreamURL(host) 解析结果，只取 scheme 和主机
	via      string
	header   http.Header                // 已去掉逐跳头、Authorization、Content-Length
	body     []byte                     // 已解压
	fields   map[string]json.RawMessage // 请求体是 JSON 对象时的顶层字段，否则为 nil
	method   string                     // URL 路径里 ":" 之后的方法名
	modelID  string
	group    model.Group
}

func (p *proxy) forward(w http.ResponseWriter, r *http.Request, host, via string) {
	if !originForm(r) {
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "agy-rotate: 只接受以 / 开头的相对路径请求")
		return
	}
	upstream, err := url.Parse(p.cfg.UpstreamURL(host))
	if err != nil || upstream.Host == "" {
		p.log.Error("上游地址无效", "host", host, "err", err)
		writeError(w, http.StatusBadGateway, "UNAVAILABLE", "agy-rotate: 上游地址无效")
		return
	}
	body, gzipped, err := readRequestBody(r)
	switch {
	case errors.Is(err, errBodyTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, "INVALID_ARGUMENT", "agy-rotate: "+err.Error())
		return
	case err != nil:
		writeError(w, http.StatusBadRequest, "INVALID_ARGUMENT", "agy-rotate: 读取请求体失败")
		return
	}
	c := &call{p: p, r: r, host: host, upstream: upstream, via: via, header: r.Header.Clone(), body: body}
	removeHopHeaders(c.header)
	c.header.Del("Authorization")
	c.header.Del("Content-Length")
	if gzipped {
		c.header.Del("Content-Encoding")
	}
	if _, m, ok := strings.Cut(r.URL.Path, ":"); ok {
		c.method = m
	}
	if b := bytes.TrimSpace(body); len(b) > 0 && b[0] == '{' && json.Unmarshal(b, &c.fields) == nil {
		json.Unmarshal(c.fields["model"], &c.modelID)
	}
	if c.method == "streamGenerateContent" || c.method == "generateContent" {
		c.group = model.GroupForModel(c.modelID)
	}
	c.run(w)
}

// originForm 判断请求行是否为 origin-form（"/path?query"）。MITM 连接里客户端可以写
// "https:.evil.example/x" 这类 opaque 或绝对形式，不能让它们参与拼出上游地址。
func originForm(r *http.Request) bool {
	return strings.HasPrefix(r.RequestURI, "/") && r.URL.Opaque == "" && !r.URL.IsAbs() && r.URL.Host == ""
}

// readRequestBody 读完整请求体；Content-Encoding 为 gzip 时解压，gzipped 表示已解压。
func readRequestBody(r *http.Request) (body []byte, gzipped bool, err error) {
	var buf bytes.Buffer
	if n := r.ContentLength; n > 0 {
		buf.Grow(int(min(n, maxPrealloc)) + bytes.MinRead)
	}
	if _, err := buf.ReadFrom(io.LimitReader(r.Body, maxRequestBody+1)); err != nil {
		return nil, false, err
	}
	body = buf.Bytes()
	if len(body) > maxRequestBody {
		return nil, false, errBodyTooLarge
	}
	if len(body) == 0 || !strings.EqualFold(r.Header.Get("Content-Encoding"), "gzip") {
		return body, false, nil
	}
	body, err = gunzip(body, maxRequestBody)
	if err == nil && len(body) > maxRequestBody {
		err = errBodyTooLarge
	}
	return body, err == nil, err
}

// gunzip 解压 b，最多返回 limit+1 字节，调用方据此判断是否超限。
func gunzip(b []byte, limit int64) ([]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	return io.ReadAll(io.LimitReader(zr, limit+1))
}

// run 按契约循环：选号 → 发送 → 按结果换号重放或把响应写回下游。
func (c *call) run(w http.ResponseWriter) {
	ctx := c.r.Context()
	var (
		tried   []string
		last    *failure            // 最近一次非 2xx 上游响应
		no429   = map[string]bool{} // 返回过无等待提示 429 的账号
		netErrs int
	)
	for try := 1; ; try++ {
		lease, err := c.p.cfg.Rotator.Pick(ctx, c.group, tried)
		if err != nil {
			switch {
			case ctx.Err() != nil:
			case last != nil:
				last.writeTo(w)
			case errors.Is(err, model.ErrNoAccount):
				writeError(w, http.StatusServiceUnavailable, "UNAVAILABLE", "agy-rotate: 没有可用账号")
			default:
				c.p.log.Warn("选号失败", "path", c.r.URL.Path, "err", err)
				writeError(w, http.StatusBadGateway, "UNAVAILABLE", "agy-rotate: 获取令牌失败")
			}
			return
		}

		a := model.Attempt{Email: lease.Email, Group: c.group, Model: c.modelID, Method: c.method, Via: c.via, Try: try}
		start := time.Now()
		resp, err := c.do(ctx, lease, try)
		var f *failure
		if err == nil && (resp.StatusCode < 200 || resp.StatusCode > 299) {
			f, err = readFailure(resp)
		}
		a.Duration = time.Since(start)

		if err != nil {
			if ctx.Err() != nil { // 下游已断开，不算账号的失败
				a.Err = "下游已断开"
				c.logAttempt(a)
				return
			}
			a.Err = err.Error()
			c.logAttempt(a)
			netErrs++
			if c.report(ctx, a) && netErrs <= maxNetRetries && try < c.p.cfg.MaxTries {
				tried = append(tried, lease.Email)
				continue
			}
			writeError(w, http.StatusBadGateway, "UNAVAILABLE", "agy-rotate: 上游网络错误")
			return
		}

		a.Status, a.Header = resp.StatusCode, resp.Header
		if f == nil {
			err := stream(w, resp)
			a.Duration = time.Since(start)
			if err != nil {
				a.Err = err.Error()
			}
			c.logAttempt(a)
			c.report(ctx, a)
			if err != nil {
				// 已经开始写响应，只能断开连接，避免下游把截断的流当成完整响应。
				panic(http.ErrAbortHandler)
			}
			return
		}

		a.Body = f.decoded()
		c.logAttempt(a)
		switchAccount := c.report(ctx, a)
		if a.Status == http.StatusTooManyRequests && model.ParseRetryHint(time.Now(), resp.Header, a.Body).Delay == 0 {
			no429[lease.Email] = true
		}
		last = f
		if !switchAccount || try >= c.p.cfg.MaxTries || len(no429) >= 2 {
			f.writeTo(w)
			return
		}
		tried = append(tried, lease.Email)
	}
}

// do 用 lease 发送一次；上游返回 401 时强制刷新令牌，用同一账号重发一次。
func (c *call) do(ctx context.Context, lease model.Lease, try int) (*http.Response, error) {
	start := time.Now()
	resp, err := c.send(ctx, lease.AccessToken, lease.Project)
	if err != nil || resp.StatusCode != http.StatusUnauthorized {
		return resp, err
	}
	tok, err := c.p.cfg.Rotator.Token(ctx, lease.Email, true)
	if err != nil {
		if ctx.Err() != nil { // 下游已断开，按网络错误路径结束，不把 401 记到账号头上
			resp.Body.Close()
			return nil, ctx.Err()
		}
		c.p.log.Warn("强制刷新令牌失败", "account", lease.Email, "err", err)
		return resp, nil
	}
	c.logAttempt(model.Attempt{Email: lease.Email, Status: resp.StatusCode, Duration: time.Since(start), Try: try}, "note", "已强制刷新令牌，同号重发")
	resp.Body.Close()
	return c.send(ctx, tok, lease.Project)
}

func (c *call) send(ctx context.Context, token, project string) (*http.Response, error) {
	// scheme 和主机只来自 UpstreamURL，下游请求只贡献路径和查询。
	target := url.URL{
		Scheme:     c.upstream.Scheme,
		Host:       c.upstream.Host,
		Path:       c.r.URL.Path,
		RawPath:    c.r.URL.RawPath,
		ForceQuery: c.r.URL.ForceQuery,
		RawQuery:   c.r.URL.RawQuery,
	}
	req, err := http.NewRequestWithContext(ctx, c.r.Method, target.String(), bytes.NewReader(c.bodyFor(project)))
	if err != nil {
		return nil, err
	}
	if req.URL.Host != c.upstream.Host { // 带上令牌之前再确认一次主机
		return nil, fmt.Errorf("转发目标主机 %q 与预期 %q 不符", req.URL.Host, c.upstream.Host)
	}
	req.Header = c.header.Clone()
	req.Header.Set("Authorization", "Bearer "+token)
	return c.p.cfg.Transport.RoundTrip(req)
}

// bodyFor 返回发给 project 所属账号的请求体：顶层 project、cloudaicompanionProject
// 与 project 不同（两者都非空）时改写，其余字段原样保留。
func (c *call) bodyFor(project string) []byte {
	if project == "" || c.fields == nil {
		return c.body
	}
	var out map[string]json.RawMessage
	for _, k := range []string{"project", "cloudaicompanionProject"} {
		var v string
		if json.Unmarshal(c.fields[k], &v) != nil || v == "" || v == project {
			continue
		}
		if out == nil {
			out = maps.Clone(c.fields)
		}
		out[k], _ = json.Marshal(project)
	}
	if out == nil {
		return c.body
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		return c.body
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

func (c *call) report(ctx context.Context, a model.Attempt) bool {
	return c.p.cfg.Rotator.Report(context.WithoutCancel(ctx), a)
}

// logAttempt 记一次上游尝试。不记录令牌和请求体。
func (c *call) logAttempt(a model.Attempt, extra ...any) {
	args := []any{"via", c.via, "method", c.r.Method, "host", c.host, "path", c.r.URL.Path,
		"account", a.Email, "status", a.Status, "dur", a.Duration.Round(time.Millisecond), "try", a.Try, "model", c.modelID}
	if a.Err != "" {
		args = append(args, "err", a.Err)
	}
	c.p.log.Info("上游请求", append(args, extra...)...)
}

// stream 把 2xx 响应逐块写回下游，每次写后 Flush。
func stream(w http.ResponseWriter, resp *http.Response) error {
	defer resp.Body.Close()
	copyHeader(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	rc := http.NewResponseController(w)
	if err := rc.Flush(); err != nil {
		return err
	}
	buf := make([]byte, 32<<10)
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return werr
			}
			if ferr := rc.Flush(); ferr != nil {
				return ferr
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// failure 是一次读完的非 2xx 上游响应，可以原样写回下游。
type failure struct {
	status int
	header http.Header
	raw    []byte // 上游原始响应体（可能仍是 gzip）
}

func readFailure(resp *http.Response) (*failure, error) {
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxErrorBody))
	if err != nil {
		return nil, err
	}
	return &failure{status: resp.StatusCode, header: resp.Header, raw: raw}, nil
}

// decoded 返回解压后的响应体，最多 64KB，供账号池判断。
func (f *failure) decoded() []byte {
	b := f.raw
	if strings.EqualFold(f.header.Get("Content-Encoding"), "gzip") {
		if d, err := gunzip(b, maxReportBody); err == nil {
			b = d
		}
	}
	return b[:min(len(b), maxReportBody)]
}

func (f *failure) writeTo(w http.ResponseWriter) {
	copyHeader(w.Header(), f.header)
	w.Header().Del("Content-Length") // 超过缓冲上限时 raw 被截断，由 net/http 重新计算
	w.WriteHeader(f.status)
	w.Write(f.raw)
}

var hopHeaders = []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade"}

// removeHopHeaders 删除逐跳头，包括 Connection 里列出的字段。
func removeHopHeaders(h http.Header) {
	for _, v := range h.Values("Connection") {
		for k := range strings.SplitSeq(v, ",") {
			if k = textproto.TrimString(k); k != "" {
				h.Del(k)
			}
		}
	}
	for _, k := range hopHeaders {
		h.Del(k)
	}
}

// copyHeader 把 src 里除逐跳头以外的字段加到 dst。
func copyHeader(dst, src http.Header) {
	h := src.Clone()
	removeHopHeaders(h)
	for k, vs := range h {
		dst[k] = append(dst[k], vs...)
	}
}
