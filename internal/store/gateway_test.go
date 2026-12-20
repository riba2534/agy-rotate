package store

import (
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
