from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time


protocol_stdout = sys.stdout
protocol_stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def emit(message):
    protocol_stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    protocol_stdout.flush()


try:
    with redirect_stdout(sys.stderr):
        import faster_whisper
        import yt_dlp
except ImportError as error:
    emit({
        "type": "error",
        "code": "WHISPER_UNAVAILABLE",
        "message": "缺少 Python 依赖: " + error.name,
    })
    sys.exit(3)


class StderrLogger:
    def debug(self, message):
        print(message, file=sys.stderr)

    def info(self, message):
        print(message, file=sys.stderr)

    def warning(self, message):
        print(message, file=sys.stderr)

    def error(self, message):
        print(message, file=sys.stderr)


def whisper_beam_size():
    try:
        value = int(os.environ.get("WHISPER_BEAM", "1") or "1")
    except ValueError:
        value = 1
    return max(1, min(5, value))


def main():
    request = json.loads(sys.stdin.readline())
    temp_root = Path(os.environ.get("SHIYE_TMP_DIR", Path(__file__).resolve().parent.parent / "data" / "tmp"))
    temp_root.mkdir(parents=True, exist_ok=True)
    workdir = Path(tempfile.mkdtemp(prefix="whisper-", dir=temp_root))
    try:
        audio_template = str(workdir / "audio.%(ext)s")
        options = {
            "format": "bestaudio/best",
            "outtmpl": audio_template,
            "noplaylist": True,
            "noprogress": True,
            "quiet": True,
            "no_warnings": True,
            "logger": StderrLogger(),
            "postprocessor_args": ["-ar", "16000", "-ac", "1"],
            "postprocessors": [{
                "key": "FFmpegExtractAudio",
                "preferredcodec": "wav",
                "preferredquality": "0",
            }],
        }
        with redirect_stdout(sys.stderr), yt_dlp.YoutubeDL(options) as downloader:
            downloader.download([request["url"]])
        audio_files = list(workdir.glob("audio.*"))
        if not audio_files:
            raise RuntimeError("未生成临时音频")

        started_at = time.perf_counter()
        with redirect_stdout(sys.stderr):
            model = faster_whisper.WhisperModel(
                request.get("model") or "small",
                device="cpu",
                compute_type="int8",
                cpu_threads=os.cpu_count(),
            )
            segments, info = model.transcribe(
                str(audio_files[0]),
                language=request.get("language") or "zh",
                beam_size=whisper_beam_size(),
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 500},
                condition_on_previous_text=False,
            )
            duration = max(float(info.duration or 0), 0.001)
            for segment in segments:
                emit({
                    "type": "segment",
                    "start": float(segment.start),
                    "end": float(segment.end),
                    "text": segment.text.strip(),
                    "avg_logprob": float(segment.avg_logprob),
                    "no_speech_prob": float(segment.no_speech_prob),
                })
                emit({"type": "progress", "percent": min(99, round(segment.end / duration * 100, 2))})
        emit({
            "type": "done",
            "elapsed_sec": round(time.perf_counter() - started_at, 3),
            "audio_sec": round(duration, 3),
        })
    except Exception as error:
        emit({"type": "error", "code": "WHISPER_FAILED", "message": str(error)})
        sys.exit(1)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
