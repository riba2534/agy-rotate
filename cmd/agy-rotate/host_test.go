package main

import (
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestBucketTextTreatsPassedResetAsFull(t *testing.T) {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	q := &model.Quota{Groups: []model.GroupQuota{{Group: model.GroupGemini, Buckets: []model.Bucket{
		{BucketID: "gemini-5h", Window: "5h", Remaining: 0.2, ResetTime: now.Add(-time.Minute)},
		{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.4, ResetTime: now.Add(time.Hour)},
	}}}}
	if got := bucketText(q, model.GroupGemini, "5h", now); got != "100%" {
		t.Fatalf("已过重置时间的窗口应显示 100%%，得到 %q", got)
	}
	if got := bucketText(q, model.GroupGemini, "weekly", now); got != "40%" {
		t.Fatalf("weekly = %q", got)
	}
	if got := bucketText(q, model.Group3P, "5h", now); got != "-" {
		t.Fatalf("缺少分组应显示 -，得到 %q", got)
	}
	if got := bucketText(nil, model.GroupGemini, "5h", now); got != "-" {
		t.Fatalf("额度未知应显示 -，得到 %q", got)
	}
}

func TestPathWithout(t *testing.T) {
	got := pathWithout("/a:/home/u/.local/bin:/b:/home/u/.local/bin/", "/home/u/.local/bin")
	if got != "/a:/b" {
		t.Fatalf("got %q", got)
	}
}
