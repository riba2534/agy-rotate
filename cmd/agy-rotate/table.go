package main

import (
	"io"
	"strings"
	"unicode"
)

// writeTable 把 rows 按列左对齐写到 w，列间空两格，行尾不留空格。
// 列宽按终端显示宽度计算（中日韩文字、全角符号占两格）；text/tabwriter 按字符数计算，遇到中文会错位。
func writeTable(w io.Writer, rows [][]string) error {
	var widths []int
	cells := make([][]string, len(rows))
	for i, row := range rows {
		cells[i] = make([]string, len(row))
		for j, c := range row {
			c = cleanCell(c)
			cells[i][j] = c
			if j == len(widths) {
				widths = append(widths, 0)
			}
			widths[j] = max(widths[j], displayWidth(c))
		}
	}
	var b strings.Builder
	for _, row := range cells {
		var line strings.Builder
		for j, c := range row {
			line.WriteString(c)
			if j < len(row)-1 {
				line.WriteString(strings.Repeat(" ", widths[j]-displayWidth(c)+2))
			}
		}
		b.WriteString(strings.TrimRight(line.String(), " "))
		b.WriteByte('\n')
	}
	_, err := io.WriteString(w, b.String())
	return err
}

// cleanCell 把制表符、换行等控制字符换成空格，避免单元格内容打乱表格。
func cleanCell(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
}

// displayWidth 返回字符串在等宽终端里占的格数。
func displayWidth(s string) int {
	n := 0
	for _, r := range s {
		n += runeWidth(r)
	}
	return n
}

// wideRanges 是 Unicode East Asian Width 为 Wide 或 Fullwidth 的主要区段。
var wideRanges = [][2]rune{
	{0x1100, 0x115F},   // 谚文字母
	{0x2E80, 0x303E},   // 中日韩部首、康熙部首、中日韩符号和标点
	{0x3041, 0x33FF},   // 平假名、片假名、注音、中日韩兼容字符
	{0x3400, 0x4DBF},   // 中日韩统一表意文字扩展 A
	{0x4E00, 0x9FFF},   // 中日韩统一表意文字
	{0xA000, 0xA4CF},   // 彝文
	{0xA960, 0xA97F},   // 谚文字母扩展 A
	{0xAC00, 0xD7A3},   // 谚文音节
	{0xF900, 0xFAFF},   // 中日韩兼容表意文字
	{0xFE10, 0xFE19},   // 竖排符号
	{0xFE30, 0xFE6F},   // 中日韩兼容形式、小写变体
	{0xFF00, 0xFF60},   // 全角 ASCII、全角标点
	{0xFFE0, 0xFFE6},   // 全角符号
	{0x1F300, 0x1F64F}, // 杂项符号和象形文字、表情
	{0x1F900, 0x1F9FF}, // 补充符号和象形文字
	{0x20000, 0x2FFFD}, // 中日韩统一表意文字扩展 B 及以后
	{0x30000, 0x3FFFD},
}

func runeWidth(r rune) int {
	switch {
	case unicode.IsControl(r), unicode.In(r, unicode.Mn, unicode.Me),
		r == 0x200B, r == 0x200D, r >= 0xFE00 && r <= 0xFE0F:
		return 0 // 控制字符、组合附加符号、零宽字符、变体选择符
	}
	for _, rg := range wideRanges {
		if r < rg[0] {
			return 1
		}
		if r <= rg[1] {
			return 2
		}
	}
	return 1
}
