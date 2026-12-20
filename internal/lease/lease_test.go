package lease

import (
	"context"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

type fakeRot struct {
	picks   int
	reports int
}

func (f *fakeRot) Pick(context.Context, model.Group, []string) (model.Lease, error) {
	f.picks++
	return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
}
func (f *fakeRot) Token(context.Context, string, bool) (string, error) { return "t", nil }
func (f *fakeRot) Report(context.Context, model.Attempt) bool          { f.reports++; return false }

type fakeAccounts struct{ calls int }

func (f *fakeAccounts) LeaseFor(context.Context, string) (model.Lease, error) {
	f.calls++
	return model.Lease{Email: "a@example.com", AccessToken: "t", Project: "p"}, nil
}

func TestSchedulerPinsSession(t *testing.T) {
	base := &fakeRot{}
	accounts := &fakeAccounts{}
	now := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	s, err := New(Config{Base: base, Accounts: accounts, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if base.picks != 1 || accounts.calls != 1 {
		t.Fatalf("base picks=%d account calls=%d", base.picks, accounts.calls)
	}
	s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.GroupGemini, Status: 200})
	if _, err := s.Pick(ctx, model.GroupGemini, nil); err != nil {
		t.Fatal(err)
	}
	if accounts.calls != 2 {
		t.Fatalf("expected pinned account after success, calls=%d", accounts.calls)
	}
}

func TestSchedulerReleasesOnAccountFailure(t *testing.T) {
	base := &fakeRot{}
	s, err := New(Config{Base: base, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	ctx := WithIdentity(context.Background(), Identity{MachineID: "m", SessionID: "s"})
	if _, err := s.Pick(ctx, model.Group3P, nil); err != nil {
		t.Fatal(err)
	}
	s.Report(ctx, model.Attempt{Email: "a@example.com", Group: model.Group3P, Status: 429})
	if _, err := s.Pick(ctx, model.Group3P, nil); err != nil {
		t.Fatal(err)
	}
	if base.picks != 2 {
		t.Fatalf("expected new pick after failure, picks=%d", base.picks)
	}
}
