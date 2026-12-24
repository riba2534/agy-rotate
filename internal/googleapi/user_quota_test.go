package googleapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestParseGeminiUserQuota_RealUltraPartiallyConsumed(t *testing.T) {
	now := time.Date(2026, 12, 24, 11, 16, 30, 0, time.UTC)
	raw := []byte(`{
		"buckets": [
			{"resetTime": "2026-12-24T16:15:10Z", "tokenType": "WTUS", "modelId": "claude-opus-5-5-high", "remainingFraction": 1},
			{"resetTime": "2026-12-24T16:15:10Z", "tokenType": "WTUS", "modelId": "claude-sonnet-5-5-high", "remainingFraction": 1},
			{"resetTime": "2026-12-24T12:14:41Z", "tokenType": "WTUS", "modelId": "gemini-2.5-flash", "remainingFraction": 0.8462216},
			{"resetTime": "2026-12-24T12:14:41Z", "tokenType": "WTUS", "modelId": "gemini-2.5-flash-lite", "remainingFraction": 0.8462216},
			{"resetTime": "2026-12-24T12:14:41Z", "tokenType": "WTUS", "modelId": "gemini-3-flash", "remainingFraction": 0.8462216},
			{"resetTime": "2026-12-24T12:14:41Z", "tokenType": "WTUS", "modelId": "gemini-3.1-flash-image", "remainingFraction": 0.8462216},
			{"resetTime": "2026-12-24T12:14:41Z", "tokenType": "WTUS", "modelId": "gemini-nano-banana-3", "remainingFraction": 0.8462216},
			{"tokenType": "WTUS", "modelId": "tab_flash_lite_preview", "remainingFraction": 1},
			{"tokenType": "WTUS", "modelId": "tab_jump_flash_lite_preview", "remainingFraction": 1}
		]
	}`)

	gq, ok, err := ParseGeminiUserQuota(raw, now)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !ok {
		t.Fatal("expected ok=true")
	}
	if gq.Group != model.GroupGemini || gq.DisplayName != geminiDisplayName {
		t.Fatalf("unexpected group: %+v", gq)
	}
	if len(gq.Buckets) != 1 {
		t.Fatalf("expected 1 consolidated bucket, got %d: %+v", len(gq.Buckets), gq.Buckets)
	}
	b := gq.Buckets[0]
	if b.BucketID != "gemini-model" || b.Window != "model" || b.Remaining != 0.8462216 {
		t.Fatalf("unexpected bucket: %+v", b)
	}
	wantReset := time.Date(2026, 12, 24, 12, 14, 41, 0, time.UTC)
	if !b.ResetTime.Equal(wantReset) {
		t.Fatalf("resetTime=%v, want %v", b.ResetTime, wantReset)
	}
}

func TestParseGeminiUserQuota_RealUltraExhaustedIgnoresTabAndClaude(t *testing.T) {
	now := time.Date(2026, 12, 24, 11, 15, 0, 0, time.UTC)
	raw := []byte(`{
		"buckets": [
			{"resetTime": "2026-12-24T16:15:02Z", "tokenType": "WTUS", "modelId": "claude-opus-5-5-high", "remainingFraction": 1},
			{"resetTime": "2026-12-26T17:52:01Z", "tokenType": "WTUS", "modelId": "gemini-2.5-flash", "remainingFraction": 0},
			{"resetTime": "2026-12-26T17:52:01Z", "tokenType": "WTUS", "modelId": "gemini-3-flash", "remainingFraction": 0},
			{"tokenType": "WTUS", "modelId": "tab_flash_lite_preview", "remainingFraction": 1},
			{"tokenType": "WTUS", "modelId": "tab_jump_flash_lite_preview", "remainingFraction": 1}
		]
	}`)

	gq, ok, err := ParseGeminiUserQuota(raw, now)
	if err != nil || !ok {
		t.Fatalf("ParseGeminiUserQuota failed: ok=%v err=%v", ok, err)
	}
	if len(gq.Buckets) != 1 || gq.Buckets[0].Remaining != 0 {
		t.Fatalf("expected single exhausted bucket, got %+v", gq.Buckets)
	}
	q := model.Quota{FetchedAt: now, Groups: []model.GroupQuota{gq}}
	rem, has := q.Remaining(model.GroupGemini, now)
	if !has || rem != 0 {
		t.Fatalf("Remaining=(%v, %v), want (0, true)", rem, has)
	}
	wantReset := time.Date(2026, 12, 26, 17, 52, 1, 0, time.UTC)
	if got := q.ResetAt(model.GroupGemini, now); !got.Equal(wantReset) {
		t.Fatalf("ResetAt=%v, want %v", got, wantReset)
	}
}

func TestParseGeminiUserQuota_OmittedZeroAndEdgeCases(t *testing.T) {
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	future := now.Add(2 * time.Hour).Format(time.RFC3339)
	past := now.Add(-10 * time.Minute).Format(time.RFC3339)

	t.Run("omitted remainingFraction with future resetTime treated as exhausted", func(t *testing.T) {
		raw := []byte(`{"buckets":[{"modelId":"gemini-3-flash","resetTime":"` + future + `"}]}`)
		gq, ok, err := ParseGeminiUserQuota(raw, now)
		if err != nil || !ok || len(gq.Buckets) != 1 || gq.Buckets[0].Remaining != 0 {
			t.Fatalf("got gq=%+v ok=%v err=%v", gq, ok, err)
		}
	})

	t.Run("omitted remainingFraction without future resetTime ignored", func(t *testing.T) {
		raw := []byte(`{"buckets":[{"modelId":"gemini-3-flash"},{"modelId":"gemini-2.5-flash","resetTime":"` + past + `"}]}`)
		_, ok, err := ParseGeminiUserQuota(raw, now)
		if err != nil || ok {
			t.Fatalf("expected ok=false err=nil, got ok=%v err=%v", ok, err)
		}
	})

	t.Run("flash-lite fallback when no primary chat model", func(t *testing.T) {
		raw := []byte(`{"buckets":[
			{"modelId":"gemini-3.1-flash-image","remainingFraction":0.1,"resetTime":"` + future + `"},
			{"modelId":"gemini-3.1-flash-lite","remainingFraction":0.7,"resetTime":"` + future + `"}
		]}`)
		gq, ok, err := ParseGeminiUserQuota(raw, now)
		if err != nil || !ok || len(gq.Buckets) != 1 || gq.Buckets[0].Remaining != 0.7 {
			t.Fatalf("got gq=%+v ok=%v err=%v", gq, ok, err)
		}
	})

	t.Run("primary chat preferred over flash-lite", func(t *testing.T) {
		raw := []byte(`{"buckets":[
			{"modelId":"gemini-3-flash","remainingFraction":0.4,"resetTime":"` + future + `"},
			{"modelId":"gemini-3.1-flash-lite","remainingFraction":0.9,"resetTime":"` + future + `"}
		]}`)
		gq, ok, err := ParseGeminiUserQuota(raw, now)
		if err != nil || !ok || len(gq.Buckets) != 1 || gq.Buckets[0].Remaining != 0.4 {
			t.Fatalf("got gq=%+v ok=%v err=%v", gq, ok, err)
		}
	})

	t.Run("all expired explicit buckets normalize to 100%", func(t *testing.T) {
		raw := []byte(`{"buckets":[{"modelId":"gemini-3-flash","remainingFraction":0,"resetTime":"` + past + `"}]}`)
		gq, ok, err := ParseGeminiUserQuota(raw, now)
		if err != nil || !ok || len(gq.Buckets) != 1 || gq.Buckets[0].Remaining != 1 || !gq.Buckets[0].ResetTime.IsZero() {
			t.Fatalf("got gq=%+v ok=%v err=%v", gq, ok, err)
		}
	})

	t.Run("multiple distinct reset windows sorted deterministically", func(t *testing.T) {
		t1 := now.Add(1 * time.Hour).Format(time.RFC3339)
		t2 := now.Add(5 * time.Hour).Format(time.RFC3339)
		raw := []byte(`{"buckets":[
			{"modelId":"models/gemini-3-flash","remainingFraction":0.6,"resetTime":"` + t2 + `"},
			{"modelId":"gemini-2.5-flash","remainingFraction":0.3,"resetTime":"` + t1 + `"},
			{"modelId":"gemini-4-hydrogen-sonar","remainingFraction":0.8,"resetTime":"` + t1 + `"}
		]}`)
		gq, ok, err := ParseGeminiUserQuota(raw, now)
		if err != nil || !ok || len(gq.Buckets) != 2 {
			t.Fatalf("got gq=%+v ok=%v err=%v", gq, ok, err)
		}
		if gq.Buckets[0].BucketID != "gemini-model-1" || gq.Buckets[0].Remaining != 0.3 {
			t.Fatalf("bucket[0]=%+v", gq.Buckets[0])
		}
		if gq.Buckets[1].BucketID != "gemini-model-2" || gq.Buckets[1].Remaining != 0.6 {
			t.Fatalf("bucket[1]=%+v", gq.Buckets[1])
		}
	})

	t.Run("non-gemini only returns ok=false", func(t *testing.T) {
		raw := []byte(`{"buckets":[
			{"modelId":"claude-opus-5-5-high","remainingFraction":1},
			{"modelId":"tab_flash_lite_preview","remainingFraction":1},
			{"modelId":"gemini-nano-banana-3","remainingFraction":0.5,"resetTime":"` + future + `"}
		]}`)
		_, ok, err := ParseGeminiUserQuota(raw, now)
		if err != nil || ok {
			t.Fatalf("expected ok=false err=nil, got ok=%v err=%v", ok, err)
		}
	})
}

func TestQuotaSummary_UltraFallbackRetrieveUserQuota(t *testing.T) {
	reset := time.Now().Add(2 * time.Hour).UTC().Truncate(time.Second).Format(time.RFC3339)

	t.Run("calls retrieveUserQuota when summary omits gemini", func(t *testing.T) {
		var quotaCalls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1internal:retrieveUserQuotaSummary":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"groups": []any{
						map[string]any{
							"displayName": "Claude and GPT models",
							"buckets": []any{
								map[string]any{"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.9, "resetTime": reset},
							},
						},
					},
				})
			case "/v1internal:retrieveUserQuota":
				quotaCalls.Add(1)
				var body map[string]string
				_ = json.NewDecoder(r.Body).Decode(&body)
				if body["project"] != "proj-ultra" {
					t.Errorf("unexpected project %q", body["project"])
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"buckets": []any{
						map[string]any{"modelId": "claude-opus-5-5-high", "remainingFraction": 1},
						map[string]any{"modelId": "gemini-3-flash", "remainingFraction": 0.65, "resetTime": reset},
						map[string]any{"modelId": "tab_flash_lite_preview", "remainingFraction": 1},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		c := New("")
		c.CloudBase = srv.URL
		c.HTTP = srv.Client()

		q, err := c.QuotaSummary(context.Background(), "tok", "proj-ultra")
		if err != nil {
			t.Fatalf("QuotaSummary failed: %v", err)
		}
		if quotaCalls.Load() != 1 {
			t.Fatalf("retrieveUserQuota calls=%d, want 1", quotaCalls.Load())
		}
		rem, ok := q.Remaining(model.GroupGemini, time.Now())
		if !ok || rem != 0.65 {
			t.Fatalf("gemini Remaining=(%v, %v), want (0.65, true)", rem, ok)
		}
		rem3p, ok3p := q.Remaining(model.Group3P, time.Now())
		if !ok3p || rem3p != 0.9 {
			t.Fatalf("3p Remaining=(%v, %v), want (0.9, true)", rem3p, ok3p)
		}
	})

	t.Run("does not call retrieveUserQuota when summary already has gemini", func(t *testing.T) {
		var quotaCalls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1internal:retrieveUserQuotaSummary":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"groups": []any{
						map[string]any{
							"displayName": "Gemini Models",
							"buckets":     []any{map[string]any{"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0, "resetTime": reset}},
						},
						map[string]any{
							"displayName": "Claude and GPT models",
							"buckets":     []any{map[string]any{"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.8, "resetTime": reset}},
						},
					},
				})
			case "/v1internal:retrieveUserQuota":
				quotaCalls.Add(1)
				http.Error(w, "should not be called", http.StatusInternalServerError)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		c := New("")
		c.CloudBase = srv.URL
		c.HTTP = srv.Client()

		q, err := c.QuotaSummary(context.Background(), "tok", "proj-pro")
		if err != nil {
			t.Fatalf("QuotaSummary failed: %v", err)
		}
		if quotaCalls.Load() != 0 {
			t.Fatalf("retrieveUserQuota calls=%d, want 0", quotaCalls.Load())
		}
		rem, ok := q.Remaining(model.GroupGemini, time.Now())
		if !ok || rem != 0 {
			t.Fatalf("gemini Remaining=(%v, %v), want (0, true)", rem, ok)
		}
	})

	t.Run("fallback HTTP error preserves 3p summary", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1internal:retrieveUserQuotaSummary":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"groups": []any{
						map[string]any{
							"displayName": "Claude and GPT models",
							"buckets":     []any{map[string]any{"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.75, "resetTime": reset}},
						},
					},
				})
			case "/v1internal:retrieveUserQuota":
				http.Error(w, "upstream down", http.StatusBadGateway)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		c := New("")
		c.CloudBase = srv.URL
		c.HTTP = srv.Client()

		q, err := c.QuotaSummary(context.Background(), "tok", "proj-ultra")
		if err != nil {
			t.Fatalf("expected 3p quota without error, got %v", err)
		}
		if q.Find(model.GroupGemini) != nil {
			t.Fatalf("expected no gemini group on fallback error, got %+v", q.Groups)
		}
		if rem, ok := q.Remaining(model.Group3P, time.Now()); !ok || rem != 0.75 {
			t.Fatalf("3p Remaining=(%v, %v), want (0.75, true)", rem, ok)
		}
	})

	t.Run("caller context cancellation during fallback returns ctx error", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1internal:retrieveUserQuotaSummary":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"groups": []any{
						map[string]any{
							"displayName": "Claude and GPT models",
							"buckets":     []any{map[string]any{"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.75, "resetTime": reset}},
						},
					},
				})
			case "/v1internal:retrieveUserQuota":
				cancel()
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"buckets":[]}`))
			}
		}))
		defer srv.Close()

		c := New("")
		c.CloudBase = srv.URL
		c.HTTP = srv.Client()

		_, err := c.QuotaSummary(ctx, "tok", "proj-ultra")
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
	})
}
