package proxy

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	ineligibleLocationBody = `{"currentTier":{"id":"standard-tier"},"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"}]}`
	ineligibleGeoBody      = `{"ineligibleTiers":[{"reasonCode":"GEO_RESTRICTED","tierId":"free-tier"}]}`
	eligibleCleanBody      = `{"currentTier":{"id":"free-tier"},"cloudaicompanionProject":"proj-clean"}`
)

func gzipBytes(t *testing.T, raw string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := io.WriteString(zw, raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// cursorRotator 模拟 pool.chooseAny 对 PickBudget.Hints()（prefer + cursor）的支持。
type cursorRotator struct {
	fakeRotator
}

func (c *cursorRotator) Pick(ctx context.Context, g model.Group, exclude []string) (model.Lease, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.excludes = append(c.excludes, slices.Clone(exclude))
	c.groups = append(c.groups, g)
	if c.pickErr != nil {
		return model.Lease{}, c.pickErr
	}
	var cursor, prefer string
	if b := model.PickBudgetFrom(ctx); b != nil {
		cursor, prefer = b.Hints()
	}
	if prefer != "" && slices.Contains(c.accounts, prefer) && !slices.Contains(exclude, prefer) {
		return model.Lease{Email: prefer, AccessToken: "tok-" + prefer, Project: "proj-" + prefer}, nil
	}
	bestAfter, bestAny := "", ""
	for _, e := range c.accounts {
		if slices.Contains(exclude, e) {
			continue
		}
		if cursor != "" && e > cursor && (bestAfter == "" || e < bestAfter) {
			bestAfter = e
		}
		if bestAny == "" || e < bestAny {
			bestAny = e
		}
	}
	picked := bestAfter
	if picked == "" {
		picked = bestAny
	}
	if picked == "" {
		return model.Lease{}, model.ErrNoAccount
	}
	return model.Lease{Email: picked, AccessToken: "tok-" + picked, Project: "proj-" + picked}, nil
}

func newRiskyHarness(t *testing.T, accounts []string, risky bool, nowFn func() time.Time, up http.HandlerFunc) (*httptest.Server, *fakeRotator) {
	t.Helper()
	upstream := httptest.NewServer(up)
	t.Cleanup(upstream.Close)
	rot := &fakeRotator{accounts: accounts}
	h := New(Config{
		Rotator:     rot,
		Log:         slog.New(slog.DiscardHandler),
		RiskyCompat: risky,
		Now:         nowFn,
		UpstreamURL: func(string) string { return upstream.URL },
	})
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv, rot
}

func doEndpoint(t *testing.T, srv *httptest.Server, method, path, body string, hdrs map[string]string) (int, http.Header, string) {
	t.Helper()
	var r io.Reader
	if body != "" {
		r = strings.NewReader(body)
	}
	req, err := http.NewRequestWithContext(context.Background(), method, srv.URL+path, r)
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range hdrs {
		req.Header.Set(k, v)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, resp.Header, string(raw)
}

func postEndpoint(t *testing.T, srv *httptest.Server, path, body string) (int, http.Header, string) {
	t.Helper()
	return doEndpoint(t, srv, http.MethodPost, path, body, nil)
}

// 默认关闭有风险兼容模式时，遇到地区受限的 loadCodeAssist 原样透传，不换号重放。
func TestRiskyCompatDefaultOffDoesNotFallback(t *testing.T) {
	var seen []string
	srv, _ := newRiskyHarness(t, []string{"a@x", "b@x"}, false, nil, func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, ineligibleLocationBody)
	})
	code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{"metadata":{"ideType":"ANTIGRAVITY"}}`)
	if code != http.StatusOK || body != ineligibleLocationBody {
		t.Fatalf("code=%d body=%q", code, body)
	}
	if !slices.Equal(seen, []string{"Bearer tok-a@x"}) {
		t.Fatalf("默认关闭时不应换号重试，实际请求=%v", seen)
	}
}

// 开启有风险兼容模式后：首次发现受限号时复用池内其他可用凭据并缓存跳过；
// 后续 loadCodeAssist 直接 1 次请求命中可用号（不放大请求），推理请求仍正常使用原号；
// 超过 TTL 后重新探测，账号恢复时自动清除缓存。
func TestRiskyCompatFallbackCacheInferenceAndRecovery(t *testing.T) {
	var mu sync.Mutex
	curNow := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	now := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return curNow
	}
	var aRecovered atomic.Bool
	var hits []string
	srv, _ := newRiskyHarness(t, []string{"a@x", "b@x", "c@x"}, true, now, func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		mu.Lock()
		hits = append(hits, r.URL.Path+"|"+auth)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, ":streamGenerateContent") {
			io.WriteString(w, `{"ok":true}`)
			return
		}
		switch auth {
		case "Bearer tok-a@x":
			if aRecovered.Load() {
				io.WriteString(w, eligibleCleanBody)
			} else {
				io.WriteString(w, ineligibleLocationBody)
			}
		case "Bearer tok-b@x":
			io.WriteString(w, ineligibleGeoBody)
		case "Bearer tok-c@x":
			io.WriteString(w, eligibleCleanBody)
		}
	})

	// 1. 首次冷启动发现：a -> b -> c（3 次）
	code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
	if code != http.StatusOK || body != eligibleCleanBody {
		t.Fatalf("首次发现失败：code=%d body=%q", code, body)
	}
	if want := []string{
		"/v1internal:loadCodeAssist|Bearer tok-a@x",
		"/v1internal:loadCodeAssist|Bearer tok-b@x",
		"/v1internal:loadCodeAssist|Bearer tok-c@x",
	}; !slices.Equal(hits, want) {
		t.Fatalf("首次发现路径=%v, want %v", hits, want)
	}

	// 2. 缓存期内再次调用 loadCodeAssist：直接 1 次命中 c@x（零请求放大）
	hits = nil
	code, _, body = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
	if code != http.StatusOK || body != eligibleCleanBody {
		t.Fatalf("缓存命中失败：code=%d body=%q", code, body)
	}
	if want := []string{"/v1internal:loadCodeAssist|Bearer tok-c@x"}; !slices.Equal(hits, want) {
		t.Fatalf("缓存命中应只发 1 次请求，实际=%v", hits)
	}

	// 3. 推理请求不受 loadCodeAssist 跳过缓存影响，仍可使用 a@x
	hits = nil
	code, _, _ = postEndpoint(t, srv, "/v1internal:streamGenerateContent", `{"model":"gemini-4-neon-xhigh"}`)
	if code != http.StatusOK {
		t.Fatalf("推理请求 status=%d", code)
	}
	if want := []string{"/v1internal:streamGenerateContent|Bearer tok-a@x"}; !slices.Equal(hits, want) {
		t.Fatalf("推理请求不应跳过 a@x，实际=%v", hits)
	}

	// 4. 超过 15 分钟 TTL 且 a@x 恢复后，重新选回 a@x 并清除缓存
	mu.Lock()
	curNow = curNow.Add(ineligibleCacheTTL + time.Second)
	hits = nil
	mu.Unlock()
	aRecovered.Store(true)

	code, _, body = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
	if code != http.StatusOK || body != eligibleCleanBody {
		t.Fatalf("恢复后失败：code=%d body=%q", code, body)
	}
	if want := []string{"/v1internal:loadCodeAssist|Bearer tok-a@x"}; !slices.Equal(hits, want) {
		t.Fatalf("TTL 过期且恢复后应直接命中 a@x，实际=%v", hits)
	}
}

// 全部账号都地区受限时：首次最多探测 1+maxIneligibleRetries 次并返回首次受限号响应；
// 后续全在缓存里时只发 1 次直连请求返回上游 200，不得伪造 503。
func TestRiskyCompatDiscoveryCapFirstResponseAndAllCachedNo503(t *testing.T) {
	accounts := make([]string, 8)
	for i := range accounts {
		accounts[i] = fmt.Sprintf("u%d@x", i+1)
	}
	bodyFor := func(email string) string {
		return fmt.Sprintf(`{"cloudaicompanionProject":"proj-%s","ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"}]}`, email)
	}
	var hits atomic.Int32
	srv, _ := newRiskyHarness(t, accounts, true, nil, func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		email := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer tok-")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Account-Origin", email)
		io.WriteString(w, bodyFor(email))
	})

	// 1. 首次探测受 maxIneligibleRetries 上限约束（1 + 3 = 4 次），且保留首个受限号 u1@x 的响应体和响应头
	code, hdr, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
	if code != http.StatusOK || body != bodyFor("u1@x") || hdr.Get("X-Account-Origin") != "u1@x" {
		t.Fatalf("首次全受限应保留 u1@x 响应：code=%d origin=%q body=%q", code, hdr.Get("X-Account-Origin"), body)
	}
	if got, want := hits.Load(), int32(1+maxIneligibleRetries); got != want {
		t.Fatalf("单次探测次数=%d, want %d", got, want)
	}

	// 2. 第二次请求再探测剩下 4 个号（保留 u5@x），之后 8 个号全在缓存里
	hits.Store(0)
	code, hdr, body = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
	if code != http.StatusOK || body != bodyFor("u5@x") || hdr.Get("X-Account-Origin") != "u5@x" {
		t.Fatalf("二次探测应保留 u5@x 响应：code=%d origin=%q body=%q", code, hdr.Get("X-Account-Origin"), body)
	}
	if got, want := hits.Load(), int32(4); got != want {
		t.Fatalf("二次探测次数=%d, want %d", got, want)
	}

	// 3. 第三次请求所有号都在缓存里：回退只发 1 次上游请求并原样返回 200，绝不返回 503
	hits.Store(0)
	code, _, body = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
	if code != http.StatusOK || body != bodyFor("u1@x") {
		t.Fatalf("全缓存回退 code=%d body=%q（不应返回 503）", code, body)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("全缓存回退应只发 1 次请求，实际=%d", got)
	}
}

// 统一发现预算：混合 429(带 Retry-After)、热缓存 429、全缓存直连回退 429 与单号网络错都不能绕过上限或误返 503。
func TestRiskyCompatUnifiedDiscoveryBudgetAcrossAllPaths(t *testing.T) {
	t.Run("mixed_ineligible_then_hinted_429_capped_at_4", func(t *testing.T) {
		accounts := make([]string, 10)
		for i := range accounts {
			accounts[i] = fmt.Sprintf("u%d@x", i+1)
		}
		firstBody := `{"cloudaicompanionProject":"proj-u1","ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"}]}`
		var hits atomic.Int32
		srv, _ := newRiskyHarness(t, accounts, true, nil, func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			if r.Header.Get("Authorization") == "Bearer tok-u1@x" {
				w.Header().Set("Content-Type", "application/json")
				io.WriteString(w, firstBody)
				return
			}
			w.Header().Set("Retry-After", "60")
			w.WriteHeader(http.StatusTooManyRequests)
			io.WriteString(w, `{"error":{"code":429}}`)
		})

		code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK || body != firstBody {
			t.Fatalf("混合 429 达上限后应返回首个 200，实际 code=%d body=%q", code, body)
		}
		if got, want := hits.Load(), int32(1+maxIneligibleRetries); got != want {
			t.Fatalf("混合 429 发现次数=%d, want %d", got, want)
		}
	})

	t.Run("warm_cache_hinted_429_capped_at_4", func(t *testing.T) {
		accounts := make([]string, 10)
		for i := range accounts {
			accounts[i] = fmt.Sprintf("u%d@x", i+1)
		}
		var fail429 atomic.Bool
		var hits atomic.Int32
		srv, _ := newRiskyHarness(t, accounts, true, nil, func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			if r.Header.Get("Authorization") == "Bearer tok-u1@x" {
				w.Header().Set("Content-Type", "application/json")
				io.WriteString(w, ineligibleLocationBody)
				return
			}
			if fail429.Load() {
				w.Header().Set("Retry-After", "60")
				w.WriteHeader(http.StatusTooManyRequests)
				io.WriteString(w, `{"error":{"code":429}}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, eligibleCleanBody)
		})
		// 先缓存 u1@x
		code, _, _ := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK {
			t.Fatalf("预热失败 status=%d", code)
		}
		// 热缓存下 u2..u10 全返带 Retry-After 的 429，应受 3 跳上限约束（4 次），不遍历 9 个号
		fail429.Store(true)
		hits.Store(0)
		code, _, _ = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusTooManyRequests {
			t.Fatalf("热缓存 429 应返回 429，实际=%d", code)
		}
		if got, want := hits.Load(), int32(1+maxIneligibleRetries); got != want {
			t.Fatalf("热缓存 429 尝试次数=%d, want %d", got, want)
		}
	})

	t.Run("all_cached_direct_fallback_stops_after_one_on_429", func(t *testing.T) {
		accounts := []string{"u1@x", "u2@x", "u3@x", "u4@x"}
		var fail429 atomic.Bool
		var hits atomic.Int32
		srv, _ := newRiskyHarness(t, accounts, true, nil, func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			if fail429.Load() {
				w.Header().Set("Retry-After", "60")
				w.WriteHeader(http.StatusTooManyRequests)
				io.WriteString(w, `{"error":{"code":429}}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, ineligibleLocationBody)
		})
		// 全部 4 个号进入缓存
		postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		// 全缓存直连回退遇 429 必须单次即止，不得继续遍历
		fail429.Store(true)
		hits.Store(0)
		code, _, _ := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusTooManyRequests {
			t.Fatalf("全缓存回退 429 应返 429，实际=%d", code)
		}
		if got := hits.Load(); got != 1 {
			t.Fatalf("全缓存回退遇 429 应只发 1 次请求，实际=%d", got)
		}
	})

	t.Run("single_account_all_cached_transport_error_returns_502_not_503", func(t *testing.T) {
		var failNet atomic.Bool
		rot := &fakeRotator{accounts: []string{"only@x"}}
		h := New(Config{
			Rotator:     rot,
			Log:         slog.New(slog.DiscardHandler),
			RiskyCompat: true,
			UpstreamURL: func(string) string { return "https://example.test" },
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				if failNet.Load() {
					return nil, errors.New("connection reset by peer")
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": {"application/json"}},
					Body:       io.NopCloser(strings.NewReader(ineligibleLocationBody)),
				}, nil
			}),
		})
		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)

		// 1. 单号进入缓存
		code, _, _ := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK {
			t.Fatalf("首次应返 200，实际=%d", code)
		}
		// 2. 全缓存直连回退遇到网络错误，必须返回 502（绝不能误返 503）
		failNet.Store(true)
		code, _, _ = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusBadGateway {
			t.Fatalf("单号全缓存直连回退遇网络错应返 502，实际=%d", code)
		}
	})
}

// 无论是在发现阶段、热缓存命中还是 >64KB 不可完整检查的 403，人工验证/封禁错误都必须原样透传。
func TestRiskyCompatForwardsActionableAndUninspectable403(t *testing.T) {
	t.Run("discovery_403_VALIDATION_REQUIRED_and_TOS", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			body string
		}{
			{"VALIDATION_REQUIRED", `{"error":{"code":403,"status":"PERMISSION_DENIED","details":[{"reason":"VALIDATION_REQUIRED"}]}}`},
			{"TOS_VIOLATION", `{"error":{"code":403,"status":"PERMISSION_DENIED","details":[{"reason":"TOS_VIOLATION"}]}}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var hits atomic.Int32
				srv, _ := newRiskyHarness(t, []string{"a@x", "b@x", "c@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
					hits.Add(1)
					switch r.Header.Get("Authorization") {
					case "Bearer tok-a@x":
						w.Header().Set("Content-Type", "application/json")
						io.WriteString(w, ineligibleLocationBody)
					case "Bearer tok-b@x":
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusForbidden)
						io.WriteString(w, tc.body)
					default:
						t.Errorf("收到 403 %s 后不应再尝试 %s", tc.name, r.Header.Get("Authorization"))
					}
				})
				code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
				if code != http.StatusForbidden || body != tc.body {
					t.Fatalf("应原样透传 403 %s，实际 code=%d body=%q", tc.name, code, body)
				}
				if hits.Load() != 2 {
					t.Fatalf("hits=%d, want 2", hits.Load())
				}
			})
		}
	})

	t.Run("warm_cache_403_VALIDATION_REQUIRED_not_hidden_by_third_account", func(t *testing.T) {
		var failB403 atomic.Bool
		val403 := `{"error":{"code":403,"status":"PERMISSION_DENIED","details":[{"reason":"VALIDATION_REQUIRED"}]}}`
		var hits atomic.Int32
		srv, _ := newRiskyHarness(t, []string{"a@x", "b@x", "c@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			switch r.Header.Get("Authorization") {
			case "Bearer tok-a@x":
				io.WriteString(w, ineligibleLocationBody)
			case "Bearer tok-b@x":
				if failB403.Load() {
					w.WriteHeader(http.StatusForbidden)
					io.WriteString(w, val403)
					return
				}
				io.WriteString(w, eligibleCleanBody)
			case "Bearer tok-c@x":
				io.WriteString(w, eligibleCleanBody)
			}
		})
		// 1. 预热让 a@x 进缓存
		code, _, _ := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK {
			t.Fatalf("预热失败 status=%d", code)
		}
		// 2. b@x 返回 403 VALIDATION_REQUIRED（此时 firstIneligible 为 nil），必须直接透传 403，不得切到 c@x 掩盖
		failB403.Store(true)
		hits.Store(0)
		code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusForbidden || body != val403 {
			t.Fatalf("热缓存下 b@x 的 403 不得被掩盖，实际 code=%d body=%q", code, body)
		}
		if hits.Load() != 1 {
			t.Fatalf("收到 403 后不得再切到 c@x，hits=%d", hits.Load())
		}
	})

	t.Run("discovery_403_reason_past_64kb_conservatively_forwarded", func(t *testing.T) {
		large403 := `{"pad":"` + strings.Repeat("a", maxReportBody+1024) + `","error":{"details":[{"reason":"VALIDATION_REQUIRED"}]}}`
		srv, _ := newRiskyHarness(t, []string{"a@x", "b@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.Header.Get("Authorization") == "Bearer tok-a@x" {
				io.WriteString(w, ineligibleLocationBody)
				return
			}
			w.WriteHeader(http.StatusForbidden)
			io.WriteString(w, large403)
		})
		code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusForbidden || body != large403 {
			t.Fatalf("超过 64KB 的 403 应保守原样透传，实际 code=%d len=%d", code, len(body))
		}
	})

	t.Run("discovery_403_truncated_gzip_and_br_conservatively_forwarded", func(t *testing.T) {
		fullGz := gzipBytes(t, `{"error":{"code":403,"message":"`+strings.Repeat("x", 512)+`","reason":"VALIDATION_REQUIRED"}}`)
		truncGz := fullGz[:len(fullGz)-12] // 保留可读前缀但截断尾部 CRC/payload，触发 io.ErrUnexpectedEOF

		for _, tc := range []struct {
			name string
			ce   string
			raw  []byte
		}{
			{"truncated_gzip_with_prefix", "gzip", truncGz},
			{"unsupported_br_encoding", "br", []byte("compressed-br-403")},
		} {
			t.Run(tc.name, func(t *testing.T) {
				rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
				h := New(Config{
					Rotator:     rot,
					Log:         slog.New(slog.DiscardHandler),
					RiskyCompat: true,
					UpstreamURL: func(string) string { return "https://example.test" },
					Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
						if r.Header.Get("Authorization") == "Bearer tok-a@x" {
							return &http.Response{
								StatusCode: http.StatusOK,
								Header:     http.Header{"Content-Type": {"application/json"}},
								Body:       io.NopCloser(strings.NewReader(ineligibleLocationBody)),
							}, nil
						}
						return &http.Response{
							StatusCode: http.StatusForbidden,
							Header:     http.Header{"Content-Encoding": {tc.ce}, "Content-Type": {"application/json"}},
							Body:       io.NopCloser(bytes.NewReader(tc.raw)),
						}, nil
					}),
				})
				srv := httptest.NewServer(h)
				t.Cleanup(srv.Close)

				code, hdr, body := doEndpoint(t, srv, http.MethodPost, "/v1internal:loadCodeAssist", `{}`, map[string]string{
					"Accept-Encoding": tc.ce,
				})
				if code != http.StatusForbidden || hdr.Get("Content-Encoding") != tc.ce || body != string(tc.raw) {
					t.Fatalf("未完整检查的 403 (%s) 应保守原样透传，实际 code=%d CE=%q len=%d", tc.name, code, hdr.Get("Content-Encoding"), len(body))
				}
			})
		}
	})
}

// 人工验证、封禁、不兼容客户端、已允许 free-tier 等 200 响应必须原样透传，绝不换号掩盖。
func TestRiskyCompatPreservesSafetyBoundaries(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{
			name: "VALIDATION_REQUIRED",
			body: `{"ineligibleTiers":[{"reasonCode":"VALIDATION_REQUIRED","validationUrl":"https://accounts.google.com/verify"}]}`,
		},
		{
			name: "location_with_validation_url",
			body: `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","validationUrl":"https://accounts.google.com/verify"}]}`,
		},
		{
			name: "TOS_VIOLATION",
			body: `{"ineligibleTiers":[{"reasonCode":"TOS_VIOLATION","tierId":"free-tier"}]}`,
		},
		{
			name: "UNSUPPORTED_CLIENT",
			body: `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_CLIENT","tierId":"free-tier"}]}`,
		},
		{
			name: "mixed_location_and_tos",
			body: `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION"},{"reasonCode":"TOS_VIOLATION"}]}`,
		},
		{
			name: "allowed_free_tier_present",
			body: `{"allowedTiers":[{"id":"free-tier"}],"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION"}]}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			srv, _ := newRiskyHarness(t, []string{"a@x", "b@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				io.WriteString(w, tc.body)
			})
			code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
			if code != http.StatusOK || body != tc.body {
				t.Fatalf("code=%d body=%q", code, body)
			}
			if hits.Load() != 1 {
				t.Fatalf("安全边界响应不应换号重试，hits=%d", hits.Load())
			}
		})
	}
}

// 覆盖 RFC 9110 Accept-Encoding 协商与压缩头保真、未知编码不误清自身缓存与冷却、HEAD 请求、超大响应流式透传、读体错不换号与网络错保 502。
func TestRiskyCompatHTTPEdgeCases(t *testing.T) {
	t.Run("negotiates_gzip_and_preserves_compressed_bytes_and_representation_headers", func(t *testing.T) {
		gzIneligible := gzipBytes(t, ineligibleLocationBody)
		gzClean := gzipBytes(t, eligibleCleanBody)
		var sawAE []string
		srv, _ := newRiskyHarness(t, []string{"a@x", "b@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			sawAE = append(sawAE, r.Header.Get("Accept-Encoding"))
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "gzip")
			if r.Header.Get("Authorization") == "Bearer tok-a@x" {
				w.Write(gzIneligible)
				return
			}
			w.Header().Set("ETag", `"strong-clean-gz"`)
			w.Header().Set("Content-Digest", "sha-256=:clean:")
			w.Write(gzClean)
		})
		// 客户端声明支持 br, gzip：上游应只收到显式 gzip，且响应保留原始压缩字节与 ETag/Content-Digest。
		code, hdr, rawBody := doEndpoint(t, srv, http.MethodPost, "/v1internal:loadCodeAssist", `{}`, map[string]string{
			"Accept-Encoding": "br, gzip, deflate",
		})
		if code != http.StatusOK {
			t.Fatalf("code=%d", code)
		}
		if hdr.Get("Content-Encoding") != "gzip" || hdr.Get("ETag") != `"strong-clean-gz"` || hdr.Get("Content-Digest") != "sha-256=:clean:" {
			t.Fatalf("表示层响应头未保真：CE=%q ETag=%q Digest=%q", hdr.Get("Content-Encoding"), hdr.Get("ETag"), hdr.Get("Content-Digest"))
		}
		if rawBody != string(gzClean) {
			t.Fatalf("应原样转发压缩字节，got len=%d want len=%d", len(rawBody), len(gzClean))
		}
		if !slices.Equal(sawAE, []string{"gzip", "gzip"}) {
			t.Fatalf("上游应显式协商 gzip，实际 Accept-Encoding=%v", sawAE)
		}
	})

	t.Run("passthrough_responses_do_not_promote_preferred_clean_or_clear_cooldown", func(t *testing.T) {
		now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
		for _, tc := range []struct {
			name string
			body string
		}{
			{"validation_required", `{"ineligibleTiers":[{"reasonCode":"VALIDATION_REQUIRED","validationUrl":"https://accounts.google.com/verify"}]}`},
			{"unrecognized_json", `{"foo":"bar"}`},
			{"empty_project_object", `{"cloudaicompanionProject":{"id":""}}`},
			{"false_project", `{"cloudaicompanionProject":false}`},
			{"schema_mismatch_with_validation_required", `{"currentTier":"standard-tier","ineligibleTiers":[{"reasonCode":"VALIDATION_REQUIRED","validationUrl":"https://accounts.google.com/verify"}]}`},
			{"free_tier_with_validation_required", `{"allowedTiers":[{"id":"free-tier"}],"ineligibleTiers":[{"reasonCode":"VALIDATION_REQUIRED","validationUrl":"https://accounts.google.com/verify"}]}`},
			{"free_tier_with_wrong_ineligible_type", `{"allowedTiers":[{"id":"free-tier"}],"ineligibleTiers":"bad"}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					io.WriteString(w, tc.body)
				}))
				t.Cleanup(upstream.Close)
				rot := &cursorRotator{fakeRotator: fakeRotator{accounts: []string{"a@x", "b@x"}}}
				h := New(Config{
					Rotator:     rot,
					Log:         slog.New(slog.DiscardHandler),
					RiskyCompat: true,
					Now:         func() time.Time { return now },
					UpstreamURL: func(string) string { return upstream.URL },
				})
				p := h.(*proxy)
				p.markIneligible("a@x")
				// 预先将 b@x 标为 preferredClean 并开启冷却，验证 passthrough 会清除 b@x 的 preferredClean 且保留冷却。
				p.ineligibleMu.Lock()
				p.preferredClean = "b@x"
				p.preferredCleanUntil = now.Add(ineligibleCacheTTL)
				p.discoveryCooldownUntil = now.Add(ineligibleCacheTTL)
				p.ineligibleMu.Unlock()

				srv := httptest.NewServer(h)
				t.Cleanup(srv.Close)
				code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
				if code != http.StatusOK || body != tc.body {
					t.Fatalf("code=%d body=%q", code, body)
				}
				if p.hasConfirmedClean() {
					t.Fatalf("%s 应清除失效的 preferredClean 且不得晋升", tc.name)
				}
				if !p.inDiscoveryCooldown() {
					t.Fatalf("%s 不应清除全局发现冷却", tc.name)
				}
			})
		}
	})

	t.Run("preferred_clean_expires_with_ttl_and_clean_pool_honors_current_changes", func(t *testing.T) {
		var mu sync.Mutex
		curNow := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
		now := func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return curNow
		}
		var aRecovered atomic.Bool
		var hits []string
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			email := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer tok-")
			mu.Lock()
			hits = append(hits, email)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			if email == "a@x" && !aRecovered.Load() {
				io.WriteString(w, ineligibleLocationBody)
				return
			}
			io.WriteString(w, eligibleCleanBody)
		}))
		t.Cleanup(upstream.Close)

		rot := &cursorRotator{fakeRotator: fakeRotator{accounts: []string{"a@x", "b@x"}}}
		h := New(Config{
			Rotator:     rot,
			Log:         slog.New(slog.DiscardHandler),
			RiskyCompat: true,
			Now:         now,
			UpstreamURL: func(string) string { return upstream.URL },
		})
		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)

		// 1. a@x 受限 -> 命中 b@x，preferredClean 设为 b@x
		postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if !h.(*proxy).hasConfirmedClean() {
			t.Fatal("有受限号时应设置短期 preferredClean")
		}
		// 2. 15 分钟 TTL 过期且 a@x 恢复后，preferredClean 也同步失效，hint-aware rotator 重新选回 a@x
		mu.Lock()
		curNow = curNow.Add(ineligibleCacheTTL + time.Second)
		hits = nil
		mu.Unlock()
		aRecovered.Store(true)

		code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK || body != eligibleCleanBody {
			t.Fatalf("恢复失败：code=%d body=%q", code, body)
		}
		if !slices.Equal(hits, []string{"a@x"}) {
			t.Fatalf("TTL 过期后 preferredClean 应失效并重探 a@x，实际 hits=%v", hits)
		}
		// 3. 此时池内已无活跃受限排除项，不得设置 preferredClean
		if h.(*proxy).hasConfirmedClean() {
			t.Fatal("干净池不应设置 preferredClean 固定账号")
		}
	})

	t.Run("client_gzip_rejecting_identity_preserves_identity_q0", func(t *testing.T) {
		var sawAE string
		gzClean := gzipBytes(t, eligibleCleanBody)
		srv, _ := newRiskyHarness(t, []string{"a@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			sawAE = r.Header.Get("Accept-Encoding")
			w.Header().Set("Content-Encoding", "gzip")
			w.Header().Set("Content-Type", "application/json")
			w.Write(gzClean)
		})
		code, hdr, body := doEndpoint(t, srv, http.MethodPost, "/v1internal:loadCodeAssist", `{}`, map[string]string{
			"Accept-Encoding": "br, gzip, identity;q=0",
		})
		if code != http.StatusOK || hdr.Get("Content-Encoding") != "gzip" || body != string(gzClean) {
			t.Fatalf("code=%d CE=%q len=%d", code, hdr.Get("Content-Encoding"), len(body))
		}
		if sawAE != "gzip, identity;q=0" {
			t.Fatalf("客户端显式拒绝 identity 时应保留 identity;q=0，实际=%q", sawAE)
		}
	})

	t.Run("client_rejecting_gzip_and_identity_keeps_original_accept_encoding", func(t *testing.T) {
		var sawAE string
		srv, _ := newRiskyHarness(t, []string{"a@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			sawAE = r.Header.Get("Accept-Encoding")
			w.Header().Set("Content-Encoding", "br")
			io.WriteString(w, "raw-br-only")
		})
		code, hdr, body := doEndpoint(t, srv, http.MethodPost, "/v1internal:loadCodeAssist", `{}`, map[string]string{
			"Accept-Encoding": "br, identity;q=0",
		})
		if code != http.StatusOK || hdr.Get("Content-Encoding") != "br" || body != "raw-br-only" {
			t.Fatalf("code=%d CE=%q body=%q", code, hdr.Get("Content-Encoding"), body)
		}
		if sawAE != "br, identity;q=0" {
			t.Fatalf("客户端显式拒绝 identity/gzip 时不应改写 Accept-Encoding，实际=%q", sawAE)
		}
	})

	t.Run("unknown_content_encoding_on_cached_account_preserves_cache_cooldown_and_encoding", func(t *testing.T) {
		now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
		rot := &fakeRotator{accounts: []string{"a@x"}}
		h := New(Config{
			Rotator:     rot,
			Log:         slog.New(slog.DiscardHandler),
			RiskyCompat: true,
			Now:         func() time.Time { return now },
			UpstreamURL: func(string) string { return "https://example.test" },
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Encoding": {"br"}, "Content-Type": {"application/json"}},
					Body:       io.NopCloser(strings.NewReader("raw-br-bytes")),
				}, nil
			}),
		})
		p := h.(*proxy)
		// 预先把响应账号 a@x 本身放入跳过缓存并激活发现冷却
		p.markIneligible("a@x")
		p.ineligibleMu.Lock()
		p.discoveryCooldownUntil = now.Add(ineligibleCacheTTL)
		p.ineligibleMu.Unlock()

		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)

		// 全缓存直连回退命中 a@x 并返回 br 编码：不得清除 a@x 的缓存条目或冷却，且原样保留 br 响应。
		code, hdr, body := doEndpoint(t, srv, http.MethodPost, "/v1internal:loadCodeAssist", `{}`, map[string]string{
			"Accept-Encoding": "br, identity;q=0",
		})
		if code != http.StatusOK || hdr.Get("Content-Encoding") != "br" || body != "raw-br-bytes" {
			t.Fatalf("code=%d CE=%q body=%q", code, hdr.Get("Content-Encoding"), body)
		}
		if !slices.Contains(p.cachedIneligible(), "a@x") {
			t.Fatal("未知编码响应误清了响应账号 a@x 自身的跳过缓存")
		}
		if !p.inDiscoveryCooldown() {
			t.Fatal("未知编码响应误清了发现冷却状态")
		}
	})

	t.Run("head_request_bypasses_risky_compat_without_abort", func(t *testing.T) {
		srv, _ := newRiskyHarness(t, []string{"a@x", "b@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
		})
		code, _, body := doEndpoint(t, srv, http.MethodHead, "/v1internal:loadCodeAssist", "", nil)
		if code != http.StatusOK || body != "" {
			t.Fatalf("HEAD 应正常返回 200 空体：code=%d body=%q", code, body)
		}
	})

	t.Run("first_try_body_read_error_returns_502_without_switching", func(t *testing.T) {
		var calls atomic.Int32
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h := New(Config{
			Rotator:     rot,
			Log:         slog.New(slog.DiscardHandler),
			RiskyCompat: true,
			UpstreamURL: func(string) string { return "https://example.test" },
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				calls.Add(1)
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": {"application/json"}},
					Body:       &errBodyReader{data: []byte(`{"partial"`), err: errors.New("boom")},
				}, nil
			}),
		})
		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)
		code, _, _ := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusBadGateway {
			t.Fatalf("首次读体出错应返 502，实际=%d", code)
		}
		if calls.Load() != 1 {
			t.Fatalf("首次读体出错未确认地区受限，不应换号，实际调用=%d", calls.Load())
		}
	})

	t.Run("cached_exclusion_with_transport_error_preserves_502_not_503", func(t *testing.T) {
		var failB atomic.Bool
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h := New(Config{
			Rotator:     rot,
			Log:         slog.New(slog.DiscardHandler),
			RiskyCompat: true,
			UpstreamURL: func(string) string { return "https://example.test" },
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Header.Get("Authorization") == "Bearer tok-a@x" {
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": {"application/json"}},
						Body:       io.NopCloser(strings.NewReader(ineligibleLocationBody)),
					}, nil
				}
				if failB.Load() {
					return nil, errors.New("connection reset by peer")
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": {"application/json"}},
					Body:       io.NopCloser(strings.NewReader(eligibleCleanBody)),
				}, nil
			}),
		})
		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)

		code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK || body != eligibleCleanBody {
			t.Fatalf("预热失败：code=%d body=%q", code, body)
		}
		failB.Store(true)
		code, _, _ = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusBadGateway {
			t.Fatalf("缓存跳过 + 活跃号网络错应返 502，实际=%d", code)
		}
	})

	t.Run("oversized_valid_fallback_response_streamed_not_discarded", func(t *testing.T) {
		largeValid := `{"cloudaicompanionProject":"proj-large","pad":"` + strings.Repeat("x", maxErrorBody+4096) + `"}`
		var calls atomic.Int32
		srv, _ := newRiskyHarness(t, []string{"a@x", "b@x", "c@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			switch r.Header.Get("Authorization") {
			case "Bearer tok-a@x":
				io.WriteString(w, ineligibleLocationBody)
			case "Bearer tok-b@x":
				io.WriteString(w, largeValid)
			default:
				t.Errorf("超长合法响应应原样流式透传，不应继续探测 %s", r.Header.Get("Authorization"))
			}
		})
		code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK || body != largeValid {
			t.Fatalf("超长合法响应被破坏：code=%d len=%d want=%d", code, len(body), len(largeValid))
		}
		if calls.Load() != 2 {
			t.Fatalf("calls=%d, want 2", calls.Load())
		}
	})

	t.Run("fallback_malformed_returns_original_200", func(t *testing.T) {
		firstBody := `{"cloudaicompanionProject":"proj-a","ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"}]}`
		srv, _ := newRiskyHarness(t, []string{"a@x", "b@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") == "Bearer tok-a@x" {
				w.Header().Set("Content-Type", "application/json")
				io.WriteString(w, firstBody)
				return
			}
			w.Header().Set("Content-Type", "text/html")
			io.WriteString(w, `<html>broken</html>`)
		})
		code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK || body != firstBody {
			t.Fatalf("重试遇损坏响应应回落首次 200，实际 code=%d body=%q", code, body)
		}
	})
}

// 超大混合池（257 受限号排在 1 个可用号前）：缓存饱和后进入冷却且每次单步推进游标，
// 既不持续 4x 放大，也不会饿死第 258 号可用账号。
func TestRiskyCompatCacheSaturationCooldownAndEventualDiscovery(t *testing.T) {
	const restrictedCount = maxIneligibleCacheEntries + 1 // 257
	accounts := make([]string, restrictedCount+1)
	for i := range restrictedCount {
		accounts[i] = fmt.Sprintf("r%03d@x", i+1)
	}
	cleanEmail := fmt.Sprintf("r%03d@x", restrictedCount+1) // r258@x
	accounts[restrictedCount] = cleanEmail

	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") == "Bearer tok-"+cleanEmail {
			io.WriteString(w, eligibleCleanBody)
			return
		}
		io.WriteString(w, ineligibleLocationBody)
	}))
	t.Cleanup(upstream.Close)

	rot := &cursorRotator{fakeRotator: fakeRotator{accounts: accounts}}
	h := New(Config{
		Rotator:     rot,
		Log:         slog.New(slog.DiscardHandler),
		RiskyCompat: true,
		UpstreamURL: func(string) string { return upstream.URL },
	})
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)

	// 1. 填满 256 槽并让第 257 号触发饱和冷却
	for range maxIneligibleCacheEntries / (1 + maxIneligibleRetries) {
		code, _, _ := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK {
			t.Fatalf("填满缓存阶段 status=%d", code)
		}
	}
	// 第 65 次请求碰到 r257@x，触发驱逐并立刻停在 1 次请求
	hits.Store(0)
	code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
	if code != http.StatusOK || body != ineligibleLocationBody {
		t.Fatalf("饱和触发请求 code=%d body=%q", code, body)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("饱和触发后应立即停在 1 次请求，实际=%d", got)
	}

	// 2. 下一次请求借游标 r257@x 直接向前命中 r258@x（仅 1 次请求，不饿死！）
	hits.Store(0)
	code, _, body = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
	if code != http.StatusOK || body != eligibleCleanBody {
		t.Fatalf("游标推进应命中第 258 号可用账号，实际 code=%d body=%q", code, body)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("命中第 258 号应只发 1 次请求，实际=%d", got)
	}

	// 3. 之后每次请求借 preferredClean 直接 1 次命中 r258@x
	for range 3 {
		hits.Store(0)
		code, _, body = postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK || body != eligibleCleanBody || hits.Load() != 1 {
			t.Fatalf("稳态命中失败：code=%d hits=%d body=%q", code, hits.Load(), body)
		}
	}
}

// 确定性并发屏障测试：
//  1. 两个请求同时看到空缓存；请求 1 跑完 A->B->C 后请求 2 才收到延迟的 A 响应，
//     请求 2 获取发现锁后刷新缓存并直达 C，绝不重复探测 B。
//  2. 全受限池并发下，多个被唤醒的等待者按序交接发现锁，不并发重复探测未确认账号。
func TestRiskyCompatConcurrentColdStartDeterministicBarriers(t *testing.T) {
	t.Run("delayed_first_response_refreshes_cache_before_probing_b", func(t *testing.T) {
		var aCount atomic.Int32
		var bCount atomic.Int32
		bothInA := make(chan struct{})
		releaseReq2A := make(chan struct{})
		var releaseOnce, bothOnce sync.Once
		unlockAll := func() {
			bothOnce.Do(func() { close(bothInA) })
			releaseOnce.Do(func() { close(releaseReq2A) })
		}

		srv, _ := newRiskyHarness(t, []string{"a@x", "b@x", "c@x"}, true, nil, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.Header.Get("Authorization") {
			case "Bearer tok-a@x":
				seq := aCount.Add(1)
				if seq == 2 {
					bothOnce.Do(func() { close(bothInA) })
					<-releaseReq2A
				} else {
					<-bothInA
				}
				io.WriteString(w, ineligibleLocationBody)
			case "Bearer tok-b@x":
				bCount.Add(1)
				io.WriteString(w, ineligibleGeoBody)
			case "Bearer tok-c@x":
				io.WriteString(w, eligibleCleanBody)
			}
		})
		// LIFO cleanup：注册在 newRiskyHarness 之后，确保先释放屏障再执行 srv.Close。
		t.Cleanup(unlockAll)

		type callRes struct {
			code int
			body string
			err  error
		}
		call := func() callRes {
			req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, srv.URL+"/v1internal:loadCodeAssist", strings.NewReader(`{}`))
			if err != nil {
				return callRes{err: err}
			}
			resp, err := srv.Client().Do(req)
			if err != nil {
				return callRes{err: err}
			}
			defer resp.Body.Close()
			raw, err := io.ReadAll(resp.Body)
			return callRes{code: resp.StatusCode, body: string(raw), err: err}
		}

		req1Done := make(chan callRes, 1)
		req2Done := make(chan callRes, 1)
		go func() { req1Done <- call() }()
		go func() { req2Done <- call() }()

		var first, second callRes
		select {
		case first = <-req1Done:
			releaseOnce.Do(func() { close(releaseReq2A) })
			select {
			case second = <-req2Done:
			case <-time.After(5 * time.Second):
				t.Fatal("等待 req2 超时")
			}
		case first = <-req2Done:
			releaseOnce.Do(func() { close(releaseReq2A) })
			select {
			case second = <-req1Done:
			case <-time.After(5 * time.Second):
				t.Fatal("等待 req1 超时")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("等待首个并发请求完成超时")
		}
		if first.err != nil || first.code != http.StatusOK || first.body != eligibleCleanBody {
			t.Fatalf("first=%+v", first)
		}
		if second.err != nil || second.code != http.StatusOK || second.body != eligibleCleanBody {
			t.Fatalf("second=%+v", second)
		}
		if aCount.Load() != 2 {
			t.Fatalf("两个并发请求必须都以空缓存进入 a@x，实际 aCount=%d", aCount.Load())
		}
		if got := bCount.Load(); got != 1 {
			t.Fatalf("延迟 A 响应获取发现锁后不得重复探测 b@x，实际 bCount=%d", got)
		}
	})

	t.Run("all_restricted_concurrent_cold_start_serializes_unconfirmed_probes", func(t *testing.T) {
		accounts := make([]string, 8)
		for i := range accounts {
			accounts[i] = fmt.Sprintf("u%d@x", i+1)
		}
		var perAcct sync.Map
		u2Started := make(chan struct{})
		releaseU2 := make(chan struct{})
		var u2Once, relOnce sync.Once

		srv, _ := newRiskyHarness(t, accounts, true, nil, func(w http.ResponseWriter, r *http.Request) {
			email := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer tok-")
			v, _ := perAcct.LoadOrStore(email, &atomic.Int32{})
			v.(*atomic.Int32).Add(1)
			if email == "u2@x" {
				u2Once.Do(func() { close(u2Started) })
				<-releaseU2
			}
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, ineligibleLocationBody)
		})
		// LIFO cleanup：注册在 newRiskyHarness 之后，先放行 releaseU2 再关 srv。
		t.Cleanup(func() { relOnce.Do(func() { close(releaseU2) }) })

		type callRes struct {
			code int
			err  error
		}
		const waiters = 6
		leaderDone := make(chan callRes, 1)
		go func() {
			req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, srv.URL+"/v1internal:loadCodeAssist", strings.NewReader(`{}`))
			resp, err := srv.Client().Do(req)
			if err != nil {
				leaderDone <- callRes{err: err}
				return
			}
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			leaderDone <- callRes{code: resp.StatusCode}
		}()

		select {
		case <-u2Started:
		case res := <-leaderDone:
			t.Fatalf("leader 在进入 u2@x 前提前结束：%v", res)
		case <-time.After(5 * time.Second):
			t.Fatal("等待 u2Started 超时")
		}
		// 领航者正在探测 u2..u4 期间发起 6 个并发等待者，放行后它们不能并发重复探测 u5..u8
		waiterDone := make(chan callRes, waiters)
		for range waiters {
			go func() {
				req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, srv.URL+"/v1internal:loadCodeAssist", strings.NewReader(`{}`))
				resp, err := srv.Client().Do(req)
				if err != nil {
					waiterDone <- callRes{err: err}
					return
				}
				io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
				waiterDone <- callRes{code: resp.StatusCode}
			}()
		}
		// 等待一小段让等待者挂到 discoveryDone（仍由 channel 放行，避免依赖长 sleep）
		time.Sleep(20 * time.Millisecond)
		relOnce.Do(func() { close(releaseU2) })

		select {
		case res := <-leaderDone:
			if res.err != nil || res.code != http.StatusOK {
				t.Fatalf("leader=%+v", res)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("leader 超时")
		}
		for i := range waiters {
			select {
			case res := <-waiterDone:
				if res.err != nil || res.code != http.StatusOK {
					t.Fatalf("waiter[%d]=%+v", i, res)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("waiter[%d] 超时", i)
			}
		}
		for _, acct := range []string{"u5@x", "u6@x", "u7@x", "u8@x"} {
			v, ok := perAcct.Load(acct)
			if !ok {
				continue
			}
			if n := v.(*atomic.Int32).Load(); n > 1 {
				t.Fatalf("全受限池并发唤醒后未确认账号 %s 被重复探测 %d 次，期望 <= 1", acct, n)
			}
		}
	})

	t.Run("oversized_fallback_stream_survives_past_discovery_probe_timeout", func(t *testing.T) {
		origProbe := discoveryProbeTimeout
		discoveryProbeTimeout = 60 * time.Millisecond
		t.Cleanup(func() { discoveryProbeTimeout = origProbe })

		prefix := `{"cloudaicompanionProject":"proj-large","pad":"` + strings.Repeat("x", maxErrorBody+128)
		tail := `","tail":"after-timeout"}`
		rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
		h := New(Config{
			Rotator:     rot,
			Log:         slog.New(slog.DiscardHandler),
			RiskyCompat: true,
			UpstreamURL: func(string) string { return "https://example.test" },
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Header.Get("Authorization") == "Bearer tok-a@x" {
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": {"application/json"}},
						Body:       io.NopCloser(strings.NewReader(ineligibleLocationBody)),
					}, nil
				}
				pr, pw := io.Pipe()
				go func() {
					defer pw.Close()
					if _, err := io.WriteString(pw, prefix); err != nil {
						return
					}
					// 超过 discoveryProbeTimeout 后再写出尾部，验证定时器已被撤除且不截断流
					select {
					case <-r.Context().Done():
						pw.CloseWithError(r.Context().Err())
						return
					case <-time.After(120 * time.Millisecond):
					}
					_, _ = io.WriteString(pw, tail)
				}()
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": {"application/json"}},
					Body:       pr,
				}, nil
			}),
		})
		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)

		code, _, body := postEndpoint(t, srv, "/v1internal:loadCodeAssist", `{}`)
		if code != http.StatusOK || body != prefix+tail {
			t.Fatalf("超大流在超过 discoveryProbeTimeout 后被截断：code=%d len=%d want=%d", code, len(body), len(prefix+tail))
		}
	})

	t.Run("stalled_downstream_writer_and_stalled_upstream_reader_do_not_block_callers", func(t *testing.T) {
		// 子用例 A：上游发现候选者发送 200 头后卡死读体 -> 探测在 discoveryProbeTimeout 后干净回落首次 200，不无限阻塞并发请求。
		t.Run("stalled_upstream_body_times_out_cleanly", func(t *testing.T) {
			origWait, origProbe := discoveryWaitTimeout, discoveryProbeTimeout
			discoveryWaitTimeout = 80 * time.Millisecond
			discoveryProbeTimeout = 80 * time.Millisecond
			t.Cleanup(func() {
				discoveryWaitTimeout = origWait
				discoveryProbeTimeout = origProbe
			})
			unblockStall := make(chan struct{})
			var unblockOnce sync.Once
			firstBody := `{"cloudaicompanionProject":"proj-a","ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","tierId":"free-tier"}]}`
			rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
			h := New(Config{
				Rotator:     rot,
				Log:         slog.New(slog.DiscardHandler),
				RiskyCompat: true,
				UpstreamURL: func(string) string { return "https://example.test" },
				Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					if r.Header.Get("Authorization") == "Bearer tok-a@x" {
						return &http.Response{
							StatusCode: http.StatusOK,
							Header:     http.Header{"Content-Type": {"application/json"}},
							Body:       io.NopCloser(strings.NewReader(firstBody)),
						}, nil
					}
					pr, pw := io.Pipe()
					go func() {
						<-unblockStall
						pw.Close()
					}()
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": {"application/json"}},
						Body:       pr,
					}, nil
				}),
			})
			srv := httptest.NewServer(h)
			t.Cleanup(srv.Close)
			unlockStall := func() { unblockOnce.Do(func() { close(unblockStall) }) }
			t.Cleanup(unlockStall)

			type res struct {
				code int
				body string
				err  error
			}
			done := make(chan res, 1)
			start := time.Now()
			go func() {
				req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, srv.URL+"/v1internal:loadCodeAssist", strings.NewReader(`{}`))
				if err != nil {
					done <- res{err: err}
					return
				}
				resp, err := srv.Client().Do(req)
				if err != nil {
					done <- res{err: err}
					return
				}
				defer resp.Body.Close()
				raw, err := io.ReadAll(resp.Body)
				done <- res{code: resp.StatusCode, body: string(raw), err: err}
			}()
			select {
			case r := <-done:
				if r.err != nil || r.code != http.StatusOK || r.body != firstBody {
					t.Fatalf("卡死上游应超时并回落首个 200，实际 %+v", r)
				}
				if elapsed := time.Since(start); elapsed > 2*time.Second {
					t.Fatalf("卡死上游探测耗时过长：%v", elapsed)
				}
			case <-time.After(2 * time.Second):
				unlockStall()
				t.Fatal("卡死上游探测未在超时内返回")
			}
		})

		// 子用例 B：发现领航者在流式写回超大 200 响应时被慢客户端阻塞 -> 已提前释放发现锁，第二个并发请求立即完成不被卡住。
		t.Run("stalled_downstream_writer_does_not_hold_discovery_lock", func(t *testing.T) {
			largeBody := `{"cloudaicompanionProject":"proj-large","pad":"` + strings.Repeat("x", maxErrorBody+4096) + `"}`
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.Header.Get("Authorization") == "Bearer tok-a@x" {
					io.WriteString(w, ineligibleLocationBody)
					return
				}
				io.WriteString(w, largeBody)
			}))
			t.Cleanup(upstream.Close)

			rot := &fakeRotator{accounts: []string{"a@x", "b@x"}}
			h := New(Config{
				Rotator:     rot,
				Log:         slog.New(slog.DiscardHandler),
				RiskyCompat: true,
				UpstreamURL: func(string) string { return upstream.URL },
			})

			writerEntered := make(chan struct{})
			releaseWriter := make(chan struct{})
			var releaseWriterOnce sync.Once
			unlockWriter := func() { releaseWriterOnce.Do(func() { close(releaseWriter) }) }
			t.Cleanup(unlockWriter)
			bw := &blockingResponseWriter{
				ResponseRecorder: httptest.NewRecorder(),
				onFirstWrite:     func() { close(writerEntered) },
				blockUntil:       releaseWriter,
			}

			leaderDone := make(chan struct{})
			go func() {
				defer close(leaderDone)
				req := httptest.NewRequest(http.MethodPost, "/v1internal:loadCodeAssist", strings.NewReader(`{}`))
				req.Host = "127.0.0.1:18121"
				h.ServeHTTP(bw, req)
			}()

			select {
			case <-writerEntered:
			case <-leaderDone:
				t.Fatal("leader 在进入下游 Write 前提前结束")
			case <-time.After(5 * time.Second):
				t.Fatal("等待 writerEntered 超时")
			}
			// 此时 leader 卡死在下游 Write 里；第二个请求必须能立刻跑完（远快于 discoveryWaitTimeout）
			secondDone := make(chan int, 1)
			go func() {
				rr := httptest.NewRecorder()
				req := httptest.NewRequest(http.MethodPost, "/v1internal:loadCodeAssist", strings.NewReader(`{}`))
				req.Host = "127.0.0.1:18121"
				h.ServeHTTP(rr, req)
				secondDone <- rr.Code
			}()
			select {
			case code := <-secondDone:
				if code != http.StatusOK {
					t.Fatalf("第二个请求应返回 200，实际=%d", code)
				}
			case <-time.After(1 * time.Second):
				unlockWriter()
				t.Fatal("慢下游写端阻塞了第二个并发 loadCodeAssist 请求")
			}
			unlockWriter()
			<-leaderDone
		})
	})
}

type blockingResponseWriter struct {
	*httptest.ResponseRecorder
	once         sync.Once
	onFirstWrite func()
	blockUntil   <-chan struct{}
}

func (b *blockingResponseWriter) Write(p []byte) (int, error) {
	b.once.Do(func() {
		if b.onFirstWrite != nil {
			b.onFirstWrite()
		}
		<-b.blockUntil
	})
	return b.ResponseRecorder.Write(p)
}
