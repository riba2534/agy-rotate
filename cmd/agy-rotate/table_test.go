package main

import (
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestDisplayWidth(t *testing.T) {
	cases := []struct {
		s    string
		want int
	}{
		{"", 0},
		{"abc", 3},
		{"印度", 4},
		{"P20 印度", 8},
		{"；", 2},        // 全角分号
		{"（未选定）", 10},   // 全角括号
		{"카", 2},        // 谚文
		{"カナ", 4},       // 片假名
		{"e\u0301", 1},  // e + 组合重音符
		{"a\u200bb", 2}, // 零宽空格
		{"🙂", 2},
		{"Gemini 周", 9},
	}
	for _, c := range cases {
		if got := displayWidth(c.s); got != c.want {
			t.Errorf("displayWidth(%q) = %d，期望 %d", c.s, got, c.want)
		}
	}
}

func TestWriteTableAlignsByDisplayWidth(t *testing.T) {
	var b strings.Builder
	err := writeTable(&b, [][]string{
		{"状态", "账号", "备注"},
		{"可用", "a@x", "P20 印度"},
		{"需验证", "bb@x", "P2"},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := "状态    账号  备注\n" +
		"可用    a@x   P20 印度\n" +
		"需验证  bb@x  P2\n"
	if b.String() != want {
		t.Fatalf("输出不对齐：\n%s\n期望：\n%s", b.String(), want)
	}
}

func TestWriteTableTrimsAndCleans(t *testing.T) {
	var b strings.Builder
	if err := writeTable(&b, [][]string{
		{"a", "b", ""},
		{"x\ty", "多\n行"},
	}); err != nil {
		t.Fatal(err)
	}
	want := "a    b\n" +
		"x y  多 行\n"
	if b.String() != want {
		t.Fatalf("得到：\n%q\n期望：\n%q", b.String(), want)
	}
}

func TestRenderStatusAlignsCJKNotes(t *testing.T) {
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	quota := func(gem5h float64) *model.Quota {
		return &model.Quota{Groups: []model.GroupQuota{
			{Group: model.GroupGemini, Buckets: []model.Bucket{
				{BucketID: "gemini-5h", Window: "5h", Remaining: gem5h, ResetTime: now.Add(time.Hour)},
				{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.5, ResetTime: now.Add(48 * time.Hour)},
			}},
			{Group: model.Group3P, Buckets: []model.Bucket{
				{BucketID: "3p-5h", Window: "5h", Remaining: 0.9, ResetTime: now.Add(time.Hour)},
				{BucketID: "3p-weekly", Window: "weekly", Remaining: 0.8, ResetTime: now.Add(48 * time.Hour)},
			}},
		}}
	}
	st := model.State{
		Now:       now,
		Threshold: 0.1,
		Current:   map[model.Group]string{model.GroupGemini: "a@example.com"},
		Accounts: []model.AccountView{
			{Email: "a@example.com", Note: "P20 印度", Status: model.StatusActive, Enabled: true, Quota: quota(0.11)},
			{Email: "b@example.com", Note: "P2", Status: model.StatusActive, Enabled: true, Quota: quota(0.22)},
			{Email: "c@example.com", Note: "很长的中文备注", Status: model.StatusActive, Enabled: true, Quota: quota(0.33)},
			{Email: "d@example.com", Note: "P9", Status: model.StatusValidationRequired, Enabled: true},
		},
	}
	var b strings.Builder
	if err := renderStatus(&b, st, false); err != nil {
		t.Fatal(err)
	}
	out := b.String()
	// 第 4 列（Gemini 5h）在每一行的显示列位置必须相同；位置用独立于被测代码的 hanWidth 计算
	col := -1
	for _, tok := range []string{"Gemini 5h", "11%", "22%", "33%"} {
		var line string
		for _, l := range strings.Split(out, "\n") {
			if strings.Contains(l, tok) {
				line = l
				break
			}
		}
		if line == "" {
			t.Fatalf("输出里没有 %q：\n%s", tok, out)
		}
		pos := hanWidth(line[:strings.Index(line, tok)])
		if col == -1 {
			col = pos
		} else if pos != col {
			t.Fatalf("%q 起始于第 %d 格，表头起始于第 %d 格，列没有对齐：\n%s", tok, pos, col, out)
		}
	}
	if !strings.Contains(out, "另有 1 个不可用账号") {
		t.Fatalf("应提示隐藏了 1 个不可用账号：\n%s", out)
	}
	if strings.Contains(out, "d@example.com") {
		t.Fatalf("不加 --all 时不应列出不可用账号：\n%s", out)
	}
}

// hanWidth 是测试用的独立宽度计算：汉字算两格，其余算一格（夹具里只有汉字和 ASCII）。
func hanWidth(s string) int {
	n := 0
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			n += 2
		} else {
			n++
		}
	}
	return n
}
