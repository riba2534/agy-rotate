package web

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	loginTTL     = 15 * time.Minute // 一次“添加账号”从生成链接到看完结果的有效期
	loginTimeout = 2 * time.Minute  // 回调里换令牌 + AddAccount 的总超时
)

// loginSession 是一次“添加账号”的授权会话，按 state 保存在内存里。
type loginSession struct {
	verifier string
	note     string
	expires  time.Time
	used     bool // 回调已经来过，同一个 state 不能再用
	status   loginStatus
}

// loginStatus 是 GET /api/login/{state} 的返回。
type loginStatus struct {
	Done    bool               `json:"done"`
	Error   string             `json:"error,omitempty"`
	Account *model.AccountView `json:"account,omitempty"`
}

// pruneLoginsLocked 删除过期的授权会话，调用方需持有 loginMu。
func (s *server) pruneLoginsLocked() {
	now := s.now()
	for k, sess := range s.logins {
		if !now.Before(sess.expires) {
			delete(s.logins, k)
		}
	}
}

func (s *server) startLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Hint string `json:"hint"`
		Note string `json:"note"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	state, verifier := randomString(24), randomString(32)
	s.loginMu.Lock()
	s.pruneLoginsLocked()
	s.logins[state] = &loginSession{
		verifier: verifier,
		note:     strings.TrimSpace(body.Note),
		expires:  s.now().Add(loginTTL),
	}
	s.loginMu.Unlock()
	authURL := s.cfg.OAuth.AuthCodeURL(state, verifier, s.redirectURI, strings.TrimSpace(body.Hint))
	writeJSON(w, http.StatusOK, map[string]string{"url": authURL, "state": state})
}

func (s *server) loginStatus(w http.ResponseWriter, r *http.Request) {
	s.loginMu.Lock()
	s.pruneLoginsLocked()
	sess := s.logins[r.PathValue("state")]
	var st loginStatus
	if sess != nil {
		st = sess.status
	}
	s.loginMu.Unlock()
	if sess == nil {
		writeError(w, http.StatusNotFound, "授权会话不存在或已过期")
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *server) oauthCallback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	state := q.Get("state")

	// 先在锁内把会话标记为已用，并发的重复回调只有一个能继续。
	s.loginMu.Lock()
	s.pruneLoginsLocked()
	sess := s.logins[state]
	ok := sess != nil && !sess.used
	var claimed loginSession
	if ok {
		sess.used = true
		claimed = *sess
	}
	s.loginMu.Unlock()
	if !ok {
		s.resultPage(w, http.StatusBadRequest, "授权链接无效、已过期或已经用过，请回到看板重新添加账号。", nil)
		return
	}

	view, status, err := s.completeLogin(r, claimed, q)
	st := loginStatus{Done: true}
	if err != nil {
		st.Error = err.Error()
		s.log.Warn("web: 添加账号失败", "err", err)
	} else {
		st.Account = &view
		s.log.Info("web: 已添加账号", "email", view.Email)
	}
	s.loginMu.Lock()
	sess.status = st
	sess.expires = s.now().Add(loginTTL) // 结果再保留一个周期，供看板轮询
	s.logins[state] = sess               // 换令牌期间会话可能刚好过期被清理
	s.loginMu.Unlock()
	s.resultPage(w, status, st.Error, st.Account)
}

// completeLogin 处理回调参数：用授权码换令牌并加入账号池。返回结果页的状态码。
func (s *server) completeLogin(r *http.Request, sess loginSession, q url.Values) (model.AccountView, int, error) {
	if e := q.Get("error"); e != "" {
		if e == "access_denied" {
			return model.AccountView{}, http.StatusBadRequest, errors.New("已取消授权")
		}
		return model.AccountView{}, http.StatusBadRequest, fmt.Errorf("Google 授权失败：%s", e)
	}
	code := q.Get("code")
	if code == "" {
		return model.AccountView{}, http.StatusBadRequest, errors.New("回调里没有授权码")
	}
	// 授权码只能用一次：浏览器关掉回调页也要把流程走完。
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), loginTimeout)
	defer cancel()
	tok, err := s.cfg.OAuth.Exchange(ctx, code, sess.verifier, s.redirectURI)
	if err != nil {
		return model.AccountView{}, http.StatusBadGateway, fmt.Errorf("换取令牌失败：%w", err)
	}
	view, err := s.cfg.Ctl.AddAccount(ctx, tok, sess.note)
	if err != nil {
		return model.AccountView{}, http.StatusInternalServerError, fmt.Errorf("加入账号池失败：%w", err)
	}
	return view, http.StatusOK, nil
}

// statusNames 是账号状态的中文名，与前端保持一致。
var statusNames = map[model.Status]string{
	model.StatusActive:             "可用",
	model.StatusValidationRequired: "需验证",
	model.StatusTOSSuspended:       "已停用",
	model.StatusReauthRequired:     "需重新授权",
	model.StatusError:              "检查失败",
}

// resultPage 渲染回调结果页：errMsg 非空表示失败，否则展示新加入的账号。
func (s *server) resultPage(w http.ResponseWriter, status int, errMsg string, acc *model.AccountView) {
	data := struct {
		Error  string
		Email  string
		Status string
		Detail string
	}{Error: errMsg}
	if acc != nil {
		data.Email, data.Status, data.Detail = acc.Email, statusNames[acc.Status], acc.StatusDetail
		if data.Status == "" {
			data.Status = string(acc.Status)
		}
	}
	s.renderPage(w, status, "result.html", data)
}

// randomString 返回 n 个随机字节的 base64url 编码（无填充）。
func randomString(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
