package gateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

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

func TestAdminDeleteMachineClearsActiveLeases(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	for _, m := range []model.Machine{
		{ID: "m1", Name: "one", TokenHash: "h1", TokenPrefix: "p1", Enabled: true, CreatedAt: now},
		{ID: "m2", Name: "two", TokenHash: "h2", TokenPrefix: "p2", Enabled: true, CreatedAt: now},
	} {
		if err := st.CreateMachine(context.Background(), m); err != nil {
			t.Fatal(err)
		}
	}

	rot := &sequenceRotator{emails: []string{
		"a@example.com", "b@example.com", "c@example.com",
		"d@example.com", "e@example.com", "f@example.com",
	}}
	sessions, err := lease.New(lease.Config{Base: rot, Accounts: rot, Store: st})
	if err != nil {
		t.Fatal(err)
	}
	m1s1 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s1"})
	m1s2 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m1", SessionID: "s2"})
	m2s1 := lease.WithIdentity(context.Background(), lease.Identity{MachineID: "m2", SessionID: "s1"})

	pick := func(ctx context.Context, g model.Group, want string) {
		t.Helper()
		l, err := sessions.Pick(ctx, g, nil)
		if err != nil {
			t.Fatal(err)
		}
		if l.Email != want {
			t.Fatalf("选中 %s，应为 %s", l.Email, want)
		}
	}

	pick(m1s1, model.GroupGemini, "a@example.com")
	pick(m1s2, model.Group3P, "b@example.com")
	pick(m2s1, model.GroupGemini, "c@example.com")

	h := AdminHandler(AdminConfig{Registry: st, Settings: st, Sessions: sessions})
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodDelete, "/api/admin/machines/m1", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("删除机器状态码 = %d body=%s", rr.Code, rr.Body)
	}

	items, err := st.ListGatewaySessions(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].MachineID != "m2" {
		t.Fatalf("数据库应只剩 m2 会话，got=%+v", items)
	}

	// m2 仍保留原租约，m1 内存租约已清空并触发重选。
	pick(m2s1, model.GroupGemini, "c@example.com")
	pick(m1s1, model.GroupGemini, "d@example.com")
	pick(m1s2, model.Group3P, "e@example.com")

	// 再次删除已不存在的机器仍应返回 404 且清掉残留内存租约。
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest(http.MethodDelete, "/api/admin/machines/m1", nil))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("重复删除状态码 = %d，期望 404", rr.Code)
	}
	pick(m1s1, model.GroupGemini, "f@example.com")

	// Sessions 为 nil 时删除机器同样正常工作。
	hNil := AdminHandler(AdminConfig{Registry: st, Settings: st})
	rr = httptest.NewRecorder()
	hNil.ServeHTTP(rr, httptest.NewRequest(http.MethodDelete, "/api/admin/machines/m2", nil))
	if rr.Code != http.StatusOK {
		t.Fatalf("Sessions 为 nil 时删除状态码 = %d body=%s", rr.Code, rr.Body)
	}
}
