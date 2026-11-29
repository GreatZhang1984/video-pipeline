# -*- coding: utf-8 -*-
"""Edge-TTS 配音封装：文本文件 → mp3 + 单行 JSON 状态。

用法: python edge_tts_run.py <voice> <text_file> <out_mp3> [rate如+10%]
内容会上传微软云端（涉密内容禁用本脚本，改走本地 OpenAI 兼容端点）。
"""
import json
import subprocess
import sys


def main():
    if len(sys.argv) < 4:
        print("用法: edge_tts_run.py <voice> <text_file> <out_mp3> [rate]", file=sys.stderr)
        return 1
    voice, text_file, out_mp3 = sys.argv[1], sys.argv[2], sys.argv[3]
    cmd = [sys.executable, "-m", "edge_tts", "--voice", voice, "--file", text_file,
           "--write-media", out_mp3, "--no-progress"]
    if len(sys.argv) > 4:
        cmd += ["--rate", sys.argv[4]]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=540)
    except subprocess.TimeoutExpired:
        print("edge-tts 超时（540 秒）", file=sys.stderr)
        return 1
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip().split("\n")[-3:]
        print("edge-tts 失败: " + "；".join(tail), file=sys.stderr)
        return 1
    characters = 0
    try:
        with open(text_file, "r", encoding="utf-8") as handle:
            characters = len([c for c in handle.read() if not c.isspace()])
    except OSError:
        pass
    print(json.dumps({"ok": True, "voice": voice, "characters": characters}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
