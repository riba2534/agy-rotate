package gateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

type fakeRotator struct{}

func (fakeRotator) Pick(context.Context, model.Group, []string) (model.Lease, error) {
	return model.Lease{Email: "a@example.com", AccessToken: "token", Project: "project"}, nil
}
func (fakeRotator) Token(context.Context, string, bool) (string, error) { return "token", nil }
func (fakeRotator) Report(context.Context, model.Attempt) bool          { return false }

type fakeMachines struct {
	byHash  map[string]model.Machine
	created []model.Machine
	touched int
}

func (f *fakeMachines) CreateMachine(_ context.Context, m model.Machine) error {
	f.created = append(f.created, m)
	f.byHash[m.TokenHash] = m
	return nil
}
func (f *fakeMachines) GetMachineByTokenHash(_ context.Context, h string) (model.Machine, error) {
	m, ok := f.byHash[h]
	if !ok {
		return model.Machine{}, model.ErrNotFound
	}
	return m, nil
}
func (f *fakeMachines) TouchMachine(_ context.Context, id, ip, version string, at time.Time) error {
	f.touched++
	return nil
}

func newTestGateway(t *testing.T) (*Gateway, *fakeMachines) {
	t.Helper()
	machines := &fakeMachines{byHash: map[string]model.Machine{}}
	g, err := New(Config{Rotator: fakeRotator{}, Machines: machines, BootstrapToken: "bootstrap", PublicEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	return g, machines
}

func TestHealth(t *testing.T) {
	g, _ := newTestGateway(t)
	rr := httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/gateway/v1/health", nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"ok":true`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
}

func TestRegisterAndAuthenticate(t *testing.T) {
	g, machines := newTestGateway(t)
	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/gateway/v1/register", strings.NewReader(`{"token":"bootstrap","name":"laptop"}`))
	g.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
	if len(machines.created) != 1 || machines.created[0].Name != "laptop" {
		t.Fatalf("machines=%+v", machines.created)
	}
	if machines.created[0].TokenHash == "" {
		t.Fatal("missing token hash")
	}
	rr = httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/gateway/v1/register", strings.NewReader(`{"token":"bad"}`)))
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("bad token status=%d", rr.Code)
	}
}

func TestForwardRejectsInvalidTargetBeforeReadingBody(t *testing.T) {
	g, machines := newTestGateway(t)
	// 注册一个合法机器，返回 token 的哈希只在测试中生成。
	token := machinePrefix + "test-token"
	m := model.Machine{ID: "m1", Enabled: true, TokenHash: MachineTokenHash(token)}
	machines.byHash[m.TokenHash] = m
	req := httptest.NewRequest(http.MethodPost, "/gateway/v1/forward", strings.NewReader("bad"))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Agy-Session", "s1")
	req.Header.Set("X-Agy-Target-Host", "evil.example")
	req.Header.Set("X-Agy-Target-Path", "/x")
	rr := httptest.NewRecorder()
	g.Handler().ServeHTTP(rr, req)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
	}
	if machines.touched != 0 {
		t.Fatalf("invalid target touched machine")
	}
}
