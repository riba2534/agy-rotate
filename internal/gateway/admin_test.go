package gateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/riba2534/agy-rotate/internal/lease"
	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/store"
)

// sequenceRotator 每次 Pick 给出下一个账号，LeaseFor 返回指定账号。
type sequenceRotator struct {
	fakeRotator
	emails []string
}

func (r *sequenceRotator) Pick(context.Context, model.Group, []string) (model.Lease, error) {
	email := r.emails[0]
	r.emails = r.emails[1:]
	return model.Lease{Email: email, AccessToken: "token", Project: "project"}, nil
}

func (r *sequenceRotator) LeaseFor(_ context.Context, email string, _ model.Group) (model.Lease, error) {
	return model.Lease{Email: email, AccessToken: "token", Project: "project"}, nil
}

func TestAdminReleaseClearsActiveLease(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	rot := &sequenceRotator{emails: []string{"a@example.com", "b@example.com"}}
	sessions, err := lease.New(lease.Config{Base: rot, Accounts: rot, Store: st})
	if err != nil {
		t.Fatal(err)
	}
	ctx := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s1"})
	pick := func(want string) {
		t.Helper()
		l, err := sessions.Pick(ctx, model.GroupGemini, nil)
		if err != nil {
			t.Fatal(err)
		}
		if l.Email != want {
			t.Fatalf("选中 %s，应为 %s", l.Email, want)
		}
	}
	active := func(want int) {
		t.Helper()
		items, err := st.ListGatewaySessions(context.Background(), false)
		if err != nil {
			t.Fatal(err)
		}
		if len(items) != want {
			t.Fatalf("活跃会话 %d 个，应为 %d", len(items), want)
		}
	}
	h := AdminHandler(AdminConfig{Registry: st, Settings: st, Sessions: sessions})
	release := func() {
		t.Helper()
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/api/admin/sessions/release",
			strings.NewReader(`{"machine_id":"m1","session_id":"s1","group":"gemini"}`)))
		if rr.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rr.Code, rr.Body)
		}
	}

	pick("a@example.com")
	pick("a@example.com") // 未释放时保持原账号
	active(1)
	release()
	active(0)
	pick("b@example.com")
	active(1)

	// 服务重启后内存里没有租约，仍要能把数据库里的旧会话标成已释放。
	h = AdminHandler(AdminConfig{Registry: st, Settings: st})
	release()
	active(0)
}
