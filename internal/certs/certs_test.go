package certs

import (
	"bytes"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestLoadOrCreateAndReload(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	ca, err := LoadOrCreate(dir)
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]os.FileMode{dir: 0o700, filepath.Join(dir, "ca.key"): 0o600, filepath.Join(dir, "ca.pem"): 0o644} {
		fi, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := fi.Mode().Perm(); got != want {
			t.Errorf("%s 权限 %o，期望 %o", path, got, want)
		}
	}

	c := ca.cert
	if c.Subject.CommonName != "agy-rotate local CA" || !c.IsCA || !c.BasicConstraintsValid || c.MaxPathLen != 0 || !c.MaxPathLenZero {
		t.Errorf("CA 基本字段不对：CN=%q IsCA=%v MaxPathLen=%d MaxPathLenZero=%v", c.Subject.CommonName, c.IsCA, c.MaxPathLen, c.MaxPathLenZero)
	}
	if !c.PermittedDNSDomainsCritical || !slices.Equal(c.PermittedDNSDomains, MITMHosts) {
		t.Errorf("名称约束不对：critical=%v domains=%v", c.PermittedDNSDomainsCritical, c.PermittedDNSDomains)
	}
	if years := c.NotAfter.Sub(c.NotBefore).Hours() / 24 / 365; years < 2.99 || years > 3.01 {
		t.Errorf("有效期 %.2f 年，期望 3 年", years)
	}
	if ca.key.Curve.Params().Name != "P-256" {
		t.Errorf("曲线 %s，期望 P-256", ca.key.Curve.Params().Name)
	}

	again, err := LoadOrCreate(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(again.CertPEM(), ca.CertPEM()) {
		t.Fatal("重新加载得到的证书不同")
	}
}

func TestLoadOrCreateRefusesBrokenFiles(t *testing.T) {
	dir := t.TempDir()
	if _, err := LoadOrCreate(dir); err != nil {
		t.Fatal(err)
	}
	certPath := filepath.Join(dir, "ca.pem")
	if err := os.WriteFile(certPath, []byte("garbage"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreate(dir); err == nil {
		t.Fatal("ca.pem 损坏时应返回错误")
	}
	if b, _ := os.ReadFile(certPath); string(b) != "garbage" {
		t.Fatal("损坏的 ca.pem 被覆盖了")
	}

	if err := os.Remove(certPath); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreate(dir); err == nil {
		t.Fatal("只剩 ca.key 时应返回错误")
	}
}

func TestLeaf(t *testing.T) {
	ca, err := LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca.cert)
	for _, host := range MITMHosts {
		c, err := ca.Leaf(host)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := c.Leaf.Verify(x509.VerifyOptions{DNSName: host, Roots: roots}); err != nil {
			t.Errorf("%s 的叶子证书验证失败：%v", host, err)
		}
		if d := c.Leaf.NotAfter.Sub(ca.now()); d < leafValidity-time.Minute || d > leafValidity {
			t.Errorf("叶子证书剩余有效期 %v，期望 7 天", d)
		}
	}
	for _, host := range []string{"example.com", "googleapis.com", "x.daily-cloudcode-pa.googleapis.com"} {
		if _, err := ca.Leaf(host); err == nil {
			t.Errorf("Leaf(%q) 应拒绝非 MITM 主机", host)
		}
	}
}

func TestLeafCacheAndRenew(t *testing.T) {
	ca, err := LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	host := MITMHosts[0]
	first, err := ca.Leaf(host)
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			if c, err := ca.Leaf(host); err != nil || c != first {
				t.Error("并发调用应复用缓存的证书")
			}
		})
	}
	wg.Wait()

	start := time.Now()
	ca.now = func() time.Time { return start.Add(leafValidity - leafRenewBefore - time.Hour) } // 剩余 25 小时
	if c, _ := ca.Leaf(host); c != first {
		t.Fatal("剩余超过 24 小时不应重新签发")
	}
	ca.now = func() time.Time { return start.Add(leafValidity - leafRenewBefore + time.Hour) } // 剩余 23 小时
	renewed, err := ca.Leaf(host)
	if err != nil {
		t.Fatal(err)
	}
	if renewed == first || !renewed.Leaf.NotAfter.After(first.Leaf.NotAfter) {
		t.Fatal("剩余不足 24 小时应重新签发")
	}
}

// 用 CA 私钥手工签一张 example.com 的证书，名称约束应让验证失败。
func TestNameConstraintRejectsOtherHosts(t *testing.T) {
	ca, err := LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{
		SerialNumber: randomSerial(),
		Subject:      pkix.Name{CommonName: "example.com"},
		DNSNames:     []string{"example.com"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, ca.cert, &ca.leafKey.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca.cert)
	_, err = cert.Verify(x509.VerifyOptions{DNSName: "example.com", Roots: roots})
	var ie x509.CertificateInvalidError
	if !errors.As(err, &ie) || ie.Reason != x509.CANotAuthorizedForThisName {
		t.Fatalf("期望名称约束错误，得到 %v", err)
	}
}
