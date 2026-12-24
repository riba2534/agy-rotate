package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestBucketTextRendersModelDerivedFallbackQuota(t *testing.T) {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	resetSoon := now.Add(2 * time.Hour)
	resetLater := now.Add(8 * time.Hour)
	resetMuchLater := now.Add(5 * 24 * time.Hour)

	t.Run("单个模型兜底窗口带重置时间", func(t *testing.T) {
		q := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, DisplayName: "Gemini Models", Buckets: []model.Bucket{
				{BucketID: "gemini-model", Window: "model", Remaining: 0.65, ResetTime: resetSoon},
			}},
			{Group: model.Group3P, DisplayName: "Claude and GPT models", Buckets: []model.Bucket{
				{BucketID: "3p-5h", Window: "5h", Remaining: 0.9, ResetTime: resetSoon},
				{BucketID: "3p-weekly", Window: "weekly", Remaining: 0.75, ResetTime: resetMuchLater},
			}},
		}}
		want := fmt.Sprintf("65%%（模型，重置 %s）", resetSoon.Local().Format("01-02 15:04"))
		if got := bucketText(q, model.GroupGemini, "5h", now); got != want {
			t.Fatalf("Gemini 5h = %q，期望 %q", got, want)
		}
		if got := bucketText(q, model.GroupGemini, "weekly", now); got != "-" {
			t.Fatalf("Gemini weekly = %q，期望 -", got)
		}
		if got := bucketText(q, model.Group3P, "5h", now); got != "90%" {
			t.Fatalf("3P 5h = %q，期望 90%%", got)
		}
		if got := bucketText(q, model.Group3P, "weekly", now); got != "75%" {
			t.Fatalf("3P weekly = %q，期望 75%%", got)
		}
	})

	t.Run("无重置时间或已过重置时间按满额显示且不展示过期时间", func(t *testing.T) {
		qNoReset := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model", Window: "model", Remaining: 0.8},
			}},
		}}
		if got := bucketText(qNoReset, model.GroupGemini, "5h", now); got != "80%（模型）" {
			t.Fatalf("无 resetTime = %q", got)
		}

		qExpired := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model", Window: "model", Remaining: 0, ResetTime: now.Add(-time.Minute)},
			}},
		}}
		if got := bucketText(qExpired, model.GroupGemini, "5h", now); got != "100%（模型）" {
			t.Fatalf("已过期模型窗口 = %q，期望 100%%（模型）", got)
		}
	})

	t.Run("多窗口只展示限制窗口的重置时间（含倒序与并列最小值）", func(t *testing.T) {
		qForward := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model-1", Window: "model", Remaining: 0.4, ResetTime: resetSoon},
				{BucketID: "gemini-model-2", Window: "model", Remaining: 0.8, ResetTime: resetLater},
			}},
		}}
		wantForward := fmt.Sprintf("40%%（模型，重置 %s）", resetSoon.Local().Format("01-02 15:04"))
		if got := bucketText(qForward, model.GroupGemini, "5h", now); got != wantForward {
			t.Fatalf("正序多窗口 = %q，期望 %q", got, wantForward)
		}

		// 倒序：90% 较早重置，20% 较晚重置，必须展示 20% 对应的较晚重置时间。
		qReversed := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model-1", Window: "model", Remaining: 0.9, ResetTime: resetSoon},
				{BucketID: "gemini-model-2", Window: "model", Remaining: 0.2, ResetTime: resetLater},
			}},
		}}
		wantReversed := fmt.Sprintf("20%%（模型，重置 %s）", resetLater.Local().Format("01-02 15:04"))
		if got := bucketText(qReversed, model.GroupGemini, "5h", now); got != wantReversed {
			t.Fatalf("倒序多窗口 = %q，期望 %q", got, wantReversed)
		}

		// 并列最小值：取并列限制窗口里最晚的重置时间，且忽略非限制的高额度窗口。
		qEqualMin := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model-1", Window: "model", Remaining: 0.2, ResetTime: resetSoon},
				{BucketID: "gemini-model-2", Window: "model", Remaining: 0.2, ResetTime: resetLater},
				{BucketID: "gemini-model-3", Window: "model", Remaining: 0.9, ResetTime: resetMuchLater},
			}},
		}}
		if got := bucketText(qEqualMin, model.GroupGemini, "5h", now); got != wantReversed {
			t.Fatalf("并列最小值 = %q，期望 %q", got, wantReversed)
		}

		// 并列最小值（反序输入）结果一致。
		qEqualMinRev := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model-1", Window: "model", Remaining: 0.2, ResetTime: resetLater},
				{BucketID: "gemini-model-2", Window: "model", Remaining: 0.2, ResetTime: resetSoon},
			}},
		}}
		if got := bucketText(qEqualMinRev, model.GroupGemini, "5h", now); got != wantReversed {
			t.Fatalf("并列最小值反序 = %q，期望 %q", got, wantReversed)
		}

		qDepleted := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model-1", Window: "model", Remaining: 0.9, ResetTime: resetSoon},
				{BucketID: "gemini-model-2", Window: "model", Remaining: 0, ResetTime: resetMuchLater},
			}},
		}}
		wantDepleted := fmt.Sprintf("0%%（模型，重置 %s）", resetMuchLater.Local().Format("01-02 15:04"))
		if got := bucketText(qDepleted, model.GroupGemini, "5h", now); got != wantDepleted {
			t.Fatalf("多窗口耗尽应展示恢复时间 = %q，期望 %q", got, wantDepleted)
		}
	})

	t.Run("限制窗口缺少重置时间时隐藏重置时间戳", func(t *testing.T) {
		qUndatedExhausted := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model-1", Window: "model", Remaining: 0},
				{BucketID: "gemini-model-2", Window: "model", Remaining: 0.5, ResetTime: resetSoon},
			}},
		}}
		if got := bucketText(qUndatedExhausted, model.GroupGemini, "5h", now); got != "0%（模型）" {
			t.Fatalf("无重置时间的耗尽窗口不得借用其他窗口重置时间，得到 %q", got)
		}

		qUndatedEqualMin := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model-1", Window: "model", Remaining: 0.2, ResetTime: resetSoon},
				{BucketID: "gemini-model-2", Window: "model", Remaining: 0.2},
			}},
		}}
		if got := bucketText(qUndatedEqualMin, model.GroupGemini, "5h", now); got != "20%（模型）" {
			t.Fatalf("并列限制窗口之一无重置时间时应隐藏时间，得到 %q", got)
		}

		qUndatedLimitingPositive := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-model-1", Window: "model", Remaining: 0.2},
				{BucketID: "gemini-model-2", Window: "model", Remaining: 0.8, ResetTime: resetSoon},
			}},
		}}
		if got := bucketText(qUndatedLimitingPositive, model.GroupGemini, "5h", now); got != "20%（模型）" {
			t.Fatalf("低额度无重置时间时不得借用高额度重置时间，得到 %q", got)
		}
	})

	t.Run("仅含 weekly 的标准分组仍保持 5h 为横杠", func(t *testing.T) {
		qWeeklyOnly := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.6, ResetTime: resetMuchLater},
			}},
		}}
		if got := bucketText(qWeeklyOnly, model.GroupGemini, "5h", now); got != "-" {
			t.Fatalf("仅有 weekly 时 5h 应为 -，得到 %q", got)
		}
		if got := bucketText(qWeeklyOnly, model.GroupGemini, "weekly", now); got != "60%" {
			t.Fatalf("weekly = %q，期望 60%%", got)
		}
	})

	t.Run("非标准上游窗口（如 3p daily 或未知窗口）不得误标为模型兜底", func(t *testing.T) {
		qDaily := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.Group3P, Buckets: []model.Bucket{
				{BucketID: "3p-daily", Window: "daily", Remaining: 0.5, ResetTime: resetSoon},
			}},
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-daily", Window: "daily", Remaining: 0.5, ResetTime: resetSoon},
			}},
		}}
		if got := bucketText(qDaily, model.Group3P, "5h", now); got != "-" {
			t.Fatalf("3p daily 在 5h 列应为 -，得到 %q", got)
		}
		if got := bucketText(qDaily, model.Group3P, "weekly", now); got != "-" {
			t.Fatalf("3p daily 在 weekly 列应为 -，得到 %q", got)
		}
		if got := bucketText(qDaily, model.GroupGemini, "5h", now); got != "-" {
			t.Fatalf("gemini daily 在 5h 列应为 -，得到 %q", got)
		}

		q3PModel := &model.Quota{Groups: []model.GroupQuota{
			{Group: model.Group3P, Buckets: []model.Bucket{
				{BucketID: "3p-model", Window: "model", Remaining: 0.5, ResetTime: resetSoon},
			}},
		}}
		if got := bucketText(q3PModel, model.Group3P, "5h", now); got != "-" {
			t.Fatalf("3p 不应走 Gemini 模型兜底渲染，得到 %q", got)
		}
	})
}

func TestRenderStatusDisplaysUltraFallbackQuota(t *testing.T) {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	reset := now.Add(3 * time.Hour)
	st := model.State{
		Now:       now,
		Threshold: 0.1,
		Current:   map[model.Group]string{model.GroupGemini: "ultra@example.com", model.Group3P: "ultra@example.com"},
		Accounts: []model.AccountView{
			{
				Email:   "pro@example.com",
				Note:    "Pro",
				Status:  model.StatusActive,
				Enabled: true,
				Quota: &model.Quota{Groups: []model.GroupQuota{
					{Group: model.GroupGemini, Buckets: []model.Bucket{
						{BucketID: "gemini-5h", Window: "5h", Remaining: 0.8, ResetTime: reset},
						{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.9, ResetTime: now.Add(48 * time.Hour)},
					}},
					{Group: model.Group3P, Buckets: []model.Bucket{
						{BucketID: "3p-5h", Window: "5h", Remaining: 0.7, ResetTime: reset},
						{BucketID: "3p-weekly", Window: "weekly", Remaining: 0.6, ResetTime: now.Add(48 * time.Hour)},
					}},
				}},
			},
			{
				Email:   "ultra@example.com",
				Note:    "Ultra",
				Status:  model.StatusActive,
				Enabled: true,
				Quota: &model.Quota{Groups: []model.GroupQuota{
					{Group: model.Group3P, Buckets: []model.Bucket{
						{BucketID: "3p-5h", Window: "5h", Remaining: 0.95, ResetTime: reset},
						{BucketID: "3p-weekly", Window: "weekly", Remaining: 0.85, ResetTime: now.Add(48 * time.Hour)},
					}},
					{Group: model.GroupGemini, DisplayName: "Gemini Models", Buckets: []model.Bucket{
						{BucketID: "gemini-model", Window: "model", Remaining: 0.55, ResetTime: reset},
					}},
				}},
			},
		},
	}

	var b strings.Builder
	if err := renderStatus(&b, st, false); err != nil {
		t.Fatal(err)
	}
	out := b.String()
	wantCell := fmt.Sprintf("55%%（模型，重置 %s）", reset.Local().Format("01-02 15:04"))
	if !strings.Contains(out, wantCell) {
		t.Fatalf("Ultra 行应展示模型兜底额度 %q：\n%s", wantCell, out)
	}
	if !strings.Contains(out, "pro@example.com") || !strings.Contains(out, "80%") || !strings.Contains(out, "90%") {
		t.Fatalf("Pro 行标准展示应保持不变：\n%s", out)
	}
}
