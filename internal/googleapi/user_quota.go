package googleapi

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	geminiDisplayName  = "Gemini Models"
	modelQuotaWindow   = "model"
	modelQuotaBucketID = "gemini-model"
)

type userQuotaBucket struct {
	ModelID           string   `json:"modelId"`
	RemainingFraction *float64 `json:"remainingFraction"`
	ResetTime         string   `json:"resetTime"`
}

type geminiBucketTier uint8

const (
	geminiBucketExcluded geminiBucketTier = iota
	geminiBucketPrimary
	geminiBucketFlashLite
)

type userQuotaSample struct {
	expired   bool
	remaining float64
	resetTime time.Time
}

// ParseGeminiUserQuota 从 retrieveUserQuota 响应里提取 Gemini 对话模型的额度并汇总为 GroupQuota。
// 优先采用普通 Gemini 对话模型；若无可用样本再回退到 flash-lite 模型。
// 仅在存在至少一条可用观测时返回 ok=true，不会返回空 Buckets 的分组。
func ParseGeminiUserQuota(raw []byte, now time.Time) (model.GroupQuota, bool, error) {
	var r struct {
		Buckets []userQuotaBucket `json:"buckets"`
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return model.GroupQuota{}, false, fmt.Errorf("解析用户额度：%w", err)
	}
	if len(r.Buckets) == 0 {
		return model.GroupQuota{}, false, nil
	}

	var primarySamples, flashLiteSamples []userQuotaSample
	for _, b := range r.Buckets {
		tier := classifyGeminiBucket(b.ModelID)
		if tier == geminiBucketExcluded {
			continue
		}
		s, ok := parseUserQuotaSample(b, now)
		if !ok {
			continue
		}
		if tier == geminiBucketPrimary {
			primarySamples = append(primarySamples, s)
		} else {
			flashLiteSamples = append(flashLiteSamples, s)
		}
	}

	var samples []userQuotaSample
	switch {
	case hasLiveSample(primarySamples):
		samples = primarySamples
	case hasLiveSample(flashLiteSamples):
		samples = flashLiteSamples
	case len(primarySamples) > 0:
		samples = primarySamples
	case len(flashLiteSamples) > 0:
		samples = flashLiteSamples
	default:
		return model.GroupQuota{}, false, nil
	}

	buckets := consolidateUserQuotaBuckets(samples)
	if len(buckets) == 0 {
		return model.GroupQuota{}, false, nil
	}
	return model.GroupQuota{
		Group:       model.GroupGemini,
		DisplayName: geminiDisplayName,
		Buckets:     buckets,
	}, true, nil
}

func hasLiveSample(samples []userQuotaSample) bool {
	for _, s := range samples {
		if !s.expired {
			return true
		}
	}
	return false
}

func classifyGeminiBucket(modelID string) geminiBucketTier {
	id := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(modelID)), "models/")
	if id != "gemini" && !strings.HasPrefix(id, "gemini-") {
		return geminiBucketExcluded
	}
	for _, kw := range []string{
		"image", "imagen", "nano-banana",
		"embedding", "tts", "veo", "audio",
		"robotics", "learnlm",
	} {
		if strings.Contains(id, kw) {
			return geminiBucketExcluded
		}
	}
	if strings.Contains(id, "flash-lite") || strings.Contains(id, "flash_lite") {
		return geminiBucketFlashLite
	}
	return geminiBucketPrimary
}

func parseUserQuotaSample(b userQuotaBucket, now time.Time) (userQuotaSample, bool) {
	var reset time.Time
	if ts := strings.TrimSpace(b.ResetTime); ts != "" {
		if parsed, err := time.Parse(time.RFC3339Nano, ts); err == nil {
			reset = parsed.UTC()
		}
	}
	if b.RemainingFraction == nil {
		// 兼容 proto3 省略默认 0.0 的情况：仅在有未来 resetTime 时视为已耗尽。
		if reset.IsZero() || !reset.After(now) {
			return userQuotaSample{}, false
		}
		return userQuotaSample{remaining: 0, resetTime: reset}, true
	}
	rem := *b.RemainingFraction
	if math.IsNaN(rem) || math.IsInf(rem, 0) {
		return userQuotaSample{}, false
	}
	if rem < 0 {
		rem = 0
	} else if rem > 1 {
		rem = 1
	}
	if !reset.IsZero() && !reset.After(now) {
		return userQuotaSample{expired: true, remaining: 1}, true
	}
	return userQuotaSample{remaining: rem, resetTime: reset}, true
}

type bucketGroup struct {
	key       time.Time // UTC 截断到秒；零值表示无有效 resetTime
	remaining float64
	resetTime time.Time
}

func consolidateUserQuotaBuckets(samples []userQuotaSample) []model.Bucket {
	byReset := make(map[time.Time]*bucketGroup)
	for _, s := range samples {
		if s.expired {
			continue
		}
		var key time.Time
		if !s.resetTime.IsZero() {
			key = s.resetTime.UTC().Truncate(time.Second)
		}
		g, exists := byReset[key]
		if !exists {
			byReset[key] = &bucketGroup{key: key, remaining: s.remaining, resetTime: s.resetTime}
			continue
		}
		if s.remaining < g.remaining {
			g.remaining = s.remaining
		}
		if s.resetTime.After(g.resetTime) {
			g.resetTime = s.resetTime
		}
	}
	if len(byReset) == 0 {
		return []model.Bucket{{
			BucketID:  modelQuotaBucketID,
			Window:    modelQuotaWindow,
			Remaining: 1,
		}}
	}
	// 已有带重置时间或非满额的活跃观测时，去掉无重置时间的 100% 冗余项。
	if len(byReset) > 1 {
		if g, ok := byReset[time.Time{}]; ok && g.remaining >= 1 {
			delete(byReset, time.Time{})
		}
	}

	groups := make([]bucketGroup, 0, len(byReset))
	for _, g := range byReset {
		groups = append(groups, *g)
	}
	slices.SortFunc(groups, func(a, b bucketGroup) int {
		az, bz := a.key.IsZero(), b.key.IsZero()
		if az != bz {
			if az {
				return 1
			}
			return -1
		}
		return a.key.Compare(b.key)
	})

	buckets := make([]model.Bucket, len(groups))
	for i, g := range groups {
		id := modelQuotaBucketID
		if len(groups) > 1 {
			id = fmt.Sprintf("%s-%d", modelQuotaBucketID, i+1)
		}
		buckets[i] = model.Bucket{
			BucketID:  id,
			Window:    modelQuotaWindow,
			Remaining: g.remaining,
			ResetTime: g.resetTime,
		}
	}
	return buckets
}
