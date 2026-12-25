"""FollowFK Recorder for Windows.

Records every call on this PC by itself (WhatsApp Desktop, WhatsApp Web, Phone Link,
Teams, Zoom ...): it starts when a call app takes the microphone and stops when the
call ends. Both voices are saved in stereo (LEFT = you / mic, RIGHT = the client /
computer sound), compressed to OGG, uploaded to the user's FollowFK cloud, and the
cloud writes the notes with the user's own Gemini key.

Nothing is lost: recordings wait in a local queue until the upload works.
The admin's on/off switch and the user's plan are respected.
"""
from __future__ import annotations

import ctypes
import json
import os
import queue
import re
import socket
import sys
import threading
import time
import tkinter as tk
import traceback
import uuid
import winreg
from datetime import datetime, timezone
from pathlib import Path
from tkinter import ttk

import numpy as np
import pyaudiowpatch as pyaudio
import requests
import soundfile as sf

APP_NAME = "FollowFK Recorder"
VERSION = "1.3.0"
SUPABASE_URL = "https://wyggsdxplvduerqfeurq.supabase.co"
ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind5Z2dzZHhwbHZkdWVycWZldXJxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU2OTIwMTYsImV4cCI6MjExMTI2ODAxNn0.CsUojiMi46cJ1XRkFzN8Uwj9wzggRfTRTgax0RLUEB0"
WEB_APP = "https://followfk.github.io/"
RATE = 16000                    # saved sample rate (plenty for speech, small files)
MIN_CALL_SEC = 15               # shorter = not a real call
MAX_CALL_SEC = 3 * 3600
SINGLE_INSTANCE_PORT = 47815

DATA = Path(os.environ.get("APPDATA", str(Path.home()))) / "FollowFK Recorder"
QUEUE_DIR = DATA / "queue"
DATA.mkdir(parents=True, exist_ok=True)
QUEUE_DIR.mkdir(exist_ok=True)
STATE_FILE = DATA / "state.json"
LOG_FILE = DATA / "recorder.log"

CALL_APPS = {
    "whatsapp": "WhatsApp", "phoneexperiencehost": "Phone Link", "yourphone": "Phone Link",
    "zoom": "Zoom", "teams": "Teams", "telegram": "Telegram", "skype": "Skype", "signal": "Signal",
    "viber": "Viber", "discord": "Discord",
}
BROWSERS = ("chrome.exe", "msedge.exe", "brave.exe", "firefox.exe", "opera.exe", "msedgewebview2.exe")
CALL_WORDS = ("voice call", "video call", "audio call", "whatsapp call", "calling", "ringing")
IGNORE = ("followfk", "python", "audiodg", "speechruntime", "sihost", "searchhost", "textinputhost", "obs64", "soundrec")


# ----------------------------------------------------------------------------- state
_last_state = "{}"
_state_lock = threading.RLock()   # one reader or writer at a time: Windows cannot replace a file that is being read


def load_state() -> dict:
    global _last_state
    for _ in range(5):
        try:
            with _state_lock:
                text = STATE_FILE.read_text(encoding="utf-8")
                s = json.loads(text)
                _last_state = text
            return s
        except FileNotFoundError:
            return {}
        except Exception:
            time.sleep(0.02)
    return json.loads(_last_state)   # never "logged out" only because the file could not be read this moment



def save_state(**kw):
    change_state(lambda s: s.update(kw))


def change_state(fn):
    """Read, change and write the state in one step. The file is swapped in whole: nobody ever reads half of it."""
    with _state_lock:
        s = load_state()
        fn(s)
        tmp = STATE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(s, indent=1), encoding="utf-8")
        for i in range(50):
            try:
                os.replace(tmp, STATE_FILE)
                return
            except PermissionError:      # being read right now
                if i == 49:
                    raise
                time.sleep(0.02)


def log(msg: str):
    line = f"{datetime.now():%d %b %H:%M:%S}  {msg}"
    print(line)
    try:
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
        if LOG_FILE.stat().st_size > 400_000:
            LOG_FILE.write_text("\n".join(LOG_FILE.read_text(encoding="utf-8").splitlines()[-800:]) + "\n", encoding="utf-8")
    except Exception:
        pass


def device_id() -> str:
    s = load_state()
    if not s.get("device_id"):
        save_state(device_id=str(uuid.uuid4()))
    return load_state()["device_id"]


# ----------------------------------------------------------------------------- cloud
# Several CRM accounts on one PC: each logs in here once. The account in use stands at the top of the state file, the
# others under "others". Calls go to the account in use; turning recording on in another account's CRM makes that one
# the account in use and turns the old one off ("demote": accounts whose switch must still be turned off in the CRM).
ACCOUNT_KEYS = ("email", "access", "refresh", "expires_at", "last_upload")


def _put_aside(s: dict):
    """The account in use becomes one of the others."""
    uid = s.get("user_id")
    if uid and s.get("refresh"):
        s.setdefault("others", {})[uid] = {k: s.get(k) for k in ACCOUNT_KEYS}
        s["demote"] = sorted({*s.get("demote", []), uid})


def use_account(uid: str):
    def f(s):
        acc = s.get("others", {}).get(uid)
        if not acc:
            return
        _put_aside(s)
        s["others"].pop(uid)
        s["demote"] = [u for u in s.get("demote", []) if u != uid]
        s.update({k: acc.get(k) for k in ACCOUNT_KEYS}, user_id=uid, paused=False, switch_push=True, switch_seen=False)
    change_state(f)


class Cloud:
    class Error(Exception):
        def __init__(self, code: int, msg: str):
            super().__init__(msg)
            self.code = code

    _lock = threading.Lock()

    def __init__(self, uid: str = ""):
        self.uid = uid           # "" = the account in use

    def of(self, uid: str) -> "Cloud":
        return self if not uid or uid == load_state().get("user_id") else Cloud(uid)

    def _creds(self, uid: str = "") -> dict:
        s, uid = load_state(), uid or self.uid
        return s if not uid or uid == s.get("user_id") else s.get("others", {}).get(uid, {})

    def _put(self, uid: str, **kw):
        def f(s):
            if not uid or uid == s.get("user_id"):
                s.update(kw)
            elif uid in s.get("others", {}):
                s["others"][uid].update(kw)
        change_state(f)

    @staticmethod
    def _err(r) -> str:
        try:
            j = r.json()
            return j.get("error_description") or j.get("msg") or j.get("message") or j.get("error") or r.text[:200]
        except Exception:
            return r.text[:200] or f"HTTP {r.status_code}"

    @staticmethod
    def _tokens(j: dict) -> dict:
        return {"access": j["access_token"], "refresh": j["refresh_token"], "expires_at": time.time() + int(j.get("expires_in", 3600))}

    def _login(self, j: dict):
        """A login in this window: this account is in use from now on, one that was logged in before stays as another account."""
        user = j["user"]

        def f(s):
            if s.get("user_id") != user["id"]:
                _put_aside(s)
                s.update(paused=False, switch_push=True, switch_seen=False, last_upload=None)
            s.get("others", {}).pop(user["id"], None)
            s["demote"] = [u for u in s.get("demote", []) if u != user["id"]]
            s.update(self._tokens(j), user_id=user["id"], email=user.get("email") or "")
        change_state(f)

    def sign_in(self, email: str, password: str):
        r = requests.post(f"{SUPABASE_URL}/auth/v1/token?grant_type=password", json={"email": email, "password": password},
                          headers={"apikey": ANON_KEY}, timeout=30)
        if r.status_code >= 300:
            e = self._err(r)
            if "invalid login" in e.lower():
                e = "Email or password is wrong."
            elif "not confirmed" in e.lower():
                e = "Please confirm your email first (check inbox / spam)."
            raise Cloud.Error(r.status_code, e)
        self._login(r.json())

    def logged_in(self) -> bool:
        return bool(self._creds().get("refresh"))

    def sign_out(self, uid: str = ""):
        self._put(uid or self.uid, access="", refresh="", expires_at=0)

    def token(self) -> str:
        with self._lock:
            uid = self.uid or load_state().get("user_id") or ""   # stays the same account, also if it is switched meanwhile
            s = self._creds(uid)
            if not s.get("refresh"):
                raise Cloud.Error(401, "Login required")
            if time.time() < s.get("expires_at", 0) - 120:
                return s["access"]
            r = requests.post(f"{SUPABASE_URL}/auth/v1/token?grant_type=refresh_token", json={"refresh_token": s["refresh"]},
                              headers={"apikey": ANON_KEY}, timeout=30)
            if r.status_code in (400, 401, 403):   # the login is gone; 408 / 429 only mean "try again later"
                log("Login ended: " + self._err(r))
                self.sign_out(uid)
                raise Cloud.Error(401, "Session expired: please log in again.")
            if r.status_code >= 300:
                raise Cloud.Error(r.status_code, self._err(r))
            t = self._tokens(r.json())
            self._put(uid, **t)
            return t["access"]

    def req(self, method: str, path: str, headers: dict | None = None, timeout: int = 60, **kw):
        h = {"apikey": ANON_KEY, **(headers or {})}
        r = None
        for attempt in range(2):
            if attempt:
                self._put(self.uid, expires_at=0)  # force a token refresh, then try once more
            h["Authorization"] = f"Bearer {self.token()}"
            r = requests.request(method, SUPABASE_URL + path, headers=h, timeout=timeout, **kw)
            if r.status_code != 401:
                return r
        return r

    def app_config(self) -> dict:
        try:
            r = requests.get(f"{SUPABASE_URL}/rest/v1/app_config?id=eq.1&select=*", headers={"apikey": ANON_KEY}, timeout=20)
            return (r.json() or [{}])[0] if r.ok else {}
        except Exception:
            return {}

    def upload(self, file: Path, path: str, mime: str):
        r = self.req("POST", f"/storage/v1/object/recordings/{path}", data=file.read_bytes(),
                     headers={"Content-Type": mime, "x-upsert": "false"}, timeout=600)
        if r.ok or r.status_code == 409 or "already exists" in r.text.lower() or "duplicate" in r.text.lower():
            return
        if r.status_code == 413 or "maximum allowed size" in r.text.lower():
            raise Cloud.Error(413, "Recording is too large for the cloud (max 50 MB).")
        raise Cloud.Error(r.status_code, "Upload failed: " + self._err(r))

    def add_job(self, job: dict):
        r = self.req("POST", "/rest/v1/call_jobs?on_conflict=owner_id,file_key", json=[job],
                     headers={"Prefer": "resolution=ignore-duplicates,return=minimal"})
        if not r.ok:
            raise Cloud.Error(r.status_code, "Queue failed: " + self._err(r))

    def recording_switch(self, set_to: bool | None = None) -> bool | None:
        """The on/off switch of this PC in the CRM. None = no answer, or this PC is not in the list yet."""
        path = f"/rest/v1/devices?user_id=eq.{self.uid or load_state().get('user_id')}&device_id=eq.{device_id()}&select=recording_on"
        if set_to is None:
            r = self.req("GET", path, timeout=20)
        else:
            r = self.req("PATCH", path, json={"recording_on": set_to}, headers={"Prefer": "return=representation"}, timeout=20)
        rows = r.json() if r.ok else []
        return rows[0].get("recording_on") is not False if rows else None

    def heartbeat(self, setup: dict, last_upload: float | None, last_error: str):
        iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat()
        self.req("POST", "/rest/v1/devices?on_conflict=user_id,device_id", json=[{
            "device_id": device_id(), "platform": "pc", "label": os.environ.get("COMPUTERNAME", "Windows PC"),
            "os_version": f"Windows {sys.getwindowsversion().major}.{sys.getwindowsversion().build}",
            "app_version": VERSION, "setup": setup, "last_seen_at": iso(time.time()),
            "last_upload_at": iso(last_upload) if last_upload else None, "last_error": last_error[:300],
        }], headers={"Prefer": "resolution=merge-duplicates,return=minimal"})


cloud = Cloud()


# ----------------------------------------------------------------------------- call detection
class _GUID(ctypes.Structure):
    _fields_ = [("d1", ctypes.c_uint32), ("d2", ctypes.c_uint16), ("d3", ctypes.c_uint16), ("d4", ctypes.c_ubyte * 8)]

    @classmethod
    def of(cls, s: str) -> "_GUID":
        u = uuid.UUID(s)
        g = cls(); g.d1, g.d2, g.d3 = u.fields[0], u.fields[1], u.fields[2]
        for i, b in enumerate(u.bytes[8:]):
            g.d4[i] = b
        return g


_CLSID_ENUM = _GUID.of("BCDE0395-E52F-467C-8E3D-C4579291692E")
_IID_ENUM = _GUID.of("A95664D2-9614-4F35-A746-DE8DB63617E6")
_IID_MGR2 = _GUID.of("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")
_IID_CTL2 = _GUID.of("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D")
_com_ready = threading.local()


def _vcall(obj, index: int, *args) -> int:
    """Calls method #index of a COM object's vtable; every argument is passed as a pointer-sized value.
    Returns the raw HRESULT (0 = OK)."""
    vtbl = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    conv = []
    for a in args:
        if isinstance(a, int):
            conv.append(ctypes.c_void_p(a))
        elif isinstance(a, ctypes.c_void_p):
            conv.append(a)
        else:  # byref(...) / pointer
            conv.append(ctypes.cast(a, ctypes.c_void_p))
    fn = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *([ctypes.c_void_p] * len(conv)))(vtbl[index])
    return fn(obj, *conv)


def _release(obj):
    if obj:
        try:
            _vcall(obj, 2)
        except Exception:
            pass


def _exe_of(pid: int) -> str:
    k32 = ctypes.windll.kernel32
    h = k32.OpenProcess(0x1000, False, pid)
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(520); n = ctypes.c_ulong(520)
        return buf.value.rsplit("\\", 1)[-1].lower() if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)) else ""
    finally:
        k32.CloseHandle(h)


def apps_recording_now() -> list[str] | None:
    """Exe names of programs that have an ACTIVE microphone session right now (Windows Core Audio).
    Works on every Windows 10/11 build, unlike the privacy registry.
    "" = a program that Windows does not let us name. None = Windows could not tell."""
    ole = ctypes.windll.ole32
    if not getattr(_com_ready, "ok", False):
        ole.CoInitializeEx(None, 0)
        _com_ready.ok = True
    names: list[str] = []
    me = os.getpid()
    en = ctypes.c_void_p()
    if ole.CoCreateInstance(ctypes.byref(_CLSID_ENUM), None, 23, ctypes.byref(_IID_ENUM), ctypes.byref(en)) != 0:
        return None
    coll = ctypes.c_void_p()
    try:
        # EnumAudioEndpoints(eCapture=1, DEVICE_STATE_ACTIVE=1)
        if _vcall(en, 3, 1, 1, ctypes.byref(coll)) != 0:
            return None
        cnt = ctypes.c_uint()
        _vcall(coll, 3, ctypes.byref(cnt))
        for i in range(cnt.value):
            dev = ctypes.c_void_p(); mgr = ctypes.c_void_p(); senum = ctypes.c_void_p()
            try:
                _vcall(coll, 4, i, ctypes.byref(dev))
                _vcall(dev, 3, ctypes.byref(_IID_MGR2), 23, 0, ctypes.byref(mgr))
                _vcall(mgr, 5, ctypes.byref(senum))
                n = ctypes.c_int()
                _vcall(senum, 3, ctypes.byref(n))
                for j in range(n.value):
                    ctl = ctypes.c_void_p(); ctl2 = ctypes.c_void_p()
                    try:
                        _vcall(senum, 4, j, ctypes.byref(ctl))
                        st = ctypes.c_int()
                        _vcall(ctl, 3, ctypes.byref(st))
                        if st.value != 1:  # AudioSessionStateActive
                            continue
                        if _vcall(ctl, 0, ctypes.byref(_IID_CTL2), ctypes.byref(ctl2)) != 0:
                            continue
                        pid = ctypes.c_ulong()
                        _vcall(ctl2, 14, ctypes.byref(pid))
                        if pid.value and pid.value != me:
                            exe = _exe_of(pid.value)
                            if exe not in names:
                                names.append(exe)
                    except Exception:
                        pass
                    finally:
                        _release(ctl2); _release(ctl)
            except Exception:
                pass
            finally:
                _release(senum); _release(mgr); _release(dev)
    finally:
        _release(coll); _release(en)
    return names


def _label_for_exe(exe: str, include_browsers: bool) -> str | None:
    if any(x in exe for x in IGNORE):
        return None
    for k, v in CALL_APPS.items():
        if k in exe:
            return v
    if exe == "msedgewebview2.exe":  # new WhatsApp Desktop runs its calls inside WebView2
        return "WhatsApp" if call_window_title() or _whatsapp_running() else None
    if include_browsers and exe in BROWSERS:
        return "Browser call (WhatsApp Web)"
    return None


def _whatsapp_running() -> bool:
    return any("whatsapp" in t.lower() for t in _window_titles())


def call_app_using_mic(include_browsers: bool) -> str | None:
    # 1) Core Audio: which programs are capturing from a microphone right now
    try:
        apps = apps_recording_now()
        for exe in apps or []:
            label = _label_for_exe(exe, include_browsers)
            if label:
                return label
        # Nobody uses the microphone: no call. The registry can keep saying "Zoom is using it" long after
        # the meeting (Zoom crashed, PC was switched off), and then the recording never ended.
        if apps is not None and "" not in apps and not call_window_title():
            return None
    except Exception as e:
        log("core audio check: " + repr(e))
    # 2) Windows privacy registry (older builds), 3) call window title
    return _call_app_registry(include_browsers)


def _call_app_registry(include_browsers: bool) -> str | None:
    """Windows records which app is using the microphone right now (LastUsedTimeStop = 0)."""
    base = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone"
    browser = None

    def active(key) -> bool:
        try:
            start, _ = winreg.QueryValueEx(key, "LastUsedTimeStart")
            stop, _ = winreg.QueryValueEx(key, "LastUsedTimeStop")
            return start > 0 and stop == 0
        except OSError:
            return False

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, base) as root:
            for i in range(winreg.QueryInfoKey(root)[0]):
                name = winreg.EnumKey(root, i)
                if name == "NonPackaged":
                    with winreg.OpenKey(root, name) as np_key:
                        for j in range(winreg.QueryInfoKey(np_key)[0]):
                            app = winreg.EnumKey(np_key, j)
                            low = app.lower()
                            if any(x in low for x in IGNORE):
                                continue
                            label = next((v for k, v in CALL_APPS.items() if k in low), None)
                            is_browser = any(b in low for b in BROWSERS)
                            if not label and not is_browser:
                                continue
                            with winreg.OpenKey(np_key, app) as k:
                                if active(k):
                                    if label:
                                        return label
                                    browser = "Browser call (WhatsApp Web)"
                else:
                    low = name.lower()
                    label = next((v for k, v in CALL_APPS.items() if k in low), None)
                    if label:
                        with winreg.OpenKey(root, name) as k:
                            if active(k):
                                return label
    except OSError:
        pass
    if browser and include_browsers:
        return browser
    # Fallback: a visible call window (WhatsApp Desktop "Voice call" etc.) while the mic is in use
    t = call_window_title()
    if t:
        return "WhatsApp" if "whatsapp" in t.lower() or not any(w in t.lower() for w in ("zoom", "teams", "meet")) else t
    return None


def _window_titles() -> list[str]:
    user32 = ctypes.windll.user32
    out: list[str] = []
    proto = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

    def cb(hwnd, _):
        if user32.IsWindowVisible(hwnd):
            n = user32.GetWindowTextLengthW(hwnd)
            if n:
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                out.append(buf.value.strip())
        return True

    try:
        user32.EnumWindows(proto(cb), 0)
    except Exception:
        pass
    return out


def call_window_title() -> str:
    """A visible window whose title says it is a call (not our own window)."""
    for t in _window_titles():
        low = t.lower()
        if "followfk" in low or "callscribe" in low:
            continue
        # browser tabs ("… video call tutorial - Google Chrome") are not calls; browsers are found via the mic
        if any(b in low for b in ("google chrome", "microsoft edge", "mozilla firefox", "brave", "opera", "youtube")):
            continue
        if any(w in low for w in ("voice call", "video call", "audio call", "whatsapp call")):
            return t
    return ""


def whatsapp_window_name() -> str:
    """WhatsApp's call window title is usually the contact's name."""
    found = [t for t in _window_titles() if any(k in t.lower() for k in ("voice call", "video call", "audio call", "calling")) and "followfk" not in t.lower()]
    for t in found:
        for sep in (" - ", " | ", " – "):
            t = t.split(sep)[0]
        t = t.replace("Voice call", "").replace("Video call", "").replace("WhatsApp", "").strip(" -:|")
        if 2 <= len(t) <= 40:
            return t
    return ""


def _other_person(old: str, new: str) -> bool:
    """True only if two call-window names are clearly different people ("Calling Ali…" -> "Ali" is the same call)."""
    def norm(s):
        s = re.sub(r"(?i)\b(calling|ringing|audio call|voice call|video call|call|whatsapp)\b", " ", s or "")
        return re.sub(r"[^\w+]+", "", s.lower())
    a, b = norm(old), norm(new)
    return bool(a and b and a not in b and b not in a)


# ----------------------------------------------------------------------------- recording
def _mono16k(data: bytes, channels: int, rate: int) -> np.ndarray:
    a = np.frombuffer(data, dtype=np.int16)
    if channels > 1:
        a = a[: len(a) // channels * channels].reshape(-1, channels).mean(axis=1)
    a = a.astype(np.float32)
    if rate != RATE and len(a):
        if rate % RATE == 0:
            f = rate // RATE
            a = a[: len(a) // f * f].reshape(-1, f).mean(axis=1)
        else:
            n = max(1, int(round(len(a) * RATE / rate)))
            a = np.interp(np.linspace(0, len(a) - 1, n), np.arange(len(a)), a)
    return np.clip(a, -32768, 32767).astype(np.int16)


class Recorder:
    """Mic + WASAPI loopback -> two 16 kHz mono temp files -> stereo OGG."""

    def __init__(self):
        self.active = False
        self.started = 0.0
        self.source = ""
        self.name_hint = ""
        self.uid = ""        # the CRM account this call belongs to
        self.level_mic = 0.0
        self.level_pc = 0.0
        self._p = None
        self._streams = []
        self._mic_q: queue.Queue = queue.Queue()
        self._pc_q: queue.Queue = queue.Queue()
        self._writer = None
        self._base: Path | None = None

    def start(self, source: str):
        if self.active:
            return
        p = pyaudio.PyAudio()
        try:
            wasapi = p.get_host_api_info_by_type(pyaudio.paWASAPI)
            spk = p.get_device_info_by_index(wasapi["defaultOutputDevice"])
            loop = next((p.get_device_info_by_index(i) for i in range(p.get_device_count())
                         if p.get_device_info_by_index(i).get("isLoopbackDevice") and p.get_device_info_by_index(i)["name"].startswith(spk["name"])), None)
            if loop is None:
                loop = next((p.get_device_info_by_index(i) for i in range(p.get_device_count()) if p.get_device_info_by_index(i).get("isLoopbackDevice")), None)
            mic = p.get_device_info_by_index(wasapi["defaultInputDevice"])
            if loop is None:
                raise RuntimeError("No speaker loopback device found")
            self._base = QUEUE_DIR / f"pc_{datetime.now():%Y%m%d_%H%M%S}_{int(time.time() * 1000) % 1000:03d}"   # ms: back-to-back calls never clash
            self._mic_raw = open(str(self._base) + ".mic.raw", "wb")
            self._pc_raw = open(str(self._base) + ".pc.raw", "wb")
            mic_ch = max(1, min(2, int(mic["maxInputChannels"])))
            mic_rate = int(mic["defaultSampleRate"])
            loop_ch = max(1, int(loop["maxInputChannels"]))
            loop_rate = int(loop["defaultSampleRate"])

            def mic_cb(data, frames, t, status):
                self._mic_q.put(data)
                return (None, pyaudio.paContinue)

            def loop_cb(data, frames, t, status):
                self._pc_q.put(data)
                return (None, pyaudio.paContinue)

            def silence_cb(data, frames, t, status):  # keeps loopback flowing when nothing plays
                return (b"\x00" * frames * 2 * int(spk["maxOutputChannels"] or 2), pyaudio.paContinue)

            self._streams = [
                p.open(format=pyaudio.paInt16, channels=mic_ch, rate=mic_rate, input=True, input_device_index=mic["index"],
                       frames_per_buffer=int(mic_rate / 10), stream_callback=mic_cb),
                p.open(format=pyaudio.paInt16, channels=loop_ch, rate=loop_rate, input=True, input_device_index=loop["index"],
                       frames_per_buffer=int(loop_rate / 10), stream_callback=loop_cb),
            ]
            try:
                self._streams.append(p.open(format=pyaudio.paInt16, channels=int(spk["maxOutputChannels"] or 2), rate=int(spk["defaultSampleRate"]),
                                            output=True, output_device_index=spk["index"], stream_callback=silence_cb))
            except Exception:
                pass
            self._p = p
            self._fmt = (mic_ch, mic_rate, loop_ch, loop_rate)
            self.active = True
            self.started = time.time()
            self.source = source
            self.name_hint = whatsapp_window_name()
            self.uid = load_state().get("user_id") or ""
            self.save_part()
            self._writer = threading.Thread(target=self._write_loop, daemon=True)
            self._writer.start()
            log(f"Recording started ({source}) {self.name_hint}")
        except Exception:
            p.terminate()
            raise

    def save_part(self):
        """Who / when of the running call, kept next to the raw audio: used if the recorder dies before the call ends."""
        try:
            Path(str(self._base) + ".part").write_text(json.dumps(
                {"source": self.source, "name_hint": self.name_hint, "started": self.started, "uid": self.uid}), encoding="utf-8")
        except Exception as e:
            log("part file: " + repr(e))

    def _write_loop(self):
        mic_ch, mic_rate, loop_ch, loop_rate = self._fmt
        while self.active or not self._mic_q.empty() or not self._pc_q.empty():
            moved = False
            while not self._mic_q.empty():
                a = _mono16k(self._mic_q.get(), mic_ch, mic_rate)
                self.level_mic = float(np.abs(a).mean()) / 3000 if len(a) else 0
                self._mic_raw.write(a.tobytes()); moved = True
            while not self._pc_q.empty():
                a = _mono16k(self._pc_q.get(), loop_ch, loop_rate)
                self.level_pc = float(np.abs(a).mean()) / 3000 if len(a) else 0
                self._pc_raw.write(a.tobytes()); moved = True
            if not moved:
                time.sleep(0.2)

    def stop(self) -> dict | None:
        if not self.active:
            return None
        self.active = False
        for s in self._streams:
            try:
                s.stop_stream(); s.close()
            except Exception:
                pass
        self._streams = []
        if self._writer:
            self._writer.join(timeout=10)
        self._mic_raw.close(); self._pc_raw.close()
        if self._p:
            self._p.terminate(); self._p = None
        # if this fails (disk full ...), the raw files stay and recover_unfinished() tries again after a restart
        return save_recording(self._base, ".raw", time.time() - self.started, self.source, self.name_hint, self.started, self.uid)


def save_recording(base: Path, ext: str, secs: float, source: str, name_hint: str, started: float, uid: str = "") -> dict | None:
    """Raw mic + computer sound -> stereo OGG + queue entry. The raw files go only after that worked."""
    mic_f, pc_f = Path(str(base) + ".mic" + ext), Path(str(base) + ".pc" + ext)
    meta = _mix(base, mic_f, pc_f, secs, source, name_hint, started, uid)
    for f in (mic_f, pc_f, Path(str(base) + ".part")):
        f.unlink(missing_ok=True)
    return meta


def _mix(base: Path, mic_f: Path, pc_f: Path, secs: float, source: str, name_hint: str, started: float, uid: str) -> dict | None:
    if secs < MIN_CALL_SEC:
        log(f"Too short ({int(secs)}s), not saved")
        return None
    out = Path(str(base) + ".ogg")
    n = max(mic_f.stat().st_size, pc_f.stat().st_size) // 2
    loud = 0.0
    remote_blocks = 0   # 5 s blocks where the other side (right channel) is audible
    with sf.SoundFile(str(out), "w", samplerate=RATE, channels=2, format="OGG", subtype="VORBIS") as w, \
            mic_f.open("rb") as fm, pc_f.open("rb") as fp:
        block = RATE * 5   # small blocks: libsndfile's Vorbis encoder overflows the stack on ~40 s writes
        for _ in range(0, n, block):
            a = np.frombuffer(_even(fm.read(block * 2)), dtype=np.int16)
            b = np.frombuffer(_even(fp.read(block * 2)), dtype=np.int16)
            m = max(len(a), len(b))
            if m == 0:
                break
            st = np.zeros((m, 2), dtype=np.float32)
            st[: len(a), 0] = a / 32768.0
            st[: len(b), 1] = b / 32768.0
            loud = max(loud, float(np.abs(st).mean()))
            if float(np.abs(st[:, 1]).mean()) > 0.002:
                remote_blocks += 1
            w.write(st)
    if loud < 0.0015:
        out.unlink(missing_ok=True)
        log("Silent recording, not saved")
        return None
    if source != "Manual recording" and remote_blocks < 2 and secs < 180:
        out.unlink(missing_ok=True)   # only my side was heard: a WhatsApp voice note, not a call
        log("One-sided audio (voice note?), not saved")
        return None
    meta = {"file": out.name, "source": source, "name_hint": name_hint, "seconds": int(secs),
            "recorded_at": datetime.fromtimestamp(started, timezone.utc).isoformat(), "attempts": 0, "next_try": 0, "uid": uid}
    Path(str(base) + ".json").write_text(json.dumps(meta), encoding="utf-8")
    log(f"Saved {out.name} ({int(secs)}s)")
    return meta


def _even(b: bytes) -> bytes:
    return b[: len(b) // 2 * 2]   # a cut-off file can end in the middle of a sample


def recover_unfinished():
    """Calls that were being recorded when the PC / recorder went off: save what was recorded until then.
    Runs once per start, before this copy records anything."""
    for f in [*QUEUE_DIR.glob("*.mic.raw"), *QUEUE_DIR.glob("*.mic.rec")]:
        base = Path(str(f)[:-8])
        mic, pc, part = Path(str(base) + ".mic.rec"), Path(str(base) + ".pc.rec"), Path(str(base) + ".part")
        try:
            try:   # Windows refuses to rename a file that another copy is still recording to: leave that one alone
                for kind in ("mic", "pc"):
                    r = Path(f"{base}.{kind}.raw")
                    if r.exists():
                        r.rename(f"{base}.{kind}.rec")
            except PermissionError:
                log(f"{base.name}: still in use, left alone"); continue
            try:
                p = json.loads(part.read_text(encoding="utf-8"))
            except Exception:
                p = {}         # recorded by a version before 1.2.8: the start time is in the file name
            if p.get("tries", 0) >= 3:
                continue       # never works: keep the files, but do not try for ever
            started = p.get("started") or datetime.strptime(base.name[3:18], "%Y%m%d_%H%M%S").timestamp()
            part.write_text(json.dumps({**p, "started": started, "tries": p.get("tries", 0) + 1}), encoding="utf-8")
            for x in (mic, pc):
                x.touch()      # one side can be missing
            secs = max(mic.stat().st_size, pc.stat().st_size) / 2 / RATE
            log(f"Unfinished recording found: {base.name} ({int(secs)}s)")
            save_recording(base, ".rec", secs, p.get("source", ""), p.get("name_hint", ""), started, p.get("uid", ""))
        except Exception as e:
            log(f"recover {base.name}: " + repr(e))


# ----------------------------------------------------------------------------- engine
class Engine:
    def __init__(self, ui_update):
        self.rec = Recorder()
        self.ui_update = ui_update
        self.status = "Starting…"
        self.service_on = True
        self.last_error = ""
        self.manual = False
        self._stop = threading.Event()
        self._wake = threading.Event()        # upload now (a call just ended)
        self.live = {"state": "idle"}         # shown live in the CRM website
        self._dev = None                      # cached mic / loopback check

    def start(self):
        threading.Thread(target=self._watch, daemon=True).start()
        threading.Thread(target=self._uploader, daemon=True).start()

    def _set(self, s):
        self.status = s
        self.ui_update()

    def _live(self, state: str, **extra):
        """Tells the CRM website right away: recording / uploading / idle."""
        self.live = {"state": state, "at": datetime.now(timezone.utc).isoformat(), **extra}
        threading.Thread(target=self._beat, kwargs={"quick": True}, daemon=True).start()

    def toggle_manual(self):
        if self.rec.active:
            self.manual = False
            self._finish()
        else:
            try:
                self.manual = True
                self.rec.start("Manual recording")
                self._live("recording", source="Manual recording", since=datetime.now(timezone.utc).isoformat(), who="")
                self._set("Recording (manual)… press Stop when the call ends")
            except Exception as e:
                self.manual = False
                self._set(f"Could not start recording: {e}")

    def _finish(self):
        meta = None
        try:
            meta = self.rec.stop()
        except Exception as e:
            log("stop error: " + "".join(traceback.format_exception_only(type(e), e)))
        if meta:
            self._live("uploading", seconds=meta.get("seconds", 0), who=meta.get("name_hint", ""))
            self._wake.set()
        else:
            self._live("idle", note="too short, silent or voice note: not saved")
        self._set("Waiting for a call…")

    def _watch(self):
        on, off = 0, 0
        last_cfg = 0.0
        last_upd = time.time() - UPDATE_EVERY + 120   # first check 2 minutes after start
        while not self._stop.is_set():
            try:
                if time.time() - last_upd > UPDATE_EVERY and not self.rec.active and not self.manual and not self.pending():
                    last_upd = time.time()
                    try:
                        check_for_update()
                    except Exception as e:
                        log("update check: " + repr(e))
                if time.time() - last_cfg > 600:
                    cfg = cloud.app_config()
                    self.service_on = cfg.get("service_enabled", True) is not False
                    last_cfg = time.time()
                st = load_state()
                if not cloud.logged_in():
                    # logged out in the middle of a call: keep recording, save it when the call ends, upload after the next login
                    if self.rec.active and not self.manual:
                        off = 0 if call_app_using_mic(st.get("browsers", True)) and time.time() - self.rec.started <= MAX_CALL_SEC else off + 1
                        if off >= 3:
                            self._finish(); off = 0
                        time.sleep(1); continue
                    self._set("Not logged in"); time.sleep(3); continue
                if not self.service_on:
                    if self.rec.active and not self.manual:
                        self._finish()
                    self._set("FollowFK is paused by the admin"); time.sleep(5); continue
                if self.rec.active and not self.manual and self.rec.uid and self.rec.uid != st.get("user_id"):
                    self._finish()     # another account was switched on: this part stays with the old one
                if st.get("paused"):
                    if self.rec.active and not self.manual:
                        self._finish()
                    self._set("Recording is off (switched off here or in the CRM)"); time.sleep(2); continue
                if self.manual:
                    time.sleep(1); continue
                src = call_app_using_mic(st.get("browsers", True))
                if src:
                    on += 1; off = 0
                    if not self.rec.active and on >= 2:
                        try:
                            self.rec.start(src)
                            self._live("recording", source=src, since=datetime.fromtimestamp(self.rec.started, timezone.utc).isoformat(), who=self.rec.name_hint)
                            self._set(f"Recording {src} call…")
                        except Exception as e:
                            self.last_error = f"Recording could not start: {e}"
                            log(self.last_error); time.sleep(5)
                    elif self.rec.active and time.time() - self.rec.started > MAX_CALL_SEC:
                        self._finish()
                    elif self.rec.active and not self.rec.name_hint:
                        self.rec.name_hint = whatsapp_window_name()
                        if self.rec.name_hint:
                            self.rec.save_part()
                            self._live("recording", source=self.rec.source, since=datetime.fromtimestamp(self.rec.started, timezone.utc).isoformat(), who=self.rec.name_hint)
                    elif self.rec.active and time.time() - self.rec.started >= MIN_CALL_SEC:
                        new = whatsapp_window_name()   # a different contact name = a new call, split the recording
                        if _other_person(self.rec.name_hint, new):
                            log(f"New call detected ({self.rec.name_hint} -> {new}), splitting recording")
                            self._finish()
                            try:
                                self.rec.start(src)
                                self._live("recording", source=src, since=datetime.fromtimestamp(self.rec.started, timezone.utc).isoformat(), who=self.rec.name_hint)
                                self._set(f"Recording {src} call…")
                            except Exception as e:
                                self.last_error = f"Recording could not start: {e}"
                                log(self.last_error)
                else:
                    on = 0
                    if self.rec.active:
                        off += 1
                        if off >= 3:
                            self._finish(); off = 0
                    elif not self.status.startswith("Waiting"):
                        self._set("Waiting for a call…")
            except Exception as e:
                log("watch error: " + repr(e))
            time.sleep(1.0)

    def pending(self) -> list[Path]:
        return sorted(QUEUE_DIR.glob("*.json"))

    def _uploader(self):
        last_beat = 0.0
        recover_unfinished()
        while not self._stop.is_set():
            try:
                self._sync_accounts()
                if cloud.logged_in():
                    self._sync_switch()
                if self.service_on and (cloud.logged_in() or load_state().get("others")):
                    for meta_f in self.pending():
                        self._upload_one(meta_f)
                    if time.time() - last_beat > 300:  # the CRM shows "PC recorder on" from this
                        if cloud.logged_in():
                            self._beat()
                        for uid in load_state().get("others", {}):
                            self._beat_other(cloud.of(uid))
                        last_beat = time.time()
            except Exception as e:
                log("upload loop: " + repr(e))
            self.ui_update()
            self._wake.wait(20)
            self._wake.clear()

    def _sync_accounts(self):
        """More than one CRM account on this PC: the one whose recording is turned on in its CRM gets the calls."""
        for uid in list(load_state().get("others", {})):
            acc = cloud.of(uid)
            if acc is cloud or not acc.logged_in():
                continue
            try:
                if uid in load_state().get("demote", []):
                    self._beat_other(acc)           # makes sure this PC is in that account's list
                    if acc.recording_switch(False) is not None:
                        change_state(lambda s, u=uid: s.update(demote=[x for x in s.get("demote", []) if x != u]))
                elif acc.recording_switch():
                    self.use(uid)
                    return
            except Exception as e:
                log("accounts: " + repr(e))

    def use(self, uid: str):
        use_account(uid)
        log("Calls now go to " + (load_state().get("email") or "another account"))
        self._wake.set()

    def _beat_other(self, acc: Cloud):
        try:
            if acc is not cloud and acc.logged_in():
                has_mic, has_loop = self._dev or (True, True)
                acc.heartbeat({"mic": has_mic, "loopback": has_loop, "autostart": autostart_enabled(), "queue": 0,
                               "browsers": load_state().get("browsers", True), "paused": True, "switch": True,
                               "live": {"state": "idle"}}, acc._creds().get("last_upload"), "")
        except Exception as e:
            log("heartbeat (other account): " + repr(e))

    def _sync_switch(self):
        """The switch in this window and the one in the CRM are the same switch: the last change wins."""
        try:
            st = load_state()
            paused = bool(st.get("paused"))
            if st.get("switch_push") or not st.get("switch_seen"):   # changed here, or the first run of this version
                if cloud.recording_switch(not paused) is not None and bool(load_state().get("paused")) == paused:
                    save_state(switch_push=False, switch_seen=True)
                    self._beat(quick=True)
                return
            on = cloud.recording_switch()
            if on is None or on != paused or load_state().get("switch_push"):
                return
            save_state(paused=not on)
            log("Recording switched " + ("on" if on else "off") + " in the CRM")
            self._beat(quick=True)
        except Exception as e:
            log("switch: " + repr(e))

    def _upload_one(self, meta_f: Path):
        meta = json.loads(meta_f.read_text(encoding="utf-8"))
        if meta.get("next_try", 0) > time.time():
            return
        audio = QUEUE_DIR / meta["file"]
        if not audio.exists():
            meta_f.unlink(missing_ok=True); return
        uid = meta.get("uid") or load_state().get("user_id")
        acc = cloud.of(uid)
        if not acc.logged_in():
            return                     # waits until that account logs in again: never into somebody else's CRM
        path = f"{uid}/pc/{meta['recorded_at'][:7]}/{device_id()[:8]}_{audio.name}"
        try:
            acc.upload(audio, path, "audio/ogg")
            acc.add_job({
                "source": "pc", "device_id": device_id(), "file_key": f"pc_{device_id()[:8]}_{audio.name}",
                "audio_path": path, "file_name": audio.name, "mime": "audio/ogg", "size_bytes": audio.stat().st_size,
                "duration_sec": meta["seconds"], "recorded_at": meta["recorded_at"], "mode": "pc",
                "name_hint": meta.get("name_hint", "")[:80], "phone_hint": "", "app": meta.get("source", "")[:40],
            })
            audio.unlink(missing_ok=True); meta_f.unlink(missing_ok=True)
            acc._put(uid, last_upload=time.time())
            self.last_error = ""
            log(f"Uploaded {audio.name}")
            self._live("processing", file_key=f"pc_{device_id()[:8]}_{audio.name}", who=meta.get("name_hint", ""))
        except Cloud.Error as e:
            if e.code == 401:
                self._set("Please log in again"); return
            if e.code == 413:
                log(str(e)); audio.rename(audio.with_suffix(".toolarge.ogg")); meta_f.unlink(missing_ok=True); return
            self._retry(meta_f, meta, str(e))
        except Exception as e:
            self._retry(meta_f, meta, repr(e))

    def _retry(self, meta_f: Path, meta: dict, err: str):
        meta["attempts"] = meta.get("attempts", 0) + 1
        meta["next_try"] = time.time() + min(6 * 3600, 60 * 2 ** min(meta["attempts"], 8))
        meta_f.write_text(json.dumps(meta), encoding="utf-8")
        self.last_error = err[:200]
        log(f"Upload failed (will retry): {err}")

    def _beat(self, quick: bool = False):
        try:
            if self._dev is None or (not quick and not self.rec.active):
                p = pyaudio.PyAudio()
                try:
                    w = p.get_host_api_info_by_type(pyaudio.paWASAPI)
                    self._dev = (w["defaultInputDevice"] >= 0,
                                 any(p.get_device_info_by_index(i).get("isLoopbackDevice") for i in range(p.get_device_count())))
                finally:
                    p.terminate()
            has_mic, has_loop = self._dev
            cloud.heartbeat({"mic": has_mic, "loopback": has_loop, "autostart": autostart_enabled(),
                             "queue": len(self.pending()), "browsers": load_state().get("browsers", True),
                             "paused": bool(load_state().get("paused")), "switch": True, "live": self.live},
                            load_state().get("last_upload"), self.last_error)
        except Exception as e:
            log("heartbeat: " + repr(e))


# ----------------------------------------------------------------------------- self-update
UPDATE_EVERY = 6 * 3600


def _ver(v: str) -> tuple:
    try:
        return tuple(int(x) for x in v.strip().split("."))
    except Exception:
        return (0,)


def check_for_update() -> bool:
    """Downloads a newer recorder from the FollowFK website, swaps it in and restarts.
    Only called while no call is being recorded. Returns False if nothing to do."""
    base = WEB_APP.rstrip("/") + "/downloads/"
    src = requests.get(base + "followfk_recorder.py", timeout=30)
    src.raise_for_status()
    text = src.content.decode("utf-8")
    m = next((l for l in text.splitlines() if l.startswith('VERSION = "')), "")
    latest = m.split('"')[1] if m else ""
    if not latest or _ver(latest) <= _ver(VERSION) or load_state().get("blocked_update") == latest:
        return False
    log(f"Updating {VERSION} -> {latest}")
    if getattr(sys, "frozen", False):
        exe = Path(sys.executable)
        r = requests.get(base + "FollowFK-Recorder.exe", timeout=300)
        r.raise_for_status()
        if len(r.content) < 5_000_000 or r.content[:2] != b"MZ":
            raise RuntimeError("downloaded exe looks wrong")
        new = exe.with_suffix(".new.exe"); old = exe.with_suffix(".old.exe")
        new.write_bytes(r.content)
        try:
            old.unlink(missing_ok=True)
        except OSError:            # still running from an earlier update: use another name
            old = exe.with_suffix(f".{int(time.time())}.old.exe")
        exe.rename(old)            # a running exe can be renamed, not overwritten
        new.rename(exe)
        cmd = [str(exe), "--background", "--after-update"]
    else:
        if "def main():" not in text or "class Engine" not in text:
            raise RuntimeError("downloaded script looks wrong")
        me = Path(__file__).resolve()
        tmp = me.with_suffix(".new.py")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, me)
        cmd = [sys.executable.replace("python.exe", "pythonw.exe"), str(me), "--background", "--after-update"]
    import subprocess
    try:
        subprocess.Popen(cmd, creationflags=0x00000008 | 0x00000200, close_fds=True)  # DETACHED, new group
    except OSError:
        if getattr(sys, "frozen", False):   # Windows blocked the new exe: put the working one back
            exe.unlink(missing_ok=True)
            old.rename(exe)
            save_state(blocked_update=latest)
            log("Windows blocked the new version. Install it with the PowerShell line on the Apps page of the CRM.")
        raise
    log("Restarting with the new version")
    os._exit(0)


# ----------------------------------------------------------------------------- Windows start-up
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"


def exe_command() -> str:
    if getattr(sys, "frozen", False):
        return f'"{sys.executable}" --background'
    return f'"{sys.executable.replace("python.exe", "pythonw.exe")}" "{Path(__file__).resolve()}" --background'


def autostart_command() -> str:
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            return str(winreg.QueryValueEx(k, APP_NAME)[0])
    except OSError:
        return ""


def autostart_enabled() -> bool:
    return bool(autostart_command())


def set_autostart(on: bool):
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
        if on:
            winreg.SetValueEx(k, APP_NAME, 0, winreg.REG_SZ, exe_command())
        else:
            try:
                winreg.DeleteValue(k, APP_NAME)
            except OSError:
                pass
    set_watchdog(on)


# If the recorder ever stops (crash, Windows closed it, ...), a Windows task starts it again within
# 10 minutes. A second copy exits at once (single instance), so the task does nothing while it runs.
WATCHDOG_TASK = "FollowFK Recorder keep-alive"


def _task_xml() -> str:
    """Every 10 minutes, also on battery, never stopped after 72 h or when the charger is pulled out."""
    from xml.sax.saxutils import escape
    if getattr(sys, "frozen", False):
        cmd, args = sys.executable, "--background"
    else:
        cmd, args = sys.executable.replace("python.exe", "pythonw.exe"), f'"{Path(__file__).resolve()}" --background'
    return f"""<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Starts the FollowFK call recorder again if it ever stops.</Description></RegistrationInfo>
  <Triggers>
    <TimeTrigger><Repetition><Interval>PT10M</Interval></Repetition><StartBoundary>2026-01-01T00:00:00</StartBoundary><Enabled>true</Enabled></TimeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowHardTerminate>true</AllowHardTerminate>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>{escape(cmd)}</Command><Arguments>{escape(args)}</Arguments></Exec></Actions>
</Task>"""


def set_watchdog(on: bool):
    import subprocess
    import tempfile
    try:
        if on:
            xml = Path(tempfile.gettempdir()) / "followfk_keepalive.xml"
            xml.write_text(_task_xml(), encoding="utf-16")
            args = ["schtasks", "/Create", "/F", "/TN", WATCHDOG_TASK, "/XML", str(xml)]
        else:
            args = ["schtasks", "/Delete", "/F", "/TN", WATCHDOG_TASK]
        r = subprocess.run(args, capture_output=True, text=True, timeout=30, creationflags=0x08000000)  # no window
        if on and r.returncode != 0:
            log("keep-alive task could not be set: " + (r.stderr or r.stdout).strip()[:200])
        if on:
            xml.unlink(missing_ok=True)
    except Exception as e:
        log("keep-alive task: " + repr(e))


def watchdog_ok() -> bool:
    """True when the keep-alive task exists with the battery-safe settings (1.2.4 first made it without)."""
    import subprocess
    try:
        r = subprocess.run(["schtasks", "/Query", "/TN", WATCHDOG_TASK, "/XML"], capture_output=True, text=True,
                           timeout=30, creationflags=0x08000000)
        return r.returncode == 0 and "<DisallowStartIfOnBatteries>false" in r.stdout
    except Exception:
        return False


def log_crashes():
    """Write every unexpected error to the log file, so a silent stop can be explained."""
    def hook(kind):
        def f(*a):
            try:
                if kind == "thread":
                    a = (a[0].exc_type, a[0].exc_value, a[0].exc_traceback)
                log(f"CRASH ({kind}): " + "".join(traceback.format_exception(*a))[-1500:])
            except Exception:
                pass
        return f
    sys.excepthook = hook("main")
    threading.excepthook = hook("thread")
    import atexit
    atexit.register(lambda: log("Recorder stopped"))


# ----------------------------------------------------------------------------- window
class App:
    INK, MUTED, PRIMARY, GREEN, RED, AMBER, BG = "#1b1b1a", "#6c6b66", "#4f46e5", "#217a4f", "#c23a2e", "#a05a06", "#f6f6fb"

    def __init__(self, background: bool, srv: socket.socket):
        self.root = tk.Tk()
        self.root.title(APP_NAME)
        self.root.geometry("440x620")
        self.root.minsize(400, 460)
        self.root.configure(bg=self.BG)
        self.root.protocol("WM_DELETE_WINDOW", self.hide)
        self.root.report_callback_exception = lambda *a: log("CRASH (window): " + "".join(traceback.format_exception(*a))[-1500:])
        self.engine = Engine(lambda: self.root.after(0, self.refresh))
        self.frame = None
        self._listen_single_instance(srv)
        self.render()
        self.engine.start()
        if background and cloud.logged_in():
            self.root.withdraw()
        self.root.after(1000, self.tick)

    # single instance: a second start just shows this window
    def _listen_single_instance(self, srv: socket.socket):
        def serve():
            while True:
                c, _ = srv.accept(); c.close()
                self.root.after(0, self.show)
        threading.Thread(target=serve, daemon=True).start()

    def show(self):
        self.root.deiconify(); self.root.lift(); self.root.focus_force(); self.render()

    def hide(self):
        if cloud.logged_in():
            self.root.withdraw()
        else:
            self.root.destroy(); os._exit(0)

    def clear(self):
        if self.frame:
            self.frame.destroy()
        self.frame = tk.Frame(self.root, bg=self.BG, padx=22, pady=20)
        self.frame.pack(fill="both", expand=True)
        return self.frame

    def label(self, parent, text, size=10, color=None, bold=False, **kw):
        l = tk.Label(parent, text=text, bg=parent["bg"], fg=color or self.INK, font=("Segoe UI", size, "bold" if bold else "normal"),
                     justify="left", anchor="w", wraplength=380, **kw)
        l.pack(fill="x", anchor="w")
        return l

    def button(self, parent, text, cmd, primary=False):
        b = tk.Button(parent, text=text, command=cmd, relief="flat", cursor="hand2", font=("Segoe UI", 10, "bold" if primary else "normal"),
                      bg=self.PRIMARY if primary else "#ffffff", fg="#ffffff" if primary else self.INK,
                      activebackground="#4338ca" if primary else "#eeeef5", activeforeground="#ffffff" if primary else self.INK,
                      padx=14, pady=8, bd=0, highlightthickness=1, highlightbackground=self.PRIMARY if primary else "#d7d6e0")
        b.pack(fill="x", pady=4)
        return b

    def render(self):
        if cloud.logged_in():
            self.home()
        else:
            self.login()

    def login(self, add: bool = False):
        f = self.clear()
        self.__dict__.pop("st_title", None)   # else refresh() draws this page again every second and wipes the password
        self.label(f, "Add another account" if add else "FollowFK Recorder", 18, bold=True)
        self.label(f, "Log in once with the other CRM account. After that you only turn recording on in the CRM that should get the calls: the other account turns off by itself."
                   if add else "Log in with your FollowFK CRM account. Every call on this PC is then recorded by itself and its notes appear in your CRM.", 10, self.MUTED).pack(pady=(4, 16))
        self.label(f, "Email", 9, self.MUTED)
        email = ttk.Entry(f, font=("Segoe UI", 11)); email.pack(fill="x", pady=(2, 10), ipady=4)
        email.insert(0, "" if add else load_state().get("email") or "")
        self.label(f, "Password", 9, self.MUTED)
        pw = ttk.Entry(f, font=("Segoe UI", 11), show="•"); pw.pack(fill="x", pady=(2, 12), ipady=4)
        msg = self.label(f, "", 9, self.RED)

        def go():
            msg.config(text="Logging in…", fg=self.MUTED)
            self.root.update()
            try:
                cloud.sign_in(email.get().strip(), pw.get())
                set_autostart(True)
                log("Logged in as " + email.get().strip())
                threading.Thread(target=self.engine._beat, daemon=True).start()
                self.engine._wake.set()
                self.render()
                if add:
                    return
                from tkinter import messagebox
                messagebox.showinfo(APP_NAME, "Done! The recorder now works quietly in the background and starts with Windows.\n\n"
                                    "During a call your FollowFK CRM shows \"Recording…\", and the AI notes open there by themselves.")
                self.root.withdraw()
                os.startfile(WEB_APP)
            except Exception as e:
                msg.config(text=str(e), fg=self.RED)

        pw.bind("<Return>", lambda e: go())
        self.button(f, "Log in", go, primary=True)
        if add:
            self.button(f, "Back", self.render)
            return
        link = self.label(f, "No account? Create one free on the website", 9, self.PRIMARY, cursor="hand2")
        link.bind("<Button-1>", lambda e: os.startfile(WEB_APP))

    def home(self):
        f = self.clear()
        self._shown = self._accounts()
        self.label(f, "FollowFK Recorder", 16, bold=True)
        self.label(f, f"{load_state().get('email', '')} · v{VERSION}", 9, self.MUTED)
        card = tk.Frame(f, bg="#ffffff", padx=16, pady=14, highlightthickness=1, highlightbackground="#e7e6ef")
        card.pack(fill="x", pady=14)
        self.st_title = self.label(card, "", 13, bold=True)
        self.st_text = self.label(card, "", 9, self.MUTED)
        self.rec_btn = self.button(f, "Record now (manual)", self.engine.toggle_manual, primary=True)

        box = tk.Frame(f, bg=self.BG); box.pack(fill="x", pady=(8, 0))
        others = load_state().get("others", {})
        if others:
            self.label(box, f"Calls go to: {load_state().get('email', '')}", 9, bold=True)
        for uid, o in others.items():
            row = tk.Frame(box, bg=self.BG); row.pack(fill="x", pady=1)
            tk.Label(row, text=o.get("email", "") + ("" if o.get("refresh") else " (log in again)"), bg=self.BG, fg=self.MUTED, font=("Segoe UI", 9), anchor="w").pack(side="left")
            if o.get("refresh"):
                tk.Button(row, text="Use this", command=lambda u=uid: self.engine.use(u), relief="flat", bg="#ffffff", padx=8).pack(side="right")
        tk.Button(box, text="+ Add another CRM account", command=lambda: self.login(add=True), relief="flat", bg=self.BG, fg=self.PRIMARY,
                  cursor="hand2", font=("Segoe UI", 9), anchor="w", bd=0).pack(anchor="w")

        opts = tk.Frame(f, bg=self.BG); opts.pack(fill="x", pady=(4, 4))
        self.v_auto = tk.BooleanVar(value=autostart_enabled())
        self.v_pause = tk.BooleanVar(value=not load_state().get("paused", False))
        self.v_browser = tk.BooleanVar(value=load_state().get("browsers", True))
        for text, var, fn in (
            ("Record calls automatically (same switch as in the CRM)", self.v_pause, self.set_recording),
            ("Also record browser calls (WhatsApp Web, Meet)", self.v_browser, lambda: save_state(browsers=self.v_browser.get())),
            ("Start with Windows", self.v_auto, lambda: set_autostart(self.v_auto.get())),
        ):
            tk.Checkbutton(opts, text=text, variable=var, command=fn, bg=self.BG, fg=self.INK, anchor="w",
                           activebackground=self.BG, font=("Segoe UI", 10)).pack(fill="x")
        row = tk.Frame(f, bg=self.BG); row.pack(fill="x", pady=(10, 0))
        tk.Button(row, text="Open CRM", command=lambda: os.startfile(WEB_APP), relief="flat", bg="#ffffff", padx=10, pady=6).pack(side="left")
        tk.Button(row, text="Log file", command=lambda: os.startfile(str(LOG_FILE)) if LOG_FILE.exists() else None, relief="flat", bg="#ffffff", padx=10, pady=6).pack(side="left", padx=6)
        tk.Button(row, text="Log out", command=self.logout, relief="flat", bg="#ffffff", fg=self.RED, padx=10, pady=6).pack(side="right")
        self.label(f, "Closing this window keeps the recorder running in the background. Open it again from the Start menu.", 8, self.MUTED).pack(pady=(14, 0))
        self.refresh()

    def set_recording(self):
        save_state(paused=not self.v_pause.get(), switch_push=True)
        self.engine._wake.set()

    def logout(self):
        cloud.sign_out()
        rest = [u for u, o in load_state().get("others", {}).items() if o.get("refresh")]
        if rest:                       # the other account stays, with recording off until it is turned on
            use_account(rest[0])
            save_state(paused=True)
        else:
            set_autostart(False)
        self.render()

    @staticmethod
    def _accounts():
        s = load_state()
        return s.get("user_id"), sorted((u, bool(o.get("refresh"))) for u, o in s.get("others", {}).items())

    def refresh(self):
        if not cloud.logged_in() or not hasattr(self, "st_title") or not self.st_title.winfo_exists():
            if not cloud.logged_in() and self.frame and hasattr(self, "st_title"):
                self.show()   # the login ended: ask for it, calls are not recorded until then
            return
        if self._shown != self._accounts():     # switched to another account in the CRM
            self.home(); return
        e = self.engine
        if self.v_pause.get() == bool(load_state().get("paused")):   # switched in the CRM
            self.v_pause.set(not self.v_pause.get())
        q = len(e.pending())
        if e.rec.active:
            secs = int(time.time() - e.rec.started)
            self.st_title.config(text=f"● Recording {secs // 60:02d}:{secs % 60:02d}", fg=self.RED)
            who = f" with {e.rec.name_hint}" if e.rec.name_hint else ""
            self.st_text.config(text=f"{e.rec.source}{who}. Stops by itself when the call ends.")
        else:
            ok = e.service_on and not load_state().get("paused")
            self.st_title.config(text="Ready" if ok else "Paused", fg=self.GREEN if ok else self.AMBER)
            self.st_text.config(text=(e.status + (f"\n{q} recording(s) waiting to upload" if q else "") + (f"\nLast problem: {e.last_error}" if e.last_error else "")))
        self.rec_btn.config(text="Stop & save" if e.rec.active else "Record now (manual)", bg=self.RED if e.rec.active else self.PRIMARY)

    def tick(self):
        self.refresh()
        self.root.after(1000, self.tick)

    def run(self):
        self.root.mainloop()


def claim_single_instance() -> socket.socket | None:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", SINGLE_INSTANCE_PORT))
        s.listen(5)
        return s
    except OSError:
        s.close()
        return None


def main():
    background = "--background" in sys.argv
    # after a self-update the old copy may need a moment to exit
    # Taking the port is the lock: Windows gives it to one copy only, even if two start in the same second
    # (two copies used to record and upload every call twice).
    srv = None
    for _ in range(20 if "--after-update" in sys.argv else 1):
        srv = claim_single_instance()
        if srv:
            break
        if "--after-update" in sys.argv:
            time.sleep(1)
    if not srv:
        if not background:
            try:  # already running: show that window instead
                socket.create_connection(("127.0.0.1", SINGLE_INSTANCE_PORT), timeout=2).close()
            except OSError:
                pass
        return
    if getattr(sys, "frozen", False):
        try:
            for f in Path(sys.executable).parent.glob(Path(sys.executable).stem + "*.old.exe"):
                f.unlink(missing_ok=True)
        except Exception:
            pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        pass
    log_crashes()
    log(f"{APP_NAME} {VERSION} started")
    # opened by hand from a new place (e.g. the PowerShell install instead of the exe): start THIS copy with Windows
    if not background and cloud.logged_in() and autostart_enabled() and autostart_command() != exe_command():
        set_autostart(True)
        log("Windows start-up now uses this copy")
    # users who logged in with an older version get the keep-alive task now
    if cloud.logged_in() and autostart_enabled() and not watchdog_ok():
        set_watchdog(True)
        log("keep-alive task set (restarts the recorder if it ever stops)")
    App(background, srv).run()


if __name__ == "__main__":
    main()
