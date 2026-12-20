package pool

import (
	"context"
	"fmt"

	"github.com/riba2534/agy-rotate/internal/model"
)

// LeaseFor 返回指定账号的令牌，供中心网关保持会话粘性。
// 账号仍由账号池检查 enabled、status 和 token 刷新状态。
func (p *Pool) LeaseFor(ctx context.Context, email string) (model.Lease, error) {
	p.mu.Lock()
	a, ok := p.accounts[email]
	if !ok {
		p.mu.Unlock()
		return model.Lease{}, fmt.Errorf("%w：%s", model.ErrNotFound, email)
	}
	if !a.Enabled || a.Status != model.StatusActive || a.RefreshToken == "" {
		status, detail := a.Status, a.StatusDetail
		p.mu.Unlock()
		return model.Lease{}, fmt.Errorf("账号 %s 不可用：%s %s", email, status, detail)
	}
	project := a.Project
	p.mu.Unlock()
	token, err := p.Token(ctx, email, false)
	if err != nil {
		return model.Lease{}, err
	}
	return model.Lease{Email: email, AccessToken: token, Project: project}, nil
}
