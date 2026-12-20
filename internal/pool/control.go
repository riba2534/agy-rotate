package pool

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// State 返回看板需要的完整状态。
func (p *Pool) State(ctx context.Context) (model.State, error) {
	now := p.now()
	counts, err := p.st.RequestCounts(ctx, now.Add(-24*time.Hour))
	if err != nil {
		return model.State{}, err
	}
	events, err := p.st.RecentEvents(ctx, eventLimit)
	if err != nil {
		return model.State{}, err
	}
	if events == nil {
		events = []model.Event{}
	}
	p.mu.Lock()
	s := model.State{
		Now:       now,
		Threshold: p.threshold,
		Current:   maps.Clone(p.current),
		Accounts:  make([]model.AccountView, 0, len(p.accounts)),
		Events:    events,
	}
	for _, a := range p.accounts {
		s.Accounts = append(s.Accounts, p.view(a, counts, now))
	}
	p.mu.Unlock()
	slices.SortFunc(s.Accounts, func(x, y model.AccountView) int {
		if xa, ya := x.Status == model.StatusActive, y.Status == model.StatusActive; xa != ya {
			if xa {
				return -1
			}
			return 1
		}
		return cmp.Or(naturalCompare(x.Note, y.Note), strings.Compare(x.Email, y.Email))
	})
	return s, nil
}

// naturalCompare 按自然顺序比较：连续数字按数值比较，例如 P2 < P10 < P19。
func naturalCompare(a, b string) int {
	for a != "" && b != "" {
		da, db := isDigit(a[0]), isDigit(b[0])
		if da != db {
			return strings.Compare(a, b)
		}
		ra, rb := run(a, da), run(b, db)
		a, b = a[len(ra):], b[len(rb):]
		var c int
		if da {
			ra, rb = strings.TrimLeft(ra, "0"), strings.TrimLeft(rb, "0")
			c = cmp.Compare(len(ra), len(rb)) // 去掉前导零后位数多的数值大，不会溢出
		}
		if c = cmp.Or(c, strings.Compare(ra, rb)); c != 0 {
			return c
		}
	}
	return cmp.Compare(len(a), len(b))
}

func isDigit(c byte) bool { return '0' <= c && c <= '9' }

// run 返回 s 开头连续的数字（digit 为 true）或非数字段。
func run(s string, digit bool) string {
	i := 0
	for i < len(s) && isDigit(s[i]) == digit {
		i++
	}
	return s[:i]
}

// view 生成不含令牌的账号视图，调用方持有 p.mu。
func (p *Pool) view(a *model.Account, counts map[string]model.RequestCount, now time.Time) model.AccountView {
	v := model.AccountView{
		Email: a.Email, Note: a.Note, Status: a.Status, StatusDetail: a.StatusDetail,
		ValidationURL: a.ValidationURL, Enabled: a.Enabled, TierName: a.TierName, PaidTier: a.PaidTier,
		Quota: a.Quota, CheckedAt: a.CheckedAt, LastUsedAt: a.LastUsedAt, Requests24h: counts[a.Email],
	}
	for _, g := range model.Groups {
		if c, ok := p.cooldowns[cdKey{a.Email, g}]; ok && c.Until.After(now) {
			v.Cooldowns = append(v.Cooldowns, c)
		}
		if p.current[g] == a.Email {
			v.CurrentFor = append(v.CurrentFor, g)
		}
	}
	return v
}

// AddAccount 用授权得到的令牌新增或更新账号，同步做一次 Recheck。
// Recheck 失败不算添加失败，结果体现在返回的状态里。
func (p *Pool) AddAccount(ctx context.Context, tok model.OAuthToken, note string) (model.AccountView, error) {
	item := model.ImportItem{
		Email: tok.Email, RefreshToken: tok.RefreshToken,
		AccessToken: tok.AccessToken, AccessExpiry: tok.Expiry, Note: note,
	}
	emails, res, err := p.upsert([]model.ImportItem{item})
	if err != nil {
		return model.AccountView{}, err
	}
	email := emails[0]
	detail := "更新账号 " + email + " 的授权"
	if res.Added > 0 {
		detail = "新增账号 " + email
	}
	p.addEvent(model.EventAccount, email, "", detail)
	if err := p.Recheck(ctx, email); err != nil {
		p.log.Warn("新账号检查失败", "email", email, "err", err)
	}
	now := p.now()
	counts, err := p.st.RequestCounts(ctx, now.Add(-24*time.Hour))
	if err != nil {
		return model.AccountView{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	a, ok := p.accounts[email]
	if !ok {
		return model.AccountView{}, notFound(email)
	}
	return p.view(a, counts, now), nil
}

// Import 批量新增或更新账号，本身立即返回；复查在后台串行进行，不会恢复 tos_suspended 的号。
func (p *Pool) Import(ctx context.Context, items []model.ImportItem) (model.ImportResult, error) {
	emails, res, err := p.upsert(slices.Clone(items))
	if err != nil || len(emails) == 0 {
		return res, err
	}
	p.addEvent(model.EventAccount, "", "", fmt.Sprintf("导入账号：新增 %d 个，更新 %d 个", res.Added, res.Updated))
	jobs := make([]job, len(emails))
	for i, e := range emails {
		jobs[i] = job{e, checkFull}
	}
	p.goTask(func(ctx context.Context) { p.serial(ctx, jobs) })
	return res, nil
}

// upsert 规范化、校验并合并一批条目，写穿 Store，按输入顺序返回去重后的邮箱。
// 邮箱转小写；新账号默认启用、状态 active；已有账号的 refresh_token、access token、备注为空时保留旧值。
// 任何一条不合法（邮箱为空、新账号缺 refresh_token）时整批不生效。
func (p *Pool) upsert(items []model.ImportItem) ([]string, model.ImportResult, error) {
	var res model.ImportResult
	var emails []string
	now := p.now()
	p.mu.Lock()
	seen := map[string]bool{}
	for i := range items {
		it := &items[i]
		it.Email = strings.ToLower(strings.TrimSpace(it.Email))
		_, exists := p.accounts[it.Email]
		switch {
		case it.Email == "":
			p.mu.Unlock()
			return nil, res, fmt.Errorf("%w: 账号邮箱为空", model.ErrInvalid)
		case !exists && !seen[it.Email] && it.RefreshToken == "":
			p.mu.Unlock()
			return nil, res, fmt.Errorf("%w: 新账号 %s 缺少 refresh_token", model.ErrInvalid, it.Email)
		}
		if !seen[it.Email] {
			seen[it.Email] = true
			emails = append(emails, it.Email)
		}
	}
	for _, it := range items {
		a, ok := p.accounts[it.Email]
		if ok {
			res.Updated++
		} else {
			res.Added++
			a = &model.Account{Email: it.Email, Enabled: true, Status: model.StatusActive, CreatedAt: now}
			p.accounts[it.Email] = a
		}
		if it.RefreshToken != "" {
			a.RefreshToken = it.RefreshToken
		}
		if it.AccessToken != "" {
			a.AccessToken, a.AccessExpiry = it.AccessToken, it.AccessExpiry
		}
		if it.Note != "" {
			a.Note = it.Note
		}
		a.UpdatedAt = now
	}
	p.mu.Unlock()
	for _, e := range emails {
		if err := p.saveAccount(e); err != nil {
			return nil, res, err
		}
	}
	return emails, res, nil
}

// SetCurrent 把账号设为各分组的当前账号；额度数据里明确没有的分组（免费号的 3p）跳过。
func (p *Pool) SetCurrent(ctx context.Context, email string) error {
	var groups []model.Group
	var details []string
	p.mu.Lock()
	a, ok := p.accounts[email]
	if !ok {
		p.mu.Unlock()
		return notFound(email)
	}
	for _, g := range model.Groups {
		old := p.current[g]
		if old == email || a.Quota != nil && a.Quota.Find(g) == nil {
			continue
		}
		p.current[g] = email
		d := fmt.Sprintf("%s：手动切到 %s", g.Label(), email)
		if old != "" {
			d += "（原为 " + old + "）"
		}
		groups, details = append(groups, g), append(details, d)
	}
	p.mu.Unlock()
	for i, g := range groups {
		if err := p.saveCurrent(g); err != nil {
			return err
		}
		p.addEvent(model.EventSwitch, email, g, details[i])
	}
	return nil
}

// SetEnabled 启用或禁用账号；禁用的账号不参与轮换和后台检查。
func (p *Pool) SetEnabled(ctx context.Context, email string, enabled bool) error {
	var changed bool
	if err := p.update(email, func(a *model.Account) {
		changed = a.Enabled != enabled
		a.Enabled = enabled
	}); err != nil {
		return err
	}
	if changed {
		verb := "禁用"
		if enabled {
			verb = "启用"
		}
		p.addEvent(model.EventAccount, email, "", verb+"账号 "+email)
	}
	return nil
}

// RemoveAccount 删除账号及其冷却；它是某分组的当前账号时清掉该分组的 current。
func (p *Pool) RemoveAccount(ctx context.Context, email string) error {
	var cleared []model.Group
	// 持有 persistMu 删除，避免并发的 saveAccount 把账号写回去
	p.persistMu.Lock()
	p.mu.Lock()
	_, ok := p.accounts[email]
	if ok {
		delete(p.accounts, email)
		delete(p.failures, email)
		delete(p.statusVer, email)
		delete(p.queued, email)
		for k := range p.cooldowns {
			if k.email == email {
				delete(p.cooldowns, k)
			}
		}
		for _, g := range model.Groups {
			if p.current[g] == email {
				delete(p.current, g)
				cleared = append(cleared, g)
			}
		}
	}
	p.mu.Unlock()
	var err error
	if ok {
		err = p.st.DeleteAccount(context.Background(), email)
	}
	p.persistMu.Unlock()
	if !ok {
		return notFound(email)
	}
	if err != nil && !errors.Is(err, model.ErrNotFound) {
		return err
	}
	detail := "删除账号 " + email
	for _, g := range cleared {
		p.saveCurrent(g)
		detail += "，" + g.Label() + "暂无当前账号"
	}
	p.addEvent(model.EventAccount, email, "", detail)
	return nil
}

// SetThreshold 设置换号阈值，范围 [0, 0.9]。
func (p *Pool) SetThreshold(ctx context.Context, v float64) error {
	if !validThreshold(v) {
		return fmt.Errorf("%w: 阈值必须在 0 到 0.9 之间，收到 %v", model.ErrInvalid, v)
	}
	p.mu.Lock()
	p.threshold = v
	p.mu.Unlock()
	return p.saveSetting(keyThreshold, func() string { return strconv.FormatFloat(p.threshold, 'f', -1, 64) })
}
