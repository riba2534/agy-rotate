package main

import (
	"context"
	"flag"
	"fmt"
	"github.com/riba2534/agy-rotate/internal/model"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

func statusText(s model.Status, enabled bool) string {
	if !enabled {
		return "已禁用"
	}
	return s.Label()
}

func cmdStatus(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	all := fs.Bool("all", false, "也列出不可用的账号")
	_ = fs.Parse(args)
	var st model.State
	if err := apiCall(ctx, http.MethodGet, "/api/state", nil, &st); err != nil {
		return err
	}
	return renderStatus(os.Stdout, st, *all)
}

// renderStatus 输出账号概况和额度表；all 为 false 时隐藏不可用的账号。
func renderStatus(w io.Writer, st model.State, all bool) error {
	active := countActive(st.Accounts)
	fmt.Fprintf(w, "可用 %d / 共 %d，换号阈值 %.0f%%\n", active, len(st.Accounts), st.Threshold*100)
	for _, g := range model.Groups {
		cur := st.Current[g]
		if cur == "" {
			cur = "（未选定）"
		}
		fmt.Fprintf(w, "%s当前：%s\n", g.Label(), cur)
	}
	fmt.Fprintln(w)
	rows := [][]string{{"状态", "账号", "备注", "Gemini 5h", "Gemini 周", "Claude 5h", "Claude 周", "24h 请求", "冷却"}}
	hidden := 0
	for _, a := range st.Accounts {
		if !all && (a.Status != model.StatusActive || !a.Enabled) {
			hidden++
			continue
		}
		var cds []string
		for _, c := range a.Cooldowns {
			cds = append(cds, fmt.Sprintf("%s 至 %s", c.Group.Label(), c.Until.Local().Format("01-02 15:04")))
		}
		rows = append(rows, []string{
			statusText(a.Status, a.Enabled), a.Email, a.Note,
			bucketText(a.Quota, model.GroupGemini, "5h", st.Now), bucketText(a.Quota, model.GroupGemini, "weekly", st.Now),
			bucketText(a.Quota, model.Group3P, "5h", st.Now), bucketText(a.Quota, model.Group3P, "weekly", st.Now),
			strconv.Itoa(a.Requests24h.Total), strings.Join(cds, "；"),
		})
	}
	if err := writeTable(w, rows); err != nil {
		return err
	}
	if hidden > 0 {
		fmt.Fprintf(w, "\n另有 %d 个不可用账号，加 --all 查看\n", hidden)
	}
	return nil
}

// countActive 统计启用且状态可用的账号数。
func countActive(accs []model.AccountView) int {
	n := 0
	for _, a := range accs {
		if a.Enabled && a.Status == model.StatusActive {
			n++
		}
	}
	return n
}

// bucketText 显示一个窗口的剩余比例；已过重置时间的窗口按 100% 显示（与选号逻辑一致）。
// 当 Gemini 分组不含 5h/weekly 标准窗口且含 retrieveUserQuota 补查窗口（model）时，
// 在 5h 列展示分组有效剩余比例与对应限制窗口的重置时间，避免整组显示为 "-"。
func bucketText(q *model.Quota, g model.Group, window string, now time.Time) string {
	gq := q.Find(g)
	if gq == nil || len(gq.Buckets) == 0 {
		return "-"
	}
	hasStandard := false
	hasModel := false
	for _, b := range gq.Buckets {
		switch b.Window {
		case "5h", "weekly":
			hasStandard = true
		case "model":
			hasModel = true
		}
		if b.Window != window {
			continue
		}
		if !b.ResetTime.IsZero() && !b.ResetTime.After(now) {
			return "100%"
		}
		return fmt.Sprintf("%.0f%%", b.Remaining*100)
	}
	if g != model.GroupGemini || !hasModel || hasStandard || window != "5h" {
		return "-"
	}
	return fallbackQuotaText(q, g, gq, now)
}

func fallbackQuotaText(q *model.Quota, g model.Group, gq *model.GroupQuota, now time.Time) string {
	rem, ok := q.Remaining(g, now)
	if !ok {
		return "-"
	}
	var reset time.Time
	for _, b := range gq.Buckets {
		if !b.ResetTime.IsZero() && !b.ResetTime.After(now) {
			continue
		}
		r := max(b.Remaining, 0)
		if r != rem {
			continue
		}
		if b.ResetTime.IsZero() {
			reset = time.Time{}
			break
		}
		if b.ResetTime.After(reset) {
			reset = b.ResetTime
		}
	}
	pct := fmt.Sprintf("%.0f%%", rem*100)
	if reset.IsZero() {
		return pct + "（模型）"
	}
	return fmt.Sprintf("%s（模型，重置 %s）", pct, reset.Local().Format("01-02 15:04"))
}
