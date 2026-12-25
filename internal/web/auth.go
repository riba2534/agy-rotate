package web

import (
	"net/http"
	"strings"

	"github.com/riba2534/agy-rotate/internal/auth"
)

func (s *server) loginPage(w http.ResponseWriter, r *http.Request) {
	if s.cfg.AdminAuth != nil && s.cfg.AdminAuth.Authorized(r) {
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}
	s.renderPage(w, http.StatusOK, "login.html", nil)
}

func (s *server) authLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Password string `json:"password"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	if s.cfg.AdminAuth == nil {
		writeError(w, http.StatusUnauthorized, "密码错误或登录暂时被限速")
		return
	}
	csrf, ok := s.cfg.AdminAuth.Login(w, r, body.Password)
	if !ok {
		writeError(w, http.StatusUnauthorized, "密码错误或登录暂时被限速")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "csrf": csrf})
}

func (s *server) authLogout(w http.ResponseWriter, r *http.Request) {
	s.cfg.AdminAuth.Logout(w, r)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *server) authMe(w http.ResponseWriter, r *http.Request) {
	if s.cfg.AdminAuth == nil {
		writeError(w, http.StatusUnauthorized, "未登录")
		return
	}
	csrf := s.cfg.AdminAuth.CSRFToken(r)
	if csrf == "" {
		writeError(w, http.StatusUnauthorized, "未登录")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "csrf": csrf})
}

func authManagerFromPassword(password string) (*auth.Manager, error) {
	if strings.TrimSpace(password) == "" {
		return nil, nil
	}
	h, err := auth.HashPassword(password)
	if err != nil {
		return nil, err
	}
	return auth.New(h)
}
