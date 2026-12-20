package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/riba2534/agy-rotate/internal/model"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// p0TokenFile 是 agy 凭据文件格式（验证程序沿用了它）。
type p0TokenFile struct {
	Token struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		Expiry       string `json:"expiry"`
	} `json:"token"`
	IDTokenEmail string `json:"id_token_email"`
}

func cmdImport(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("import", flag.ExitOnError)
	notesPath := fs.String("notes", "", "备注文件：JSON 对象 {邮箱: 备注}")
	exclude := fs.String("exclude", "", "不导入的邮箱，逗号分隔")
	only := fs.String("only", "", "只导入这些邮箱，逗号分隔")
	_ = fs.Parse(args)
	if fs.NArg() != 1 {
		return errors.New("用法：agy-rotate import [--notes 文件] [--exclude 邮箱,…] [--only 邮箱,…] <数据目录>")
	}
	notes := map[string]string{}
	if *notesPath != "" {
		b, err := os.ReadFile(*notesPath)
		if err != nil {
			return err
		}
		if err := json.Unmarshal(b, &notes); err != nil {
			return fmt.Errorf("备注文件格式错误：%w", err)
		}
	}
	skip, keep := emailSet(*exclude), emailSet(*only)

	files, err := filepath.Glob(filepath.Join(fs.Arg(0), "accounts", "*.token.json"))
	if err != nil {
		return err
	}
	if len(files) == 0 {
		return fmt.Errorf("%s/accounts 下没有 *.token.json", fs.Arg(0))
	}
	var items []model.ImportItem
	for _, f := range files {
		var tf p0TokenFile
		b, err := os.ReadFile(f)
		if err != nil {
			return err
		}
		if err := json.Unmarshal(b, &tf); err != nil {
			return fmt.Errorf("%s：%w", filepath.Base(f), err)
		}
		email := strings.ToLower(strings.TrimSpace(tf.IDTokenEmail))
		if email == "" {
			email = strings.ToLower(strings.TrimSuffix(filepath.Base(f), ".token.json"))
		}
		if skip[email] || (len(keep) > 0 && !keep[email]) {
			continue
		}
		if tf.Token.RefreshToken == "" {
			fmt.Println("跳过（没有 refresh_token）：", email)
			continue
		}
		it := model.ImportItem{Email: email, RefreshToken: tf.Token.RefreshToken, AccessToken: tf.Token.AccessToken, Note: notes[email]}
		if t, err := time.Parse(time.RFC3339Nano, tf.Token.Expiry); err == nil {
			it.AccessExpiry = t
		}
		items = append(items, it)
	}
	if len(items) == 0 {
		return errors.New("筛选后没有要导入的账号")
	}
	var res model.ImportResult
	if err := apiCall(ctx, http.MethodPost, "/api/import", items, &res); err != nil {
		return err
	}
	fmt.Printf("提交 %d 个账号：新增 %d，更新 %d，跳过 %d。\n", len(items), res.Added, res.Updated, len(res.Skipped))
	for _, s := range res.Skipped {
		fmt.Printf("  跳过 %s：%s\n", s.Email, s.Reason)
	}
	if res.Added+res.Updated > 0 {
		fmt.Println("服务会在后台逐个检查状态和额度，稍后用 agy-rotate status 或看板查看。")
	}
	return nil
}

func emailSet(csv string) map[string]bool {
	m := map[string]bool{}
	for _, s := range strings.Split(csv, ",") {
		if s = strings.ToLower(strings.TrimSpace(s)); s != "" {
			m[s] = true
		}
	}
	return m
}
