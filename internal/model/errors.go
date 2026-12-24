package model

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// APIError 是 Google 接口返回的非 2xx 错误。Body 是截断后的原始响应体（Google 的错误体不含令牌）。
type APIError struct {
	Op      string // 例如 "token"、"loadCodeAssist"、"retrieveUserQuotaSummary"
	Status  int
	Reason  string // OAuth 错误码（如 invalid_grant）或 google.rpc.ErrorInfo.reason
	Message string
	Body    string
}

func (e *APIError) Error() string {
	msg := e.Message
	if msg == "" {
		msg = e.Body
	}
	if t := Truncate(msg, 300); len(t) < len(msg) {
		msg = t + "…"
	}
	return fmt.Sprintf("%s: HTTP %d %s %s", e.Op, e.Status, e.Reason, msg)
}

// Truncate 截到最多 n 字节，不切断 UTF-8 字符。
func Truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// StatusForError 判断错误是否意味着账号本身不可用，返回对应状态。
// 只识别账号层面的问题：refresh_token 失效、要求人工验证、违反服务条款。
func StatusForError(err error) (Status, bool) {
	var ae *APIError
	if !errors.As(err, &ae) {
		return "", false
	}
	if ae.Reason == "invalid_grant" {
		return StatusReauthRequired, true
	}
	return ClassifyHTTP(ae.Status, ae.Reason+" "+ae.Message+" "+ae.Body)
}

// ClassifyHTTP 从上游错误响应里识别账号层面的问题（要求人工验证、违反服务条款）。
// 只认 403：其他状态的错误体可能回显请求内容（例如工具输出里恰好有 TOS_VIOLATION 字样），不能据此停用账号。
func ClassifyHTTP(status int, body string) (Status, bool) {
	if status != http.StatusForbidden {
		return "", false
	}
	switch {
	case strings.Contains(body, "VALIDATION_REQUIRED"):
		return StatusValidationRequired, true
	case strings.Contains(body, "TOS_VIOLATION"), strings.Contains(body, "violation of Terms of Service"):
		return StatusTOSSuspended, true
	}
	return "", false
}

// RetryHint 是从上游 429/503 响应里解析出的等待提示。
type RetryHint struct {
	Reason  string        // google.rpc.ErrorInfo.reason，例如 QUOTA_EXHAUSTED、RATE_LIMIT_EXCEEDED、MODEL_CAPACITY_EXHAUSTED
	Delay   time.Duration // 上游要求等待的时长；0 表示没给
	Message string        // error.message，最多 300 字符
}

// IsCapacity 表示是服务端容量不足（与账号无关，换号没有意义）。
func (h RetryHint) IsCapacity() bool {
	return strings.Contains(h.Reason, "CAPACITY") || strings.Contains(strings.ToLower(h.Message), "no capacity available")
}

const maxRetryDelay = 8 * 24 * time.Hour

var resetAfterRe = regexp.MustCompile(`(?i)reset after ((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)`)

type rpcError struct {
	Message string `json:"message"`
	Status  string `json:"status"`
	Details []struct {
		Type       string            `json:"@type"`
		Reason     string            `json:"reason"`
		Metadata   map[string]string `json:"metadata"`
		RetryDelay string            `json:"retryDelay"`
	} `json:"details"`
}

// ParseRetryHint 从响应头和响应体解析等待提示。依次参考：
// ErrorInfo.metadata.quotaResetTimeStamp / quotaResetDelay、RetryInfo.retryDelay、
// Retry-After 头、message 里的 "reset after 1h2m3s"，取其中最长的等待时间（上限 8 天）。
// 响应体可以是 {"error":{...}}，也可以是流式接口常见的 [{"error":{...}}]。
func ParseRetryHint(now time.Time, header http.Header, body []byte) RetryHint {
	var h RetryHint
	consider := func(d time.Duration) {
		if d > h.Delay {
			h.Delay = d
		}
	}
	if v := strings.TrimSpace(http.Header(header).Get("Retry-After")); v != "" {
		if secs, err := strconv.Atoi(v); err == nil && secs > 0 {
			consider(time.Duration(secs) * time.Second)
		} else if t, err := http.ParseTime(v); err == nil {
			consider(t.Sub(now))
		}
	}
	if e := decodeRPCError(body); e != nil {
		h.Message = Truncate(e.Message, 300)
		if h.Reason == "" && e.Status != "" && e.Status != "RESOURCE_EXHAUSTED" {
			h.Reason = e.Status
		}
		for _, d := range e.Details {
			switch {
			case strings.HasSuffix(d.Type, "google.rpc.ErrorInfo"):
				if d.Reason != "" {
					h.Reason = d.Reason
				}
				if ts := d.Metadata["quotaResetTimeStamp"]; ts != "" {
					if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
						consider(t.Sub(now))
					}
				}
				if s := d.Metadata["quotaResetDelay"]; s != "" {
					if dur, err := time.ParseDuration(s); err == nil {
						consider(dur)
					}
				}
			case strings.HasSuffix(d.Type, "google.rpc.RetryInfo"):
				if dur, err := time.ParseDuration(d.RetryDelay); err == nil {
					consider(dur)
				}
			}
		}
		if m := resetAfterRe.FindStringSubmatch(e.Message); m != nil && m[1] != "" {
			if dur, err := time.ParseDuration(m[1]); err == nil {
				consider(dur)
			}
		}
	}
	if h.Delay > maxRetryDelay {
		h.Delay = maxRetryDelay
	}
	return h
}

func decodeRPCError(body []byte) *rpcError {
	type wrapper struct {
		Error *rpcError `json:"error"`
	}
	var w wrapper
	if err := json.Unmarshal(body, &w); err == nil && w.Error != nil {
		return w.Error
	}
	var arr []wrapper
	if err := json.Unmarshal(body, &arr); err == nil {
		for _, it := range arr {
			if it.Error != nil {
				return it.Error
			}
		}
	}
	return nil
}

// PublicMessage 是给浏览器或 CLI 看的错误说明。错误链里有 *APIError 时，去掉其中上游的原始响应体，
// 只保留操作、状态码、原因和 message；完整错误只进日志。其余错误都是本进程生成的说明，原样返回。
func PublicMessage(err error) string {
	msg := err.Error()
	if ae, ok := errors.AsType[*APIError](err); ok && ae.Body != "" {
		safe := *ae
		safe.Body = ""
		msg = strings.Replace(msg, ae.Error(), strings.TrimSpace(safe.Error()), 1)
	}
	return msg
}

// ErrNotPaid 表示账号没有付费订阅（试用版或免费号），账号池不接受。errors.Is(err, ErrInvalid) 同样成立。
var ErrNotPaid error = notPaidError{}

type notPaidError struct{}

func (notPaidError) Error() string        { return "账号池只接受付费 Pro" }
func (notPaidError) Is(target error) bool { return target == ErrInvalid }

// ErrBootstrapDisabled 表示中心网关未开启一次性机器注册（注册令牌为空或已被消费）。
var ErrBootstrapDisabled = errors.New("远程注册未开启")

// ErrBootstrapInvalid 表示提交的一次性机器注册令牌不匹配。
var ErrBootstrapInvalid = errors.New("注册令牌无效")

// ErrConflict 表示唯一约束或资源冲突。
var ErrConflict = errors.New("资源冲突")
