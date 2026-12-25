package main

import (
	"bufio"
	"context"
	"crypto/sha1"
	"crypto/tls"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"github.com/riba2534/agy-rotate/internal/certs"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func cmdCA(ctx context.Context, args []string) error {
	if len(args) != 1 || (args[0] != "trust" && args[0] != "untrust") {
		return errors.New("用法：agy-rotate ca trust|untrust")
	}
	if args[0] == "untrust" {
		return caUntrust(ctx)
	}
	return caTrust(ctx)
}

func loginKeychain() string {
	return filepath.Join(homeDir(), "Library", "Keychains", "login.keychain-db")
}

func caTrust(ctx context.Context) error {
	pemBytes, err := fetchValidatedCAPEM(ctx)
	if err != nil {
		return err
	}
	// 只把校验过的第一张证书交给 security，PEM 里附带的其他证书一律丢弃。
	if pemBytes, err = firstCertPEM(pemBytes); err != nil {
		return err
	}
	if runtime.GOOS != "darwin" {
		fmt.Println("当前系统不是 macOS，请手动把下面的证书加入系统信任（Debian/Ubuntu：复制到 /usr/local/share/ca-certificates/agy-rotate.crt 后运行 sudo update-ca-certificates）：")
		fmt.Print(string(pemBytes))
		return nil
	}
	current, err := pemSHA1(pemBytes)
	if err != nil {
		return err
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

	// 删掉以前生成的同名旧 CA 及其信任设置，避免旧私钥仍被信任。
	for _, h := range keychainCAHashes() {
		if h == current {
			continue
		}
		if err := runInteractive("security", "delete-certificate", "-t", "-Z", h, loginKeychain()); err != nil {
			return fmt.Errorf("删除旧的 agy-rotate CA %s 失败：%w", h, err)
		}
		fmt.Println("已删除旧的 agy-rotate CA：", h)
	}
	fmt.Println("即将把本地 CA 加入登录钥匙串并信任（只对 cloudcode-pa 两个域名有效），macOS 会弹出密码框……")
	if err := runInteractive("security", "add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k", loginKeychain(), tmp.Name()); err != nil {
		return fmt.Errorf("添加信任失败：%w", err)
	}
	if err := checkCATrust(ctx, proxyAddr()); err != nil {
		return fmt.Errorf("已添加信任，但通过代理握手仍失败：%w", err)
	}
	fmt.Println("CA 已受信任，通过代理访问 daily-cloudcode-pa 的 TLS 握手成功")
	return refreshShimMode(ctx)
}

// caUntrust 从登录钥匙串删除所有 agy-rotate CA 及其信任设置，不需要服务在线。
func caUntrust(ctx context.Context) error {
	if runtime.GOOS != "darwin" {
		fmt.Println("当前系统不是 macOS，请手动从系统信任里删除 agy-rotate CA（Debian/Ubuntu：删除 /usr/local/share/ca-certificates/agy-rotate.crt 后运行 sudo update-ca-certificates --fresh）")
		return nil
	}
	hashes := keychainCAHashes()
	if len(hashes) == 0 {
		fmt.Println("钥匙串里没有 agy-rotate CA")
		return refreshShimMode(ctx)
	}
	for _, h := range hashes {
		// -t 同时删除这张证书的用户信任设置，macOS 可能弹出密码框。
		if err := runInteractive("security", "delete-certificate", "-t", "-Z", h, loginKeychain()); err != nil {
			return fmt.Errorf("删除 agy-rotate CA %s 失败：%w", h, err)
		}
	}
	fmt.Printf("已删除 %d 张 agy-rotate CA 及其信任设置；终端模式的 agy 不再走代理（ACP 模式不受影响）\n", len(hashes))
	return refreshShimMode(ctx)
}

// fetchValidatedCAPEM 从服务取 CA 证书，并确认它是本工具生成的受约束 CA，
// 防止服务地址被改或端口被别的程序占用时信任任意根证书。
func fetchValidatedCAPEM(ctx context.Context) ([]byte, error) {
	pemBytes, err := fetchCAPEM(ctx)
	if err != nil {
		return nil, err
	}
	if err := certs.ValidatePEM(pemBytes); err != nil {
		return nil, fmt.Errorf("从 %s 拿到的证书不是 agy-rotate 生成的受约束 CA，拒绝信任：%w", serverURL(), err)
	}
	return pemBytes, nil
}

func fetchCAPEM(ctx context.Context) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, serverURL()+"/ca.pem", nil)
	if err != nil {
		return nil, err
	}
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

// firstCertPEM 只保留 PEM 里的第一张证书。
func firstCertPEM(b []byte) ([]byte, error) {
	blk, _ := pem.Decode(b)
	if blk == nil || blk.Type != "CERTIFICATE" {
		return nil, errors.New("CA 证书格式错误")
	}
	return pem.EncodeToMemory(&pem.Block{Type: blk.Type, Bytes: blk.Bytes}), nil
}

func pemSHA1(b []byte) (string, error) {
	blk, _ := pem.Decode(b)
	if blk == nil {
		return "", errors.New("CA 证书格式错误")
	}
	sum := sha1.Sum(blk.Bytes)
	return strings.ToUpper(hex.EncodeToString(sum[:])), nil
}

// keychainCAHashes 只在登录钥匙串（增删都在这里）里查找，返回所有名为 certs.CommonName 的证书 SHA-1。
func keychainCAHashes() []string {
	out, err := exec.Command("security", "find-certificate", "-a", "-c", certs.CommonName, "-Z", loginKeychain()).Output()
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
	const host = certs.DailyHost
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", proxy)
	if err != nil {
		return fmt.Errorf("连接代理 %s：%w", proxy, err)
	}
	defer conn.Close()
	dl, _ := ctx.Deadline()
	_ = conn.SetDeadline(dl)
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
	return tc.HandshakeContext(ctx)
}
