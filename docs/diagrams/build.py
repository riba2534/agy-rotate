#!/usr/bin/env -S uv run python3
"""生成 README 用的三张图：系统架构、请求链路、时序图，各出浅色、深色两套 SVG。

用法：uv run python3 docs/diagrams/build.py        # 输出到 docs/images/
只用标准库。几何坐标写在各图的函数里，配色在 THEMES 里；
文字宽度按字符估算，超出所在框时会打印警告。
"""

from __future__ import annotations

import html
import pathlib
import sys

OUT = pathlib.Path(__file__).resolve().parent.parent / "images"

FONT = ('-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", '
        '"Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", Helvetica, Arial, sans-serif')
MONO = '"SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'

THEMES = {
    "light": {
        "bg": "#FFFFFF", "frame": "#E2E8F0", "text": "#0F172A", "muted": "#475569", "faint": "#94A3B8",
        "card": "#FFFFFF", "card_line": "#CBD5E1", "chip": "#F8FAFC", "chip_line": "#E2E8F0",
        "host": "#F8FAFC", "host_line": "#CBD5E1", "host_ink": "#475569",
        "svc": "#F5F3FF", "svc_line": "#C4B5FD", "svc_ink": "#6D28D9",
        "goo": "#EFF6FF", "goo_line": "#93C5FD", "goo_ink": "#1D4ED8",
        "req": "#6D28D9", "api": "#2563EB", "mgmt": "#64748B", "trust": "#D97706",
        "ok": "#15803D", "ok_bg": "#F0FDF4", "err": "#B91C1C", "err_bg": "#FEF2F2",
        "warn": "#C2410C", "warn_bg": "#FFF7ED", "dec": "#B45309", "dec_bg": "#FFFBEB",
        "loop_bg": "#F5F3FF", "note": "#FFFBEB", "note_line": "#FCD34D",
        "shadow": "#0F172A", "shadow_op": "0.07", "g1": "#4285F4", "g2": "#6D28D9",
        "sec1": "#F8FAFC", "sec2": "#F5F3FF",
    },
    "dark": {
        "bg": "#0D1117", "frame": "#30363D", "text": "#E6EDF3", "muted": "#A0AAB6", "faint": "#6E7681",
        "card": "#161B22", "card_line": "#30363D", "chip": "#0D1117", "chip_line": "#30363D",
        "host": "#11161D", "host_line": "#30363D", "host_ink": "#A0AAB6",
        "svc": "#17132B", "svc_line": "#5B4BB7", "svc_ink": "#C4B5FD",
        "goo": "#0C1A2E", "goo_line": "#1F4FA8", "goo_ink": "#93C5FD",
        "req": "#A78BFA", "api": "#60A5FA", "mgmt": "#8B949E", "trust": "#F0B429",
        "ok": "#3FB950", "ok_bg": "#0F2418", "err": "#F85149", "err_bg": "#2A1213",
        "warn": "#F0883E", "warn_bg": "#2A1A0E", "dec": "#F0B429", "dec_bg": "#231C0B",
        "loop_bg": "#17132B", "note": "#231C0B", "note_line": "#7D5E12",
        "shadow": "#000000", "shadow_op": "0.45", "g1": "#4285F4", "g2": "#6D28D9",
        "sec1": "#11161D", "sec2": "#17132B",
    },
}

WARN: list[str] = []


# ---------------------------------------------------------------- 文字宽度

def char_w(ch: str, mono: bool) -> float:
    o = ord(ch)
    if o >= 0x2E80 or 0x2460 <= o <= 0x24FF or ch in "，。：；（）、“”《》【】！？…→←↔≤≥":
        return 1.0
    if mono:
        return 0.6
    if ch in " ·":
        return 0.3
    if ch in "il.,:;|!'()[]":
        return 0.3
    if ch in "mwMW":
        return 0.85
    if ch.isupper():
        return 0.66
    if ch.isdigit():
        return 0.57
    return 0.54


def tw(s: str, size: float, mono: bool = False) -> float:
    return sum(char_w(c, mono) for c in s) * size


# ---------------------------------------------------------------- 画布

class Canvas:
    def __init__(self, name: str, w: int, h: int, title: str, desc: str):
        self.name, self.w, self.h, self.title, self.desc = name, w, h, title, desc
        self.items: list[str] = []
        self.markers: set[str] = set()

    def add(self, s: str) -> None:
        self.items.append(s)

    # 基本形状
    def rect(self, x, y, w, h, cls, rx=12, shadow=False, dash=False):
        f = ' filter="url(#shadow)"' if shadow else ""
        d = ' stroke-dasharray="6 5"' if dash else ""
        self.add(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" class="{cls}"{f}{d}/>')

    def text(self, x, y, s, size=13, cls="t", weight=400, anchor="start", mono=False, maxw=None):
        if maxw is not None and tw(s, size, mono) > maxw + 0.5:
            WARN.append(f"{self.name}: 文字超宽 {tw(s, size, mono):.0f}>{maxw:.0f}：{s}")
        fam = ' font-family="{}"'.format(html.escape(MONO)) if mono else ""
        w = f' font-weight="{weight}"' if weight != 400 else ""
        a = f' text-anchor="{anchor}"' if anchor != "start" else ""
        self.add(f'<text x="{x}" y="{y}" font-size="{size}" class="{cls}"{w}{a}{fam}>{html.escape(s)}</text>')

    def rich(self, x, y, parts, size=13, anchor="start", maxw=None):
        """parts: [(文字, cls, weight, mono)]，同一行混排。"""
        total = sum(tw(p[0], size, p[3]) for p in parts)
        if maxw is not None and total > maxw + 0.5:
            WARN.append(f"{self.name}: 文字超宽 {total:.0f}>{maxw:.0f}：{''.join(p[0] for p in parts)}")
        if anchor == "middle":
            x = x - total / 2
        spans = []
        for s, cls, weight, mono in parts:
            fam = ' font-family="{}"'.format(html.escape(MONO)) if mono else ""
            w = f' font-weight="{weight}"' if weight != 400 else ""
            spans.append(f'<tspan class="{cls}"{w}{fam}>{html.escape(s)}</tspan>')
        self.add(f'<text x="{x:.1f}" y="{y}" font-size="{size}" xml:space="preserve">{"".join(spans)}</text>')

    def marker(self, color_cls: str) -> str:
        self.markers.add(color_cls)
        return f"url(#ah-{color_cls})"

    def route(self, pts, color, dash=False, width=1.8, start_arrow=False, end_arrow=True, r=9):
        """正交折线，拐角圆角。color 是主题色名（req/api/mgmt/trust…）。"""
        d = f"M{pts[0][0]},{pts[0][1]}"
        for i in range(1, len(pts) - 1):
            (x0, y0), (x1, y1), (x2, y2) = pts[i - 1], pts[i], pts[i + 1]
            l1 = max(abs(x1 - x0), abs(y1 - y0))
            l2 = max(abs(x2 - x1), abs(y2 - y1))
            rr = min(r, l1 / 2, l2 / 2)
            ax = x1 - (rr if x1 > x0 else -rr if x1 < x0 else 0)
            ay = y1 - (rr if y1 > y0 else -rr if y1 < y0 else 0)
            bx = x1 + (rr if x2 > x1 else -rr if x2 < x1 else 0)
            by = y1 + (rr if y2 > y1 else -rr if y2 < y1 else 0)
            d += f" L{ax},{ay} Q{x1},{y1} {bx},{by}"
        d += f" L{pts[-1][0]},{pts[-1][1]}"
        attrs = f'class="ln-{color}" stroke-width="{width}"'
        if dash:
            attrs += ' stroke-dasharray="6 5"'
        if end_arrow:
            attrs += f' marker-end="{self.marker(color)}"'
        if start_arrow:
            attrs += f' marker-start="{self.marker(color)}"'
        self.add(f'<path d="{d}" fill="none" {attrs}/>')

    def pill(self, cx, cy, s, color, size=11.5, mono=False, fill="card"):
        w = tw(s, size, mono) + 16
        h = size + 10
        self.add(f'<rect x="{cx - w / 2:.1f}" y="{cy - h / 2:.1f}" width="{w:.1f}" height="{h:.1f}" '
                 f'rx="{h / 2:.1f}" class="fill-{fill} st-{color}" stroke-width="1"/>')
        self.text(round(cx, 1), round(cy + size * 0.36, 1), s, size, f"c-{color}", 500, "middle", mono)
        return w

    def badge(self, cx, cy, s, color, r=10):
        self.add(f'<circle cx="{cx}" cy="{cy}" r="{r}" class="fill-{color}"/>')
        self.text(cx, cy + 4.2, s, 11.5, "on-accent", 700, "middle")

    def icon(self, kind, x, y, color, s=20):
        """简单线框图标，左上角 (x, y)，边长 s。"""
        k = s / 20
        g = f'<g transform="translate({x},{y}) scale({k})" class="ic-{color}" fill="none" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
        p = {
            "terminal": '<rect x="1.5" y="3" width="17" height="14" rx="2.5"/><path d="M5 8l3 2.5-3 2.5M10 13h4.5"/>',
            "editor": '<rect x="1.5" y="3" width="17" height="14" rx="2.5"/><path d="M1.5 7h17M5 10.5h6M5 13.5h9"/>',
            "script": '<path d="M5 2h7l4 4v12H5z"/><path d="M12 2v4h4M8 11l-1.8 1.8L8 14.6M11 11l1.8 1.8L11 14.6"/>',
            "process": '<circle cx="10" cy="10" r="3"/><path d="M10 1.8v2.4M10 15.8v2.4M1.8 10h2.4M15.8 10h2.4M4.2 4.2l1.7 1.7M14.1 14.1l1.7 1.7M4.2 15.8l1.7-1.7M14.1 5.9l1.7-1.7"/>',
            "key": '<circle cx="6.5" cy="13.5" r="3.5"/><path d="M9 11l8-8M14 6l2.5 2.5M12 8l2 2"/>',
            "browser": '<rect x="1.5" y="3" width="17" height="14" rx="2.5"/><path d="M1.5 7h17"/><circle cx="4.5" cy="5" r=".6"/><circle cx="6.8" cy="5" r=".6"/>',
            "cli": '<path d="M3 5l4 5-4 5M9 15h8"/>',
            "folder": '<path d="M2 5.5A1.5 1.5 0 013.5 4h4l2 2h7A1.5 1.5 0 0118 7.5v8a1.5 1.5 0 01-1.5 1.5h-13A1.5 1.5 0 012 15.5z"/>',
            "proxy": '<path d="M2 6h11l-3-3M18 14H7l3 3"/>',
            "pool": '<rect x="3" y="3" width="14" height="4" rx="1.5"/><rect x="3" y="8.5" width="14" height="4" rx="1.5"/><rect x="3" y="14" width="14" height="4" rx="1.5"/>',
            "dash": '<rect x="2" y="2" width="16" height="16" rx="2.5"/><path d="M6 14V10M10 14V6M14 14v-5"/>',
            "db": '<ellipse cx="10" cy="4.5" rx="7" ry="2.5"/><path d="M3 4.5v11c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-11M3 10c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>',
            "cloud": '<path d="M6 16h9a3.5 3.5 0 00.4-7A5 5 0 005.6 8.4 3.8 3.8 0 006 16z"/>',
            "globe": '<circle cx="10" cy="10" r="8"/><path d="M2 10h16M10 2c2.3 2.2 3.4 4.9 3.4 8s-1.1 5.8-3.4 8c-2.3-2.2-3.4-4.9-3.4-8S7.7 4.2 10 2z"/>',
            "shield": '<path d="M10 2l7 3v5c0 4.2-2.9 7-7 8-4.1-1-7-3.8-7-8V5z"/><path d="M7 10l2.2 2.2L13.5 8"/>',
            "laptop": '<rect x="3.5" y="4" width="13" height="9" rx="1.5"/><path d="M1.5 16h17"/>',
            "box": '<path d="M10 2l7.5 4v8L10 18l-7.5-4V6z"/><path d="M2.5 6L10 10l7.5-4M10 10v8"/>',
            "lock": '<rect x="4" y="9" width="12" height="9" rx="2"/><path d="M7 9V6.5a3 3 0 016 0V9"/>',
        }[kind]
        self.add(g + p + "</g>")

    # 组件卡片：图标 + 标题 + 副标题（可选等宽）+ 若干说明行
    def card(self, x, y, w, h, icon, color, title, sub=None, sub_mono=True, lines=(), line_size=12.5,
             line_gap=19, cls="card", title_size=15):
        self.rect(x, y, w, h, f"fill-{cls} st-card_line", 12, shadow=True)
        self.icon(icon, x + 14, y + 14, color, 20)
        self.text(x + 42, y + 29, title, title_size, "t", 700, maxw=w - 54)
        ty = y + 29
        if sub:
            ty += 20
            self.text(x + 42, ty, sub, 12, "m", 400, mono=sub_mono, maxw=w - 54)
        if lines:
            ty += 8
        for ln in lines:
            ty += line_gap
            if isinstance(ln, list):
                self.rich(x + 16, ty, ln, line_size, maxw=w - 28)
            else:
                self.text(x + 16, ty, ln, line_size, "m", maxw=w - 28)
        if ty + 10 > y + h:
            WARN.append(f"{self.name}: 卡片内容溢出 {title}（{ty + 10:.0f}>{y + h}）")

    def band(self, x, y, w, h, kind, icon, label, tab_x=16):
        self.rect(x, y, w, h, f"fill-{kind} st-{kind}_line", 18, dash=(kind == "svc"))
        tw_ = tw(label, 13.5) * 1.06 + 46
        self.rect(x + tab_x, y - 13, tw_, 26, f"fill-{kind} st-{kind}_line", 13)
        self.icon(icon, x + tab_x + 10, y - 8, f"{kind}_ink", 16)
        self.text(x + tab_x + 32, y + 5, label, 13.5, f"c-{kind}_ink", 700)

    def header(self, title, subtitle):
        self.add('<rect x="36" y="28" width="34" height="34" rx="9" fill="url(#logo)"/>')
        self.add('<g transform="translate(36,28) scale(0.1328)" fill="none" stroke="#fff" stroke-width="17" stroke-linecap="round">'
                 '<path d="M66.9 117.2 A62 62 0 0 1 175.5 88.2"/><path d="M189.1 138.8 A62 62 0 0 1 80.5 167.8"/></g>')
        self.add('<g transform="translate(36,28) scale(0.1328)" fill="#fff"><polygon points="188.4,103.5 186.5,76.3 162,96.9"/>'
                 '<polygon points="67.6,152.5 69.5,179.7 94,159.1"/>'
                 '<path d="M128 100 C130.6 117.6 138.4 125.4 156 128 C138.4 130.6 130.6 138.4 128 156 C125.4 138.4 117.6 130.6 100 128 C117.6 125.4 125.4 117.6 128 100 Z"/></g>')
        self.text(84, 52, title, 22, "t", 700)
        self.text(84, 76, subtitle, 13.5, "m")

    def legend(self, x, y, entries, gap=22):
        """entries: [(色名, 是否虚线, 文字)]，右对齐到 x，单列向下排。"""
        for i, (color, dash, label) in enumerate(entries):
            yy = y + i * gap
            lw = tw(label, 12)
            self.route([(x - lw - 44, yy), (x - lw - 12, yy)], color, dash=dash, width=2)
            self.text(x - lw, yy + 4, label, 12, "m")

    def render(self, theme: str) -> str:
        c = THEMES[theme]
        css = [
            f"text{{font-family:{FONT};}}",
            f".t{{fill:{c['text']};}} .m{{fill:{c['muted']};}} .f{{fill:{c['faint']};}}",
            ".on-accent{fill:#fff;}",
        ]
        for k, v in c.items():
            if not v.startswith("#"):
                continue
            css.append(f".fill-{k}{{fill:{v};}} .st-{k}{{stroke:{v};}} .c-{k}{{fill:{v};}} "
                       f".ln-{k}{{stroke:{v};}} .ic-{k}{{stroke:{v};}} .ah-{k}{{fill:{v};}}")
        defs = [
            f'<linearGradient id="logo" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{c["g1"]}"/>'
            f'<stop offset="1" stop-color="{c["g2"]}"/></linearGradient>',
            f'<filter id="shadow" x="-10%" y="-10%" width="120%" height="140%"><feDropShadow dx="0" dy="2" '
            f'stdDeviation="3" flood-color="{c["shadow"]}" flood-opacity="{c["shadow_op"]}"/></filter>',
        ]
        for m in sorted(self.markers):
            defs.append(f'<marker id="ah-{m}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" '
                        f'orient="auto-start-reverse"><path d="M0,0.8 L9.5,5 L0,9.2 z" class="ah-{m}"/></marker>')
        return (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.w}" height="{self.h}" viewBox="0 0 {self.w} {self.h}" '
            f'role="img" aria-labelledby="t d">\n<title id="t">{html.escape(self.title)}</title>\n'
            f'<desc id="d">{html.escape(self.desc)}</desc>\n<defs>{"".join(defs)}</defs>\n'
            f'<style>{" ".join(css)}</style>\n'
            f'<rect x="0.5" y="0.5" width="{self.w - 1}" height="{self.h - 1}" rx="20" class="fill-bg st-frame"/>\n'
            + "\n".join(self.items) + "\n</svg>\n"
        )


# ---------------------------------------------------------------- 图一：系统架构

def architecture() -> Canvas:
    c = Canvas("architecture", 1000, 1128, "agy-rotate 系统架构",
               "agy 的 Cloud Code 请求经包装脚本进入本机代理，代理换上付费 Pro 账号池的令牌后发给 Google；"
               "看板和命令行管理账号池，后台定时刷新令牌和额度。")
    c.header("agy-rotate 系统架构", "agy 发往 Google Cloud Code 的请求，在本机代理里换上付费 Pro 账号池的令牌")
    c.legend(964, 30, [("req", False, "请求链路"), ("api", False, "调用 Google"),
                       ("mgmt", False, "管理与后台"), ("trust", True, "信任与挂载")], gap=19)

    # ---- 你的电脑
    c.band(24, 108, 952, 252, "host", "laptop", "你的电脑 · macOS")
    c.card(44, 140, 116, 62, "terminal", "req", "终端", "agy")
    c.card(44, 218, 116, 62, "editor", "req", "编辑器", "agy acp")
    c.card(184, 140, 252, 140, "script", "req", "包装脚本", "~/.local/bin/agy", lines=[
        "· 先探测代理 /healthz（1 秒）",
        [("· 终端：设置 ", "m", 400, False), ("HTTPS_PROXY", "m", 400, True)],
        [("· ACP：加 ", "m", 400, False), ("--cloud_code_endpoint", "m", 400, True)],
        "· 离线或 BYPASS：运行原版 agy",
    ], line_size=12, line_gap=18)
    c.card(460, 140, 228, 92, "process", "req", "agy 进程（原版）", "/opt/homebrew/bin/agy",
           lines=["请求带着 agy 自己登录的令牌"], line_size=12)
    c.card(184, 296, 236, 56, "key", "trust", "macOS 钥匙串：信任本地 CA", None, lines=[], title_size=13.5)
    c.card(712, 140, 248, 136, "folder", "trust", "部署目录", "~/.config/agy-rotate-docker", lines=[
        [("compose.yaml · .env", "m", 400, True), ("（0600）", "m", 400, False)],
        [("data/agy-rotate.db", "m", 400, True), ("（0600）", "m", 400, False)],
        [("data/ca.pem · ca.key", "m", 400, True), ("：挂载为 /data", "m", 400, False)],
    ], line_size=11.5, line_gap=18)
    c.card(712, 292, 116, 56, "browser", "mgmt", "浏览器", None, lines=[])
    c.card(844, 292, 116, 56, "cli", "mgmt", "命令行", None, lines=[])
    # 你的电脑内部连线
    c.route([(160, 171), (184, 171)], "req")
    c.route([(160, 249), (172, 249), (172, 200), (184, 200)], "req")
    c.route([(436, 186), (460, 186)], "req")
    c.route([(420, 324), (482, 324), (482, 232)], "trust", dash=True)
    c.pill(482, 296, "校验中间人证书", "trust", size=11)

    # ---- agy-rotate 容器
    c.band(24, 412, 952, 456, "svc", "box", "agy-rotate 容器 · Docker Compose")
    # 代理
    c.rect(44, 448, 600, 400, "fill-card st-card_line", 14, shadow=True)
    c.icon("proxy", 60, 462, "req", 20)
    c.rich(88, 478, [("代理  ", "t", 700, False), ("internal/proxy", "m", 400, True)], 15)
    c.text(628, 478, "127.0.0.1:18121", 12.5, "c-req", 600, "end", mono=True)
    # 入口
    for x, w, t1, t2 in ((384, 120, "CONNECT", "终端模式"), (520, 108, "HTTP", "ACP endpoint")):
        c.rect(x, 504, w, 54, "fill-chip st-chip_line", 10)
        c.text(x + w / 2, 526, t1, 13, "t", 700, "middle", mono=True, maxw=w - 12)
        c.text(x + w / 2, 546, t2, 11.5, "m", 400, "middle", maxw=w - 12)
    # agy 进程 → 两个入口
    c.route([(552, 232), (552, 384), (444, 384), (444, 504)], "req", width=2)
    c.route([(652, 232), (652, 396), (574, 396), (574, 504)], "req", width=2)
    c.pill(400, 384, "HTTPS_PROXY", "req", mono=True)
    c.pill(574, 440, "--cloud_code_endpoint", "req", mono=True, size=11)
    # 隧道
    c.rect(60, 504, 200, 54, "fill-chip st-chip_line", 10)
    c.text(76, 526, "TCP 隧道", 13.5, "t", 700)
    c.text(76, 546, "其他域名，原样转发、不解开", 11.5, "m", maxw=176)
    c.route([(384, 531), (260, 531)], "req")
    c.pill(322, 531, "其他域名", "req", size=11)
    # 中间人
    c.rect(384, 584, 160, 60, "fill-chip st-chip_line", 10)
    c.text(398, 607, "TLS 中间人", 13.5, "t", 700)
    c.text(398, 628, "只解开 cloudcode-pa", 11.5, "m", maxw=136)
    c.route([(444, 558), (444, 584)], "req")
    # 本地 CA
    c.rect(120, 584, 228, 60, "fill-chip st-chip_line", 10)
    c.icon("lock", 132, 595, "trust", 18)
    c.text(158, 607, "本地 CA", 13.5, "t", 700)
    c.text(158, 628, "ECDSA P-256 · 名称约束", 11.5, "m", maxw=180)
    c.route([(348, 614), (384, 614)], "trust", dash=True)
    # 转发器
    c.rect(384, 668, 244, 164, "fill-chip st-chip_line", 10)
    c.text(398, 692, "转发器", 13.5, "t", 700)
    steps = ["① 读出 method、model", "② 对话请求按模型分组", "③ 向账号池选号、取令牌",
             "④ 换 Authorization、project", "⑤ 出错换号重发，最多 12 轮", "⑥ 响应原样流式返回"]
    for i, s in enumerate(steps):
        c.text(398, 716 + i * 19, s, 12, "m", maxw=220)
    c.route([(444, 644), (444, 668)], "req")
    c.route([(574, 558), (574, 668)], "req")
    # 改写规则
    c.rect(120, 668, 228, 164, "fill-note st-note_line", 10)
    c.text(134, 692, "改写规则", 13.5, "t", 700)
    rules = [
        [("Authorization", "t", 600, True), (" → 池里账号的令牌", "m", 400, False)],
        [("project", "t", 600, True), (" → 所选账号的 project", "m", 400, False)],
        [("对话内容、模型名", "t", 600, False), (" → 原样", "m", 400, False)],
        [("User-Agent", "t", 600, True), (" 等请求头 → 原样", "m", 400, False)],
        [("Google 的响应", "t", 600, False), (" → 原样流式返回", "m", 400, False)],
    ]
    for i, r in enumerate(rules):
        c.rich(134, 718 + i * 22, r, 11.5, maxw=204)

    # 看板与 API
    c.card(680, 448, 276, 148, "dash", "mgmt", "看板与 API", "127.0.0.1:18120 · internal/web", lines=[
        "· 看板页面、JSON API",
        "· 浏览器授权添加账号（PKCE）",
        "· 添加、导入时只收付费 Pro",
        [("· Host 校验 · ", "m", 400, False), ("X-Agy-Rotate", "m", 400, True), (" 请求头", "m", 400, False)],
    ], line_size=12, line_gap=19)
    # 账号池
    c.card(680, 628, 276, 220, "pool", "req", "账号池", "internal/pool", lines=[
        "· 两组各一个当前号，阈值 10%",
        "· 429：该组冷却到恢复时间",
        "· 令牌剩余不到 5 分钟就刷新",
        "· 额度：30 分钟轮询，用后 1 分钟",
        "· 需验证、出错：6 小时复查",
        [("· SQLite：", "m", 400, False), ("/data/agy-rotate.db", "m", 400, True)],
        "· 事件、请求记录 → 看板",
    ], line_size=12, line_gap=19)
    # 浏览器、命令行 → 看板；看板 ↔ 账号池；代理 ↔ 账号池
    c.route([(770, 348), (770, 448)], "mgmt")
    c.route([(902, 348), (902, 448)], "mgmt")
    c.pill(836, 412, "127.0.0.1:18120", "mgmt", mono=True, size=11)
    c.route([(818, 596), (818, 628)], "mgmt", start_arrow=True)
    c.route([(628, 750), (680, 750)], "req", start_arrow=True)
    c.pill(654, 726, "选号", "req", size=11)
    # 挂载
    c.route([(960, 200), (968, 200), (968, 700), (956, 700)], "trust", dash=True)

    # ---- Google
    c.band(24, 908, 952, 196, "goo", "cloud", "Google", tab_x=300)
    c.card(44, 944, 252, 142, "globe", "api", "其他 Google 服务", "aicode.googleapis.com …", lines=[
        "agy 自己的令牌，原样转发",
        "例如登录、配置拉取",
    ], line_size=12)
    c.rect(318, 944, 386, 142, "fill-card st-card_line", 12, shadow=True)
    c.icon("cloud", 332, 958, "api", 20)
    c.text(360, 973, "Google Cloud Code", 15, "t", 700)
    c.text(360, 993, "daily-cloudcode-pa.googleapis.com", 12, "m", mono=True, maxw=330)
    methods = [("streamGenerateContent", "对话（流式）"), ("loadCodeAssist", "账号与订阅档位"),
               ("fetchAvailableModels", "模型目录"), ("retrieveUserQuotaSummary", "两组额度")]
    for i, (m, z) in enumerate(methods):
        yy = 1018 + i * 19
        c.text(332, yy, m, 11.5, "t", 500, mono=True, maxw=176)
        c.text(526, yy, z, 12, "m", maxw=164)
    c.card(724, 944, 232, 142, "shield", "api", "Google OAuth", "oauth2.googleapis.com", lines=[
        "refresh_token 换 access token",
        "添加账号时用授权码换令牌",
    ], line_size=12)
    # 出口连线
    c.route([(100, 558), (100, 944)], "req", width=2)
    c.pill(100, 888, "原样转发", "req", size=11)
    c.route([(506, 832), (506, 944)], "api", width=2)
    c.pill(506, 888, "Bearer：池里账号的令牌", "api", size=11)
    c.route([(700, 848), (700, 944)], "api")
    c.pill(700, 888, "订阅、额度查询", "api", size=11)
    c.route([(880, 848), (880, 944)], "api")
    c.pill(880, 888, "刷新令牌", "api", size=11)
    return c


# ---------------------------------------------------------------- 图二：请求链路

NODE = {  # 节点样式：填充、描边、标题颜色
    "proc": ("card", "card_line", "t"), "dec": ("dec_bg", "dec", "t"), "api": ("card", "api", "t"),
    "ok": ("ok_bg", "ok", "c-ok"), "err": ("err_bg", "err", "c-err"), "neu": ("chip", "mgmt", "t"),
    "warn": ("warn_bg", "warn", "c-warn"),
}


def node(c: Canvas, x, y, w, h, kind, title, lines=(), mono_lines=(), size=13.5, line_size=12):
    fill, line, ink = NODE[kind]
    c.rect(x, y, w, h, f"fill-{fill} st-{line}", 12 if kind != "dec" else 16, shadow=kind in ("proc", "api", "dec"))
    rows = [(title, size, ink, 700, False)] + [(l, line_size, "m", 400, l in mono_lines) for l in lines]
    total = sum(r[1] * 1.45 for r in rows)
    yy = y + (h - total) / 2 + rows[0][1] * 1.05
    cx = x + w / 2
    for i, (t, sz, cls, wt, mono) in enumerate(rows):
        if i == 0 and kind == "dec":
            tw0 = tw(t, sz)
            dx = cx - tw0 / 2 - 12
            c.add(f'<rect x="{dx - 4.5:.1f}" y="{yy - sz * 0.75:.1f}" width="9" height="9" rx="1.5" '
                  f'transform="rotate(45 {dx:.1f} {yy - sz * 0.75 + 4.5:.1f})" class="fill-dec"/>')
        c.text(round(cx, 1), round(yy, 1), t, sz, cls, wt, "middle", mono, maxw=w - 20)
        yy += sz * 1.45
    if yy - rows[-1][1] * 1.45 + 6 > y + h:
        WARN.append(f"{c.name}: 节点内容溢出 {title}")


def stage(c: Canvas, y, h, num, name, alt):
    c.rect(24, y, 952, h, f"fill-{'sec2' if alt else 'sec1'} st-frame", 16)
    c.text(40, y + 30, num, 22, "c-req", 700)
    c.text(40, y + 54, name, 13, "t", 700)


def yes(c, x, y):
    c.pill(x, y, "是", "ok", size=11)


def no(c, x, y):
    c.pill(x, y, "否", "warn", size=11)


def request_flow() -> Canvas:
    c = Canvas("request-flow", 1000, 1716, "agy-rotate 请求链路",
               "从运行 agy 到拿到回复：包装脚本决定是否接入代理，代理按目标域名分流、按分组选号、改写令牌，"
               "再按 Google 的响应原样返回或换号重发。")
    c.header("一次请求的完整链路", "从运行 agy 到拿到回复，请求在包装脚本和代理里经过的每一步")
    c.legend(964, 30, [("req", False, "请求走向"), ("mgmt", False, "退出账号池路径"), ("req", True, "换号重发回路")], gap=21)

    L, M, R = (150, 228), (402, 286), (712, 248)   # 三条纵列的 (x, w)
    lc, mc, rc = L[0] + L[1] / 2, M[0] + M[1] / 2, R[0] + R[1] / 2

    # ① 包装脚本
    stage(c, 104, 352, "①", "包装脚本", False)
    node(c, M[0], 122, M[1], 46, "proc", "运行 agy，或编辑器启动 agy acp")
    node(c, M[0], 194, M[1], 62, "dec", "代理在线，且没设 BYPASS？", ["/healthz 1 秒内返回 200"], ["/healthz 1 秒内返回 200"])
    node(c, R[0], 194, R[1], 62, "neu", "直接运行原版 agy", ["用 agy 自己登录的号，不经过账号池"])
    node(c, M[0], 282, M[1], 50, "dec", "子命令是 acp？")
    node(c, L[0], 360, L[1], 78, "proc", "ACP 模式", ["exec 原版 agy acp，追加", "--cloud_code_endpoint"], ["--cloud_code_endpoint"])
    node(c, R[0], 360, R[1], 78, "proc", "终端模式", ["exec 原版 agy，设置", "HTTPS_PROXY=127.0.0.1:18121"], ["HTTPS_PROXY=127.0.0.1:18121"])
    c.route([(mc, 168), (mc, 194)], "req")
    c.route([(M[0] + M[1], 225), (R[0], 225)], "mgmt")
    no(c, (M[0] + M[1] + R[0]) / 2, 225)
    c.route([(mc, 256), (mc, 282)], "req")
    yes(c, mc + 16, 269)
    c.route([(M[0], 307), (lc, 307), (lc, 360)], "req")
    yes(c, (M[0] + lc) / 2, 307)
    c.route([(M[0] + M[1], 307), (rc, 307), (rc, 360)], "req")
    no(c, (M[0] + M[1] + rc) / 2, 307)

    # ② 进入代理
    stage(c, 472, 300, "②", "进入代理", True)
    node(c, L[0], 492, L[1], 76, "proc", "HTTP 直达代理", ["Cloud Code 请求发到", "127.0.0.1:18121，无需证书"])
    node(c, L[0], 588, L[1], 58, "neu", "其他域名直接出去", ["不经过代理"])
    node(c, R[0], 492, R[1], 60, "proc", "每个 HTTPS 连接先发", ["CONNECT host:443"], ["CONNECT host:443"])
    node(c, R[0], 576, R[1], 66, "dec", "host 是 cloudcode-pa？", ["daily-cloudcode-pa、cloudcode-pa"])
    node(c, R[0], 670, R[1], 62, "neu", "TCP 隧道原样转发", ["不解开 TLS，带 agy 自己的令牌"])
    node(c, M[0], 576, M[1], 66, "proc", "TLS 中间人", ["用本地 CA 签发的证书解开 TLS", "（agy 已信任这张 CA）"])
    node(c, M[0], 690, M[1], 48, "proc", "读出 method 和 model")
    c.route([(lc, 438), (lc, 492)], "req")
    c.route([(rc, 438), (rc, 492)], "req")
    c.route([(rc, 552), (rc, 576)], "req")
    c.route([(rc, 642), (rc, 670)], "mgmt")
    no(c, rc + 16, 656)
    c.route([(R[0], 609), (M[0] + M[1], 609)], "req")
    yes(c, (R[0] + M[0] + M[1]) / 2, 609)
    c.route([(mc, 642), (mc, 690)], "req")
    c.route([(L[0] + L[1], 530), (L[0] + L[1] + 12, 530), (L[0] + L[1] + 12, 714), (M[0], 714)], "req")
    c.route([(L[0], 399), (138, 399), (138, 617), (L[0], 617)], "mgmt")

    # ③ 选号
    stage(c, 788, 316, "③", "选号", False)
    node(c, M[0], 806, M[1], 66, "dec", "是对话请求吗？", ["streamGenerateContent、", "generateContent"],
         ["streamGenerateContent、", "generateContent"], line_size=11)
    node(c, R[0], 806, R[1], 66, "proc", "用 Gemini 组的当前号", ["模型列表、额度、账号检查等", "不看额度和冷却"])
    node(c, M[0], 898, M[1], 70, "proc", "按模型名分组", ["claude-*、gpt-* → Claude/GPT 组", "其余 → Gemini 组"])
    node(c, M[0], 994, M[1], 92, "dec", "该组当前号能用，且剩余 > 阈值？",
         ["阈值默认 10%", "冷却中、需验证、已禁用都算不能用"])
    node(c, L[0], 994, L[1], 92, "warn", "换号", ["换到剩余最多的可用号", "都不高于阈值：继续用当前号", "一个可用的都没有：返回 503"], line_size=11.5)
    c.route([(mc, 742), (mc, 806)], "req")
    c.route([(M[0] + M[1], 839), (R[0], 839)], "req")
    no(c, (M[0] + M[1] + R[0]) / 2, 839)
    c.route([(mc, 872), (mc, 898)], "req")
    yes(c, mc + 16, 885)
    c.route([(mc, 968), (mc, 994)], "req")
    c.route([(M[0], 1040), (L[0] + L[1], 1040)], "req")
    no(c, (M[0] + L[0] + L[1]) / 2, 1040)

    # ④ 改写并发送
    stage(c, 1120, 288, "④", "改写并发送", True)
    node(c, M[0], 1140, M[1], 66, "proc", "取令牌", ["缓存剩余 ≥ 5 分钟直接用", "否则用 refresh_token 刷新"])
    node(c, M[0], 1230, M[1], 92, "proc", "改写请求",
         ["Authorization ← 池里账号的令牌", "project ← 该账号的 project", "其余请求头和请求体原样"])
    node(c, M[0], 1346, M[1], 46, "api", "发给 Google Cloud Code")
    c.route([(mc, 1086), (mc, 1140)], "req")
    yes(c, mc + 16, 1112)
    c.route([(lc, 1086), (lc, 1173), (M[0], 1173)], "req")
    c.route([(rc, 872), (rc, 1173), (M[0] + M[1], 1173)], "req")
    c.route([(mc, 1206), (mc, 1230)], "req")
    c.route([(mc, 1322), (mc, 1346)], "api")

    # ⑤ 处理响应
    stage(c, 1424, 272, "⑤", "处理响应", False)
    node(c, M[0], 1438, M[1], 40, "dec", "看 Google 的响应")
    node(c, L[0], 1506, L[1], 76, "ok", "2xx", ["原样流式返回 agy", "额度最多每分钟刷新一次"])
    node(c, M[0], 1506, M[1], 76, "neu", "503 等 5xx、容量不足", ["上游的全局问题", "原样返回，不换号、不冷却"])
    node(c, R[0], 1506, R[1], 76, "err", "已开始流式返回后出错", ["断开连接，不重发"])
    c.route([(mc, 1478), (mc, 1506)], "mgmt")
    c.route([(mc, 1492), (lc, 1492), (lc, 1506)], "ok", end_arrow=True)
    c.route([(mc, 1492), (rc, 1492), (rc, 1506)], "err", end_arrow=True)
    # 换号重发
    box_y = 1600
    c.rect(150, box_y, 810, 82, "fill-loop_bg st-req", 14, dash=True)
    c.text(166, box_y + 22, "换号重发：排除已试过的号，回到 ③ 选号", 13, "c-req", 700)
    c.text(944, box_y + 22, "最多 12 轮；累计 2 个号返回无恢复时间的 429 就停止", 11.5, "m", anchor="end")
    items = [("429 带恢复时间", "该组冷却到恢复时间"), ("429 无恢复时间", "冷却 60 秒再查额度"),
             ("401", "刷新令牌，同号重发一次"), ("403 需验证、违反条款", "标记状态，移出轮换"), ("网络错误", "换号重试一次")]
    for i, (t, d) in enumerate(items):
        x0 = 166 + i * 156
        c.rect(x0, box_y + 34, 148, 40, "fill-card st-req", 9)
        c.text(x0 + 74, box_y + 51, t, 12, "t", 700, "middle", maxw=140)
        c.text(x0 + 74, box_y + 67, d, 11, "m", 400, "middle", maxw=140)
    c.route([(M[0] + M[1], 1458), (700, 1458), (700, box_y)], "req")
    c.route([(150, box_y + 41), (134, box_y + 41), (134, 980), (lc, 980), (lc, 994)], "req", dash=True, width=2)
    return c


# ---------------------------------------------------------------- 图三：时序图

def sequence() -> Canvas:
    P = {"shim": 92, "agy": 242, "proxy": 414, "pool": 584, "cc": 754, "oauth": 906}
    heads = [
        ("shim", "包装脚本", "~/.local/bin/agy", "script", "req"),
        ("agy", "agy 进程", "原版二进制", "process", "req"),
        ("proxy", "agy-rotate 代理", "127.0.0.1:18121", "proxy", "req"),
        ("pool", "账号池", "internal/pool", "pool", "req"),
        ("cc", "Cloud Code", "daily-cloudcode-pa", "cloud", "api"),
        ("oauth", "Google OAuth", "oauth2.googleapis.com", "shield", "api"),
    ]
    S, M_, R_, N_ = "sec", "m", "r", "note"
    script = [
        (S, "① 启动：包装脚本把 agy 接到代理"),
        (M_, "shim", "proxy", "GET /healthz（1 秒超时）", "mgmt", None),
        (R_, "proxy", "shim", "200", "mgmt", None),
        (M_, "shim", "agy", "exec，带 HTTPS_PROXY", "req", None),
        (M_, "agy", "proxy", "CONNECT cloudcode-pa:443", "req", None),
        (R_, "proxy", "agy", "本地 CA 签发的证书", "req", None),
        (N_, ("shim", "agy"), ["agy 用钥匙串里信任的本地 CA 校验通过"]),
        (S, "② 加载账号、模型和额度（不是对话请求）"),
        (N_, ("shim", "proxy"), ["loadCodeAssist · fetchAvailableModels · retrieveUserQuotaSummary"], True),
        (M_, "agy", "proxy", "同上，带 agy 自己的令牌", "req", None),
        (M_, "proxy", "pool", "选号（不分组）", "req", None),
        (N_, ("pool",), ["用 Gemini 组当前号 P23"]),
        (R_, "pool", "proxy", "P23 的令牌（缓存）", "req", None),
        (M_, "proxy", "cc", "同一个请求，令牌换成 P23 的", "api", None),
        (R_, "cc", "proxy", "P23 的订阅、模型目录、额度", "api", None),
        (R_, "proxy", "agy", "原样返回", "req", None),
        (N_, ("shim", "agy"), ["/quota 显示的是 P23 的额度", "Account 仍显示 agy 自己登录的号"]),
        (S, "③ 对话：当前号额度充足"),
        (M_, "agy", "proxy", "streamGenerateContent", "req", "模型 gemini-4-neon-high"),
        (M_, "proxy", "pool", "选号（Gemini 组）", "req", None),
        (N_, ("pool",), ["P23 剩余 94% > 阈值 10%，保持"]),
        (R_, "pool", "proxy", "P23 的令牌", "req", None),
        (M_, "proxy", "cc", "换上 P23 的令牌转发", "api", None),
        (R_, "cc", "proxy", "200 · 流式响应", "ok", None),
        (R_, "proxy", "agy", "原样流式返回", "ok", None),
        (M_, "proxy", "pool", "回报 200（异步）", "req", None),
        (M_, "pool", "cc", "刷新 P23 的额度", "api", "最多每分钟一次"),
        (S, "④ 对话：当前号额度用尽，换号重发"),
        (M_, "agy", "proxy", "streamGenerateContent", "req", "模型 claude-opus-5-5"),
        (M_, "proxy", "pool", "选号（Claude/GPT 组）", "req", None),
        (R_, "pool", "proxy", "P04 的令牌", "req", None),
        (M_, "proxy", "cc", "换上 P04 的令牌转发", "api", None),
        (R_, "cc", "proxy", "429 · RetryInfo：2 小时后恢复", "err", None),
        (M_, "proxy", "pool", "回报 429", "req", None),
        (N_, ("pool",), ["P04 的 Claude/GPT 组冷却 2 小时"]),
        (M_, "proxy", "pool", "再选号（排除 P04）", "req", None),
        (N_, ("pool",), ["当前号改为剩余最多的 P03"]),
        (R_, "pool", "proxy", "P03 的令牌", "req", None),
        (M_, "proxy", "cc", "同一个请求，换上 P03 的令牌", "api", None),
        (R_, "cc", "proxy", "200 · 流式响应", "ok", None),
        (R_, "proxy", "agy", "原样流式返回（无感）", "ok", None),
        (S, "⑤ 令牌被拒：刷新后同号重发"),
        (M_, "proxy", "cc", "请求（P03 的令牌已失效）", "api", None),
        (R_, "cc", "proxy", "401", "err", None),
        (M_, "proxy", "pool", "强制刷新 P03 的令牌", "req", None),
        (M_, "pool", "oauth", "refresh_token 换 access token", "api", None),
        (R_, "oauth", "pool", "新的 access token", "api", None),
        (R_, "pool", "proxy", "新令牌", "req", None),
        (M_, "proxy", "cc", "同一个号重发", "api", None),
        (R_, "cc", "proxy", "200", "ok", None),
        (S, "⑥ 后台：每分钟一轮检查"),
        (M_, "pool", "oauth", "令牌剩余不到 5 分钟就刷新", "api", None),
        (M_, "pool", "cc", "订阅、额度检查", "api", "超过 30 分钟没刷新的号"),
        (N_, ("proxy", "pool"), ["用尽的窗口过了重置时间也会刷新", "需验证、出错的号每 6 小时复查一次"]),
    ]

    # 先排版：算出每行的 y
    y = 196
    rows, sections = [], []
    for item in script:
        if item[0] == S:
            if sections:
                sections[-1][2] = y - 6
            y += 12
            sections.append([item[1], y - 10, None])
            y += 30
        elif item[0] == N_:
            n = len(item[2])
            rows.append((item, y))
            y += 14 + n * 17 + 6
        else:
            sub = item[5]
            rows.append((item, y + 16))
            y += 32 + (12 if sub else 0)
    sections[-1][2] = y + 4
    H = int(y + 40)

    c = Canvas("sequence", 1000, H, "agy-rotate 时序图",
               "启动、加载额度、正常对话、额度用尽换号重发、令牌被拒后刷新重发、后台轮询六个阶段里，"
               "包装脚本、agy、代理、账号池和 Google 之间的消息顺序。")
    c.header("时序图：一次会话里发生了什么", "从启动 agy 到对话、换号、刷新令牌，以及后台的定时检查")
    c.legend(964, 30, [("req", False, "调用"), ("req", True, "返回"), ("api", False, "调用 Google")], gap=21)

    # 分段底色
    sec_fill = {}
    for i, (title, y0, y1) in enumerate(sections):
        cls = "sec2" if i % 2 else "sec1"
        c.rect(16, y0, 968, y1 - y0, f"fill-{cls} st-frame", 12)
        c.text(32, y0 + 22, title, 13, "c-req", 700)
        sec_fill[(y0, y1)] = cls
    # 参与者
    for key, name, sub, icon, color in heads:
        x = P[key]
        w = 146
        c.rect(x - w / 2, 96, w, 76, "fill-card st-card_line", 12, shadow=True)
        c.icon(icon, x - 10, 104, color, 20)
        c.text(x, 144, name, 13.5, "t", 700, "middle", maxw=w - 12)
        c.text(x, 162, sub, 10.5, "m", 400, "middle", mono=True, maxw=w - 12)
        c.add(f'<line x1="{x}" y1="172" x2="{x}" y2="{H - 24}" class="ln-faint" stroke-width="1.4" stroke-dasharray="4 5"/>')

    def bg_for(yy):
        for (y0, y1), cls in sec_fill.items():
            if y0 <= yy <= y1:
                return cls
        return "bg"

    for item, yy in rows:
        kind = item[0]
        if kind == N_:
            who, lines = item[1], item[2]
            mono = len(item) > 3 and item[3]
            xs = [P[k] for k in who]
            size = 10.5 if mono else 11.5
            wmax = max(tw(l, size, mono) for l in lines) + 24
            x0 = min(xs) - 40 if len(xs) > 1 else xs[0] - wmax / 2
            x1 = max(xs) + 40 if len(xs) > 1 else xs[0] + wmax / 2
            if x1 - x0 < wmax:
                mid = (x0 + x1) / 2
                x0, x1 = mid - wmax / 2, mid + wmax / 2
            h = 10 + len(lines) * 17
            c.rect(round(x0, 1), yy, round(x1 - x0, 1), h, "fill-note st-note_line", 8)
            for i, l in enumerate(lines):
                c.text(round((x0 + x1) / 2, 1), yy + 18 + i * 17, l, size, "t", 400, "middle", mono)
            continue
        a, b, label, color, sub = item[1], item[2], item[3], item[4], item[5]
        xa, xb = P[a], P[b]
        d = 1 if xb > xa else -1
        dash = kind == R_
        c.route([(xa + d * 2, yy), (xb - d * 3, yy)], color, dash=dash, width=1.7)
        mono = all(ord(ch) < 128 for ch in label) and " " not in label.strip()
        mid = (xa + xb) / 2
        lw = tw(label, 11.5, mono)
        if lw + 8 > abs(xb - xa) - 6:
            WARN.append(f"sequence: 消息文字过长 {label}")
        cls = bg_for(yy)
        c.add(f'<rect x="{mid - lw / 2 - 4:.1f}" y="{yy - 18}" width="{lw + 8:.1f}" height="15" class="fill-{cls}"/>')
        c.text(round(mid, 1), yy - 6, label, 11.5, "t", 500, "middle", mono)
        if sub:
            sw = tw(sub, 10.5)
            c.add(f'<rect x="{mid - sw / 2 - 4:.1f}" y="{yy + 4}" width="{sw + 8:.1f}" height="14" class="fill-{cls}"/>')
            c.text(round(mid, 1), yy + 15, sub, 10.5, "m", 400, "middle")
    return c


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    for build in (architecture, request_flow, sequence):
        canvas = build()
        for theme in THEMES:
            path = OUT / f"{canvas.name}-{theme}.svg"
            path.write_text(canvas.render(theme), encoding="utf-8")
            print("写入", path.relative_to(OUT.parent.parent))
    for w in WARN:
        print("警告：", w, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
