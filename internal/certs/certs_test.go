package certs

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"net"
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

	if err := ValidatePEM(ca.CertPEM()); err != nil {
		t.Errorf("新生成的 CA 没通过 ValidatePEM：%v", err)
	}
	c := ca.cert
	if c.Subject.CommonName != CommonName || !c.IsCA || !c.BasicConstraintsValid || c.MaxPathLen != 0 || !c.MaxPathLenZero {
		t.Errorf("CA 基本字段不对：CN=%q IsCA=%v MaxPathLen=%d MaxPathLenZero=%v", c.Subject.CommonName, c.IsCA, c.MaxPathLen, c.MaxPathLenZero)
	}
	if !c.PermittedDNSDomainsCritical || !slices.Equal(c.PermittedDNSDomains, MITMHosts) {
		t.Errorf("名称约束不对：critical=%v domains=%v", c.PermittedDNSDomainsCritical, c.PermittedDNSDomains)
	}
	if !excludesAllIPs(c.ExcludedIPRanges) || !slices.Equal(c.ExtKeyUsage, []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}) {
		t.Errorf("加固字段不对：ExcludedIPRanges=%v ExtKeyUsage=%v", c.ExcludedIPRanges, c.ExtKeyUsage)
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

// signCA 用 caTemplate 经 mod 修改后生成一张自签 CA，返回证书和私钥的 PEM。
func signCA(t *testing.T, mod func(*x509.Certificate)) (certPEM, keyPEM []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := caTemplate(time.Now())
	if mod != nil {
		mod(tpl)
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	kder, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kder})
}

func writeCA(t *testing.T, dir string, certPEM, keyPEM []byte) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "ca.pem"), certPEM, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ca.key"), keyPEM, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestLoadOrCreateRefusesBrokenOrForeignCA(t *testing.T) {
	goodCert, goodKey := signCA(t, nil)
	_, otherKey := signCA(t, nil)
	looseCert, looseKey := signCA(t, func(c *x509.Certificate) {
		c.PermittedDNSDomains, c.PermittedDNSDomainsCritical = nil, false
	})
	cases := map[string]struct{ cert, key []byte }{
		"ca.pem 损坏":  {[]byte("garbage"), goodKey},
		"ca.key 损坏":  {goodCert, []byte("garbage")},
		"没有名称约束的 CA": {looseCert, looseKey},
		"私钥与证书不匹配":   {goodCert, otherKey},
	}
	for name, tc := range cases {
		dir := t.TempDir()
		writeCA(t, dir, tc.cert, tc.key)
		if _, err := LoadOrCreate(dir); err == nil {
			t.Errorf("%s：应返回错误", name)
		}
		if b, _ := os.ReadFile(filepath.Join(dir, "ca.pem")); !bytes.Equal(b, tc.cert) {
			t.Errorf("%s：ca.pem 被覆盖了", name)
		}
	}
}

// 只剩一个文件说明上次生成中途中断，应重新生成一对新的。
func TestLoadOrCreateRegeneratesIncomplete(t *testing.T) {
	for _, left := range []string{"ca.key", "ca.pem"} {
		dir := t.TempDir()
		certPEM, keyPEM := signCA(t, nil)
		writeCA(t, dir, certPEM, keyPEM)
		gone := map[string]string{"ca.key": "ca.pem", "ca.pem": "ca.key"}[left]
		if err := os.Remove(filepath.Join(dir, gone)); err != nil {
			t.Fatal(err)
		}
		ca, err := LoadOrCreate(dir)
		if err != nil {
			t.Fatalf("只剩 %s：%v", left, err)
		}
		if bytes.Equal(ca.CertPEM(), certPEM) {
			t.Errorf("只剩 %s：应生成新的 CA", left)
		}
		if again, err := LoadOrCreate(dir); err != nil || !bytes.Equal(again.CertPEM(), ca.CertPEM()) {
			t.Errorf("只剩 %s：重新生成后应能再次加载同一张证书，err=%v", left, err)
		}
	}
}

func TestLoadOrCreateTightensKeyPerm(t *testing.T) {
	dir := t.TempDir()
	if _, err := LoadOrCreate(dir); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "ca.key")
	if err := os.Chmod(keyPath, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreate(dir); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(keyPath); fi.Mode().Perm() != 0o600 {
		t.Fatalf("ca.key 权限 %o，期望 0600", fi.Mode().Perm())
	}
}

func TestValidatePEM(t *testing.T) {
	good, _ := signCA(t, nil)
	if err := ValidatePEM(good); err != nil {
		t.Fatalf("合格的 CA 没通过：%v", err)
	}
	if ValidatePEM([]byte("garbage")) == nil {
		t.Error("非 PEM 内容应返回错误")
	}
	bad := map[string]func(*x509.Certificate){
		"名称不同": func(c *x509.Certificate) { c.Subject.CommonName = "other CA" },
		"已过期": func(c *x509.Certificate) {
			c.NotBefore, c.NotAfter = time.Now().Add(-48*time.Hour), time.Now().Add(-time.Hour)
		},
		"不是 CA": func(c *x509.Certificate) {
			c.IsCA, c.MaxPathLenZero, c.KeyUsage = false, false, x509.KeyUsageDigitalSignature
		},
		"MaxPathLen 未限制": func(c *x509.Certificate) { c.MaxPathLen, c.MaxPathLenZero = -1, false },
		"名称约束不是关键":       func(c *x509.Certificate) { c.PermittedDNSDomainsCritical = false },
		"多允许一个域名":        func(c *x509.Certificate) { c.PermittedDNSDomains = append(c.PermittedDNSDomains, "evil.example") },
		"少允许一个域名":        func(c *x509.Certificate) { c.PermittedDNSDomains = c.PermittedDNSDomains[:1] },
		"没有排除 IP":        func(c *x509.Certificate) { c.ExcludedIPRanges = nil },
		"只排除 IPv4":       func(c *x509.Certificate) { c.ExcludedIPRanges = []*net.IPNet{allIPv4} },
		"扩展用途过宽":         func(c *x509.Certificate) { c.ExtKeyUsage = append(c.ExtKeyUsage, x509.ExtKeyUsageClientAuth) },
		"没有扩展用途":         func(c *x509.Certificate) { c.ExtKeyUsage = nil },
	}
	for name, mod := range bad {
		certPEM, _ := signCA(t, mod)
		if err := ValidatePEM(certPEM); err == nil {
			t.Errorf("%s：应校验失败", name)
		}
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
		if len(c.Leaf.IPAddresses) != 0 {
			t.Errorf("叶子证书不应带 IP SAN：%v", c.Leaf.IPAddresses)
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

// 用 CA 私钥手工签越界的证书，名称约束和扩展用途限制应让验证失败。
func TestCARejectsOutOfScopeCerts(t *testing.T) {
	ca, err := LoadOrCreate(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca.cert)
	cases := map[string]struct {
		dns    []string
		ips    []net.IP
		usage  x509.ExtKeyUsage
		verify x509.VerifyOptions
		reason x509.InvalidReason
	}{
		"其他域名":       {dns: []string{"example.com"}, usage: x509.ExtKeyUsageServerAuth, verify: x509.VerifyOptions{DNSName: "example.com"}, reason: x509.CANotAuthorizedForThisName},
		"IP SAN":     {dns: []string{DailyHost}, ips: []net.IP{net.IPv4(127, 0, 0, 1)}, usage: x509.ExtKeyUsageServerAuth, verify: x509.VerifyOptions{DNSName: "127.0.0.1"}, reason: x509.CANotAuthorizedForThisName},
		"clientAuth": {dns: []string{DailyHost}, usage: x509.ExtKeyUsageClientAuth, verify: x509.VerifyOptions{KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}, reason: x509.IncompatibleUsage},
	}
	for name, tc := range cases {
		tpl := &x509.Certificate{
			SerialNumber: randomSerial(),
			Subject:      pkix.Name{CommonName: tc.dns[0]},
			DNSNames:     tc.dns,
			IPAddresses:  tc.ips,
			NotBefore:    time.Now().Add(-time.Hour),
			NotAfter:     time.Now().Add(time.Hour),
			KeyUsage:     x509.KeyUsageDigitalSignature,
			ExtKeyUsage:  []x509.ExtKeyUsage{tc.usage},
		}
		der, err := x509.CreateCertificate(rand.Reader, tpl, ca.cert, &ca.leafKey.PublicKey, ca.key)
		if err != nil {
			t.Fatal(err)
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			t.Fatal(err)
		}
		opts := tc.verify
		opts.Roots = roots
		_, err = cert.Verify(opts)
		var ie x509.CertificateInvalidError
		if !errors.As(err, &ie) || ie.Reason != tc.reason {
			t.Errorf("%s：期望 reason %d 的错误，得到 %v", name, tc.reason, err)
		}
	}
}
