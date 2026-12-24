package googleapi

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// LoadCodeAssist 查询账号的 Cloud Code 项目、套餐，以及是否被要求人工验证。
func (c *Client) LoadCodeAssist(ctx context.Context, accessToken string) (model.CodeAssist, error) {
	const method = "loadCodeAssist"
	body, err := c.cloud(ctx, method, accessToken, map[string]any{"metadata": map[string]string{"ideType": "ANTIGRAVITY"}})
	if err != nil {
		return model.CodeAssist{}, err
	}
	type tier struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	var r struct {
		Project         json.RawMessage `json:"cloudaicompanionProject"`
		CurrentTier     tier            `json:"currentTier"`
		PaidTier        tier            `json:"paidTier"`
		IneligibleTiers []struct {
			ReasonCode    string `json:"reasonCode"`
			ValidationURL string `json:"validationUrl"`
		} `json:"ineligibleTiers"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		return model.CodeAssist{}, fmt.Errorf("%s: 解析响应：%w", method, err)
	}
	ca := model.CodeAssist{
		Project:    projectID(r.Project),
		TierID:     r.CurrentTier.ID,
		TierName:   r.CurrentTier.Name,
		PaidTierID: r.PaidTier.ID,
		PaidTier:   cmp.Or(r.PaidTier.Name, r.PaidTier.ID),
	}
	for _, t := range r.IneligibleTiers {
		if t.ReasonCode == "VALIDATION_REQUIRED" && t.ValidationURL != "" {
			ca.ValidationURL = t.ValidationURL
			break
		}
	}
	return ca, nil
}

// projectID 解析 cloudaicompanionProject：可能是字符串，也可能是 {"id": ...}。
func projectID(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var obj struct {
		ID string `json:"id"`
	}
	json.Unmarshal(raw, &obj)
	return obj.ID
}

// QuotaSummary 查询账号各分组的额度窗口。
// 部分 Google AI Ultra 账号的 retrieveUserQuotaSummary 只返回 3p 分组而省略 gemini 分组，
// 满足条件时额外调用一次 retrieveUserQuota，从 Gemini 模型桶中补齐缺失分组。
func (c *Client) QuotaSummary(ctx context.Context, accessToken, project string) (model.Quota, error) {
	const method = "retrieveUserQuotaSummary"
	body, err := c.cloud(ctx, method, accessToken, map[string]string{"project": project})
	if err != nil {
		return model.Quota{}, err
	}
	now := time.Now()
	q, err := ParseQuotaSummary(body, now)
	if err != nil {
		return model.Quota{}, fmt.Errorf("%s: %w", method, err)
	}
	if q.NeedsGeminiFallback(project) {
		gq, ok, err := c.geminiUserQuota(ctx, accessToken, strings.TrimSpace(project))
		if ctxErr := ctx.Err(); ctxErr != nil {
			return model.Quota{}, ctxErr
		}
		if err == nil && ok {
			q.Groups = append(q.Groups, gq)
		}
		// 补查失败时保留主接口返回的 3p 额度，避免整个账号检查失败。
	}
	return q, nil
}

// geminiUserQuota 调用 retrieveUserQuota 并汇总 Gemini 模型额度，用于 Ultra 账号兜底补齐。
func (c *Client) geminiUserQuota(ctx context.Context, accessToken, project string) (model.GroupQuota, bool, error) {
	const method = "retrieveUserQuota"
	body, err := c.cloud(ctx, method, accessToken, map[string]string{"project": project})
	if err != nil {
		return model.GroupQuota{}, false, err
	}
	return ParseGeminiUserQuota(body, time.Now())
}

// ParseQuotaSummary 把 retrieveUserQuotaSummary 的响应解析成 model.Quota。
// 分组由第一个 bucket 的 bucketId 推出；remainingFraction 缺省为 0；resetTime 缺失或解析失败时为零值。
func ParseQuotaSummary(raw []byte, fetchedAt time.Time) (model.Quota, error) {
	var r struct {
		Groups []struct {
			DisplayName string `json:"displayName"`
			Buckets     []struct {
				BucketID          string  `json:"bucketId"`
				Window            string  `json:"window"`
				ResetTime         string  `json:"resetTime"`
				RemainingFraction float64 `json:"remainingFraction"`
			} `json:"buckets"`
		} `json:"groups"`
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return model.Quota{}, fmt.Errorf("解析额度：%w", err)
	}
	q := model.Quota{FetchedAt: fetchedAt, Groups: make([]model.GroupQuota, 0, len(r.Groups))}
	for _, g := range r.Groups {
		gq := model.GroupQuota{DisplayName: g.DisplayName, Buckets: make([]model.Bucket, 0, len(g.Buckets))}
		for i, b := range g.Buckets {
			if i == 0 {
				gq.Group = model.GroupFromBucketID(b.BucketID)
			}
			reset, _ := time.Parse(time.RFC3339Nano, b.ResetTime) // 失败时为零值
			gq.Buckets = append(gq.Buckets, model.Bucket{
				BucketID:  b.BucketID,
				Window:    b.Window,
				Remaining: b.RemainingFraction,
				ResetTime: reset,
			})
		}
		q.Groups = append(q.Groups, gq)
	}
	return q, nil
}

// cloud 调用 CloudBase + "/v1internal:<method>"，返回 2xx 响应体。
func (c *Client) cloud(ctx context.Context, method, accessToken string, payload any) ([]byte, error) {
	data, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", method, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.CloudBase+"/v1internal:"+method, bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", method, err)
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", c.UserAgent)
	return c.do(req, method, accessToken)
}
