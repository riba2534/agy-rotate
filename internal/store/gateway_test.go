package store

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestGatewayRecordsRoundTrip(t *testing.T) {
	s := openTest(t)
	now := time.Now().UTC().Truncate(time.Nanosecond)
	m := model.Machine{ID: "m1", Name: "laptop", TokenHash: "hash", TokenPrefix: "agy_machine_x", Enabled: true, CreatedAt: now, LastIP: "127.0.0.1"}
	if err := s.CreateMachine(ctx, m); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetMachine(ctx, "m1")
	if err != nil || got.ID != m.ID || got.TokenHash != m.TokenHash {
		t.Fatalf("machine=%+v err=%v", got, err)
	}
	if _, err := s.GetMachineByTokenHash(ctx, "hash"); err != nil {
		t.Fatal(err)
	}
	g := model.GatewaySession{MachineID: "m1", SessionID: "s1", Group: model.GroupGemini, Email: "a@example.com", CreatedAt: now, LastSeenAt: now, RequestCount: 2}
	if err := s.UpsertGatewaySession(ctx, g); err != nil {
		t.Fatal(err)
	}
	gotS, err := s.GetGatewaySession(ctx, "m1", "s1", model.GroupGemini)
	if err != nil || gotS.Email != g.Email || gotS.RequestCount != 2 {
		t.Fatalf("session=%+v err=%v", gotS, err)
	}
	if _, err := s.AddGatewayRequest(ctx, model.GatewayRequest{Time: now, MachineID: "m1", SessionID: "s1", Email: g.Email, Group: model.GroupGemini, Method: "generateContent", Status: 200, Duration: time.Second, RequestID: "r1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AddAuditEvent(ctx, model.AuditEvent{Time: now, Actor: "test", Kind: "machine.register", MachineID: "m1", Detail: "ok"}); err != nil {
		t.Fatal(err)
	}
	if err := s.TouchMachine(ctx, "m1", "192.0.2.1", "v1", now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := s.ReleaseGatewaySession(ctx, "m1", "s1", model.GroupGemini, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
}

func TestTouchMachinePreservesMetadataWhenEmpty(t *testing.T) {
	s := openTest(t)
	t0 := time.Date(2026, 12, 25, 1, 0, 0, 0, time.UTC)
	m := sampleMachine("m-touch", "hash-touch")
	m.CreatedAt, m.LastSeenAt, m.LastIP, m.ClientVersion = t0, t0, "192.0.2.10", "v1.2.3"
	if err := s.CreateMachine(ctx, m); err != nil {
		t.Fatal(err)
	}

	steps := []struct {
		name    string
		ip      string
		version string
		wantIP  string
		wantVer string
	}{
		{name: "empty preserves both", ip: "", version: "", wantIP: "192.0.2.10", wantVer: "v1.2.3"},
		{name: "whitespace preserves both", ip: "   ", version: "\t\n", wantIP: "192.0.2.10", wantVer: "v1.2.3"},
		{name: "ip only preserves version", ip: "198.51.100.20", version: "", wantIP: "198.51.100.20", wantVer: "v1.2.3"},
		{name: "version only preserves ip", ip: "", version: "v2.0.0", wantIP: "198.51.100.20", wantVer: "v2.0.0"},
		{name: "non-empty trims and updates both", ip: " 203.0.113.5 ", version: " v2.1.0 ", wantIP: "203.0.113.5", wantVer: "v2.1.0"},
	}
	for i, tc := range steps {
		at := t0.Add(time.Duration(i+1) * time.Minute)
		if err := s.TouchMachine(ctx, m.ID, tc.ip, tc.version, at); err != nil {
			t.Fatalf("%s: TouchMachine: %v", tc.name, err)
		}
		got, err := s.GetMachine(ctx, m.ID)
		if err != nil {
			t.Fatalf("%s: GetMachine: %v", tc.name, err)
		}
		if !got.LastSeenAt.Equal(at) || got.LastIP != tc.wantIP || got.ClientVersion != tc.wantVer {
			t.Fatalf("%s: got seen=%v ip=%q ver=%q, want seen=%v ip=%q ver=%q",
				tc.name, got.LastSeenAt, got.LastIP, got.ClientVersion, at, tc.wantIP, tc.wantVer)
		}
	}

	if err := s.TouchMachine(ctx, "missing", "203.0.113.5", "v2.1.0", t0.Add(time.Hour)); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("不存在的机器 got err=%v, want ErrNotFound", err)
	}
}

func sampleMachine(id, hash string) model.Machine {
	return model.Machine{
		ID:          id,
		Name:        "node-" + id,
		TokenHash:   hash,
		TokenPrefix: "agy_machine_" + id,
		Enabled:     true,
		CreatedAt:   time.Now().UTC().Truncate(time.Nanosecond),
		LastIP:      "127.0.0.1",
	}
}

func TestRegisterMachineWithBootstrapDisabledAndInvalid(t *testing.T) {
	s := openTest(t)

	// 未配置或空白令牌应返回 ErrBootstrapDisabled 且不写入机器。
	for _, raw := range []string{"", "   \t\n"} {
		if raw != "" {
			if err := s.SetSetting(ctx, bootstrapTokenKey, raw); err != nil {
				t.Fatal(err)
			}
		}
		if err := s.RegisterMachineWithBootstrap(ctx, "any", sampleMachine("m0", "h0")); !errors.Is(err, model.ErrBootstrapDisabled) {
			t.Fatalf("raw=%q: got err=%v, want ErrBootstrapDisabled", raw, err)
		}
	}

	// 新令牌存在时，旧令牌失败返回 ErrBootstrapInvalid 且不得破坏新令牌。
	if err := s.SetSetting(ctx, bootstrapTokenKey, "  new-token  "); err != nil {
		t.Fatal(err)
	}
	if err := s.RegisterMachineWithBootstrap(ctx, "old-token", sampleMachine("m-bad", "h-bad")); !errors.Is(err, model.ErrBootstrapInvalid) {
		t.Fatalf("old token: got err=%v, want ErrBootstrapInvalid", err)
	}
	if got, err := s.GetSetting(ctx, bootstrapTokenKey); err != nil || got != "  new-token  " {
		t.Fatalf("旧令牌失败后设置被改动: %q err=%v", got, err)
	}
	if list, err := s.ListMachines(ctx); err != nil || len(list) != 0 {
		t.Fatalf("失败尝试不应写入机器: %+v err=%v", list, err)
	}

	// 正确令牌消费成功，并清空设置；再次使用同一令牌返回 ErrBootstrapDisabled。
	m := sampleMachine("m1", "h1")
	if err := s.RegisterMachineWithBootstrap(ctx, "new-token", m); err != nil {
		t.Fatalf("合法令牌注册失败: %v", err)
	}
	if got, err := s.GetSetting(ctx, bootstrapTokenKey); err != nil || got != "" {
		t.Fatalf("消费后令牌应为空: %q err=%v", got, err)
	}
	if got, err := s.GetMachine(ctx, "m1"); err != nil || got.TokenHash != "h1" {
		t.Fatalf("注册后的机器读取异常: %+v err=%v", got, err)
	}
	if err := s.RegisterMachineWithBootstrap(ctx, "new-token", sampleMachine("m2", "h2")); !errors.Is(err, model.ErrBootstrapDisabled) {
		t.Fatalf("二次消费: got err=%v, want ErrBootstrapDisabled", err)
	}
}

func TestRegisterMachineWithBootstrapRollsBackOnConflict(t *testing.T) {
	s := openTest(t)
	if err := s.CreateMachine(ctx, sampleMachine("m1", "hash1")); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSetting(ctx, bootstrapTokenKey, "boot-rollback"); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name string
		m    model.Machine
	}{
		{name: "duplicate id", m: sampleMachine("m1", "hash2")},
		{name: "duplicate token_hash", m: sampleMachine("m2", "hash1")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := s.RegisterMachineWithBootstrap(ctx, "boot-rollback", tc.m)
			if !errors.Is(err, model.ErrConflict) {
				t.Fatalf("冲突写入应返回 model.ErrConflict，得到 %v", err)
			}
			if got, gerr := s.GetSetting(ctx, bootstrapTokenKey); gerr != nil || got != "boot-rollback" {
				t.Fatalf("事务回滚后令牌应保持原值: %q err=%v", got, gerr)
			}
			if list, lerr := s.ListMachines(ctx); lerr != nil || len(list) != 1 {
				t.Fatalf("冲突回滚后机器数应仍为 1: %+v err=%v", list, lerr)
			}
		})
	}

	// NOT NULL 约束失败（如零值 CreatedAt）不能被误判为 ErrConflict，同样必须回滚令牌。
	t.Run("not null violation returns non-conflict error and rolls back", func(t *testing.T) {
		bad := sampleMachine("m-null", "hash-null")
		bad.CreatedAt = time.Time{}
		err := s.RegisterMachineWithBootstrap(ctx, "boot-rollback", bad)
		if err == nil {
			t.Fatal("零值 CreatedAt 应触发 NOT NULL 错误")
		}
		if errors.Is(err, model.ErrConflict) || errors.Is(err, model.ErrBootstrapDisabled) || errors.Is(err, model.ErrBootstrapInvalid) {
			t.Fatalf("NOT NULL 错误不应匹配业务 sentinel: %v", err)
		}
		if got, gerr := s.GetSetting(ctx, bootstrapTokenKey); gerr != nil || got != "boot-rollback" {
			t.Fatalf("NOT NULL 回滚后令牌应保持原值: %q err=%v", got, gerr)
		}
		if list, lerr := s.ListMachines(ctx); lerr != nil || len(list) != 1 {
			t.Fatalf("NOT NULL 回滚后机器数应仍为 1: %+v err=%v", list, lerr)
		}
	})

	// 回滚后同一令牌仍可正常完成注册。
	if err := s.RegisterMachineWithBootstrap(ctx, "boot-rollback", sampleMachine("m2", "hash2")); err != nil {
		t.Fatalf("回滚后重试注册失败: %v", err)
	}
	if got, err := s.GetSetting(ctx, bootstrapTokenKey); err != nil || got != "" {
		t.Fatalf("成功注册后令牌应清空: %q err=%v", got, err)
	}
	if list, err := s.ListMachines(ctx); err != nil || len(list) != 2 {
		t.Fatalf("最终机器数应为 2: %+v err=%v", list, err)
	}
}

func TestRegisterMachineWithBootstrapConcurrentOnce(t *testing.T) {
	s := openTest(t)
	if err := s.SetSetting(ctx, bootstrapTokenKey, "boot-race"); err != nil {
		t.Fatal(err)
	}

	const n = 10
	start := make(chan struct{})
	errs := make(chan error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() {
			<-start
			errs <- s.RegisterMachineWithBootstrap(ctx, "boot-race", sampleMachine(fmt.Sprintf("m-%d", i), fmt.Sprintf("hash-%d", i)))
		})
	}
	close(start)
	wg.Wait()
	close(errs)

	var okCount, disabledCount int
	for err := range errs {
		switch {
		case err == nil:
			okCount++
		case errors.Is(err, model.ErrBootstrapDisabled):
			disabledCount++
		default:
			t.Errorf("意外错误: %v", err)
		}
	}
	if okCount != 1 || disabledCount != n-1 {
		t.Fatalf("ok=%d disabled=%d, want 1 and %d", okCount, disabledCount, n-1)
	}
	if got, err := s.GetSetting(ctx, bootstrapTokenKey); err != nil || got != "" {
		t.Fatalf("并发消费后令牌应为空: %q err=%v", got, err)
	}
	if list, err := s.ListMachines(ctx); err != nil || len(list) != 1 {
		t.Fatalf("并发消费后机器数应为 1: %+v err=%v", list, err)
	}
}

func TestRegisterMachineWithBootstrapCanceledContext(t *testing.T) {
	s := openTest(t)
	if err := s.SetSetting(ctx, bootstrapTokenKey, "boot-cancel"); err != nil {
		t.Fatal(err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()

	if err := s.RegisterMachineWithBootstrap(canceled, "boot-cancel", sampleMachine("m-cancel", "h-cancel")); err == nil {
		t.Fatal("已取消的 context 应返回错误")
	}
	if got, err := s.GetSetting(ctx, bootstrapTokenKey); err != nil || got != "boot-cancel" {
		t.Fatalf("取消后令牌应保持原值: %q err=%v", got, err)
	}
	if list, err := s.ListMachines(ctx); err != nil || len(list) != 0 {
		t.Fatalf("取消后不应写入机器: %+v err=%v", list, err)
	}
}
