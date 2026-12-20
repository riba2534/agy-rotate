package model

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestGroupForModel(t *testing.T) {
	cases := map[string]Group{
		"gemini-4-neon-high":     GroupGemini,
		"gemini-3.5-flash-lite":  GroupGemini,
		"claude-opus-5-5-high":   Group3P,
		"models/claude-sonnet-5": Group3P,
		"GPT-oss-120b-medium":    Group3P,
		"tab_flash_lite_preview": GroupGemini,
		"":                       GroupGemini,
	}
	for in, want := range cases {
		if got := GroupForModel(in); got != want {
			t.Errorf("GroupForModel(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestGroupFromBucketID(t *testing.T) {
	if g := GroupFromBucketID("3p-5h"); g != Group3P {
		t.Fatalf("got %q", g)
	}
	if g := GroupFromBucketID("gemini-weekly"); g != GroupGemini {
		t.Fatalf("got %q", g)
	}
}

func TestQuotaRemainingAndResetAt(t *testing.T) {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	q := &Quota{Groups: []GroupQuota{
		{Group: GroupGemini, Buckets: []Bucket{
			{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.6, ResetTime: now.Add(72 * time.Hour)},
			{BucketID: "gemini-5h", Window: "5h", Remaining: 0, ResetTime: now.Add(2 * time.Hour)},
		}},
		{Group: Group3P, Buckets: []Bucket{
			{BucketID: "3p-weekly", Window: "weekly", Remaining: 0.3},
			{BucketID: "3p-5h", Window: "5h", Remaining: 0.9, ResetTime: now.Add(-time.Minute)},
		}},
	}}
	if rem, ok := q.Remaining(GroupGemini, now); !ok || rem != 0 {
		t.Fatalf("gemini rem=%v ok=%v", rem, ok)
	}
	if at := q.ResetAt(GroupGemini, now); !at.Equal(now.Add(2 * time.Hour)) {
		t.Fatalf("gemini reset=%v", at)
	}
	if rem, ok := q.Remaining(Group3P, now); !ok || rem != 0.3 {
		t.Fatalf("3p rem=%v ok=%v", rem, ok)
	}
	if at := q.ResetAt(Group3P, now); !at.IsZero() {
		t.Fatalf("3p reset should be zero, got %v", at)
	}
	// 已过重置时间的窗口视为 1
	if rem, _ := q.Remaining(GroupGemini, now.Add(3*time.Hour)); rem != 0.6 {
		t.Fatalf("after reset rem=%v", rem)
	}
	free := &Quota{Groups: []GroupQuota{{Group: GroupGemini}}}
	if _, ok := free.Remaining(Group3P, now); ok {
		t.Fatal("free tier should not have 3p group")
	}
	if rem, ok := free.Remaining(GroupGemini, now); !ok || rem != 1 {
		t.Fatalf("empty buckets rem=%v ok=%v", rem, ok)
	}
	var nilQ *Quota
	if _, ok := nilQ.Remaining(GroupGemini, now); ok {
		t.Fatal("nil quota should report !ok")
	}
}

func TestStatusForError(t *testing.T) {
	cases := []struct {
		err  error
		want Status
		ok   bool
	}{
		{&APIError{Op: "token", Status: 400, Reason: "invalid_grant"}, StatusReauthRequired, true},
		{fmt.Errorf("wrap: %w", &APIError{Status: 403, Body: `{"error":{"details":[{"reason":"VALIDATION_REQUIRED"}]}}`}), StatusValidationRequired, true},
		{&APIError{Status: 403, Message: "This service has been disabled in this account for violation of Terms of Service."}, StatusTOSSuspended, true},
		{&APIError{Status: 500, Body: "internal"}, "", false},
		{errors.New("dial tcp: timeout"), "", false},
	}
	for i, c := range cases {
		got, ok := StatusForError(c.err)
		if got != c.want || ok != c.ok {
			t.Errorf("case %d: got (%q,%v) want (%q,%v)", i, got, ok, c.want, c.ok)
		}
	}
}

func TestParseRetryHint(t *testing.T) {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	body := `{"error":{"code":429,"message":"You have exhausted your capacity on this model. Your quota will reset after 1h2m3s.","status":"RESOURCE_EXHAUSTED","details":[
	  {"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"QUOTA_EXHAUSTED","domain":"cloudcode-pa.googleapis.com","metadata":{"quotaResetDelay":"1h2m3.5s","quotaResetTimeStamp":"2026-12-20T11:02:04Z"}},
	  {"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"3723.5s"}]}}`
	h := ParseRetryHint(now, nil, []byte(body))
	if h.Reason != "QUOTA_EXHAUSTED" {
		t.Fatalf("reason=%q", h.Reason)
	}
	if h.Delay != time.Hour+2*time.Minute+4*time.Second {
		t.Fatalf("delay=%v", h.Delay)
	}
	if h.IsCapacity() {
		t.Fatal("quota exhaustion is not capacity")
	}

	arr := `[{"error":{"code":429,"message":"rate","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"2s"}]}}]`
	if h := ParseRetryHint(now, nil, []byte(arr)); h.Delay != 2*time.Second {
		t.Fatalf("array delay=%v", h.Delay)
	}

	hdr := http.Header{"Retry-After": {"120"}}
	if h := ParseRetryHint(now, hdr, []byte("not json")); h.Delay != 2*time.Minute {
		t.Fatalf("retry-after delay=%v", h.Delay)
	}

	capBody := `{"error":{"code":503,"message":"No capacity available for model claude-opus-5-5-high on the server","status":"UNAVAILABLE","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"MODEL_CAPACITY_EXHAUSTED"}]}}`
	h = ParseRetryHint(now, nil, []byte(capBody))
	if !h.IsCapacity() || h.Delay != 0 {
		t.Fatalf("capacity hint=%+v", h)
	}

	if h := ParseRetryHint(now, nil, []byte(`{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}`)); h.Delay != 0 || h.Reason != "" {
		t.Fatalf("no-hint 429 parsed as %+v", h)
	}

	huge := `{"error":{"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"9999999s"}]}}`
	if h := ParseRetryHint(now, nil, []byte(huge)); h.Delay != 8*24*time.Hour {
		t.Fatalf("delay should be capped, got %v", h.Delay)
	}
}

func TestTruncate(t *testing.T) {
	cases := []struct {
		in   string
		n    int
		want string
	}{
		{"abc", 5, "abc"},
		{"abcdef", 3, "abc"},
		{"ab中文", 4, "ab"}, // 不切断 3 字节的“中”
		{"ab中文", 5, "ab中"},
	}
	for _, c := range cases {
		if got := Truncate(c.in, c.n); got != c.want {
			t.Errorf("Truncate(%q, %d) = %q, want %q", c.in, c.n, got, c.want)
		}
	}
}

func TestClassifyHTTPOnlyTrusts403(t *testing.T) {
	echo := `{"error":{"code":400,"message":"invalid argument near: TOS_VIOLATION VALIDATION_REQUIRED","status":"INVALID_ARGUMENT"}}`
	for _, status := range []int{400, 429, 500, 503} {
		if st, ok := ClassifyHTTP(status, echo); ok {
			t.Fatalf("HTTP %d 不应判定账号问题，得到 %q", status, st)
		}
	}
	if st, ok := ClassifyHTTP(403, `{"error":{"details":[{"reason":"VALIDATION_REQUIRED"}]}}`); !ok || st != StatusValidationRequired {
		t.Fatalf("403 VALIDATION_REQUIRED → (%q,%v)", st, ok)
	}
	if st, ok := ClassifyHTTP(403, `{"error":{"message":"This service has been disabled in this account for violation of Terms of Service."}}`); !ok || st != StatusTOSSuspended {
		t.Fatalf("403 ToS → (%q,%v)", st, ok)
	}
	if _, ok := StatusForError(&APIError{Status: 400, Body: "TOS_VIOLATION"}); ok {
		t.Fatal("StatusForError 不应把 400 判定为账号问题")
	}
}

func TestCodeAssistIsPaid(t *testing.T) {
	cases := []struct {
		ca   CodeAssist
		want bool
	}{
		{CodeAssist{PaidTierID: "g1-pro-tier", PaidTier: "Google AI Pro"}, true},
		{CodeAssist{PaidTierID: "g1-ultra-tier", PaidTier: "Google AI Ultra"}, true},
		{CodeAssist{PaidTierID: "g1-ultra-tier", PaidTier: "g1-ultra-tier"}, true}, // 只有 ID 时名称回落为 ID
		{CodeAssist{PaidTierID: "g1-pro-tier", PaidTier: "Google AI Pro · Trial"}, false},
		{CodeAssist{PaidTierID: "g1-pro-tier", PaidTier: "google ai pro (trial)"}, false},
		{CodeAssist{TierID: "free-tier", TierName: "Antigravity"}, false},
		{CodeAssist{}, false},
	}
	for _, c := range cases {
		if got := c.ca.IsPaid(); got != c.want {
			t.Errorf("%+v.IsPaid() = %v，期望 %v", c.ca, got, c.want)
		}
	}
}

func TestErrNotPaidIsInvalid(t *testing.T) {
	err := fmt.Errorf("%w，这个号的订阅是「免费」", ErrNotPaid)
	if !errors.Is(err, ErrNotPaid) || !errors.Is(err, ErrInvalid) {
		t.Fatalf("ErrNotPaid 应同时满足 errors.Is(ErrNotPaid) 和 errors.Is(ErrInvalid)：%v", err)
	}
	if errors.Is(ErrInvalid, ErrNotPaid) {
		t.Fatal("ErrInvalid 不应被当成 ErrNotPaid")
	}
}

func TestPublicMessageStripsUpstreamBody(t *testing.T) {
	ae := &APIError{Op: "token", Status: 400, Reason: "invalid_grant", Body: `{"raw":"upstream"}`}
	msg := PublicMessage(fmt.Errorf("刷新令牌失败：%w", ae))
	if strings.Contains(msg, "upstream") || !strings.Contains(msg, "invalid_grant") || !strings.HasPrefix(msg, "刷新令牌失败：") {
		t.Fatalf("PublicMessage = %q", msg)
	}
	if got := PublicMessage(errors.New("普通错误")); got != "普通错误" {
		t.Fatalf("非 APIError 应原样返回，得到 %q", got)
	}
}
