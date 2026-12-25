// Package auth 提供管理员登录、cookie 会话和 CSRF token。
package auth

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	cookieName    = "agy_rotate_session"
	csrfName      = "agy_rotate_csrf"
	hashPrefix    = "pbkdf2-sha256"
	iterations    = 120000
	minIterations = 10000
	maxIterations = 10000000
	saltBytes     = 16
	keyBytes      = 32
	sessionTTL    = 12 * time.Hour
	attemptLimit  = 5
	attemptLock   = time.Minute
	attemptWindow = 10 * time.Minute // 距上次失败（lastFail）的不活跃衰减窗口
	pruneInterval = time.Minute
	maxVerifying  = 4 // 同时计算 PBKDF2 的登录请求上限
)

type session struct {
	csrf              string
	expires, lastSeen time.Time
}
type attempt struct {
	count    int
	lastFail time.Time
	until    time.Time
}
type Manager struct {
	// iter、salt、hash 在 New 中一次性严格解析且之后只读，CheckPassword 无需持锁。
	iter int
	salt []byte
	hash []byte

	verifying     chan struct{} // 容量为 maxVerifying 的名额
	mu            sync.Mutex
	sessions      map[string]session
	attempts      map[string]attempt
	nextPrune     time.Time
	now           func() time.Time
	checkPassword func(string) bool // 测试注入，默认调用 CheckPassword
	TTL           time.Duration
	CookieSecure  bool
}

func New(passwordHash string) (*Manager, error) {
	iter, salt, hash, err := parsePasswordHash(passwordHash)
	if err != nil {
		return nil, err
	}
	return &Manager{
		iter:      iter,
		salt:      salt,
		hash:      hash,
		verifying: make(chan struct{}, maxVerifying),
		sessions:  map[string]session{},
		attempts:  map[string]attempt{},
		now:       time.Now,
		TTL:       sessionTTL,
	}, nil
}

func parsePasswordHash(passwordHash string) (int, []byte, []byte, error) {
	trimmed := strings.TrimSpace(passwordHash)
	if trimmed == "" {
		return 0, nil, nil, fmt.Errorf("管理员密码哈希为空")
	}
	parts := strings.Split(trimmed, "$")
	if parts[0] != hashPrefix {
		return 0, nil, nil, fmt.Errorf("不支持的管理员密码哈希格式")
	}
	if len(parts) != 4 {
		return 0, nil, nil, fmt.Errorf("管理员密码哈希格式无效，应为 %s$<iter>$<salt>$<hash>", hashPrefix)
	}
	n, err := strconv.ParseUint(parts[1], 10, 32)
	if err != nil {
		return 0, nil, nil, fmt.Errorf("管理员密码哈希迭代次数无效: %q", parts[1])
	}
	iter := int(n)
	if iter < minIterations || iter > maxIterations {
		return 0, nil, nil, fmt.Errorf("管理员密码哈希迭代次数超出范围 [%d, %d]: %d", minIterations, maxIterations, iter)
	}
	salt, err := decodeBase64Part(parts[2])
	if err != nil {
		return 0, nil, nil, fmt.Errorf("管理员密码哈希 salt 无效: %w", err)
	}
	hash, err := decodeBase64Part(parts[3])
	if err != nil {
		return 0, nil, nil, fmt.Errorf("管理员密码哈希摘要无效: %w", err)
	}
	return iter, salt, hash, nil
}

func decodeBase64Part(s string) ([]byte, error) {
	if s == "" || strings.ContainsAny(s, "\r\n") {
		return nil, fmt.Errorf("编码为空或包含换行")
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil || len(b) == 0 {
		return nil, fmt.Errorf("非法的 base64url 编码")
	}
	return b, nil
}

func HashPassword(password string) (string, error) {
	if password == "" {
		return "", fmt.Errorf("密码不能为空")
	}
	salt := make([]byte, saltBytes)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	dk, err := pbkdf2.Key(sha256.New, password, salt, iterations, keyBytes)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s$%d$%s$%s", hashPrefix, iterations, enc(salt), enc(dk)), nil
}

func (m *Manager) CheckPassword(password string) bool {
	if m == nil || m.iter < minIterations || m.iter > maxIterations || len(m.salt) == 0 || len(m.hash) == 0 {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, password, m.salt, m.iter, len(m.hash))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(got, m.hash) == 1
}

func (m *Manager) verifyPassword(password string) bool {
	if m.checkPassword != nil {
		return m.checkPassword(password)
	}
	return m.CheckPassword(password)
}

func (m *Manager) Login(w http.ResponseWriter, r *http.Request, password string) (string, bool) {
	ip := clientIP(r)
	if m.locked(ip) {
		return "", false
	}
	// 校验不持有 m.mu，但要限制同时计算的数量，避免并发登录占满 CPU。
	// 名额保留到失败计数落账；排队期间该地址可能已被锁定，计算前再查一次。
	select {
	case m.verifying <- struct{}{}:
		defer func() { <-m.verifying }()
	case <-r.Context().Done():
		return "", false
	}
	if m.locked(ip) {
		return "", false
	}
	ok := m.verifyPassword(password)

	oldSID := ""
	if ok {
		if c, err := r.Cookie(cookieName); err == nil {
			oldSID = c.Value
		}
	}

	m.mu.Lock()
	now := m.now()
	m.pruneLocked(now)
	a := m.attempts[ip]
	if now.Before(a.until) {
		m.mu.Unlock()
		return "", false
	}
	if !ok {
		if attemptExpired(a, now) {
			a = attempt{}
		}
		a.count++
		a.lastFail = now
		if a.count >= attemptLimit {
			a.until = now.Add(attemptLock)
			a.count = 0
		}
		m.attempts[ip] = a
		m.mu.Unlock()
		return "", false
	}
	delete(m.attempts, ip)
	if oldSID != "" {
		delete(m.sessions, oldSID)
	}
	sid, csrf := randomToken(32), randomToken(32)
	ttl := m.TTL
	if ttl <= 0 {
		ttl = sessionTTL
	}
	expires := now.Add(ttl)
	secure := m.CookieSecure
	m.sessions[sid] = session{csrf: csrf, expires: expires, lastSeen: now}
	m.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: sid, Path: "/", HttpOnly: true, Secure: secure, SameSite: http.SameSiteLaxMode, Expires: expires, MaxAge: int(ttl.Seconds())})
	http.SetCookie(w, &http.Cookie{Name: csrfName, Value: csrf, Path: "/", Secure: secure, SameSite: http.SameSiteLaxMode, Expires: expires, MaxAge: int(ttl.Seconds())})
	return csrf, true
}

func (m *Manager) locked(ip string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.now().Before(m.attempts[ip].until)
}

// attemptExpired 判断单条失败记录是否已过锁定期且可清理：
// 锁定期已结束且无未决计数，或距上次失败（lastFail）的不活跃时间已超过 attemptWindow。
func attemptExpired(a attempt, now time.Time) bool {
	return !now.Before(a.until) && (a.count == 0 || a.lastFail.IsZero() || now.Sub(a.lastFail) > attemptWindow)
}

func (m *Manager) pruneLocked(now time.Time) {
	if !m.nextPrune.IsZero() && now.Before(m.nextPrune) {
		return
	}
	for sid, s := range m.sessions {
		if now.After(s.expires) {
			delete(m.sessions, sid)
		}
	}
	for ip, a := range m.attempts {
		if attemptExpired(a, now) {
			delete(m.attempts, ip)
		}
	}
	m.nextPrune = now.Add(pruneInterval)
}

func (m *Manager) Logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(cookieName); err == nil {
		m.mu.Lock()
		delete(m.sessions, c.Value)
		m.mu.Unlock()
	}
	for _, n := range []string{cookieName, csrfName} {
		http.SetCookie(w, &http.Cookie{Name: n, Value: "", Path: "/", HttpOnly: n == cookieName, Secure: m.CookieSecure, SameSite: http.SameSiteLaxMode, MaxAge: -1})
	}
}
func (m *Manager) Authorized(r *http.Request) bool { _, ok := m.session(r); return ok }
func (m *Manager) CSRFOK(r *http.Request) bool {
	s, ok := m.session(r)
	if !ok {
		return false
	}
	supplied := strings.TrimSpace(r.Header.Get("X-Agy-CSRF"))
	if supplied == "" {
		supplied = strings.TrimSpace(r.Header.Get("X-Agy-Rotate-CSRF"))
	}
	// CSRF 必须通过自定义头提交。浏览器会自动带 cookie，不能把 cookie
	// 本身作为校验值，否则跨站请求可以借用登录会话。
	return supplied != "" && hmac.Equal([]byte(s.csrf), []byte(supplied))
}
func (m *Manager) CSRFToken(r *http.Request) string {
	s, ok := m.session(r)
	if !ok {
		return ""
	}
	return s.csrf
}
func (m *Manager) session(r *http.Request) (session, bool) {
	c, err := r.Cookie(cookieName)
	if err != nil || c.Value == "" {
		return session{}, false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[c.Value]
	if !ok {
		return session{}, false
	}
	now := m.now()
	if now.After(s.expires) {
		delete(m.sessions, c.Value)
		return session{}, false
	}
	s.lastSeen = now
	m.sessions[c.Value] = s
	return s, true
}
func clientIP(r *http.Request) string {
	addr := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(addr); err == nil {
		return h
	}
	if strings.HasPrefix(addr, "[") && strings.HasSuffix(addr, "]") {
		return addr[1 : len(addr)-1]
	}
	return addr
}
func randomToken(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
func enc(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
