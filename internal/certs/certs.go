// Package certs 管理代理做 TLS 中间人用的本地 CA：首次运行生成带名称约束的根证书，
// 之后从磁盘加载；按需为 MITMHosts 签发短期叶子证书。
package certs

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/agy-rotate/internal/fsutil"
)

// DailyHost 是 agy 默认访问的 Cloud Code 主机，代理 endpoint 模式也转发到这里。
const DailyHost = "daily-cloudcode-pa.googleapis.com"

// MITMHosts 是代理做 TLS 中间人的主机，也是 CA 名称约束允许的全部域名。
var MITMHosts = []string{DailyHost, "cloudcode-pa.googleapis.com"}

// TunnelHosts 是远程客户端需要经中心转发、但不能做 TLS 中间人的主机。
// agy 会访问 www.googleapis.com 做登录态和资格检查。把它作为原始 TLS
// 隧道转发，保留上游证书和客户端登录令牌，避免依赖每台机器的出网节点。
var TunnelHosts = []string{"www.googleapis.com"}

// CommonName 是本地 CA 证书的名称，宿主机按它在钥匙串里查找、清理旧 CA。
const CommonName = "agy-rotate local CA"

const (
	caValidYears    = 3
	leafValidity    = 7 * 24 * time.Hour
	leafRenewBefore = 24 * time.Hour // 缓存的叶子证书剩余有效期不足这个时长时重新签发
)

// CA 是本地根证书及其私钥。所有方法并发安全。
type CA struct {
	cert    *x509.Certificate
	key     *ecdsa.PrivateKey
	certPEM []byte
	leafKey *ecdsa.PrivateKey // 所有叶子证书共用的私钥，只在内存里
	now     func() time.Time

	mu     sync.Mutex
	leaves map[string]*tls.Certificate
}

// LoadOrCreate 加载 dir/ca.pem 和 dir/ca.key，并校验它是本工具生成的受约束 CA（见 ValidatePEM）、
// 私钥与证书匹配，ca.key 权限过宽时收紧到 0600。两个文件都不存在，或只剩其中一个
// （上次生成中途中断）时生成新的 CA（目录 0700、ca.key 0600、ca.pem 0644）。
// 文件损坏或校验不通过时返回错误，不覆盖。
func LoadOrCreate(dir string) (*CA, error) {
	certPath, keyPath := filepath.Join(dir, "ca.pem"), filepath.Join(dir, "ca.key")
	certPEM, certErr := os.ReadFile(certPath)
	keyPEM, keyErr := os.ReadFile(keyPath)
	certMissing, keyMissing := errors.Is(certErr, fs.ErrNotExist), errors.Is(keyErr, fs.ErrNotExist)
	switch {
	case certMissing && keyMissing:
		return create(dir, certPath, keyPath)
	case certMissing && keyErr == nil, keyMissing && certErr == nil:
		slog.Warn("本地 CA 只剩一个文件（上次生成中途中断），重新生成", "dir", dir)
		return create(dir, certPath, keyPath)
	case certErr != nil:
		return nil, fmt.Errorf("读取 CA 证书：%w", certErr)
	case keyErr != nil:
		return nil, fmt.Errorf("读取 CA 私钥：%w", keyErr)
	}
	if err := tightenKeyPerm(keyPath); err != nil {
		return nil, err
	}
	ca, err := parse(certPEM, keyPEM)
	if err != nil {
		return nil, fmt.Errorf("加载 %s 下的 CA：%w（删除 ca.pem 和 ca.key 后会重新生成，需要重新信任）", dir, err)
	}
	return ca, nil
}

// tightenKeyPerm 在 ca.key 对组或其他用户可读写时把权限改为 0600。
func tightenKeyPerm(keyPath string) error {
	fi, err := os.Stat(keyPath)
	if err != nil {
		return err
	}
	if fi.Mode().Perm()&0o077 == 0 {
		return nil
	}
	if err := os.Chmod(keyPath, 0o600); err != nil {
		return fmt.Errorf("收紧 CA 私钥权限：%w", err)
	}
	return nil
}

func create(dir, certPath, keyPath string) (*CA, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	tpl := caTemplate(time.Now())
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := fsutil.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		return nil, err
	}
	if err := fsutil.WriteFile(certPath, certPEM, 0o644); err != nil {
		return nil, err
	}
	return newCA(cert, key, certPEM)
}

// caTemplate 是新 CA 的模板：只能为 MITMHosts 签发服务端证书，不能再签下级 CA。
func caTemplate(now time.Time) *x509.Certificate {
	return &x509.Certificate{
		SerialNumber:                randomSerial(),
		Subject:                     pkix.Name{CommonName: CommonName},
		NotBefore:                   now.Add(-time.Hour),
		NotAfter:                    now.AddDate(caValidYears, 0, 0),
		IsCA:                        true,
		BasicConstraintsValid:       true,
		MaxPathLenZero:              true,
		KeyUsage:                    x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		ExtKeyUsage:                 []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		PermittedDNSDomainsCritical: true,
		PermittedDNSDomains:         slices.Clone(MITMHosts),
		ExcludedIPRanges:            []*net.IPNet{allIPv4, allIPv6},
	}
}

// 名称约束排除全部 IP，CA 签出的带 IP SAN 的证书都不被信任。
var (
	allIPv4 = &net.IPNet{IP: net.IPv4zero.To4(), Mask: net.CIDRMask(0, 32)}
	allIPv6 = &net.IPNet{IP: net.IPv6zero, Mask: net.CIDRMask(0, 128)}
)

// ValidatePEM 校验 PEM 证书是本工具生成的受约束 CA：名称为 CommonName、未过期、
// IsCA 且 MaxPathLen 为 0、名称约束标为关键且只允许 MITMHosts、排除全部 IPv4/IPv6、
// 扩展用途只有 serverAuth。供加入系统信任前检查。
func ValidatePEM(pemBytes []byte) error {
	cert, err := parseCertPEM(pemBytes)
	if err != nil {
		return err
	}
	return validate(cert)
}

func parseCertPEM(pemBytes []byte) (*x509.Certificate, error) {
	b, _ := pem.Decode(pemBytes)
	if b == nil || b.Type != "CERTIFICATE" {
		return nil, errors.New("不是 PEM 格式的证书")
	}
	cert, err := x509.ParseCertificate(b.Bytes)
	if err != nil {
		return nil, fmt.Errorf("解析证书：%w", err)
	}
	return cert, nil
}

func validate(c *x509.Certificate) error {
	switch {
	case c.Subject.CommonName != CommonName:
		return fmt.Errorf("证书名称是 %q，不是 %q", c.Subject.CommonName, CommonName)
	case time.Now().After(c.NotAfter):
		return fmt.Errorf("CA 已于 %s 过期", c.NotAfter.Format(time.DateOnly))
	case !c.BasicConstraintsValid || !c.IsCA:
		return errors.New("不是 CA 证书")
	case c.MaxPathLen != 0 || !c.MaxPathLenZero:
		return errors.New("CA 没有限制 MaxPathLen 为 0")
	case !c.PermittedDNSDomainsCritical || !slices.Equal(c.PermittedDNSDomains, MITMHosts):
		return fmt.Errorf("CA 的名称约束必须标为关键且只允许 %s", strings.Join(MITMHosts, "、"))
	case !excludesAllIPs(c.ExcludedIPRanges):
		return errors.New("CA 的名称约束没有排除全部 IP 地址")
	case !slices.Equal(c.ExtKeyUsage, []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}) || len(c.UnknownExtKeyUsage) > 0:
		return errors.New("CA 的扩展用途必须只有 serverAuth")
	}
	return nil
}

// excludesAllIPs 判断 ranges 是否同时包含 0.0.0.0/0 和 ::/0。
func excludesAllIPs(ranges []*net.IPNet) bool {
	var v4, v6 bool
	for _, r := range ranges {
		ones, bits := r.Mask.Size()
		if ones != 0 || !r.IP.IsUnspecified() {
			continue
		}
		v4 = v4 || bits == 32
		v6 = v6 || bits == 128
	}
	return v4 && v6
}

func parse(certPEM, keyPEM []byte) (*CA, error) {
	cert, err := parseCertPEM(certPEM)
	if err != nil {
		return nil, fmt.Errorf("ca.pem：%w", err)
	}
	if err := validate(cert); err != nil {
		return nil, fmt.Errorf("ca.pem：%w", err)
	}
	kb, _ := pem.Decode(keyPEM)
	if kb == nil || kb.Type != "EC PRIVATE KEY" {
		return nil, errors.New("ca.key 不是 PEM 格式的 EC 私钥")
	}
	key, err := x509.ParseECPrivateKey(kb.Bytes)
	if err != nil {
		return nil, fmt.Errorf("解析 ca.key：%w", err)
	}
	if !key.PublicKey.Equal(cert.PublicKey) {
		return nil, errors.New("ca.key 与 ca.pem 不匹配")
	}
	return newCA(cert, key, certPEM)
}

func newCA(cert *x509.Certificate, key *ecdsa.PrivateKey, certPEM []byte) (*CA, error) {
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	return &CA{cert: cert, key: key, certPEM: certPEM, leafKey: leafKey, now: time.Now, leaves: map[string]*tls.Certificate{}}, nil
}

// CertPEM 返回 CA 证书的 PEM 编码，供用户导入系统信任。
func (ca *CA) CertPEM() []byte { return slices.Clone(ca.certPEM) }

// Leaf 返回 host 的叶子证书（证书链含 CA）。只为 MITMHosts 签发；有效期 7 天，
// 缓存复用，剩余不足 24 小时时重新签发。
func (ca *CA) Leaf(host string) (*tls.Certificate, error) {
	host = strings.ToLower(host)
	if !slices.Contains(MITMHosts, host) {
		return nil, fmt.Errorf("不为 %s 签发证书：只签发 %s", host, strings.Join(MITMHosts, "、"))
	}
	now := ca.now()
	ca.mu.Lock()
	defer ca.mu.Unlock()
	if c := ca.leaves[host]; c != nil && c.Leaf.NotAfter.Sub(now) >= leafRenewBefore {
		return c, nil
	}
	tpl := &x509.Certificate{
		SerialNumber: randomSerial(),
		Subject:      pkix.Name{CommonName: host},
		DNSNames:     []string{host}, // 只有 DNS SAN，不带 IP SAN
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(leafValidity),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, ca.cert, &ca.leafKey.PublicKey, ca.key)
	if err != nil {
		return nil, err
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	c := &tls.Certificate{Certificate: [][]byte{der, ca.cert.Raw}, PrivateKey: ca.leafKey, Leaf: leaf}
	ca.leaves[host] = c
	return c, nil
}

func randomSerial() *big.Int {
	n, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		panic(err) // crypto/rand 不会失败
	}
	return n
}
