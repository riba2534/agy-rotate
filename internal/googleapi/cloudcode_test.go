package googleapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// cloudHandler 校验 Cloud Code 请求的路径、方法和请求头，把请求体解码到 gotBody 后回 status/resp。
func cloudHandler(t *testing.T, method string, gotBody *map[string]any, status int, resp string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1internal:"+method {
			t.Errorf("请求 = %s %s", r.Method, r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer ya29.at" {
			t.Errorf("Authorization = %q", got)
		}
		if got := r.Header.Get("Content-Type"); got != "application/json" {
			t.Errorf("Content-Type = %q", got)
		}
		if got := r.Header.Get("User-Agent"); got != CLIUserAgent() {
			t.Errorf("User-Agent = %q", got)
		}
		if gotBody != nil {
			if err := json.NewDecoder(r.Body).Decode(gotBody); err != nil {
				t.Errorf("请求体不是 JSON：%v", err)
			}
		}
		writeJSON(w, status, resp)
	}
}

func TestLoadCodeAssist(t *testing.T) {
	cases := []struct {
		name string
		resp string
		want model.CodeAssist
	}{
		{
			name: "project 是字符串",
			resp: `{"cloudaicompanionProject":"proj-a","currentTier":{"id":"standard-tier","name":"Gemini Code Assist"},"paidTier":{"id":"g1-pro-tier","name":"Google AI Pro"}}`,
			want: model.CodeAssist{Project: "proj-a", TierID: "standard-tier", TierName: "Gemini Code Assist", PaidTierID: "g1-pro-tier", PaidTier: "Google AI Pro"},
		},
		{
			name: "project 是对象，paidTier 只有 id",
			resp: `{"cloudaicompanionProject":{"id":"proj-b","name":"x"},"currentTier":{"id":"free-tier"},"paidTier":{"id":"g1-ultra-tier"}}`,
			want: model.CodeAssist{Project: "proj-b", TierID: "free-tier", PaidTierID: "g1-ultra-tier", PaidTier: "g1-ultra-tier"},
		},
		{
			name: "Pro 试用版（真实响应的字段）",
			resp: `{"currentTier":{"id":"standard-tier","name":"Antigravity"},"cloudaicompanionProject":"aicode-consumers",
				"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"}],
				"paidTier":{"id":"g1-pro-tier","name":"Google AI Pro · Trial","upgradeSubscriptionText":"Your Google AI Pro trial has lower rate limits"}}`,
			want: model.CodeAssist{Project: "aicode-consumers", TierID: "standard-tier", TierName: "Antigravity", PaidTierID: "g1-pro-tier", PaidTier: "Google AI Pro · Trial"},
		},
		{
			name: "要求人工验证",
			resp: `{"currentTier":null,"ineligibleTiers":[
				{"reasonCode":"INELIGIBLE_ACCOUNT","validationUrl":"https://wrong.example"},
				{"reasonCode":"VALIDATION_REQUIRED","validationUrl":""},
				{"reasonCode":"VALIDATION_REQUIRED","validationUrl":"https://accounts.google.com/verify?x=1"}]}`,
			want: model.CodeAssist{ValidationURL: "https://accounts.google.com/verify?x=1"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var body map[string]any
			c := newTestClient(t, cloudHandler(t, "loadCodeAssist", &body, 200, tc.resp))
			got, err := c.LoadCodeAssist(context.Background(), "ya29.at")
			if err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Errorf("got %+v\nwant %+v", got, tc.want)
			}
			md, _ := body["metadata"].(map[string]any)
			if len(body) != 1 || md["ideType"] != "ANTIGRAVITY" {
				t.Errorf("请求体 = %v", body)
			}
		})
	}
}

func TestLoadCodeAssistBadJSON(t *testing.T) {
	c := newTestClient(t, cloudHandler(t, "loadCodeAssist", nil, 200, `<html>`))
	if _, err := c.LoadCodeAssist(context.Background(), "ya29.at"); err == nil {
		t.Error("响应不是 JSON 应报错")
	}
}

const quotaExample = `{"groups":[{"displayName":"Gemini Models","buckets":[
    {"bucketId":"gemini-weekly","window":"weekly","resetTime":"2026-12-26T15:36:24Z","remainingFraction":0.99943167},
    {"bucketId":"gemini-5h","window":"5h","resetTime":"2026-12-20T10:41:37Z","remainingFraction":1}]},
  {"displayName":"Claude and GPT models","buckets":[
    {"bucketId":"3p-weekly","window":"weekly","remainingFraction":1},
    {"bucketId":"3p-5h","window":"5h","remainingFraction":1}]}]}`

func TestQuotaSummary(t *testing.T) {
	var body map[string]any
	c := newTestClient(t, cloudHandler(t, "retrieveUserQuotaSummary", &body, 200, quotaExample))
	before := time.Now()
	q, err := c.QuotaSummary(context.Background(), "ya29.at", "proj-a")
	if err != nil {
		t.Fatal(err)
	}
	if len(body) != 1 || body["project"] != "proj-a" {
		t.Errorf("请求体 = %v", body)
	}
	if q.FetchedAt.Before(before) || q.FetchedAt.After(time.Now()) {
		t.Errorf("FetchedAt = %v", q.FetchedAt)
	}
	want := []model.GroupQuota{
		{Group: model.GroupGemini, DisplayName: "Gemini Models", Buckets: []model.Bucket{
			{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.99943167, ResetTime: time.Date(2026, 12, 26, 15, 36, 24, 0, time.UTC)},
			{BucketID: "gemini-5h", Window: "5h", Remaining: 1, ResetTime: time.Date(2026, 12, 20, 10, 41, 37, 0, time.UTC)},
		}},
		{Group: model.Group3P, DisplayName: "Claude and GPT models", Buckets: []model.Bucket{
			{BucketID: "3p-weekly", Window: "weekly", Remaining: 1},
			{BucketID: "3p-5h", Window: "5h", Remaining: 1},
		}},
	}
	assertGroups(t, q.Groups, want)
}

func assertGroups(t *testing.T, got, want []model.GroupQuota) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("分组数 %d，期望 %d：%+v", len(got), len(want), got)
	}
	for i := range want {
		g, w := got[i], want[i]
		if g.Group != w.Group || g.DisplayName != w.DisplayName || len(g.Buckets) != len(w.Buckets) {
			t.Fatalf("分组 %d = %+v，期望 %+v", i, g, w)
		}
		for j := range w.Buckets {
			gb, wb := g.Buckets[j], w.Buckets[j]
			if gb.BucketID != wb.BucketID || gb.Window != wb.Window || gb.Remaining != wb.Remaining || !gb.ResetTime.Equal(wb.ResetTime) {
				t.Errorf("分组 %d 窗口 %d = %+v，期望 %+v", i, j, gb, wb)
			}
		}
	}
}

func TestParseQuotaSummaryEdgeCases(t *testing.T) {
	at := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	q, err := ParseQuotaSummary([]byte(`{"groups":[{"displayName":"Gemini Models","buckets":[
		{"bucketId":"Gemini-5h","window":"5h","resetTime":"not-a-time"},
		{"bucketId":"gemini-weekly","window":"weekly","resetTime":"2026-12-26T15:36:24.123456Z","remainingFraction":0.5}]}]}`), at)
	if err != nil {
		t.Fatal(err)
	}
	if !q.FetchedAt.Equal(at) {
		t.Errorf("FetchedAt = %v", q.FetchedAt)
	}
	assertGroups(t, q.Groups, []model.GroupQuota{{Group: model.GroupGemini, DisplayName: "Gemini Models", Buckets: []model.Bucket{
		{BucketID: "Gemini-5h", Window: "5h", Remaining: 0},
		{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.5, ResetTime: time.Date(2026, 12, 26, 15, 36, 24, 123456000, time.UTC)},
	}}})
	if rem, ok := q.Remaining(model.GroupGemini, at); !ok || rem != 0 {
		t.Errorf("缺 remainingFraction 的窗口应按 0 计：%v %v", rem, ok)
	}

	if _, err := ParseQuotaSummary([]byte(`{"groups":`), at); err == nil {
		t.Error("不完整的 JSON 应报错")
	}
	empty, err := ParseQuotaSummary([]byte(`{}`), at)
	if err != nil || len(empty.Groups) != 0 {
		t.Errorf("空响应 = %+v %v", empty, err)
	}
}

func TestCloudErrors(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		resp       string
		reason     string
		message    string
		wantStatus model.Status // StatusForError 的识别结果，空表示不是账号问题
	}{
		{
			name:   "ErrorInfo.reason 优先",
			status: 403,
			resp: `{"error":{"code":403,"message":"Verify your account to continue.","status":"PERMISSION_DENIED","details":[
				{"@type":"type.googleapis.com/google.rpc.Help","links":[]},
				{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"VALIDATION_REQUIRED","domain":"cloudcode-pa.googleapis.com"}]}}`,
			reason:     "VALIDATION_REQUIRED",
			message:    "Verify your account to continue.",
			wantStatus: model.StatusValidationRequired,
		},
		{
			name:       "ToS 封禁",
			status:     403,
			resp:       `{"error":{"code":403,"message":"suspended","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"TOS_VIOLATION"}]}}`,
			reason:     "TOS_VIOLATION",
			message:    "suspended",
			wantStatus: model.StatusTOSSuspended,
		},
		{
			name:    "没有 ErrorInfo 时取 status",
			status:  429,
			resp:    `{"error":{"code":429,"message":"Resource has been exhausted","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"30s"}]}}`,
			reason:  "RESOURCE_EXHAUSTED",
			message: "Resource has been exhausted",
		},
		{
			name:   "非 JSON 错误体",
			status: 502,
			resp:   `<html>Bad Gateway</html>`,
		},
	}
	for _, tc := range cases {
		for _, method := range []string{"loadCodeAssist", "retrieveUserQuotaSummary"} {
			t.Run(tc.name+"/"+method, func(t *testing.T) {
				c := newTestClient(t, cloudHandler(t, method, nil, tc.status, tc.resp))
				var err error
				if method == "loadCodeAssist" {
					_, err = c.LoadCodeAssist(context.Background(), "ya29.at")
				} else {
					_, err = c.QuotaSummary(context.Background(), "ya29.at", "p")
				}
				var ae *model.APIError
				if !errors.As(err, &ae) {
					t.Fatalf("应返回 *model.APIError，得到 %v", err)
				}
				if ae.Op != method || ae.Status != tc.status || ae.Reason != tc.reason || ae.Message != tc.message || ae.Body != tc.resp {
					t.Errorf("ae = %+v", ae)
				}
				st, _ := model.StatusForError(err)
				if st != tc.wantStatus {
					t.Errorf("StatusForError = %q，期望 %q", st, tc.wantStatus)
				}
			})
		}
	}
}

func TestOAuthErrorWithRPCShape(t *testing.T) {
	// 令牌端点偶尔也返回 Google RPC 形状的错误体
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		writeJSON(w, 400, `{"error":{"code":400,"message":"Invalid JSON payload","status":"INVALID_ARGUMENT"}}`)
	})
	_, err := c.Refresh(context.Background(), "1//rt")
	var ae *model.APIError
	if !errors.As(err, &ae) || ae.Op != "token" || ae.Reason != "INVALID_ARGUMENT" || ae.Message != "Invalid JSON payload" {
		t.Errorf("err = %v", err)
	}
	if !strings.Contains(err.Error(), "HTTP 400") {
		t.Errorf("Error() = %q", err.Error())
	}
}
