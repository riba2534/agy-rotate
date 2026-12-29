package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	maxIneligibleRetries      = 3                // 有风险兼容模式下单次 loadCodeAssist 最多换号次数
	ineligibleCacheTTL        = 15 * time.Minute // 已知地区受限号的短期跳过缓存时长，避免重复放大请求
	maxIneligibleCacheEntries = 256              // 缓存条目上限，饱和时转入冷却并按游标推进
)

// 发现探测与并发等待的超时上限；测试可缩小以确定性验证卡死防护。
var (
	discoveryWaitTimeout  = 5 * time.Second
	discoveryProbeTimeout = 15 * time.Second
)

type loadCodeAssistResult uint8

const (
	loadCodeAssistClean       loadCodeAssistResult = iota // 明确确认可用（有有效资格字段且无受限原因）
	loadCodeAssistPassthrough                             // 非地区受限或非典型 200（如验证/封禁/未知字段）：原样透传但不晋升 preferredClean
	loadCodeAssistIneligible                              // 明确地区受限（UNSUPPORTED_LOCATION / GEO_RESTRICTED，无 validationUrl）
	loadCodeAssistMalformed                               // 损坏 gzip 或非 JSON 对象/损坏 JSON
	loadCodeAssistUnknown                                 // 无法检查的编码或解压超限：原样透传且不清除缓存
)

type bufferedResponse struct {
	status int
	header http.Header
	raw    []byte
}

func (b *bufferedResponse) writeTo(w http.ResponseWriter) error {
	copyHeader(w.Header(), b.header)
	w.Header().Del("Content-Length")
	w.WriteHeader(b.status)
	if len(b.raw) == 0 {
		return nil
	}
	_, err := w.Write(b.raw)
	return err
}

// pruneIneligibleLocked 清理过期受限缓存与过期的优先账号提示。调用方需持有 p.ineligibleMu。
func (p *proxy) pruneIneligibleLocked(now time.Time) {
	for k, until := range p.ineligibleUntil {
		if !until.After(now) {
			delete(p.ineligibleUntil, k)
		}
	}
	if len(p.ineligibleUntil) == 0 || !p.preferredCleanUntil.After(now) {
		p.preferredClean = ""
		p.preferredCleanUntil = time.Time{}
	}
}

func (p *proxy) cachedIneligible() []string {
	now := p.cfg.Now()
	p.ineligibleMu.Lock()
	defer p.ineligibleMu.Unlock()
	p.pruneIneligibleLocked(now)
	if len(p.ineligibleUntil) == 0 {
		return nil
	}
	out := make([]string, 0, len(p.ineligibleUntil))
	for email := range p.ineligibleUntil {
		out = append(out, email)
	}
	return out
}

func (p *proxy) discoveryHints() (inCooldown bool, cursor, prefer string) {
	now := p.cfg.Now()
	p.ineligibleMu.Lock()
	defer p.ineligibleMu.Unlock()
	p.pruneIneligibleLocked(now)
	inCooldown = p.discoveryCooldownUntil.After(now)
	cursor = p.discoveryCursor
	if len(p.ineligibleUntil) > 0 && p.preferredCleanUntil.After(now) {
		prefer = p.preferredClean
	}
	return inCooldown, cursor, prefer
}

func (p *proxy) inDiscoveryCooldown() bool {
	now := p.cfg.Now()
	p.ineligibleMu.Lock()
	defer p.ineligibleMu.Unlock()
	return p.discoveryCooldownUntil.After(now)
}

func (p *proxy) hasConfirmedClean() bool {
	now := p.cfg.Now()
	p.ineligibleMu.Lock()
	defer p.ineligibleMu.Unlock()
	p.pruneIneligibleLocked(now)
	return p.preferredClean != ""
}

func (p *proxy) clearPreferredClean(email string) {
	if email == "" {
		return
	}
	p.ineligibleMu.Lock()
	if p.preferredClean == email {
		p.preferredClean = ""
		p.preferredCleanUntil = time.Time{}
	}
	p.ineligibleMu.Unlock()
}

func (p *proxy) markIneligible(email string) {
	if email == "" {
		return
	}
	now := p.cfg.Now()
	p.ineligibleMu.Lock()
	defer p.ineligibleMu.Unlock()
	if p.preferredClean == email {
		p.preferredClean = ""
		p.preferredCleanUntil = time.Time{}
	}
	if p.ineligibleUntil == nil {
		p.ineligibleUntil = make(map[string]time.Time)
	}
	p.pruneIneligibleLocked(now)
	if _, exists := p.ineligibleUntil[email]; !exists && len(p.ineligibleUntil) >= maxIneligibleCacheEntries {
		// 缓存已饱和：推进轮转游标以继续覆盖更大邮箱，不再不断延长已有冷却窗口，
		// 避免超过 256 个受限号时永久饿死后面的可用号。
		p.discoveryCursor = email
		if !p.discoveryCooldownUntil.After(now) {
			p.discoveryCooldownUntil = now.Add(ineligibleCacheTTL)
		}
		var oldestKey string
		var oldestTime time.Time
		for k, until := range p.ineligibleUntil {
			if oldestKey == "" || until.Before(oldestTime) {
				oldestKey, oldestTime = k, until
			}
		}
		if oldestKey != "" {
			delete(p.ineligibleUntil, oldestKey)
		}
	} else if p.discoveryCursor != "" {
		// 饱和后的推进阶段同步更新游标，确保每次单步请求都能向前扫描。
		p.discoveryCursor = email
	}
	p.ineligibleUntil[email] = now.Add(ineligibleCacheTTL)
}

func (p *proxy) clearIneligible(email string) {
	now := p.cfg.Now()
	p.ineligibleMu.Lock()
	delete(p.ineligibleUntil, email)
	p.pruneIneligibleLocked(now)
	// 仅当池内仍有活跃受限排除记录时才设置短期优先账号；干净池不固定 preferredClean，避免覆盖 current[gemini]。
	if len(p.ineligibleUntil) > 0 && email != "" {
		p.preferredClean = email
		p.preferredCleanUntil = now.Add(ineligibleCacheTTL)
	} else {
		p.preferredClean = ""
		p.preferredCleanUntil = time.Time{}
	}
	p.discoveryCooldownUntil = time.Time{}
	p.discoveryCursor = ""
	p.ineligibleMu.Unlock()
}

type discoveryOutcome uint8

const (
	discoveryAcquired   discoveryOutcome = iota // 当前请求成为唯一发现执行者
	discoveryReadyClean                         // 其他并发发现已确认可用号，可直接命中
	discoveryCooldown                           // 其他并发发现触发饱和冷却，不再探测
	discoveryTimedOut                           // 等待其他发现超过 discoveryWaitTimeout，终止本次额外探测
	discoveryCanceled                           // 下游 ctx 已取消
)

// waitDiscovery 在已有并发发现流程进行时最多等待 discoveryWaitTimeout。
// 返回 waited=true 表示曾等待过一次并发发现，timedOut=true 表示等待超时。
func (p *proxy) waitDiscovery(ctx context.Context) (waited, timedOut bool, err error) {
	p.ineligibleMu.Lock()
	done := p.discoveryDone
	p.ineligibleMu.Unlock()
	if done == nil {
		return false, false, nil
	}
	timer := time.NewTimer(discoveryWaitTimeout)
	defer timer.Stop()
	select {
	case <-done:
		return true, false, nil
	case <-timer.C:
		return true, true, nil
	case <-ctx.Done():
		return true, false, ctx.Err()
	}
}

// acquireDiscovery 获取并发发现锁；若已有其他请求正在发现则等待并在无已确认可用号时循环接棒，
// 区分“已确认可用 / 饱和冷却 / 等待超时 / 下游取消”，避免多个等待者并发冲撞未确认候选号。
func (p *proxy) acquireDiscovery(ctx context.Context) (release func(), outcome discoveryOutcome) {
	deadline := time.NewTimer(discoveryWaitTimeout)
	defer deadline.Stop()
	for {
		p.ineligibleMu.Lock()
		done := p.discoveryDone
		if done == nil {
			ch := make(chan struct{})
			p.discoveryDone = ch
			p.ineligibleMu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					p.ineligibleMu.Lock()
					if p.discoveryDone == ch {
						p.discoveryDone = nil
					}
					close(ch)
					p.ineligibleMu.Unlock()
				})
			}, discoveryAcquired
		}
		p.ineligibleMu.Unlock()

		select {
		case <-done:
			if p.hasConfirmedClean() {
				return nil, discoveryReadyClean
			}
			if p.inDiscoveryCooldown() {
				return nil, discoveryCooldown
			}
			continue
		case <-deadline.C:
			return nil, discoveryTimedOut
		case <-ctx.Done():
			return nil, discoveryCanceled
		}
	}
}

func mergeTried(tried *[]string, extras []string) {
	for _, e := range extras {
		if e != "" && !slices.Contains(*tried, e) {
			*tried = append(*tried, e)
		}
	}
}

// negotiateLoadCodeAssistEncoding 按 RFC 9110 为上游显式协商可检查的 Accept-Encoding：
// 显式写入 Accept-Encoding 会关闭 Go Transport 的自动透明解压，从而完整保留上游原始压缩字节及
// Content-Digest/Repr-Digest/强 ETag，只在本地解压副本上做资格分类。
func negotiateLoadCodeAssistEncoding(clientVals []string) (outbound string, override bool) {
	if len(clientVals) == 0 {
		// 未声明 Accept-Encoding 时请求 identity，避免向上游拿回未声明接受的 gzip。
		return "identity", true
	}
	gzipQ, hasGzip := encodingQuality(clientVals, "gzip")
	idQ, hasID := encodingQuality(clientVals, "identity")
	starQ, hasStar := encodingQuality(clientVals, "*")

	acceptsGzip := (hasGzip && gzipQ > 0) || (!hasGzip && hasStar && starQ > 0)
	acceptsID := (hasID && idQ > 0) || (!hasID && (!hasStar || starQ > 0))
	if acceptsGzip {
		if !acceptsID {
			// 客户端显式拒绝 identity（例如 "gzip, identity;q=0" 或 "gzip, *;q=0"），
			// 不能仅写成 "gzip" 从而按 RFC 9110 重新放开 identity。
			return "gzip, identity;q=0", true
		}
		return "gzip", true
	}
	if acceptsID {
		return "identity", true
	}
	// 客户端显式拒绝 gzip 和 identity（例如只接受 br）：原样透传 Accept-Encoding，
	// 响应交由 loadCodeAssistUnknown 原样转发。
	return "", false
}

func encodingQuality(vals []string, target string) (float64, bool) {
	for _, v := range vals {
		for item := range strings.SplitSeq(v, ",") {
			item = strings.TrimSpace(item)
			if item == "" {
				continue
			}
			name, params, _ := strings.Cut(item, ";")
			if !strings.EqualFold(strings.TrimSpace(name), target) {
				continue
			}
			q := 1.0
			for p := range strings.SplitSeq(params, ";") {
				k, val, ok := strings.Cut(p, "=")
				if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
					if parsed, err := strconv.ParseFloat(strings.TrimSpace(val), 64); err == nil {
						q = parsed
					}
				}
			}
			return q, true
		}
	}
	return 0, false
}

// readBoundedBody 最多读取 limit+1 字节，用于检查体积很小的 200 JSON 响应；
// 超出 limit 时返回 oversized=true 且不关闭 resp.Body，由调用方拼接后继续流式转发。
func readBoundedBody(resp *http.Response, limit int64) (raw []byte, oversized bool, err error) {
	raw, err = io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(raw)) > limit {
		return raw, true, nil
	}
	return raw, false, nil
}

// classifyLoadCodeAssist 检查有风险兼容模式下的 200 loadCodeAssist 响应：
//   - 仅当明确存在可用资格信号（allowedTiers 含 free-tier，或无 ineligibleTiers 且具备 currentTier/cloudaicompanionProject）
//     时返回 loadCodeAssistClean；
//   - 人工验证、封禁、不兼容客户端、混合原因或缺少资格字段的未知 JSON 返回 loadCodeAssistPassthrough
//     （原样透传，绝不晋升 preferredClean 或清除冷却）；
//   - 仅当 ineligibleTiers 非空且全部条目均为无 validationUrl 的地区级原因（UNSUPPORTED_LOCATION / GEO_RESTRICTED）
//     时返回 loadCodeAssistIneligible；
//   - 对未识别/多值 Content-Encoding 或解压超过 maxErrorBody 的响应返回 loadCodeAssistUnknown；
//   - 对损坏 gzip 或非 JSON 对象/损坏 JSON 返回 loadCodeAssistMalformed。
func classifyLoadCodeAssist(raw []byte, hdr http.Header) loadCodeAssistResult {
	plain := raw
	ceVals := hdr.Values("Content-Encoding")
	switch {
	case len(ceVals) == 0:
	case len(ceVals) == 1:
		ce := strings.TrimSpace(ceVals[0])
		switch {
		case ce == "" || strings.EqualFold(ce, "identity"):
		case strings.EqualFold(ce, "gzip"):
			d, err := gunzip(raw, maxErrorBody)
			if err != nil {
				return loadCodeAssistMalformed
			}
			if len(d) > maxErrorBody {
				return loadCodeAssistUnknown
			}
			plain = d
		default:
			return loadCodeAssistUnknown
		}
	default:
		return loadCodeAssistUnknown
	}
	if firstNonJSONSpace(plain) != '{' {
		return loadCodeAssistMalformed
	}
	// 先校验是否为语法合法的 JSON 对象；合法对象若个别字段类型与预期不符，按 passthrough 原样透传，
	// 避免把带异常字段类型的合法 VALIDATION_REQUIRED / TOS_VIOLATION 误判为 malformed 并被首次 200 掩盖。
	var obj map[string]json.RawMessage
	if json.Unmarshal(plain, &obj) != nil {
		return loadCodeAssistMalformed
	}
	var allowedTiers []struct {
		ID string `json:"id"`
	}
	hasAllowedFree := false
	if rawAllowed, ok := obj["allowedTiers"]; ok && !isJSONNull(rawAllowed) {
		if json.Unmarshal(rawAllowed, &allowedTiers) != nil {
			return loadCodeAssistPassthrough
		}
		for _, t := range allowedTiers {
			if t.ID == "free-tier" {
				hasAllowedFree = true
				break
			}
		}
	}
	var ineligibleTiers []struct {
		ReasonCode    string `json:"reasonCode"`
		ValidationURL string `json:"validationUrl"`
	}
	if rawInelig, ok := obj["ineligibleTiers"]; ok && !isJSONNull(rawInelig) {
		if json.Unmarshal(rawInelig, &ineligibleTiers) != nil {
			return loadCodeAssistPassthrough
		}
	}
	for _, t := range ineligibleTiers {
		if strings.TrimSpace(t.ValidationURL) != "" {
			return loadCodeAssistPassthrough
		}
		code := strings.ToUpper(strings.TrimSpace(t.ReasonCode))
		if code != "UNSUPPORTED_LOCATION" && code != "GEO_RESTRICTED" {
			return loadCodeAssistPassthrough
		}
	}
	if hasAllowedFree {
		return loadCodeAssistClean
	}
	if len(ineligibleTiers) == 0 {
		var currentTier struct {
			ID string `json:"id"`
		}
		if rawTier, ok := obj["currentTier"]; ok && !isJSONNull(rawTier) {
			if json.Unmarshal(rawTier, &currentTier) != nil {
				return loadCodeAssistPassthrough
			}
		}
		if strings.TrimSpace(currentTier.ID) != "" || hasProjectID(obj["cloudaicompanionProject"]) {
			return loadCodeAssistClean
		}
		return loadCodeAssistPassthrough
	}
	return loadCodeAssistIneligible
}

func isJSONNull(raw json.RawMessage) bool {
	b := bytes.TrimSpace(raw)
	return len(b) == 0 || bytes.Equal(b, []byte("null"))
}

// hasProjectID 按 googleapi.projectID 同口径判断是否包含非空项目 ID（字符串或 {"id": "..."}）。
func hasProjectID(raw json.RawMessage) bool {
	if isJSONNull(raw) {
		return false
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s) != ""
	}
	var obj struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		return strings.TrimSpace(obj.ID) != ""
	}
	return false
}

func firstNonJSONSpace(b []byte) byte {
	for _, c := range b {
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			continue
		}
		return c
	}
	return 0
}

// isActionableOrUninspectable403 判断 403 响应是否属于必须原样透传的人工验证/封禁错误，
// 或因读体中断、截断、不支持/多层编码、截断 gzip 或超过 64KB 无法完整检查内容（一律保守原样透传）。
func isActionableOrUninspectable403(f *failure, decoded []byte) bool {
	if _, classified := model.ClassifyHTTP(http.StatusForbidden, string(decoded)); classified {
		return true
	}
	if f.readErr != nil || f.truncated {
		return true
	}
	ceVals := f.header.Values("Content-Encoding")
	switch {
	case len(ceVals) == 0:
		return len(f.raw) > maxReportBody
	case len(ceVals) == 1:
		ce := strings.TrimSpace(ceVals[0])
		switch {
		case ce == "" || strings.EqualFold(ce, "identity"):
			return len(f.raw) > maxReportBody
		case strings.EqualFold(ce, "gzip"):
			// 完整解压并校验上限；任何截断 gzip（即使有可读前缀）或超 64KB 都视为未完整检查。
			d, err := gunzip(f.raw, maxReportBody)
			return err != nil || len(d) > maxReportBody
		default:
			return true
		}
	default:
		return true
	}
}

type riskyCompatState struct {
	enabled         bool
	allowFallback   bool
	usedCachedSkip  bool
	directFallback  bool
	expectedPrefer  string
	hops            int
	firstIneligible *bufferedResponse
	releaseDisc     func()
	budget          *model.PickBudget
}

func (c *call) initRiskyCompat(ctx context.Context) (riskyCompatState, []string, error) {
	if !c.p.cfg.RiskyCompat || c.r.Method != http.MethodPost || c.method != "loadCodeAssist" {
		return riskyCompatState{}, nil, nil
	}
	if outAE, ok := negotiateLoadCodeAssistEncoding(c.r.Header.Values("Accept-Encoding")); ok {
		c.header.Set("Accept-Encoding", outAE)
	}
	waited, timedOut, err := c.p.waitDiscovery(ctx)
	if err != nil {
		return riskyCompatState{}, nil, err
	}
	if timedOut {
		// 等待并发发现超时：不启用缓存排除和探测提示，也不再重试，直接单次直连默认账号返回，避免无锁并发冲撞候选号。
		budgetCtx := model.WithPickBudget(ctx, maxIneligibleRetries, "", "")
		return riskyCompatState{
			enabled:        true,
			allowFallback:  false,
			directFallback: true,
			budget:         model.PickBudgetFrom(budgetCtx),
		}, nil, nil
	}
	var rel func()
	allowFallback := true
	inCooldown, cursor, prefer := c.p.discoveryHints()
	skip := c.p.cachedIneligible()
	// 若刚等待完并发发现、或缓存已有部分受限记录但尚未确认可用号且未冷却，
	// 选号前先获取发现锁（并附带探测超时），避免多个请求无锁并发探测同一个未确认候选号。
	for !inCooldown && prefer == "" && (waited || len(skip) > 0) {
		var outcome discoveryOutcome
		rel, outcome = c.p.acquireDiscovery(ctx)
		switch outcome {
		case discoveryCanceled:
			return riskyCompatState{}, nil, ctx.Err()
		case discoveryTimedOut:
			budgetCtx := model.WithPickBudget(ctx, maxIneligibleRetries, "", "")
			return riskyCompatState{
				enabled:        true,
				allowFallback:  false,
				directFallback: true,
				budget:         model.PickBudgetFrom(budgetCtx),
			}, nil, nil
		case discoveryCooldown:
			allowFallback = false
		}
		inCooldown, cursor, prefer = c.p.discoveryHints()
		skip = c.p.cachedIneligible()
		if outcome == discoveryReadyClean && prefer == "" && !inCooldown {
			// 刚唤醒期间 preferredClean 已被并发请求清除，无条件重进循环获取发现锁或读取新 prefer。
			waited = true
			continue
		}
		break
	}
	if inCooldown {
		allowFallback = false
	}
	budgetCtx := model.WithPickBudget(ctx, maxIneligibleRetries, cursor, prefer)
	st := riskyCompatState{
		enabled:        true,
		allowFallback:  allowFallback,
		usedCachedSkip: len(skip) > 0,
		expectedPrefer: prefer,
		releaseDisc:    rel,
		budget:         model.PickBudgetFrom(budgetCtx),
	}
	return st, skip, nil
}

func (rs *riskyCompatState) close() {
	if rs.releaseDisc != nil {
		rs.releaseDisc()
		rs.releaseDisc = nil
	}
}

func (rs *riskyCompatState) enterDirectFallback(tried *[]string) {
	rs.directFallback = true
	rs.allowFallback = false
	rs.expectedPrefer = ""
	rs.close()
	*tried = nil
	if rs.budget != nil {
		rs.budget.SetHints("", "")
	}
}

func (rs *riskyCompatState) canHop(try, maxTries int) bool {
	return rs.allowFallback && !rs.directFallback && rs.hops < maxIneligibleRetries && try < maxTries
}

func (rs *riskyCompatState) syncHints(p *proxy, tried *[]string) {
	mergeTried(tried, p.cachedIneligible())
	inCooldown, cursor, prefer := p.discoveryHints()
	if inCooldown {
		rs.allowFallback = false
	}
	rs.expectedPrefer = prefer
	if rs.budget != nil {
		rs.budget.SetHints(cursor, prefer)
	}
}

// ensureDiscoveryBeforeRetry 在发起下一次未确认候选号探测前集中获取发现锁并刷新缓存/提示。
// 返回 false 表示因冷却、等待超时或下游取消不应再继续重试。
func (rs *riskyCompatState) ensureDiscoveryBeforeRetry(ctx context.Context, p *proxy, tried *[]string) (proceed bool, canceled bool) {
	for {
		if rs.releaseDisc != nil {
			rs.syncHints(p, tried)
			return rs.allowFallback && !rs.directFallback, false
		}
		rel, outcome := p.acquireDiscovery(ctx)
		switch outcome {
		case discoveryCanceled:
			return false, true
		case discoveryAcquired:
			rs.releaseDisc = rel
			rs.syncHints(p, tried)
			return rs.allowFallback && !rs.directFallback, false
		case discoveryReadyClean:
			rs.syncHints(p, tried)
			if rs.expectedPrefer == "" && rs.allowFallback && !rs.directFallback {
				// 刚唤醒期间 preferredClean 已被并发请求清除，重新获取发现锁而不是无锁继续探测。
				continue
			}
			return rs.allowFallback && !rs.directFallback, false
		case discoveryCooldown, discoveryTimedOut:
			rs.allowFallback = false
			rs.syncHints(p, tried)
			return false, false
		}
		return false, false
	}
}

// attemptCtx 为持有并发发现锁期间的 Pick + 上游探测提供可撤除的超时上下文：
// 正常探测受 discoveryProbeTimeout 限制；若转为流式透传（oversized），调用 disarm() 即可撤除定时器，
// 防止 15 秒后误截断已提交 200 的合法长流，同时保留下游 ctx 取消传递。
func (rs *riskyCompatState) attemptCtx(ctx context.Context) (attemptCtx context.Context, disarm func(), cancel func()) {
	if rs.releaseDisc == nil {
		return ctx, func() {}, func() {}
	}
	cctx, cancelFn := context.WithCancel(ctx)
	timer := time.AfterFunc(discoveryProbeTimeout, cancelFn)
	return cctx, func() { timer.Stop() }, func() {
		timer.Stop()
		cancelFn()
	}
}

type risky200Action uint8

const (
	risky200Stream   risky200Action = iota // 超出检查上限，拼接前缀后走原流式透传
	risky200Done                           // 已处理并写回下游（或下游断开）
	risky200Continue                       // 消耗一次发现额度并换号重试
)

// handleLoadCodeAssist200 在有风险兼容模式下检查 POST loadCodeAssist 的 200 响应。
func (c *call) handleLoadCodeAssist200(
	ctx context.Context,
	attemptCtx context.Context,
	disarmAttempt func(),
	w http.ResponseWriter,
	rs *riskyCompatState,
	resp *http.Response,
	a model.Attempt,
	start time.Time,
	try int,
	netErrs *int,
	tried *[]string,
) risky200Action {
	writeBuffered := func(b *bufferedResponse) {
		// 写回下游前先释放发现锁，避免慢客户端阻塞其他并发 loadCodeAssist 请求。
		rs.close()
		if err := b.writeTo(w); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
	var stopRead func() bool
	if rs.releaseDisc != nil {
		stopRead = context.AfterFunc(attemptCtx, func() { resp.Body.Close() })
	}
	raw, oversized, rerr := readBoundedBody(resp, maxErrorBody)
	if stopRead != nil && !stopRead() && rerr == nil && attemptCtx.Err() != nil {
		rerr = attemptCtx.Err()
	}
	a.Duration = time.Since(start)
	if rerr != nil {
		resp.Body.Close()
		if ctx.Err() != nil {
			a.Err = "下游已断开"
			c.logAttempt(a)
			return risky200Done
		}
		probeTimedOut := attemptCtx.Err() != nil
		c.p.clearPreferredClean(a.Email)
		a.Status = 0
		a.Err = rerr.Error()
		c.logAttempt(a)
		*netErrs++
		switchAccount := c.report(ctx, a)
		if rs.firstIneligible == nil {
			rs.close()
			writeError(w, http.StatusBadGateway, "UNAVAILABLE", "agy-rotate: 上游响应读取不完整")
			return risky200Done
		}
		if probeTimedOut {
			rs.allowFallback = false
			writeBuffered(rs.firstIneligible)
			return risky200Done
		}
		if switchAccount && *netErrs <= maxNetRetries && rs.canHop(try, c.p.cfg.MaxTries) {
			proceed, canceled := rs.ensureDiscoveryBeforeRetry(ctx, c.p, tried)
			if canceled {
				return risky200Done
			}
			if proceed && rs.canHop(try, c.p.cfg.MaxTries) {
				rs.hops++
				mergeTried(tried, []string{a.Email})
				return risky200Continue
			}
		}
		writeBuffered(rs.firstIneligible)
		return risky200Done
	}
	if oversized {
		// 超过检查上限的 200 响应不丢弃：撤除发现定时器并释放发现锁后，拼回前缀走流式透传。
		disarmAttempt()
		rs.close()
		resp.Body = struct {
			io.Reader
			io.Closer
		}{io.MultiReader(bytes.NewReader(raw), resp.Body), resp.Body}
		return risky200Stream
	}

	resp.Body.Close()
	buffered := &bufferedResponse{status: resp.StatusCode, header: resp.Header.Clone(), raw: raw}
	switch classifyLoadCodeAssist(raw, resp.Header) {
	case loadCodeAssistClean:
		c.p.clearIneligible(a.Email)
	case loadCodeAssistPassthrough:
		// 人工验证/封禁/未知字段：原样透传，清除该号已失效的 preferredClean，但不清除受限缓存或冷却。
		c.p.clearPreferredClean(a.Email)
	case loadCodeAssistUnknown:
		// 无法检查的编码或解压超限：原样透传，不清除缓存、preferredClean 或冷却。
	case loadCodeAssistIneligible:
		c.p.markIneligible(a.Email)
		if rs.firstIneligible == nil {
			rs.firstIneligible = buffered
		}
		if c.p.inDiscoveryCooldown() {
			rs.allowFallback = false
		}
		if rs.canHop(try, c.p.cfg.MaxTries) {
			proceed, canceled := rs.ensureDiscoveryBeforeRetry(ctx, c.p, tried)
			if canceled {
				a.Err = "下游已断开"
				c.logAttempt(a)
				return risky200Done
			}
			if proceed && rs.canHop(try, c.p.cfg.MaxTries) {
				rs.hops++
				c.logAttempt(a, "note", "有风险兼容模式：loadCodeAssist 地区受限，复用池内其他凭据")
				c.report(ctx, a)
				mergeTried(tried, []string{a.Email})
				return risky200Continue
			}
		}
		// 达到发现上限、进入冷却或等待超时：保留首次地区受限响应。
		c.logAttempt(a)
		c.report(ctx, a)
		writeBuffered(rs.firstIneligible)
		return risky200Done
	case loadCodeAssistMalformed:
		if rs.firstIneligible != nil {
			a.Err = "loadCodeAssist 重试响应损坏"
			c.logAttempt(a)
			c.report(ctx, a)
			if rs.canHop(try, c.p.cfg.MaxTries) {
				proceed, canceled := rs.ensureDiscoveryBeforeRetry(ctx, c.p, tried)
				if canceled {
					return risky200Done
				}
				if proceed && rs.canHop(try, c.p.cfg.MaxTries) {
					rs.hops++
					mergeTried(tried, []string{a.Email})
					return risky200Continue
				}
			}
			writeBuffered(rs.firstIneligible)
			return risky200Done
		}
	}

	rs.close()
	werr := buffered.writeTo(w)
	a.Duration = time.Since(start)
	if werr != nil {
		a.Err = werr.Error()
	}
	c.logAttempt(a)
	c.report(ctx, a)
	if werr != nil {
		panic(http.ErrAbortHandler)
	}
	return risky200Done
}
