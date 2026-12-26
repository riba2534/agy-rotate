package gateway

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// AdminRegistry 是管理后台所需的机器和会话读写接口。
type AdminRegistry interface {
	ListMachines(context.Context) ([]model.Machine, error)
	SetMachineEnabled(context.Context, string, bool) error
	DeleteMachine(context.Context, string) error
	ListGatewaySessions(context.Context, bool) ([]model.GatewaySession, error)
	ReleaseGatewaySession(context.Context, string, string, model.Group, time.Time) error
}

// SessionReleaser 释放内存里的会话租约，*lease.Scheduler 已实现。
type SessionReleaser interface {
	Release(machineID, sessionID string, group model.Group)
	ReleaseMachine(machineID string)
}

// AdminConfig 由 web.Config.GatewayAdmin 注入。它不负责认证，外层 web 负责认证和 CSRF。
type AdminConfig struct {
	Registry AdminRegistry
	Settings SettingsStore
	Sessions SessionReleaser
}

func AdminHandler(cfg AdminConfig) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/admin/machines", func(w http.ResponseWriter, r *http.Request) {
		if cfg.Registry == nil {
			writeAdminError(w, http.StatusNotImplemented, "machine registry unavailable")
			return
		}
		items, err := cfg.Registry.ListMachines(r.Context())
		writeAdminJSON(w, items, err)
	})
	mux.HandleFunc("POST /api/admin/machines/{id}/enabled", func(w http.ResponseWriter, r *http.Request) {
		if cfg.Registry == nil {
			writeAdminError(w, http.StatusNotImplemented, "machine registry unavailable")
			return
		}
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&body); err != nil || body.Enabled == nil {
			writeAdminError(w, http.StatusBadRequest, "enabled is required")
			return
		}
		err := cfg.Registry.SetMachineEnabled(r.Context(), r.PathValue("id"), *body.Enabled)
		writeAdminJSON(w, map[string]bool{"ok": err == nil}, err)
	})
	mux.HandleFunc("DELETE /api/admin/machines/{id}", func(w http.ResponseWriter, r *http.Request) {
		if cfg.Registry == nil {
			writeAdminError(w, http.StatusNotImplemented, "machine registry unavailable")
			return
		}
		id := r.PathValue("id")
		err := cfg.Registry.DeleteMachine(r.Context(), id)
		if (err == nil || errors.Is(err, model.ErrNotFound)) && cfg.Sessions != nil {
			cfg.Sessions.ReleaseMachine(id)
		}
		writeAdminJSON(w, map[string]bool{"ok": err == nil}, err)
	})
	mux.HandleFunc("GET /api/admin/sessions", func(w http.ResponseWriter, r *http.Request) {
		if cfg.Registry == nil {
			writeAdminError(w, http.StatusNotImplemented, "session registry unavailable")
			return
		}
		items, err := cfg.Registry.ListGatewaySessions(r.Context(), false)
		writeAdminJSON(w, items, err)
	})
	mux.HandleFunc("POST /api/admin/sessions/release", func(w http.ResponseWriter, r *http.Request) {
		if cfg.Registry == nil {
			writeAdminError(w, http.StatusNotImplemented, "session registry unavailable")
			return
		}
		var body struct {
			MachineID string      `json:"machine_id"`
			SessionID string      `json:"session_id"`
			Group     model.Group `json:"group"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&body); err != nil || body.MachineID == "" || body.SessionID == "" || body.Group == "" {
			writeAdminError(w, http.StatusBadRequest, "machine_id, session_id and group are required")
			return
		}
		// 调度只看内存里的租约，只改数据库的话下次请求仍会用原账号。
		if cfg.Sessions != nil {
			cfg.Sessions.Release(body.MachineID, body.SessionID, body.Group)
		}
		err := cfg.Registry.ReleaseGatewaySession(r.Context(), body.MachineID, body.SessionID, body.Group, time.Now().UTC())
		writeAdminJSON(w, map[string]bool{"ok": err == nil}, err)
	})
	mux.HandleFunc("POST /api/admin/bootstrap", func(w http.ResponseWriter, r *http.Request) {
		if cfg.Settings == nil {
			writeAdminError(w, http.StatusNotImplemented, "settings unavailable")
			return
		}
		token, err := newBootstrapToken()
		if err == nil {
			err = cfg.Settings.SetSetting(r.Context(), "gateway.bootstrap_token", token)
		}
		if err != nil {
			writeAdminError(w, http.StatusInternalServerError, "could not create bootstrap token")
			return
		}
		writeAdminJSON(w, map[string]string{"token": token}, nil)
	})
	return mux
}

func newBootstrapToken() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return "agy_bootstrap_" + base64.RawURLEncoding.EncodeToString(b), nil
}

// NewBootstrapToken 生成一次性机器注册 token。调用方只应展示一次。
func NewBootstrapToken() (string, error) { return newBootstrapToken() }

func writeAdminJSON(w http.ResponseWriter, value any, err error) {
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, model.ErrNotFound) {
			status = http.StatusNotFound
		}
		writeAdminError(w, status, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(value)
}

func writeAdminError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": strings.TrimSpace(msg)})
}
