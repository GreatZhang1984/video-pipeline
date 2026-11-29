# -*- coding: utf-8 -*-
"""Transcribe voice.wav with faster-whisper and write an SRT subtitle file.
Subtitles align to the real audio, never to script estimates.

Usage: python whisper_srt.py <voice.wav> <captions.srt> [--model small] [--language zh] [--words captions-words.json]
--words 额外输出词级时间戳 JSON（word clock，借鉴 video-talkcraft 的字级配音同步）：
    { "version": 1, "durationMs": ..., "words": [ { "w": "增长", "s": 1230, "e": 1560 }, ... ] }
    s/e 为毫秒；w 已去空白与标点。渲染层据此做词级高亮音画对齐。
Prints a single JSON status line on stdout; errors go to stderr with exit 1.
"""
import argparse
import json
import re
import sys


def srt_time(seconds):
    millis = int(round(seconds * 1000))
    hours, millis = divmod(millis, 3600_000)
    minutes, millis = divmod(millis, 60_000)
    secs, millis = divmod(millis, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def clean_word(raw):
    return re.sub(r"[\s\W]+", "", raw, flags=re.UNICODE)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("audio")
    parser.add_argument("srt")
    parser.add_argument("--model", default="small")
    parser.add_argument("--language", default="zh")
    parser.add_argument("--words", default="", help="词级时间戳输出路径（省略则不输出）")
    args = parser.parse_args()
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print("缺少依赖 faster-whisper，请运行: pip install faster-whisper", file=sys.stderr)
        return 1
    try:
        model = WhisperModel(args.model, device="auto", compute_type="auto")
        segments, info = model.transcribe(
            args.audio,
            language=args.language,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 400},
            word_timestamps=bool(args.words),
        )
        count = 0
        words = []
        with open(args.srt, "w", encoding="utf-8") as handle:
            for segment in segments:
                text = segment.text.strip()
                if not text:
                    continue
                count += 1
                handle.write(f"{count}\n{srt_time(segment.start)} --> {srt_time(segment.end)}\n{text}\n\n")
                if args.words:
                    for word in getattr(segment, "words", None) or []:
                        token = clean_word(word.word)
                        if not token:
                            continue
                        words.append({
                            "w": token,
                            "s": int(round(word.start * 1000)),
                            "e": int(round(word.end * 1000)),
                        })
        if args.words:
            with open(args.words, "w", encoding="utf-8") as handle:
                json.dump({
                    "version": 1,
                    "durationMs": int(getattr(info, "duration", 0.0) * 1000),
                    "words": words,
                }, handle, ensure_ascii=False)
    except Exception as exc:  # noqa: BLE001
        print(f"转录失败: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({
        "ok": True,
        "segments": count,
        "language": getattr(info, "language", args.language),
        "durationMs": int(getattr(info, "duration", 0.0) * 1000),
        "words": len(words) if args.words else 0,
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
