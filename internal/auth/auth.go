// Package auth 提供管理员登录、cookie 会话和 CSRF token。
package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	cookieName = "agy_rotate_session"
	csrfName   = "agy_rotate_csrf"
	hashPrefix = "pbkdf2-sha256"
	iterations = 120000
	saltBytes  = 16
	keyBytes   = 32
	sessionTTL = 12 * time.Hour
)

type session struct {
	csrf              string
	expires, lastSeen time.Time
}
type attempt struct {
	count int
	until time.Time
}
type Manager struct {
	mu           sync.Mutex
	passwordHash string
	sessions     map[string]session
	attempts     map[string]attempt
	now          func() time.Time
	TTL          time.Duration
	CookieSecure bool
}

func New(passwordHash string) (*Manager, error) {
	if strings.TrimSpace(passwordHash) == "" {
		return nil, fmt.Errorf("管理员密码哈希为空")
	}
	if !strings.HasPrefix(passwordHash, hashPrefix+"$") {
		return nil, fmt.Errorf("不支持的管理员密码哈希格式")
	}
	return &Manager{passwordHash: passwordHash, sessions: map[string]session{}, attempts: map[string]attempt{}, now: time.Now, TTL: sessionTTL}, nil
}
func HashPassword(password string) (string, error) {
	if password == "" {
		return "", fmt.Errorf("密码不能为空")
	}
	salt := make([]byte, saltBytes)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	return fmt.Sprintf("%s$%d$%s$%s", hashPrefix, iterations, enc(salt), enc(pbkdf2([]byte(password), salt, iterations, keyBytes))), nil
}
func (m *Manager) CheckPassword(password string) bool {
	parts := strings.Split(m.passwordHash, "$")
	if len(parts) != 4 || parts[0] != hashPrefix {
		return false
	}
	var n int
	if _, err := fmt.Sscanf(parts[1], "%d", &n); err != nil || n < 10000 || n > 10000000 {
		return false
	}
	salt, e1 := base64.RawURLEncoding.DecodeString(parts[2])
	want, e2 := base64.RawURLEncoding.DecodeString(parts[3])
	if e1 != nil || e2 != nil || len(want) == 0 {
		return false
	}
	return subtle.ConstantTimeCompare(pbkdf2([]byte(password), salt, n, len(want)), want) == 1
}
func (m *Manager) Login(w http.ResponseWriter, r *http.Request, password string) bool {
	ip := clientIP(r)
	m.mu.Lock()
	now := m.now()
	a := m.attempts[ip]
	if now.Before(a.until) {
		m.mu.Unlock()
		return false
	}
	ok := m.CheckPassword(password)
	if !ok {
		a.count++
		if a.count >= 5 {
			a.until = now.Add(time.Minute)
			a.count = 0
		}
		m.attempts[ip] = a
		m.mu.Unlock()
		return false
	}
	delete(m.attempts, ip)
	sid, csrf := randomToken(32), randomToken(32)
	ttl := m.TTL
	if ttl <= 0 {
		ttl = sessionTTL
	}
	m.sessions[sid] = session{csrf: csrf, expires: now.Add(ttl), lastSeen: now}
	m.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: sid, Path: "/", HttpOnly: true, Secure: m.CookieSecure, SameSite: http.SameSiteLaxMode, Expires: now.Add(ttl), MaxAge: int(ttl.Seconds())})
	http.SetCookie(w, &http.Cookie{Name: csrfName, Value: csrf, Path: "/", Secure: m.CookieSecure, SameSite: http.SameSiteLaxMode, Expires: now.Add(ttl), MaxAge: int(ttl.Seconds())})
	return true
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
	if h, _, ok := strings.Cut(r.RemoteAddr, ":"); ok {
		return h
	}
	return r.RemoteAddr
}
func randomToken(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
func enc(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
func pbkdf2(password, salt []byte, iter, keyLen int) []byte {
	out := make([]byte, 0, keyLen)
	for block := 1; len(out) < keyLen; block++ {
		mac := hmac.New(sha256.New, password)
		mac.Write(salt)
		mac.Write([]byte{byte(block >> 24), byte(block >> 16), byte(block >> 8), byte(block)})
		u := mac.Sum(nil)
		t := append([]byte(nil), u...)
		for i := 1; i < iter; i++ {
			mac = hmac.New(sha256.New, password)
			mac.Write(u)
			u = mac.Sum(nil)
			for j := range t {
				t[j] ^= u[j]
			}
		}
		out = append(out, t...)
	}
	return out[:keyLen]
}
