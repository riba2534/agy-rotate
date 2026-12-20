package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/riba2534/agy-rotate/deploy"
	"github.com/riba2534/agy-rotate/internal/googleapi"
	"github.com/riba2534/agy-rotate/internal/model"
)

const caCommonName = "agy-rotate local CA"

func serverURL() string {
	return strings.TrimRight(envOr("AGY_ROTATE_SERVER", fmt.Sprintf("http://127.0.0.1:%d", defaultWebPort)), "/")
}

func proxyAddr() string {
	return envOr("AGY_ROTATE_PROXY", fmt.Sprintf("127.0.0.1:%d", defaultProxyPort))
}

// localHTTP 访问本机服务，不走环境变量里的代理。
var localHTTP = &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{Proxy: nil}}

// apiCall 调用看板 API。改状态的请求带 X-Agy-Rotate 头；非 2xx 时返回服务端的中文错误。
func apiCall(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, serverURL()+path, body)
	if err != nil {
		return err
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if method != http.MethodGet {
		req.Header.Set("X-Agy-Rotate", "1")
	}
	resp, err := localHTTP.Do(req)
	if err != nil {
		return fmt.Errorf("连接 agy-rotate 服务失败（%s）：%w", serverURL(), err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode/100 != 2 {
		var e struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &e) == nil && e.Error != "" {
			return fmt.Errorf("%s %s：HTTP %d %s", method, path, resp.StatusCode, e.Error)
		}
		return fmt.Errorf("%s %s：HTTP %d", method, path, resp.StatusCode)
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func homeDir() string {
	h, err := os.UserHomeDir()
	if err != nil {
		return "."
	}
	return h
}

// writeFileAtomic 先写临时文件再 rename，保证不会留下半截文件。
func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// ---------------------------------------------------------------- setup

func cmdSetup(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("setup", flag.ExitOnError)
	dir := fs.String("dir", filepath.Join(homeDir(), ".config", "agy-rotate-docker"), "部署目录")
	image := fs.String("image", "agy-rotate:local", "镜像名")
	tz := fs.String("tz", "Asia/Singapore", "容器时区")
	_ = fs.Parse(args)

	if err := os.MkdirAll(filepath.Join(*dir, "data"), 0o700); err != nil {
		return err
	}
	if err := os.Chmod(*dir, 0o700); err != nil {
		return err
	}
	envPath := filepath.Join(*dir, ".env")
	env := readEnvFile(envPath)
	secret := env["AGY_ROTATE_CLIENT_SECRET"]
	switch {
	case secret != "":
		fmt.Println("沿用 .env 里已有的 client secret")
	case os.Getenv("AGY_ROTATE_CLIENT_SECRET") != "":
		secret = os.Getenv("AGY_ROTATE_CLIENT_SECRET")
		fmt.Println("使用环境变量 AGY_ROTATE_CLIENT_SECRET")
	default:
		bin, err := googleapi.FindAgyBinary()
		if err != nil {
			return fmt.Errorf("找不到 agy，无法探测 client secret（也可以设置环境变量 AGY_ROTATE_CLIENT_SECRET）：%w", err)
		}
		fmt.Println("从 agy 二进制探测 client secret：", bin)
		c := googleapi.New("")
		secret, err = googleapi.DiscoverSecret(ctx, c.HTTP, c.TokenURL, bin)
		if err != nil {
			return fmt.Errorf("探测 client secret 失败：%w", err)
		}
		fmt.Println("已找到 client secret")
	}
	env["AGY_ROTATE_CLIENT_SECRET"] = secret
	env["AGY_ROTATE_UID"] = strconv.Itoa(os.Getuid())
	env["AGY_ROTATE_GID"] = strconv.Itoa(os.Getgid())
	if err := writeEnvFile(envPath, env); err != nil {
		return err
	}

	compose, err := deploy.Compose(deploy.ComposeParams{Image: *image, WebPort: defaultWebPort, ProxyPort: defaultProxyPort, TZ: *tz})
	if err != nil {
		return err
	}
	composePath := filepath.Join(*dir, "compose.yaml")
	if err := writeFileAtomic(composePath, []byte(compose), 0o644); err != nil {
		return err
	}
	fmt.Printf(`已写入 %s
  compose.yaml、.env（0600）、data/（0700）
下一步：
  1. 在仓库里构建镜像：make image
  2. 启动服务：docker compose -f %s up -d
  3. 导入账号或在看板上添加账号：http://127.0.0.1:%d
  4. 安装 agy 包装脚本：agy-rotate shim install
`, *dir, composePath, defaultWebPort)
	return nil
}

func readEnvFile(path string) map[string]string {
	env := map[string]string{}
	f, err := os.Open(path)
	if err != nil {
		return env
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok {
			env[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return env
}

func writeEnvFile(path string, env map[string]string) error {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString("# 由 agy-rotate setup 生成，含 client secret，权限 0600\n")
	for _, k := range keys {
		fmt.Fprintf(&b, "%s=%s\n", k, env[k])
	}
	return writeFileAtomic(path, []byte(b.String()), 0o600)
}

// ---------------------------------------------------------------- import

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
	fmt.Printf("已导入 %d 个账号：新增 %d，更新 %d。服务会在后台逐个检查状态和额度，稍后用 agy-rotate status 或看板查看。\n", len(items), res.Added, res.Updated)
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

// ---------------------------------------------------------------- login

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

// ---------------------------------------------------------------- status

var groupNames = map[model.Group]string{model.GroupGemini: "Gemini 组", model.Group3P: "Claude/GPT 组"}

func statusText(s model.Status, enabled bool) string {
	if !enabled {
		return "已禁用"
	}
	switch s {
	case model.StatusActive:
		return "可用"
	case model.StatusValidationRequired:
		return "需验证"
	case model.StatusTOSSuspended:
		return "已停用"
	case model.StatusReauthRequired:
		return "需重新授权"
	case model.StatusError:
		return "检查失败"
	}
	return string(s)
}

func cmdStatus(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("status", flag.ExitOnError)
	all := fs.Bool("all", false, "也列出不可用的账号")
	_ = fs.Parse(args)
	var st model.State
	if err := apiCall(ctx, http.MethodGet, "/api/state", nil, &st); err != nil {
		return err
	}
	active := 0
	for _, a := range st.Accounts {
		if a.Enabled && a.Status == model.StatusActive {
			active++
		}
	}
	fmt.Printf("可用 %d / 共 %d，换号阈值 %.0f%%\n", active, len(st.Accounts), st.Threshold*100)
	for _, g := range model.Groups {
		cur := st.Current[g]
		if cur == "" {
			cur = "（未选定）"
		}
		fmt.Printf("%s当前：%s\n", groupNames[g], cur)
	}
	fmt.Println()
	tw := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "状态\t账号\t备注\tGemini 5h\tGemini 周\tClaude 5h\tClaude 周\t24h 请求\t冷却")
	hidden := 0
	for _, a := range st.Accounts {
		if !*all && (a.Status != model.StatusActive || !a.Enabled) {
			hidden++
			continue
		}
		var cds []string
		for _, c := range a.Cooldowns {
			cds = append(cds, fmt.Sprintf("%s 至 %s", groupNames[c.Group], c.Until.Local().Format("01-02 15:04")))
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%d\t%s\n",
			statusText(a.Status, a.Enabled), a.Email, a.Note,
			bucketText(a.Quota, model.GroupGemini, "5h"), bucketText(a.Quota, model.GroupGemini, "weekly"),
			bucketText(a.Quota, model.Group3P, "5h"), bucketText(a.Quota, model.Group3P, "weekly"),
			a.Requests24h.Total, strings.Join(cds, "；"))
	}
	tw.Flush()
	if hidden > 0 {
		fmt.Printf("\n另有 %d 个不可用账号，加 --all 查看\n", hidden)
	}
	return nil
}

func bucketText(q *model.Quota, g model.Group, window string) string {
	gq := q.Find(g)
	if gq == nil {
		return "-"
	}
	for _, b := range gq.Buckets {
		if b.Window == window {
			return fmt.Sprintf("%.0f%%", b.Remaining*100)
		}
	}
	return "-"
}

// ---------------------------------------------------------------- ca

func cmdCA(ctx context.Context, args []string) error {
	if len(args) != 1 || (args[0] != "trust" && args[0] != "untrust") {
		return errors.New("用法：agy-rotate ca trust|untrust")
	}
	pemBytes, err := fetchCAPEM(ctx)
	if err != nil {
		return err
	}
	if runtime.GOOS != "darwin" {
		fmt.Println("当前系统不是 macOS，请手动把下面的证书加入系统信任（Debian/Ubuntu：复制到 /usr/local/share/ca-certificates/agy-rotate.crt 后运行 sudo update-ca-certificates）：")
		fmt.Print(string(pemBytes))
		return nil
	}
	tmp, err := os.CreateTemp("", "agy-rotate-ca-*.pem")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(pemBytes); err != nil {
		tmp.Close()
		return err
	}
	tmp.Close()
	keychain := filepath.Join(homeDir(), "Library", "Keychains", "login.keychain-db")
	current, err := pemSHA1(pemBytes)
	if err != nil {
		return err
	}

	if args[0] == "untrust" {
		_ = runInteractive("security", "remove-trusted-cert", tmp.Name())
		for _, h := range keychainCAHashes() {
			_ = exec.Command("security", "delete-certificate", "-Z", h, keychain).Run()
		}
		fmt.Println("已移除本地 CA 的信任；终端模式的 agy 将不再走代理（ACP 模式不受影响）")
		return refreshShimMode(ctx)
	}

	// 删掉以前生成的同名旧 CA，避免旧私钥仍被信任。
	for _, h := range keychainCAHashes() {
		if h != current {
			if err := exec.Command("security", "delete-certificate", "-Z", h, keychain).Run(); err == nil {
				fmt.Println("已删除旧的 agy-rotate CA：", h)
			}
		}
	}
	fmt.Println("即将把本地 CA 加入登录钥匙串并信任（只对 cloudcode-pa 两个域名有效），macOS 会弹出密码框……")
	if err := runInteractive("security", "add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k", keychain, tmp.Name()); err != nil {
		return fmt.Errorf("添加信任失败：%w", err)
	}
	if err := checkCATrust(ctx, proxyAddr()); err != nil {
		return fmt.Errorf("已添加信任，但通过代理握手仍失败：%w", err)
	}
	fmt.Println("CA 已受信任，通过代理访问 daily-cloudcode-pa 的 TLS 握手成功")
	return refreshShimMode(ctx)
}

func fetchCAPEM(ctx context.Context) ([]byte, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, serverURL()+"/ca.pem", nil)
	resp, err := localHTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("连接 agy-rotate 服务失败（%s）：%w", serverURL(), err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("获取 CA 证书：HTTP %d", resp.StatusCode)
	}
	return b, nil
}

func pemSHA1(b []byte) (string, error) {
	blk, _ := pem.Decode(b)
	if blk == nil {
		return "", errors.New("CA 证书格式错误")
	}
	sum := sha1.Sum(blk.Bytes)
	return strings.ToUpper(hex.EncodeToString(sum[:])), nil
}

// keychainCAHashes 返回登录钥匙串里所有名为 agy-rotate local CA 的证书 SHA-1。
func keychainCAHashes() []string {
	out, err := exec.Command("security", "find-certificate", "-a", "-c", caCommonName, "-Z").Output()
	if err != nil {
		return nil
	}
	var hashes []string
	for _, line := range strings.Split(string(out), "\n") {
		if h, ok := strings.CutPrefix(strings.TrimSpace(line), "SHA-1 hash:"); ok {
			hashes = append(hashes, strings.ToUpper(strings.TrimSpace(h)))
		}
	}
	return hashes
}

func runInteractive(name string, args ...string) error {
	c := exec.Command(name, args...)
	c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
	return c.Run()
}

// checkCATrust 通过代理 CONNECT 到 daily-cloudcode-pa，用系统信任库做 TLS 握手。
// macOS 上 Go 使用平台校验器，结果与 agy 一致。
func checkCATrust(ctx context.Context, proxy string) error {
	const host = "daily-cloudcode-pa.googleapis.com"
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", proxy)
	if err != nil {
		return fmt.Errorf("连接代理 %s：%w", proxy, err)
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	fmt.Fprintf(conn, "CONNECT %s:443 HTTP/1.1\r\nHost: %s:443\r\n\r\n", host, host)
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("代理 CONNECT 返回 HTTP %d", resp.StatusCode)
	}
	tc := tls.Client(conn, &tls.Config{ServerName: host, NextProtos: []string{"http/1.1"}})
	if err := tc.HandshakeContext(ctx); err != nil {
		return err
	}
	return nil
}

// ---------------------------------------------------------------- shim

func shimDir() string { return filepath.Join(homeDir(), ".local", "bin") }

func cmdShim(ctx context.Context, args []string) error {
	if len(args) < 1 {
		return errors.New("用法：agy-rotate shim install [--real 路径] [--dir 目录] [--force] | shim uninstall")
	}
	fs := flag.NewFlagSet("shim", flag.ExitOnError)
	dir := fs.String("dir", shimDir(), "包装脚本所在目录（要在 PATH 里排在原版 agy 前面）")
	real := fs.String("real", "", "原版 agy 路径，默认从 PATH 里找")
	force := fs.Bool("force", false, "覆盖不是本工具生成的同名文件")
	_ = fs.Parse(args[1:])
	path := filepath.Join(*dir, "agy")

	switch args[0] {
	case "uninstall":
		if !isOurShim(path) {
			return fmt.Errorf("%s 不是 agy-rotate 生成的包装脚本，未删除", path)
		}
		if err := os.Remove(path); err != nil {
			return err
		}
		fmt.Println("已删除", path)
		return nil
	case "install":
		return installShim(ctx, path, *real, *force)
	}
	return fmt.Errorf("未知操作 %q", args[0])
}

func installShim(ctx context.Context, path, real string, force bool) error {
	if real == "" {
		var err error
		if real, err = findRealAgy(filepath.Dir(path)); err != nil {
			return err
		}
	}
	if _, err := os.Stat(path); err == nil && !isOurShim(path) && !force {
		return fmt.Errorf("%s 已存在且不是 agy-rotate 生成的，加 --force 覆盖", path)
	}
	mode := "direct"
	if err := checkCATrust(ctx, proxyAddr()); err == nil {
		mode = "proxy"
	}
	script, err := deploy.Shim(deploy.ShimParams{RealAgy: real, ProxyAddr: proxyAddr(), TerminalMode: mode})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if err := writeFileAtomic(path, []byte(script), 0o755); err != nil {
		return err
	}
	fmt.Printf("已安装 %s（原版 agy：%s）\n", path, real)
	if mode == "proxy" {
		fmt.Println("终端模式和 ACP 模式都会走 agy-rotate 代理")
	} else {
		fmt.Println("ACP 模式会走代理；终端模式需要先运行 agy-rotate ca trust（安装后会自动更新本脚本）")
	}
	if resolved, err := exec.LookPath("agy"); err == nil && resolved != path {
		fmt.Printf("注意：PATH 里的 agy 解析到 %s，请把 %s 放到 PATH 更前面\n", resolved, filepath.Dir(path))
	}
	return nil
}

// refreshShimMode 在 CA 信任状态变化后重写已安装的包装脚本。
func refreshShimMode(ctx context.Context) error {
	path := filepath.Join(shimDir(), "agy")
	if !isOurShim(path) {
		return nil
	}
	real := shimRealAgy(path)
	if real == "" {
		return nil
	}
	return installShim(ctx, path, real, false)
}

func isOurShim(path string) bool {
	b, err := os.ReadFile(path)
	return err == nil && bytes.Contains(b, []byte(deploy.ShimMarker))
}

func shimRealAgy(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(line, "REAL_AGY="); ok {
			return strings.Trim(v, "'")
		}
	}
	return ""
}

// findRealAgy 在 PATH 里找原版 agy，跳过包装脚本所在目录和本工具生成的脚本。
func findRealAgy(skipDir string) (string, error) {
	for _, d := range filepath.SplitList(os.Getenv("PATH")) {
		if d == "" || filepath.Clean(d) == filepath.Clean(skipDir) {
			continue
		}
		p := filepath.Join(d, "agy")
		st, err := os.Stat(p)
		if err != nil || st.IsDir() || st.Mode()&0o111 == 0 || isOurShim(p) {
			continue
		}
		return p, nil
	}
	return "", errors.New("PATH 里找不到原版 agy，用 --real 指定")
}

// ---------------------------------------------------------------- doctor

func cmdDoctor(ctx context.Context, _ []string) error {
	failed := 0
	check := func(name string, err error, okText string) {
		if err != nil {
			failed++
			fmt.Printf("[失败] %s：%v\n", name, err)
			return
		}
		fmt.Printf("[正常] %s：%s\n", name, okText)
	}

	err := apiCall(ctx, http.MethodGet, "/healthz", nil, nil)
	check("看板", err, serverURL())

	_, err = probeProxyHealth(ctx)
	check("代理", err, proxyAddr())

	var st model.State
	if err := apiCall(ctx, http.MethodGet, "/api/state", nil, &st); err != nil {
		check("账号", err, "")
	} else {
		active := 0
		for _, a := range st.Accounts {
			if a.Enabled && a.Status == model.StatusActive {
				active++
			}
		}
		var e error
		if active == 0 {
			e = fmt.Errorf("共 %d 个账号，没有可用的", len(st.Accounts))
		}
		check("账号", e, fmt.Sprintf("可用 %d / 共 %d", active, len(st.Accounts)))
	}

	err = checkCATrust(ctx, proxyAddr())
	if err != nil {
		fmt.Printf("[提示] CA 信任：未受信任（%v）。终端模式的 agy 不会走代理；运行 agy-rotate ca trust 修复。ACP 模式不受影响\n", err)
	} else {
		fmt.Println("[正常] CA 信任：通过代理访问 daily-cloudcode-pa 的 TLS 握手成功")
	}

	shim := filepath.Join(shimDir(), "agy")
	resolved, lerr := exec.LookPath("agy")
	switch {
	case !isOurShim(shim):
		fmt.Printf("[提示] 包装脚本：未安装（agy-rotate shim install）\n")
	case lerr != nil || resolved != shim:
		failed++
		fmt.Printf("[失败] 包装脚本：已安装在 %s，但 PATH 里的 agy 解析到 %q\n", shim, resolved)
	default:
		mode := "未知"
		if b, err := os.ReadFile(shim); err == nil {
			if bytes.Contains(b, []byte("TERMINAL_MODE='proxy'")) {
				mode = "终端模式和 ACP 模式都走代理"
			} else {
				mode = "只有 ACP 模式走代理"
			}
		}
		fmt.Printf("[正常] 包装脚本：%s（原版 %s，%s）\n", shim, shimRealAgy(shim), mode)
	}
	if failed > 0 {
		return fmt.Errorf("%d 项检查失败", failed)
	}
	return nil
}

func probeProxyHealth(ctx context.Context) (string, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+proxyAddr()+"/healthz", nil)
	resp, err := localHTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return string(b), nil
}
