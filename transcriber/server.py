"""Voler transcriber: downloads the audio of a video post and transcribes it locally (faster-whisper).

POST /transcribe  {url, cookies}  ->  {text, lang, seconds}
`cookies` is Netscape cookies.txt text, used only for this request and deleted with the temp folder.
Cookies are never logged.
"""
import hmac
import json
import os
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = os.environ.get("TRANSCRIBER_TOKEN", "")
PROXY_URL = os.environ.get("PROXY_URL", "")
MAX_AUDIO_SECONDS = int(os.environ.get("MAX_AUDIO_SECONDS", "1200"))
MODEL_NAME = os.environ.get("WHISPER_MODEL", "large-v3-turbo")
THREADS = int(os.environ.get("WHISPER_THREADS", "4"))
MAX_BODY = 1_000_000

_lock = threading.Lock()  # one transcription at a time
_model = None


class Failure(Exception):
    pass


def get_model():
    global _model
    if _model is None:
        from faster_whisper import WhisperModel

        _model = WhisperModel(MODEL_NAME, device="cpu", compute_type="int8", cpu_threads=THREADS, download_root="/models")
    return _model


def run(cmd, timeout):
    try:
        return subprocess.run(cmd, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise Failure("timeout")


def short(raw):
    lines = [x.strip() for x in raw.decode("utf-8", "replace").splitlines() if x.strip()]
    return (lines[-1] if lines else "unknown error")[:200]


def download_cmd(url, cookie_file, tmp, proxy=""):
    cmd = ["yt-dlp", "-q", "--no-warnings", "--no-playlist", "--cookies", cookie_file, "-f", "ba/b",
           "--max-filesize", "200M", "-o", os.path.join(tmp, "a.%(ext)s")]
    if proxy:
        cmd.extend(["--proxy", proxy, "--downloader-args", f"ffmpeg_i:-http_proxy {proxy}"])
    return [*cmd, url]


def download(url, cookies, tmp):
    cookie_file = os.path.join(tmp, "cookies.txt")
    fd = os.open(cookie_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(cookies or "")
    cmd = download_cmd(url, cookie_file, tmp, proxy=PROXY_URL)
    r = run(cmd, 180)
    files = [x for x in os.listdir(tmp) if x.startswith("a.")]
    if r.returncode != 0 or not files:
        raise Failure("download failed: " + short(r.stderr))
    return os.path.join(tmp, files[0])


def decode(path):
    import numpy as np

    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-t", str(MAX_AUDIO_SECONDS),
           "-f", "s16le", "-ac", "1", "-ar", "16000", "-"]
    r = run(cmd, 300)
    if r.returncode != 0 or not r.stdout:
        raise Failure("no audio: " + short(r.stderr))
    return np.frombuffer(r.stdout, dtype=np.int16).astype(np.float32) / 32768.0


def transcribe(url, cookies):
    with tempfile.TemporaryDirectory() as tmp:  # audio and cookies are always deleted
        audio = decode(download(url, cookies, tmp))
    seconds = round(len(audio) / 16000, 1)
    with _lock:
        segments, info = get_model().transcribe(audio, beam_size=1, vad_filter=True, language=None)
        text = " ".join(s.text.strip() for s in segments).strip()
    return {"text": text, "lang": info.language, "seconds": seconds}


class Handler(BaseHTTPRequestHandler):
    def send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/healthz":
            return self.send(200, {"ok": True})
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/transcribe":
            return self.send(404, {"error": "not found"})
        auth = self.headers.get("authorization", "")
        if not TOKEN or not hmac.compare_digest(auth, f"Bearer {TOKEN}"):
            return self.send(401, {"error": "unauthorized"})
        try:
            n = int(self.headers.get("content-length", "0"))
            if n > MAX_BODY:
                raise Failure("body too large")
            body = json.loads(self.rfile.read(n) or b"{}")
            url = str(body.get("url", ""))
            if not url.startswith(("http://", "https://")):
                raise Failure("invalid url")
            self.send(200, transcribe(url, str(body.get("cookies") or "")))
        except Failure as e:
            self.send(422, {"error": str(e)[:200]})
        except Exception as e:  # never include request data (cookies) in the message
            print("transcribe failed:", type(e).__name__, flush=True)
            self.send(422, {"error": f"{type(e).__name__}: {str(e)[:150]}"})

    def log_message(self, fmt, *args):
        pass  # the default log line holds the request path only, but keep the output quiet


if __name__ == "__main__":
    print(f"transcriber listening on 0.0.0.0:8090 (model {MODEL_NAME})", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8090), Handler).serve_forever()
