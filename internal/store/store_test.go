package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

var ctx = context.Background()

func openTest(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "agy.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

// utc 把账号里的全部时间转成 UTC，便于用 DeepEqual 比较（时区不同但时刻相同视为相等）。
func utc(a model.Account) model.Account {
	a.AccessExpiry = a.AccessExpiry.UTC()
	a.CheckedAt = a.CheckedAt.UTC()
	a.LastUsedAt = a.LastUsedAt.UTC()
	a.CreatedAt = a.CreatedAt.UTC()
	a.UpdatedAt = a.UpdatedAt.UTC()
	if a.Quota != nil {
		q := model.Quota{FetchedAt: a.Quota.FetchedAt.UTC()}
		for _, g := range a.Quota.Groups {
			g.Buckets = append([]model.Bucket(nil), g.Buckets...)
			for i := range g.Buckets {
				g.Buckets[i].ResetTime = g.Buckets[i].ResetTime.UTC()
			}
			q.Groups = append(q.Groups, g)
		}
		a.Quota = &q
	}
	return a
}

func sampleAccount(email string) model.Account {
	cst := time.FixedZone("CST", 8*3600)
	base := time.Date(2026, 12, 20, 18, 30, 15, 123456789, cst)
	return model.Account{
		Email:         email,
		RefreshToken:  "1//refresh-" + email,
		AccessToken:   "ya29.access-" + email,
		AccessExpiry:  base.Add(time.Hour),
		Project:       "proj-123",
		TierID:        "g1-pro-tier",
		TierName:      "Gemini Code Assist Pro",
		PaidTier:      "Google AI Pro",
		Status:        model.StatusValidationRequired,
		StatusDetail:  "需要验证",
		ValidationURL: "https://accounts.google.com/verify",
		Enabled:       true,
		Note:          "P20 印度",
		Quota: &model.Quota{FetchedAt: base, Groups: []model.GroupQuota{
			{Group: model.GroupGemini, DisplayName: "Gemini Models", Buckets: []model.Bucket{
				{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.99943167, ResetTime: base.Add(72 * time.Hour)},
				{BucketID: "gemini-5h", Window: "5h", Remaining: 1, ResetTime: base.Add(5 * time.Hour)},
			}},
			{Group: model.Group3P, DisplayName: "Claude and GPT models", Buckets: []model.Bucket{
				{BucketID: "3p-weekly", Window: "weekly", Remaining: 0.25},
			}},
		}},
		CheckedAt:  base.Add(-time.Minute),
		LastUsedAt: time.Now(), // 带单调时钟读数
		CreatedAt:  base.Add(-48 * time.Hour),
		UpdatedAt:  base,
	}
}

func TestAccountRoundTrip(t *testing.T) {
	s := openTest(t)
	want := sampleAccount("a@x.com")
	if err := s.UpsertAccount(ctx, want); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetAccount(ctx, "a@x.com")
	if err != nil {
		t.Fatal(err)
	}
	if !got.LastUsedAt.Equal(want.LastUsedAt) || !got.Quota.Groups[0].Buckets[0].ResetTime.Equal(want.Quota.Groups[0].Buckets[0].ResetTime) {
		t.Fatalf("时间不相等: %v vs %v", got.LastUsedAt, want.LastUsedAt)
	}
	if !reflect.DeepEqual(utc(got), utc(want)) {
		t.Fatalf("往返不一致:\n got %+v\nwant %+v", utc(got), utc(want))
	}

	// 零值时间和 nil Quota 也能原样读回。
	bare := model.Account{Email: "b@x.com", Status: model.StatusActive}
	if err := s.UpsertAccount(ctx, bare); err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetAccount(ctx, "b@x.com"); err != nil || !reflect.DeepEqual(got, bare) {
		t.Fatalf("got %+v err %v", got, err)
	}

	if _, err := s.GetAccount(ctx, "none@x.com"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("want ErrNotFound, got %v", err)
	}
}

func TestUpsertOverwritesAndListSorted(t *testing.T) {
	s := openTest(t)
	for _, e := range []string{"c@x.com", "a@x.com", "B@x.com"} {
		if err := s.UpsertAccount(ctx, sampleAccount(e)); err != nil {
			t.Fatal(err)
		}
	}
	// 整行覆盖：没给的字段（Quota、时间、令牌）也被清空。
	replaced := model.Account{Email: "a@x.com", RefreshToken: "new", Status: model.StatusActive, Note: "换了"}
	if err := s.UpsertAccount(ctx, replaced); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetAccount(ctx, "a@x.com")
	if err != nil || !reflect.DeepEqual(got, replaced) {
		t.Fatalf("got %+v err %v", got, err)
	}

	list, err := s.ListAccounts(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var emails []string
	for _, a := range list {
		emails = append(emails, a.Email)
	}
	if want := []string{"B@x.com", "a@x.com", "c@x.com"}; !reflect.DeepEqual(emails, want) {
		t.Fatalf("顺序 %v, want %v（邮箱按原样存储、按字节排序）", emails, want)
	}
}

func TestDeleteAccountCascadesCooldowns(t *testing.T) {
	s := openTest(t)
	until := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	for _, e := range []string{"a@x.com", "b@x.com"} {
		if err := s.UpsertAccount(ctx, sampleAccount(e)); err != nil {
			t.Fatal(err)
		}
		for _, g := range model.Groups {
			if err := s.PutCooldown(ctx, model.Cooldown{Email: e, Group: g, Until: until, Reason: "429"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := s.DeleteAccount(ctx, "a@x.com"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetAccount(ctx, "a@x.com"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("删除后仍能读到: %v", err)
	}
	cds, err := s.ListCooldowns(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(cds) != 2 || cds[0].Email != "b@x.com" || cds[1].Email != "b@x.com" {
		t.Fatalf("冷却没有随账号删除: %+v", cds)
	}
	if err := s.DeleteAccount(ctx, "a@x.com"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("重复删除应返回 ErrNotFound，got %v", err)
	}
}

func TestCooldownPutOverwritesAndDelete(t *testing.T) {
	s := openTest(t)
	t0 := time.Date(2026, 12, 20, 10, 0, 0, 1, time.UTC)
	put := func(c model.Cooldown) {
		t.Helper()
		if err := s.PutCooldown(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	put(model.Cooldown{Email: "a@x.com", Group: model.GroupGemini, Until: t0, Reason: "first"})
	put(model.Cooldown{Email: "a@x.com", Group: model.GroupGemini, Until: t0.Add(time.Hour), Reason: "second"})
	put(model.Cooldown{Email: "a@x.com", Group: model.Group3P, Until: t0, Reason: "3p"})

	want := []model.Cooldown{
		{Email: "a@x.com", Group: model.Group3P, Until: t0, Reason: "3p"},
		{Email: "a@x.com", Group: model.GroupGemini, Until: t0.Add(time.Hour), Reason: "second"},
	}
	if got, err := s.ListCooldowns(ctx); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v err %v", got, err)
	}

	if err := s.DeleteCooldown(ctx, "a@x.com", model.Group3P); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteCooldown(ctx, "none@x.com", model.Group3P); err != nil {
		t.Fatalf("删除不存在的冷却不应报错: %v", err)
	}
	if got, err := s.ListCooldowns(ctx); err != nil || !reflect.DeepEqual(got, want[1:]) {
		t.Fatalf("got %+v err %v", got, err)
	}
}

func TestRecentEventsOrderAndLimit(t *testing.T) {
	s := openTest(t)
	t0 := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	add := func(at time.Time, detail string) int64 {
		t.Helper()
		id, err := s.AddEvent(ctx, model.Event{ID: 999, Time: at, Kind: model.EventSwitch, Email: "a@x.com", Group: model.Group3P, Detail: detail})
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	add(t0, "e1")
	id2 := add(t0.Add(2*time.Second), "e2")
	id3 := add(t0.Add(time.Second), "e3")
	id4 := add(t0.Add(2*time.Second), "e4") // 与 e2 同一时间，ID 更大
	if id2 == 999 || id4 <= id3 || id3 <= id2 {
		t.Fatalf("ID 应忽略传入值并递增: %d %d %d", id2, id3, id4)
	}

	got, err := s.RecentEvents(ctx, 3)
	if err != nil {
		t.Fatal(err)
	}
	want := []model.Event{
		{ID: id4, Time: t0.Add(2 * time.Second), Kind: model.EventSwitch, Email: "a@x.com", Group: model.Group3P, Detail: "e4"},
		{ID: id2, Time: t0.Add(2 * time.Second), Kind: model.EventSwitch, Email: "a@x.com", Group: model.Group3P, Detail: "e2"},
		{ID: id3, Time: t0.Add(time.Second), Kind: model.EventSwitch, Email: "a@x.com", Group: model.Group3P, Detail: "e3"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
	if got, err := s.RecentEvents(ctx, 0); err != nil || len(got) != 0 {
		t.Fatalf("limit 0: got %+v err %v", got, err)
	}
	if got, err := s.RecentEvents(ctx, 100); err != nil || len(got) != 4 {
		t.Fatalf("limit 100: got %d err %v", len(got), err)
	}
}

func TestRequestCountsAndPrune(t *testing.T) {
	s := openTest(t)
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	since := now.Add(-24 * time.Hour)
	reqs := []struct {
		email  string
		at     time.Time
		status int
	}{
		{"a@x.com", now, 200},
		{"a@x.com", now.Add(-time.Hour), 429},
		{"a@x.com", now.Add(-2 * time.Hour), 0}, // 网络错误
		{"a@x.com", since, 399},                 // 恰好在 since，计入
		{"a@x.com", since.Add(-time.Nanosecond), 500},
		{"b@x.com", now, 500},
		{"b@x.com", now, 204},
		{"c@x.com", since.Add(-time.Hour), 200},
	}
	for _, r := range reqs {
		err := s.AddRequest(ctx, model.RequestLog{Time: r.at, Email: r.email, Model: "gemini-3-pro", Group: model.GroupGemini,
			Method: "streamGenerateContent", Status: r.status, DurationMS: 120, Try: 1, Via: "mitm"})
		if err != nil {
			t.Fatal(err)
		}
	}
	want := map[string]model.RequestCount{
		"a@x.com": {Total: 4, Errors: 2},
		"b@x.com": {Total: 2, Errors: 1},
	}
	if got, err := s.RequestCounts(ctx, since); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v err %v", got, err)
	}

	for _, at := range []time.Time{since.Add(-time.Second), since} {
		if _, err := s.AddEvent(ctx, model.Event{Time: at, Kind: model.EventError, Detail: "x"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Prune(ctx, since); err != nil {
		t.Fatal(err)
	}
	if got, err := s.RequestCounts(ctx, time.Time{}); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("Prune 后应只剩 since 之后的请求: got %+v err %v", got, err)
	}
	if evs, err := s.RecentEvents(ctx, 10); err != nil || len(evs) != 1 || !evs[0].Time.Equal(since) {
		t.Fatalf("Prune 后事件: %+v err %v", evs, err)
	}
}

func TestSettings(t *testing.T) {
	s := openTest(t)
	if v, err := s.GetSetting(ctx, "threshold"); err != nil || v != "" {
		t.Fatalf("不存在时应返回空: %q %v", v, err)
	}
	for _, v := range []string{"0.1", "0.2"} {
		if err := s.SetSetting(ctx, "threshold", v); err != nil {
			t.Fatal(err)
		}
		if got, err := s.GetSetting(ctx, "threshold"); err != nil || got != v {
			t.Fatalf("got %q %v, want %q", got, err, v)
		}
	}
}

func TestFilePermissions(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	path := filepath.Join(dir, "agy.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	assertMode(t, dir, 0o700)
	assertMode(t, path, 0o600)

	// 已存在的宽权限文件也会被收紧。
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	assertMode(t, path, 0o600)
}

func assertMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := fi.Mode().Perm(); got != want {
		t.Fatalf("%s 权限 %o, want %o", path, got, want)
	}
}

func TestReopenKeepsDataAndSchemaVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agy.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertAccount(ctx, sampleAccount("a@x.com")); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSetting(ctx, "current.gemini", "a@x.com"); err != nil {
		t.Fatal(err)
	}
	s.Close()

	// 迁移不带 IF NOT EXISTS，重复执行会因表已存在而让 Open 失败。
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil || v != len(migrations) {
		t.Fatalf("user_version = %d err %v, want %d", v, err, len(migrations))
	}
	var mode string
	if err := s.db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil || mode != "delete" {
		t.Fatalf("journal_mode = %q err %v, want delete", mode, err)
	}
	if _, err := s.GetAccount(ctx, "a@x.com"); err != nil {
		t.Fatal(err)
	}
	if v, err := s.GetSetting(ctx, "current.gemini"); err != nil || v != "a@x.com" {
		t.Fatalf("got %q %v", v, err)
	}

	// 比程序新的数据库版本拒绝打开。
	if _, err := s.db.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", len(migrations)+1)); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if s, err := Open(path); err == nil {
		s.Close()
		t.Fatal("打开更新版本的数据库应报错")
	}
}

func TestConcurrentAccess(t *testing.T) {
	s := openTest(t)
	now := time.Now()
	var wg sync.WaitGroup
	errs := make(chan error, 50)
	for i := range 50 {
		wg.Go(func() {
			email := fmt.Sprintf("u%d@x.com", i%10)
			for j := range 20 {
				var err error
				switch j % 6 {
				case 0:
					err = s.UpsertAccount(ctx, sampleAccount(email))
				case 1:
					_, err = s.ListAccounts(ctx)
				case 2:
					err = s.PutCooldown(ctx, model.Cooldown{Email: email, Group: model.GroupGemini, Until: now, Reason: "429"})
				case 3:
					_, err = s.AddEvent(ctx, model.Event{Time: now, Kind: model.EventSwitch, Email: email})
				case 4:
					err = s.AddRequest(ctx, model.RequestLog{Time: now, Email: email, Status: 200})
				case 5:
					if _, err = s.RequestCounts(ctx, now.Add(-time.Hour)); err == nil {
						err = s.DeleteAccount(ctx, email)
						if errors.Is(err, model.ErrNotFound) {
							err = nil
						}
					}
				}
				if err != nil {
					errs <- fmt.Errorf("goroutine %d step %d: %w", i, j, err)
					return
				}
			}
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
	counts, err := s.RequestCounts(ctx, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	total := 0
	for _, c := range counts {
		total += c.Total
	}
	if want := 50 * 3; total != want { // 每个 goroutine 20 步里有 3 次 AddRequest
		t.Fatalf("请求总数 %d, want %d", total, want)
	}
}
