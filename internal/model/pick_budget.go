package model

import (
	"context"
	"errors"
	"sync"
)

// ErrRefreshBudgetExhausted 表示当前请求的临时刷新预算已耗尽，不再发起新的上游刷新请求。
var ErrRefreshBudgetExhausted = errors.New("临时令牌刷新预算已耗尽")

type pickBudgetKey struct{}

// PickBudget 限制单次下游请求内（含 401 强制刷新）的临时取令牌失败次数，
// 记住本请求内临时失败的账号，并在需要时提供池内轮转游标/优先账号提示。
type PickBudget struct {
	mu        sync.Mutex
	remaining int
	failed    map[string]struct{}
	cursor    string // 缓存饱和时按邮箱顺序向后探测的游标
	prefer    string // 已确认可用的优先账号提示
}

// WithPickBudget 在 ctx 中附加临时刷新预算。maxTempFailures <= 0 时原样返回 ctx。
func WithPickBudget(ctx context.Context, maxTempFailures int, cursor, prefer string) context.Context {
	if maxTempFailures <= 0 {
		return ctx
	}
	return context.WithValue(ctx, pickBudgetKey{}, &PickBudget{
		remaining: maxTempFailures,
		failed:    make(map[string]struct{}),
		cursor:    cursor,
		prefer:    prefer,
	})
}

// WithExistingPickBudget 将已有的 PickBudget 附加到新的上下文（例如带单次探测超时的 attemptCtx）。
func WithExistingPickBudget(ctx context.Context, b *PickBudget) context.Context {
	if b == nil {
		return ctx
	}
	return context.WithValue(ctx, pickBudgetKey{}, b)
}

// PickBudgetFrom 返回 ctx 里附加的取令牌预算，没有时返回 nil。
func PickBudgetFrom(ctx context.Context) *PickBudget {
	if ctx == nil {
		return nil
	}
	b, _ := ctx.Value(pickBudgetKey{}).(*PickBudget)
	return b
}

// ApplySkipped 把本请求内已临时失败的账号并入 skip。
func (b *PickBudget) ApplySkipped(skip map[string]bool) {
	b.mu.Lock()
	for email := range b.failed {
		skip[email] = true
	}
	b.mu.Unlock()
}

// Hints 返回轮转游标和优先账号提示。
func (b *PickBudget) Hints() (cursor, prefer string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.cursor, b.prefer
}

// SetHints 在并发等待或发现推进后更新游标和优先账号提示。
func (b *PickBudget) SetHints(cursor, prefer string) {
	b.mu.Lock()
	b.cursor, b.prefer = cursor, prefer
	b.mu.Unlock()
}

// Exhausted 返回临时刷新预算是否已耗尽。
func (b *PickBudget) Exhausted() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.remaining <= 0
}

// RecordTempFailure 记录一次临时刷新失败（不含 invalid_grant 等永久状态错误），返回预算是否已耗尽。
func (b *PickBudget) RecordTempFailure(email string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if email != "" {
		b.failed[email] = struct{}{}
	}
	if b.remaining > 0 {
		b.remaining--
	}
	return b.remaining <= 0
}
