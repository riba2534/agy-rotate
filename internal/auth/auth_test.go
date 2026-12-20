package auth

import (
	"net/http/httptest"
	"testing"
)

func TestPasswordAndLogin(t *testing.T) {
	h, err := HashPassword("secret-password")
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(h)
	if err != nil {
		t.Fatal(err)
	}
	if !m.CheckPassword("secret-password") || m.CheckPassword("wrong") {
		t.Fatal("password check")
	}
	r := httptest.NewRequest("POST", "/api/auth/login", nil)
	r.RemoteAddr = "127.0.0.1:1000"
	w := httptest.NewRecorder()
	if !m.Login(w, r, "secret-password") {
		t.Fatal("login failed")
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 2 {
		t.Fatalf("cookies = %d", len(cookies))
	}
	r.AddCookie(cookies[0])
	r.AddCookie(cookies[1])
	if !m.Authorized(r) {
		t.Fatal("not authorized")
	}
	r.Header.Set("X-Agy-CSRF", cookies[1].Value)
	if !m.CSRFOK(r) {
		t.Fatal("csrf failed")
	}
}
