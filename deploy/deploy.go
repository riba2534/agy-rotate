// Package deploy 内嵌部署模板：Docker Compose 文件和 agy 包装脚本。
package deploy

import (
	_ "embed"
	"strings"
	"text/template"
)

//go:embed compose.yaml.tmpl
var composeTmpl string

//go:embed agy-shim.sh.tmpl
var shimTmpl string

// ComposeParams 是 compose.yaml 模板参数。
type ComposeParams struct {
	Image     string // 例如 agy-rotate:local
	WebPort   int    // 看板端口，宿主和容器相同
	ProxyPort int    // 代理端口，宿主和容器相同
	TZ        string
}

// ShimParams 是 agy 包装脚本模板参数。
type ShimParams struct {
	RealAgy      string // 原版 agy 的绝对路径
	ProxyAddr    string // 例如 127.0.0.1:18121
	TerminalMode string // proxy：终端模式走代理（CA 已受信任）；direct：终端模式直连
}

// ShimMarker 出现在生成的包装脚本里，用来识别脚本是不是本工具写的。
const ShimMarker = "# agy-rotate shim"

// Compose 渲染 compose.yaml。
func Compose(p ComposeParams) (string, error) { return render(composeTmpl, p) }

// Shim 渲染 agy 包装脚本。
func Shim(p ShimParams) (string, error) { return render(shimTmpl, p) }

func render(text string, data any) (string, error) {
	t, err := template.New("").Option("missingkey=error").Funcs(template.FuncMap{
		// shq 生成单引号包起来的 shell 字面量。
		"shq": func(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" },
	}).Parse(text)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	if err := t.Execute(&b, data); err != nil {
		return "", err
	}
	return b.String(), nil
}
