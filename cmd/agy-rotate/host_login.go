package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"github.com/riba2534/agy-rotate/internal/model"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"time"
)

func cmdLogin(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("login", flag.ExitOnError)
	hint := fs.String("hint", "", "要登录的邮箱（预填到 Google 登录页）")
	note := fs.String("note", "", "备注")
	noOpen := fs.Bool("no-open", false, "只打印链接，不自动打开浏览器")
	timeout := fs.Duration("timeout", 10*time.Minute, "等待授权的时长")
	_ = fs.Parse(args)

	var start struct {
		URL   string `json:"url"`
		State string `json:"state"`
	}
	if err := apiCall(ctx, http.MethodPost, "/api/login", map[string]string{"hint": *hint, "note": *note}, &start); err != nil {
		return err
	}
	fmt.Println("在浏览器里完成授权：")
	fmt.Println(start.URL)
	if !*noOpen && runtime.GOOS == "darwin" {
		_ = exec.Command("open", start.URL).Start()
	}
	deadline := time.Now().Add(*timeout)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
		var st struct {
			Done    bool              `json:"done"`
			Error   string            `json:"error"`
			Account model.AccountView `json:"account"`
		}
		if err := apiCall(ctx, http.MethodGet, "/api/login/"+url.PathEscape(start.State), nil, &st); err != nil {
			return err
		}
		if !st.Done {
			continue
		}
		if st.Error != "" {
			return errors.New(st.Error)
		}
		fmt.Printf("已添加 %s，状态：%s\n", st.Account.Email, statusText(st.Account.Status, st.Account.Enabled))
		if st.Account.ValidationURL != "" {
			fmt.Println("这个账号需要先在浏览器里完成 Google 验证：", st.Account.ValidationURL)
		}
		return nil
	}
	return errors.New("等待授权超时")
}
