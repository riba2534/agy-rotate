package pool

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/googleapi"
	"github.com/riba2534/agy-rotate/internal/model"
)

func TestPoolUltra_KeepPreviousGeminiOnFallbackFailure(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	reset3p := now.Add(3 * time.Hour)
	resetGem := now.Add(2 * time.Hour)

	var (
		mu        sync.Mutex
		p3Rem     = 0.9
		quotaMode = "ok" // ok | 502 | badjson | empty | zero
		gemRem    = 0.85
		projectID = "proj-ultra"
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		mode, cur3p, curGem, curProj := quotaMode, p3Rem, gemRem, projectID
		mu.Unlock()
		switch r.URL.Path {
		case "/v1internal:loadCodeAssist":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"cloudaicompanionProject": curProj,
				"currentTier":             map[string]any{"id": "standard-tier", "name": "Antigravity"},
				"paidTier":                map[string]any{"id": "g1-ultra-tier", "name": "Google AI Ultra"},
			})
		case "/v1internal:retrieveUserQuotaSummary":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"groups": []any{
					map[string]any{
						"displayName": "Claude and GPT models",
						"buckets": []any{
							map[string]any{"bucketId": "3p-5h", "window": "5h", "remainingFraction": cur3p, "resetTime": reset3p.Format(time.RFC3339)},
						},
					},
				},
			})
		case "/v1internal:retrieveUserQuota":
			switch mode {
			case "502":
				http.Error(w, "bad gateway", http.StatusBadGateway)
			case "badjson":
				_, _ = w.Write([]byte("{not json"))
			case "empty":
				_, _ = w.Write([]byte(`{"buckets":[]}`))
			case "zero":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"buckets": []any{
						map[string]any{"modelId": "gemini-3-flash", "remainingFraction": 0, "resetTime": resetGem.Format(time.RFC3339)},
					},
				})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"buckets": []any{
						map[string]any{"modelId": "gemini-3-flash", "remainingFraction": curGem, "resetTime": resetGem.Format(time.RFC3339)},
					},
				})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	api := googleapi.New("")
	api.CloudBase = srv.URL
	api.HTTP = srv.Client()

	st := newFakeStore()
	_ = st.UpsertAccount(context.Background(), model.Account{
		Email:        "ultra@example.com",
		Enabled:      true,
		Status:       model.StatusActive,
		Project:      "proj-ultra",
		RefreshToken: "rt-ultra",
		AccessToken:  "tok",
		AccessExpiry: now.Add(time.Hour),
	})

	p, err := New(st, api, Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// 1. 首次刷新成功取得 Gemini 额度，并可被选去跑 Gemini
	if err := p.RefreshQuota(ctx, "ultra@example.com"); err != nil {
		t.Fatalf("first refresh: %v", err)
	}
	acc := p.accounts["ultra@example.com"]
	if rem, ok := acc.Quota.Remaining(model.GroupGemini, now); !ok || rem != 0.85 {
		t.Fatalf("initial gemini=(%v,%v), want (0.85,true)", rem, ok)
	}
	if picked, err := p.Pick(ctx, model.GroupGemini, nil); err != nil || picked.Email != "ultra@example.com" {
		t.Fatalf("Pick(gemini) = (%+v, %v), want ultra@example.com", picked, err)
	}

	// 2. 连续各种补查失败：3p 更新，上次的 Gemini 窗口和重置时间保留，仍可参与 Gemini 选号
	for i, mode := range []string{"502", "badjson", "empty"} {
		mu.Lock()
		quotaMode = mode
		p3Rem = 0.8 - float64(i)*0.1
		want3p := p3Rem
		mu.Unlock()
		if err := p.RefreshQuota(ctx, "ultra@example.com"); err != nil {
			t.Fatalf("refresh under %s: %v", mode, err)
		}
		acc = p.accounts["ultra@example.com"]
		if rem, ok := acc.Quota.Remaining(model.GroupGemini, now); !ok || rem != 0.85 {
			t.Fatalf("mode=%s lost gemini: got (%v,%v), want (0.85,true)", mode, rem, ok)
		}
		if gq := acc.Quota.Find(model.GroupGemini); gq == nil || !gq.Buckets[0].ResetTime.Equal(resetGem) {
			t.Fatalf("mode=%s reset time lost: %+v", mode, gq)
		}
		if rem3p, ok := acc.Quota.Remaining(model.Group3P, now); !ok || rem3p != want3p {
			t.Fatalf("mode=%s 3p=(%v,%v), want (%v,true)", mode, rem3p, ok, want3p)
		}
		if picked, err := p.Pick(ctx, model.GroupGemini, nil); err != nil || picked.Email != "ultra@example.com" {
			t.Fatalf("mode=%s Pick(gemini) = (%+v, %v), want ultra@example.com", mode, picked, err)
		}
	}

	// 3. 补查恢复且返回 0：必须覆盖旧值、不再被选去跑 Gemini，且后续再失败时保留 0
	mu.Lock()
	quotaMode = "zero"
	mu.Unlock()
	if err := p.RefreshQuota(ctx, "ultra@example.com"); err != nil {
		t.Fatalf("refresh zero: %v", err)
	}
	if rem, ok := p.accounts["ultra@example.com"].Quota.Remaining(model.GroupGemini, now); !ok || rem != 0 {
		t.Fatalf("after zero refresh: got (%v,%v), want (0,true)", rem, ok)
	}
	if _, err := p.Pick(ctx, model.GroupGemini, nil); err == nil {
		t.Fatal("expected exhausted ultra account not picked for gemini")
	}

	mu.Lock()
	quotaMode = "502"
	mu.Unlock()
	if err := p.RefreshQuota(ctx, "ultra@example.com"); err != nil {
		t.Fatalf("refresh 502 after zero: %v", err)
	}
	if rem, ok := p.accounts["ultra@example.com"].Quota.Remaining(model.GroupGemini, now); !ok || rem != 0 {
		t.Fatalf("after 502 following zero: got (%v,%v), want (0,true)", rem, ok)
	}

	// 4. 项目切换且补查失败时不沿用旧项目的 Gemini 额度
	mu.Lock()
	projectID = "proj-other"
	quotaMode = "502"
	mu.Unlock()
	if err := p.Recheck(ctx, "ultra@example.com"); err != nil {
		t.Fatalf("recheck project switch: %v", err)
	}
	if p.accounts["ultra@example.com"].Quota.Find(model.GroupGemini) != nil {
		t.Fatalf("expected gemini not carried across project switch, got %+v", p.accounts["ultra@example.com"].Quota.Groups)
	}
}
