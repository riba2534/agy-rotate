package pool

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// RefreshQuota 立即刷新一个账号的额度。状态不是 active/error 的账号等同 Recheck。
func (p *Pool) RefreshQuota(ctx context.Context, email string) error {
	return p.check(ctx, email, false)
}

// Recheck 重新调用 loadCodeAssist 和额度接口，并据结果更新账号状态。
func (p *Pool) Recheck(ctx context.Context, email string) error {
	return p.check(ctx, email, true)
}

func (p *Pool) check(ctx context.Context, email string, full bool) error {
	key := "quota:" + email
	if full {
		key = "recheck:" + email
	}
	_, err := p.checks.do(ctx, key, func(ctx context.Context) (struct{}, error) {
		return struct{}{}, p.runCheck(ctx, email, full)
	})
	return err
}

// runCheck 依次取令牌、按需 loadCodeAssist、查额度，并据结果更新账号。
func (p *Pool) runCheck(ctx context.Context, email string, full bool) error {
	var load, force bool
	var project string
	err := p.update(email, func(a *model.Account) {
		a.CheckedAt = p.now()
		project = a.Project
		// 非 active/error 的号额度接口能通不代表已恢复，要重新看 loadCodeAssist
		load = full || project == "" || a.Status != model.StatusActive && a.Status != model.StatusError
		// 需要重新授权的号缓存的 access token 可能还没过期，强制刷新才能确认 refresh_token 是否可用
		force = a.Status == model.StatusReauthRequired
	})
	if errors.Is(err, model.ErrNotFound) {
		return err
	}
	tok, err := p.Token(ctx, email, force)
	if err != nil {
		return p.checkFailed(email, err)
	}
	if load {
		ca, err := p.api.LoadCodeAssist(ctx, tok)
		if err != nil {
			return p.checkFailed(email, err)
		}
		if ca.Project != "" {
			project = ca.Project
		}
		apply := func(a *model.Account) {
			a.Project = project
			a.TierID, a.TierName, a.PaidTier, a.ValidationURL = ca.TierID, ca.TierName, ca.PaidTier, ca.ValidationURL
		}
		if ca.ValidationURL != "" {
			p.setStatus(email, model.StatusValidationRequired, "Google 要求人工验证，打开验证链接完成后点复查", apply)
			return nil
		}
		if err := p.update(email, apply); errors.Is(err, model.ErrNotFound) {
			return err
		}
	}
	q, err := p.api.QuotaSummary(ctx, tok, project)
	if err != nil {
		return p.checkFailed(email, err)
	}
	// Quota 只整体替换、不原地修改，State 和 Store 快照可以安全共享指针
	p.setStatus(email, model.StatusActive, "", func(a *model.Account) {
		a.Quota = &q
		a.ValidationURL = ""
	})
	return nil
}

// checkFailed 处理检查失败：账号层面的问题直接改状态；临时错误只记在 StatusDetail，
// 连续 maxCheckFailures 次才把 active 改成 error。
func (p *Pool) checkFailed(email string, err error) error {
	if errors.Is(err, model.ErrNotFound) {
		return err
	}
	if st, ok := model.StatusForError(err); ok {
		p.setStatus(email, st, err.Error(), nil)
		return err
	}
	var toError bool
	p.update(email, func(a *model.Account) {
		p.failures[email]++
		a.StatusDetail = "上次检查失败：" + err.Error()
		if p.failures[email] >= maxCheckFailures && a.Status == model.StatusActive {
			a.Status, toError = model.StatusError, true
		}
	})
	if toError {
		p.addEvent(model.EventStatus, email, "",
			fmt.Sprintf("%s 状态变为「%s」：连续 %d 次检查失败：%v", email, statusText(model.StatusError), maxCheckFailures, err))
	}
	return err
}

// RefreshAll 在后台依次刷新全部启用账号的额度，立即返回。
func (p *Pool) RefreshAll(ctx context.Context) error {
	var jobs []job
	p.mu.Lock()
	for _, a := range p.accounts {
		if a.Enabled && a.RefreshToken != "" {
			jobs = append(jobs, job{email: a.Email})
		}
	}
	p.mu.Unlock()
	sortJobs(jobs)
	p.goTask(func(ctx context.Context) { p.serial(ctx, jobs) })
	return nil
}

// job 是一次后台检查；full 为 true 时做 Recheck，否则只刷新额度。
type job struct {
	email string
	full  bool
}

func sortJobs(jobs []job) {
	slices.SortFunc(jobs, func(a, b job) int { return strings.Compare(a.email, b.email) })
}

// serial 依次执行检查，相邻两次间隔 p.gap；ctx 结束时停止。
func (p *Pool) serial(ctx context.Context, jobs []job) {
	for i, j := range jobs {
		if i > 0 && p.gap > 0 {
			t := time.NewTimer(p.gap)
			select {
			case <-ctx.Done():
				t.Stop()
				return
			case <-t.C:
			}
		}
		if ctx.Err() != nil {
			return
		}
		if err := p.check(ctx, j.email, j.full); err != nil {
			p.log.Warn("检查账号失败", "email", j.email, "err", err)
		}
	}
}

// Run 阻塞到 ctx 结束：每分钟刷新到期的额度、复查异常账号、清理过期冷却，每天清理 14 天前的记录。
// 返回前取消并等待全部后台任务。
func (p *Pool) Run(ctx context.Context) {
	defer p.shutdown()
	t := time.NewTicker(tickInterval)
	defer t.Stop()
	for {
		p.tick(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (p *Pool) tick(ctx context.Context) {
	now := p.now()
	p.dropExpiredCooldowns(now)
	if now.Sub(p.lastPrune) >= 24*time.Hour {
		if err := p.st.Prune(ctx, now.Add(-pruneAge)); err != nil {
			p.log.Warn("清理旧记录失败", "err", err)
		} else {
			p.lastPrune = now
		}
	}
	p.serial(ctx, p.dueJobs(now))
}

// dueJobs 列出到期的后台检查：额度超过 QuotaInterval 未刷新、或耗尽窗口在上次检查后已重置的 active 账号刷新额度；
// validation_required、error 账号超过 RecheckInterval 未检查的做 Recheck。停用和缺少授权的账号不动。
func (p *Pool) dueJobs(now time.Time) []job {
	var jobs []job
	p.mu.Lock()
	for _, a := range p.accounts {
		if !a.Enabled || a.RefreshToken == "" {
			continue
		}
		switch a.Status {
		case model.StatusActive:
			if now.Sub(a.CheckedAt) >= p.cfg.QuotaInterval || resetSinceCheck(a, now) {
				jobs = append(jobs, job{email: a.Email})
			}
		case model.StatusValidationRequired, model.StatusError:
			if now.Sub(a.CheckedAt) >= p.cfg.RecheckInterval {
				jobs = append(jobs, job{email: a.Email, full: true})
			}
		}
	}
	p.mu.Unlock()
	sortJobs(jobs)
	return jobs
}

// resetSinceCheck 表示有耗尽的窗口在上次检查之后已经到了重置时间。
func resetSinceCheck(a *model.Account, now time.Time) bool {
	if a.Quota == nil {
		return false
	}
	for _, gq := range a.Quota.Groups {
		for _, b := range gq.Buckets {
			if b.Remaining <= 0 && !b.ResetTime.IsZero() && !b.ResetTime.After(now) && a.CheckedAt.Before(b.ResetTime) {
				return true
			}
		}
	}
	return false
}

func (p *Pool) dropExpiredCooldowns(now time.Time) {
	var expired []cdKey
	p.mu.Lock()
	for k, c := range p.cooldowns {
		if !c.Until.After(now) {
			delete(p.cooldowns, k)
			expired = append(expired, k)
		}
	}
	p.mu.Unlock()
	for _, k := range expired {
		p.saveCooldown(k)
	}
}
