package pool

import (
	"context"
	"fmt"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// LeaseFor 返回指定账号在目标分组的令牌，供中心网关保持会话粘性。
// 复用账号池的资格校验（禁用、状态、授权、分组冷却与额度可用性），保留未用尽时的粘性；
// 刷新令牌返回后会重新校验资格，避免在等待刷新期间已被冷却、禁用或耗尽的账号继续被租出。
func (p *Pool) LeaseFor(ctx context.Context, email string, group model.Group) (model.Lease, error) {
	if err := ctx.Err(); err != nil {
		return model.Lease{}, err
	}
	if _, err := p.leaseAccount(email, group, p.now()); err != nil {
		return model.Lease{}, err
	}
	token, err := p.Token(ctx, email, false)
	if err := ctx.Err(); err != nil {
		return model.Lease{}, err
	}
	if err != nil {
		return model.Lease{}, err
	}
	project, err := p.leaseAccount(email, group, p.now())
	if err != nil {
		return model.Lease{}, err
	}
	return model.Lease{Email: email, AccessToken: token, Project: project}, nil
}

func (p *Pool) leaseAccount(email string, group model.Group, now time.Time) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	a, ok := p.accounts[email]
	if !ok {
		return "", notFound(email)
	}
	var why string
	if group != "" {
		_, why = p.eligible(email, group, nil, now)
	} else {
		why = p.blocked(email, nil)
	}
	if why != "" {
		return "", fmt.Errorf("账号 %s 不可用：%s", email, why)
	}
	return a.Project, nil
}

// PickForSession 为新远程会话按活跃会话负载和剩余额度选号，不改动本机 current。
// 优先在剩余额度高于换号阈值的可用账号中挑活跃会话最少的（相同则按剩余额度高、最近最久未用、邮箱靠前）；
// 当所有可用账号都不高于阈值时，再在它们之间按相同顺序兜底挑选。
func (p *Pool) PickForSession(ctx context.Context, group model.Group, exclude []string, active map[string]int) (model.Lease, error) {
	if group == "" {
		return p.Pick(ctx, group, exclude)
	}
	skip := make(map[string]bool, len(exclude))
	for _, e := range exclude {
		skip[e] = true
	}
	var tempErr error
	for {
		if err := ctx.Err(); err != nil {
			return model.Lease{}, err
		}
		now := p.now()
		p.mu.Lock()
		email := p.chooseForSession(group, skip, active, now)
		p.mu.Unlock()
		if email == "" {
			if tempErr != nil {
				return model.Lease{}, fmt.Errorf("所有候选账号取令牌都失败：%w", tempErr)
			}
			return model.Lease{}, model.ErrNoAccount
		}
		tok, err := p.Token(ctx, email, false)
		if err := ctx.Err(); err != nil {
			return model.Lease{}, err
		}
		if err == nil {
			now = p.now()
			p.mu.Lock()
			_, why := p.eligible(email, group, skip, now)
			var project string
			if why == "" {
				project = p.accounts[email].Project
			}
			p.mu.Unlock()
			if why == "" {
				return model.Lease{Email: email, AccessToken: tok, Project: project}, nil
			}
			skip[email] = true
			continue
		}
		skip[email] = true
		if _, ok := model.StatusForError(err); !ok {
			tempErr = err
		}
	}
}

func (p *Pool) chooseForSession(g model.Group, skip map[string]bool, active map[string]int, now time.Time) string {
	var best *model.Account
	bestAbove := false
	bestLoad := 0
	bestRem := 0.0
	for _, a := range p.accounts {
		rem, why := p.eligible(a.Email, g, skip, now)
		if why != "" {
			continue
		}
		above := rem > p.threshold
		load := max(0, active[a.Email])
		if best == nil ||
			above != bestAbove && above ||
			above == bestAbove && (load < bestLoad ||
				load == bestLoad && (rem > bestRem ||
					rem == bestRem && (a.LastUsedAt.Before(best.LastUsedAt) ||
						a.LastUsedAt.Equal(best.LastUsedAt) && a.Email < best.Email))) {
			best, bestAbove, bestLoad, bestRem = a, above, load, rem
		}
	}
	if best == nil {
		return ""
	}
	return best.Email
}
