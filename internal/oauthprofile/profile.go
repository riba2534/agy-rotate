// Package oauthprofile discovers and validates the OAuth client embedded in agy.
package oauthprofile

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

type Profile struct {
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret,omitempty"`
	Source       string `json:"source,omitempty"`
	AgyPath      string `json:"agy_path,omitempty"`
	AgyVersion   string `json:"agy_version,omitempty"`
}

const DefaultClientID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
const DefaultTokenURL = "https://oauth2.googleapis.com/token"

const (
	defaultScanChunkSize = 4 << 20 // 4 MiB 流式读取块大小，避免整份二进制读入内存
	scanOverlap          = 512     // 跨块重叠区，足以覆盖任意 OAuth client ID 与 GOCSPX- secret
)

var (
	clientIDRe     = regexp.MustCompile(`[0-9]{6,}-[a-z0-9-]+\.apps\.googleusercontent\.com`)
	secretRe       = regexp.MustCompile(`GOCSPX-[A-Za-z0-9_-]{28}`)
	execRe         = regexp.MustCompile(`\bexec\s+["']([^"']+)["']`)
	clientIDMarker = []byte(".apps.googleusercontent.com")
	secretMarker   = []byte("GOCSPX-")
)

type candidate struct {
	value   string
	offsets []int64
}

// Discover scans an agy executable and validates candidate client id/secret pairs
// with a fake refresh token. A valid client returns invalid_grant. No token is
// returned or persisted by this package.
func Discover(ctx context.Context, hc *http.Client, tokenURL, binaryPath string) (Profile, error) {
	if strings.TrimSpace(binaryPath) == "" {
		return Profile{}, errors.New("oauth profile: agy path is empty")
	}
	ids, secrets, err := scanCandidates(ctx, binaryPath)
	if err != nil {
		return Profile{}, err
	}
	ids = prioritizeClientIDs(ids)
	if len(secrets) == 0 {
		return Profile{}, fmt.Errorf("%s 里没有找到 OAuth client secret", binaryPath)
	}
	if hc == nil {
		hc = &http.Client{}
	}
	if tokenURL == "" {
		tokenURL = DefaultTokenURL
	}
	for _, id := range ids {
		for _, secret := range orderSecretsForID(id, secrets) {
			reason, err := probe(ctx, hc, tokenURL, id.value, secret.value)
			if err != nil {
				return Profile{}, err
			}
			if reason == "invalid_grant" {
				return Profile{ClientID: id.value, ClientSecret: secret.value, Source: "agy-binary", AgyPath: binaryPath}, nil
			}
		}
	}
	return Profile{}, fmt.Errorf("%s 里没有找到可验证的 OAuth client profile（client id %d 个、secret %d 个）", binaryPath, len(ids), len(secrets))
}

func DiscoverAgy(ctx context.Context, hc *http.Client, tokenURL string) (Profile, error) {
	path, err := FindAgyBinary()
	if err != nil {
		return Profile{}, err
	}
	p, err := Discover(ctx, hc, tokenURL, path)
	if err != nil {
		return Profile{}, err
	}
	p.AgyPath = path
	return p, nil
}

func FindAgyBinary() (string, error) {
	p, err := exec.LookPath("agy")
	if err != nil {
		return "", fmt.Errorf("找不到 agy：%w", err)
	}
	resolved, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", err
	}
	f, err := os.Open(resolved)
	if err != nil {
		return "", err
	}
	defer f.Close()
	head, err := io.ReadAll(io.LimitReader(f, 64<<10))
	if err != nil {
		return "", err
	}
	if !bytes.HasPrefix(head, []byte("#!")) {
		return resolved, nil
	}
	m := execRe.FindSubmatch(head)
	if m == nil {
		return "", fmt.Errorf("%s 是脚本但没有找到 exec 目标", resolved)
	}
	target, err := filepath.EvalSymlinks(string(m[1]))
	if err != nil {
		return "", err
	}
	return target, nil
}

func scanCandidates(ctx context.Context, path string) ([]candidate, []candidate, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, fmt.Errorf("读取 agy：%w", err)
	}
	defer f.Close()
	ids, secrets, err := scanCandidatesFromReader(ctx, f, defaultScanChunkSize, scanOverlap)
	if err != nil {
		return nil, nil, fmt.Errorf("读取 agy：%w", err)
	}
	return ids, secrets, nil
}

// scanCandidatesFromReader 以固定上限缓冲流式扫描 OAuth client ID 与 secret，
// 记录每个候选在文件中的全部字节偏移并按首次出现顺序去重。
// buf 长度为 overlap+chunkSize，每次最多读入 chunkSize 新字节，确保即使 chunkSize 很小也能稳定前进且不丢失跨块长串。
func scanCandidatesFromReader(ctx context.Context, r io.Reader, chunkSize, overlap int) ([]candidate, []candidate, error) {
	if chunkSize <= 0 {
		return nil, nil, fmt.Errorf("无效的扫描块大小：%d", chunkSize)
	}
	if overlap < 0 {
		return nil, nil, fmt.Errorf("无效的扫描重叠区大小：%d", overlap)
	}
	buf := make([]byte, overlap+chunkSize)
	idIndex := make(map[string]int)
	secretIndex := make(map[string]int)
	var ids []candidate
	var secrets []candidate

	keep := 0
	var baseOffset int64
	hasPrevByte := false
	var prevByte byte

	for {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		n, err := io.ReadFull(r, buf[keep:keep+chunkSize])
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, nil, err
		}
		data := buf[:keep+n]
		if n > 0 {
			if bytes.Contains(data, clientIDMarker) {
				for _, loc := range clientIDRe.FindAllIndex(data, -1) {
					// 结束位置未超出保留重叠区的匹配已在上一个窗口扫描过，同时避免被切掉前缀后的子串误匹配。
					if loc[1] <= keep {
						continue
					}
					// 如果窗口起点刚好落在数字串中间，跳过被截断的前缀匹配。
					if loc[0] == 0 && hasPrevByte && isASCIIDigit(prevByte) {
						continue
					}
					recordCandidate(&ids, idIndex, string(data[loc[0]:loc[1]]), baseOffset+int64(loc[0]))
				}
			}
			if bytes.Contains(data, secretMarker) {
				for i := 0; i < len(data); {
					loc := secretRe.FindIndex(data[i:])
					if loc == nil {
						break
					}
					start := i + loc[0]
					end := i + loc[1]
					if end > keep {
						recordCandidate(&secrets, secretIndex, string(data[start:end]), baseOffset+int64(start))
					}
					i = start + 1
				}
			}
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return ids, secrets, nil
		}
		if len(data) > overlap {
			drop := len(data) - overlap
			prevByte = data[drop-1]
			hasPrevByte = true
			if overlap > 0 {
				copy(buf, data[drop:])
			}
			baseOffset += int64(drop)
			keep = overlap
		} else {
			keep = len(data)
		}
	}
}

func recordCandidate(list *[]candidate, index map[string]int, val string, offset int64) {
	if idx, ok := index[val]; ok {
		offs := (*list)[idx].offsets
		if len(offs) == 0 || offset > offs[len(offs)-1] {
			(*list)[idx].offsets = append(offs, offset)
		}
		return
	}
	index[val] = len(*list)
	*list = append(*list, candidate{value: val, offsets: []int64{offset}})
}

func isASCIIDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

// prioritizeClientIDs 将官方默认 DefaultClientID 提前到探测列表首位（保留其余顺序）；
// 若二进制里未扫出任何 client ID，则回退为只探测 DefaultClientID。
func prioritizeClientIDs(ids []candidate) []candidate {
	if len(ids) == 0 {
		return []candidate{{value: DefaultClientID}}
	}
	idx := slices.IndexFunc(ids, func(c candidate) bool {
		return c.value == DefaultClientID
	})
	if idx <= 0 {
		return ids
	}
	out := make([]candidate, 0, len(ids))
	out = append(out, ids[idx])
	out = append(out, ids[:idx]...)
	out = append(out, ids[idx+1:]...)
	return out
}

// orderSecretsForID 按与当前 client ID 的最近字节间隙稳定排序 secret 候选，
// 间隙相同时优先位于 client ID 之后的 secret，同时保证其余候选仍会被完整遍历。
func orderSecretsForID(id candidate, secrets []candidate) []candidate {
	ordered := slices.Clone(secrets)
	if len(id.offsets) == 0 || len(ordered) <= 1 {
		return ordered
	}
	slices.SortStableFunc(ordered, func(a, b candidate) int {
		return compareProximity(minSpanProximity(id, a), minSpanProximity(id, b))
	})
	return ordered
}

type proximity struct {
	gap   int64
	after bool
}

func compareProximity(a, b proximity) int {
	if c := cmp.Compare(a.gap, b.gap); c != 0 {
		return c
	}
	if a.after == b.after {
		return 0
	}
	if a.after {
		return -1
	}
	return 1
}

func spanGap(idStart, idLen, secStart, secLen int64) proximity {
	idEnd := idStart + idLen
	secEnd := secStart + secLen
	switch {
	case secStart >= idEnd:
		return proximity{gap: secStart - idEnd, after: true}
	case idStart >= secEnd:
		return proximity{gap: idStart - secEnd, after: false}
	default:
		return proximity{gap: 0, after: secStart >= idStart}
	}
}

// minSpanProximity 返回 id 与 secret 在文件中所有出现位置之间的最小字节间隙。
func minSpanProximity(id, secret candidate) proximity {
	if len(id.offsets) == 0 || len(secret.offsets) == 0 {
		return proximity{gap: math.MaxInt64}
	}
	idLen := int64(len(id.value))
	secLen := int64(len(secret.value))
	best := proximity{gap: math.MaxInt64}
	i, j := 0, 0
	for i < len(id.offsets) && j < len(secret.offsets) {
		idStart := id.offsets[i]
		secStart := secret.offsets[j]
		cur := spanGap(idStart, idLen, secStart, secLen)
		if compareProximity(cur, best) < 0 {
			best = cur
		}
		if idStart < secStart {
			i++
		} else {
			j++
		}
	}
	return best
}

func probe(ctx context.Context, hc *http.Client, tokenURL, clientID, secret string) (string, error) {
	form := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {"1//agy-rotate-profile-probe"}, "client_id": {clientID}, "client_secret": {secret}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := hc.Do(req)
	if err != nil {
		return "", fmt.Errorf("OAuth client 验证失败：%w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	var e struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(raw, &e) == nil && e.Error != "" {
		return e.Error, nil
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return "", nil
	}
	return "", nil
}
