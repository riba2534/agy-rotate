package googleapi

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"

	"github.com/riba2534/agy-rotate/internal/model"
)

var (
	secretRe = regexp.MustCompile(`GOCSPX-[A-Za-z0-9_-]{28}`)
	execRe   = regexp.MustCompile(`\bexec\s+"([^"]+)"`)
)

const (
	secretLen         = len("GOCSPX-") + 28
	scanChunk         = 1 << 20               // DiscoverSecret 每次读取的字节数
	probeRefreshToken = "1//agy-rotate-probe" // 探测用的假 refresh_token
)

// FindAgyBinary 找到本机 agy 的真实二进制：PATH 里的 agy 解析符号链接后，
// 如果是脚本（Homebrew 的包装脚本），取脚本里 exec "<路径>" 指向的文件。
func FindAgyBinary() (string, error) {
	p, err := exec.LookPath("agy")
	if err != nil {
		return "", fmt.Errorf("找不到 agy：%w", err)
	}
	resolved, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", fmt.Errorf("解析 agy 路径：%w", err)
	}
	f, err := os.Open(resolved)
	if err != nil {
		return "", err
	}
	head, err := io.ReadAll(io.LimitReader(f, 64<<10))
	f.Close()
	if err != nil {
		return "", fmt.Errorf("读取 %s：%w", resolved, err)
	}
	if !bytes.HasPrefix(head, []byte("#!")) {
		return resolved, nil
	}
	m := execRe.FindSubmatch(head)
	if m == nil {
		return "", fmt.Errorf("%s 是脚本，但里面没有 exec \"<路径>\"", resolved)
	}
	target, err := filepath.EvalSymlinks(string(m[1]))
	if err != nil {
		return "", fmt.Errorf("解析 agy 包装脚本指向的路径：%w", err)
	}
	return target, nil
}

// DiscoverSecret 从 agy 二进制里找出 OAuth client secret：流式扫描出全部 GOCSPX- 候选，
// 逐个用假 refresh_token 请求 tokenURL。secret 正确时 Google 回 invalid_grant，错误时回 invalid_client。
// c 为 nil 时使用与 New 相同的默认客户端。
func DiscoverSecret(ctx context.Context, c *http.Client, tokenURL, binaryPath string) (string, error) {
	f, err := os.Open(binaryPath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	cands, err := scanSecrets(ctx, f, scanChunk)
	if err != nil {
		return "", fmt.Errorf("扫描 %s：%w", binaryPath, err)
	}
	if c == nil {
		c = newHTTPClient()
	}
	for _, secret := range cands {
		probe := &Client{HTTP: c, TokenURL: tokenURL, ClientSecret: secret}
		_, err := probe.Refresh(ctx, probeRefreshToken)
		var ae *model.APIError
		reason := ""
		if errors.As(err, &ae) {
			reason = ae.Reason
		}
		switch {
		case reason == "invalid_grant":
			return secret, nil
		case reason == "invalid_client", reason == "unauthorized_client":
			// 不是这个候选
		case err != nil:
			return "", fmt.Errorf("探测 client secret：%w", err)
		}
	}
	return "", fmt.Errorf("%s 里没有找到有效的 client secret（候选 %d 个）", binaryPath, len(cands))
}

// scanSecrets 每次读 chunk 字节，找出全部不重复的 secret 候选（按出现顺序）。
// 每块前面保留上一块末尾 secretLen-1 字节，跨块边界的候选也能找到；
// 从每个起点逐个匹配（允许重叠），结果与分块方式无关。
func scanSecrets(ctx context.Context, r io.Reader, chunk int) ([]string, error) {
	const overlap = secretLen - 1
	buf := make([]byte, overlap+chunk)
	seen := map[string]bool{}
	var out []string
	keep := 0
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		n, err := io.ReadFull(r, buf[keep:])
		data := buf[:keep+n]
		for i := 0; ; {
			loc := secretRe.FindIndex(data[i:])
			if loc == nil {
				break
			}
			if s := string(data[i+loc[0] : i+loc[1]]); !seen[s] {
				seen[s] = true
				out = append(out, s)
			}
			i += loc[0] + 1
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return out, nil
		}
		if err != nil {
			return nil, err
		}
		keep = copy(buf, data[len(data)-overlap:])
	}
}
