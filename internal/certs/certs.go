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
	"math/big"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// MITMHosts 是代理做 TLS 中间人的主机，也是 CA 名称约束允许的全部域名。
var MITMHosts = []string{"daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"}

const (
	caName          = "agy-rotate local CA"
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

// LoadOrCreate 加载 dir/ca.pem 和 dir/ca.key；两个文件都不存在时生成新的 CA
// （目录 0700、ca.key 0600、ca.pem 0644）。文件损坏或只剩其中一个时返回错误，不覆盖。
func LoadOrCreate(dir string) (*CA, error) {
	certPath, keyPath := filepath.Join(dir, "ca.pem"), filepath.Join(dir, "ca.key")
	certPEM, certErr := os.ReadFile(certPath)
	keyPEM, keyErr := os.ReadFile(keyPath)
	switch {
	case errors.Is(certErr, fs.ErrNotExist) && errors.Is(keyErr, fs.ErrNotExist):
		return create(dir, certPath, keyPath)
	case certErr != nil:
		return nil, fmt.Errorf("读取 CA 证书：%w", certErr)
	case keyErr != nil:
		return nil, fmt.Errorf("读取 CA 私钥：%w", keyErr)
	}
	ca, err := parse(certPEM, keyPEM)
	if err != nil {
		return nil, fmt.Errorf("加载 %s 下的 CA：%w（删除 ca.pem 和 ca.key 后会重新生成，需要重新信任）", dir, err)
	}
	return ca, nil
}

func create(dir, certPath, keyPath string) (*CA, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	tpl := &x509.Certificate{
		SerialNumber:                randomSerial(),
		Subject:                     pkix.Name{CommonName: caName},
		NotBefore:                   now.Add(-time.Hour),
		NotAfter:                    now.AddDate(caValidYears, 0, 0),
		IsCA:                        true,
		BasicConstraintsValid:       true,
		MaxPathLenZero:              true,
		KeyUsage:                    x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		PermittedDNSDomainsCritical: true,
		PermittedDNSDomains:         slices.Clone(MITMHosts),
	}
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
	if err := writeFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		return nil, err
	}
	if err := writeFile(certPath, certPEM, 0o644); err != nil {
		return nil, err
	}
	return newCA(cert, key, certPEM)
}

func parse(certPEM, keyPEM []byte) (*CA, error) {
	cb, _ := pem.Decode(certPEM)
	if cb == nil || cb.Type != "CERTIFICATE" {
		return nil, errors.New("ca.pem 不是 PEM 格式的证书")
	}
	cert, err := x509.ParseCertificate(cb.Bytes)
	if err != nil {
		return nil, fmt.Errorf("解析 ca.pem：%w", err)
	}
	kb, _ := pem.Decode(keyPEM)
	if kb == nil || kb.Type != "EC PRIVATE KEY" {
		return nil, errors.New("ca.key 不是 PEM 格式的 EC 私钥")
	}
	key, err := x509.ParseECPrivateKey(kb.Bytes)
	if err != nil {
		return nil, fmt.Errorf("解析 ca.key：%w", err)
	}
	switch {
	case !key.PublicKey.Equal(cert.PublicKey):
		return nil, errors.New("ca.key 与 ca.pem 不匹配")
	case !cert.IsCA:
		return nil, errors.New("ca.pem 不是 CA 证书")
	case time.Now().After(cert.NotAfter):
		return nil, fmt.Errorf("CA 已于 %s 过期", cert.NotAfter.Format(time.DateOnly))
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
		DNSNames:     []string{host},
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

// writeFile 先写临时文件再 rename，避免进程中断留下半个文件。
func writeFile(path string, data []byte, perm os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name()) // rename 成功后是空操作
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Chmod(perm); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}
