#!/usr/bin/env python3
"""Assemble the Agent Tower keynote into one self-contained HTML file.

Usage:  python3 build.py
Output: ../agent-tower-keynote.html

The template (deck.html) pulls in deck.css and deck.js, an SVG sprite with the
agent logos, and every image/font as a base64 data URI, so the result opens
offline from a single file.
"""
import base64
import pathlib
import re

SRC = pathlib.Path(__file__).resolve().parent
ASSETS = SRC / "assets"
OUT = SRC.parent / "agent-tower-keynote.html"

MIME = {".webp": "image/webp", ".png": "image/png", ".woff2": "font/woff2", ".svg": "image/svg+xml"}

# Agent logos: (symbol id, file, viewBox override or None)
AGENTS = [
    ("ag-claude", "claude-code.svg"),
    ("ag-codex", "codex.svg"),
    ("ag-gemini", "gemini-cli.svg"),
    ("ag-cursor", "cursor-agent.svg"),
    ("ag-qwen", "qwen-code.svg"),
    ("ag-kiro", "kiro-cli.svg"),
    ("ag-opencode", "opencode.svg"),
    ("ag-pi", "pi-coding-agent.svg"),
    ("ag-grok", "grok-build.svg"),
    ("ag-deepseek", "deepseek-hermes.svg"),
]


def b64(rel: str) -> str:
    data = (ASSETS / rel).read_bytes()
    return base64.b64encode(data).decode("ascii")


def data_uri(rel: str) -> str:
    return f"data:{MIME[pathlib.Path(rel).suffix]};base64,{b64(rel)}"


def agent_symbol(sym_id: str, fname: str) -> str:
    raw = (ASSETS / "agents" / fname).read_text(encoding="utf-8")
    view_box = re.search(r'viewBox="([^"]+)"', raw).group(1)
    paths = re.findall(r"<path\b[^>]*?/?>", raw)
    out = []
    for i, p in enumerate(paths):
        d = re.search(r'\sd="([^"]+)"', p).group(1)
        rule = re.search(r'fill-rule="([^"]+)"', p)
        rule_attr = f' fill-rule="{rule.group(1)}"' if rule else ""
        if fname == "kiro-cli.svg":
            if i == 0:  # purple app-icon square: drop it, keep the ghost
                continue
            cls = ' class="hole"' if i == 2 else ""  # the eyes
            out.append(f'<path d="{d}"{rule_attr}{cls}/>')
        elif fname == "opencode.svg" and i == 0:
            out.append(f'<path d="{d}"{rule_attr} opacity=".45"/>')
        else:
            out.append(f'<path d="{d}"{rule_attr}/>')
    return f'<symbol id="{sym_id}" viewBox="{view_box}">{"".join(out)}</symbol>'


def main() -> None:
    html = (SRC / "deck.html").read_text(encoding="utf-8")
    css = (SRC / "deck.css").read_text(encoding="utf-8")
    js = (SRC / "deck.js").read_text(encoding="utf-8")

    sprite = "".join(agent_symbol(s, f) for s, f in AGENTS)
    html = html.replace("<!--@CSS-->", css)
    html = html.replace("<!--@JS-->", js)
    html = html.replace("<!--@AGENT_SPRITE-->", sprite)

    def repl(m: re.Match) -> str:
        kind, rel = m.group(1), m.group(2)
        return b64(rel) if kind == "B64" else data_uri(rel)

    html = re.sub(r"%%(B64|URI):([\w./-]+)%%", repl, html)
    left = re.findall(r"%%[A-Z]+:[^%]+%%", html)
    if left:
        raise SystemExit(f"unresolved asset tokens: {left}")
    OUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUT} ({OUT.stat().st_size / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
