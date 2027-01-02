#!/usr/bin/env python3
"""
bilictl — Bilibili account control CLI for Hepcat Bot.
Stores credentials in /root/.hepcat-bot/bili/cookies.json (mode 0700 dir, 0600 file).
"""

import argparse
from contextlib import contextmanager
import hashlib
import io
import json
import stat
import tempfile
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests

def _resolve_data_dir() -> Path:
    from_env = os.environ.get("HEPCAT_BILI_DIR", "").strip()
    if from_env:
        return Path(from_env)
    legacy = Path("/root/.hepcat-bot/bili")
    if os.name != "nt" and (legacy.exists() or (Path("/root").exists() and os.access("/root", os.W_OK))):
        return legacy
    return Path.home() / ".hepcat-bot" / "bili"


DATA_DIR = _resolve_data_dir()
COOKIE_FILE = DATA_DIR / "cookies.json"
BILIUP_COOKIE_FILE = DATA_DIR / "biliup-cookies.json"
PENDING_QR_FILE = DATA_DIR / "pending_qr.json"
QR_DEFAULT_OUT = (
    Path("/mnt/android-tmp/bili-qr.png")
    if Path("/mnt/android-tmp").is_dir()
    else Path(tempfile.gettempdir()) / "bili-qr.png"
)
KEEP_COOKIE_KEYS = (
    "SESSDATA",
    "bili_jct",
    "DedeUserID",
    "DedeUserID__ckMd5",
    "sid",
    "buvid3",
    "buvid4",
    "b_nut",
)

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/124.0.0.0 Safari/537.36"
)


def ensure_data_dir() -> None:
    DATA_DIR.mkdir(parents=True, mode=0o700, exist_ok=True)
    if DATA_DIR.is_symlink() or not DATA_DIR.is_dir():
        raise RuntimeError("登录数据目录无效")
    os.chmod(DATA_DIR, 0o700)


def _write_private(dest: Path, payload: bytes) -> os.stat_result:
    # mkstemp creates a new 0600 file. No credential bytes exist at wider
    # permissions, even briefly. Publish on the same filesystem.
    fd, tmp = tempfile.mkstemp(dir=dest.parent, prefix=".bilictl-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
            info = os.fstat(f.fileno())
        os.replace(tmp, dest)
        return info
    finally:
        Path(tmp).unlink(missing_ok=True)


def _write_json(dest: Path, data: Dict[str, Any]) -> None:
    _write_private(dest, json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"))


def _remove_qr_image(pending: Dict[str, Any]) -> None:
    # Older state lacks an identity. Never unlink an arbitrary replacement.
    try:
        out = Path(pending["image_path"])
        info = out.lstat()
        if (stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns] == pending["image_id"]):
            out.unlink()
    except (OSError, KeyError, TypeError, ValueError):
        pass


@contextmanager
def _qr_guard():
    """Serialize local QR publication, logout and login commits, never the HTTP wait."""
    ensure_data_dir()
    if os.name == "nt":
        import msvcrt
        with (DATA_DIR / ".qr.lock").open("a+b") as f:
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_LOCK, 1)
            try:
                yield
            finally:
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fd = os.open(DATA_DIR, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)


def _finish_qr(key: Optional[str] = None) -> bool:
    with _qr_guard():
        return _finish_qr_locked(key)


def _finish_qr_locked(key: Optional[str] = None) -> bool:
    try:
        info = PENDING_QR_FILE.lstat()
        if not stat.S_ISREG(info.st_mode):
            return False
        pending = json.loads(PENDING_QR_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return False
    except (ValueError, UnicodeError):
        pending = None
    if not isinstance(pending, dict):
        if key is not None:
            return False
        pending = {}
    if key is not None and pending.get("qrcode_key") != key:
        return False
    _remove_qr_image(pending)
    try:
        current = PENDING_QR_FILE.lstat()
    except FileNotFoundError:
        return False
    if not os.path.samestat(info, current) or info.st_mtime_ns != current.st_mtime_ns:
        return False
    PENDING_QR_FILE.unlink(missing_ok=True)
    return True


def load_auth() -> Dict[str, Any]:
    if not COOKIE_FILE.exists():
        return {}
    try:
        return json.loads(COOKIE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_auth(data: Dict[str, Any]) -> None:
    ensure_data_dir()
    _write_json(COOKIE_FILE, data)
    # 同步导出 biliup CLI 兼容格式，避免 video upload 解析失败
    cookies = data.get("cookies") or {}
    if cookies.get("SESSDATA"):
        expires = int(time.time()) + 180 * 86400
        biliup_data = {
            "cookie_info": {
                "cookies": [
                    {
                        "name": k,
                        "value": v,
                        "http_only": 1 if k == "SESSDATA" else 0,
                        "secure": 1 if k == "SESSDATA" else 0,
                        "expires": expires,
                    }
                    for k, v in cookies.items()
                ],
                "domains": [".bilibili.com", ".biligame.com", ".bigfun.cn"],
            },
            "token_info": {
                "mid": int(cookies["DedeUserID"]) if str(cookies.get("DedeUserID", "")).isdigit() else 0,
                "access_token": "",
                "refresh_token": data.get("refresh_token", ""),
                "expires_in": 0,
            },
            "sso": [],
            "platform": "BiliTV",
        }
        try:
            _write_json(BILIUP_COOKIE_FILE, biliup_data)
        except BaseException:
            # An older export must never outlive an account switch.
            BILIUP_COOKIE_FILE.unlink(missing_ok=True)
            raise
    else:
        BILIUP_COOKIE_FILE.unlink(missing_ok=True)


def check_bili_resp(res: Dict[str, Any], action: str) -> Dict[str, Any]:
    code = res.get("code")
    if code != 0:
        msg = res.get("message") or res.get("msg") or ""
        print(f"ERROR: {action} 失败 (code={code}): {msg}", file=sys.stderr)
        sys.exit(1)
    return res.get("data") or {}


def fetch_buvid(session: requests.Session) -> Dict[str, str]:
    try:
        r = session.get("https://api.bilibili.com/x/frontend/finger/spi", timeout=10)
        r.raise_for_status()
        d = r.json().get("data") or {}
        out: Dict[str, str] = {}
        if d.get("b_3"):
            out["buvid3"] = d["b_3"]
        if d.get("b_4"):
            out["buvid4"] = d["b_4"]
        return out
    except Exception:
        return {}


def ensure_buvid(auth: Dict[str, Any]) -> Dict[str, Any]:
    cookies = auth.setdefault("cookies", {})
    if cookies.get("buvid3") and cookies.get("buvid4"):
        return auth
    s = make_session(auth)
    extra = fetch_buvid(s)
    if extra:
        cookies.update(extra)
        save_auth(auth)
    return auth


def filter_cookies(raw: Dict[str, str]) -> Dict[str, str]:
    return {k: v for k, v in raw.items() if k in KEEP_COOKIE_KEYS and v}


def make_session(auth: Optional[Dict[str, Any]] = None) -> requests.Session:
    s = requests.Session()
    s.headers.update(
        {
            "User-Agent": UA,
            "Referer": "https://www.bilibili.com/",
            "Origin": "https://www.bilibili.com",
        }
    )
    if auth and auth.get("cookies"):
        for k, v in auth["cookies"].items():
            s.cookies.set(k, v, domain=".bilibili.com")
    return s


def require_auth() -> Dict[str, Any]:
    auth = load_auth()
    cookies = auth.get("cookies") or {}
    if not cookies.get("SESSDATA") or not cookies.get("bili_jct"):
        print("ERROR: 未登录 B 站，请先运行 `bilictl login` 扫码登录。", file=sys.stderr)
        sys.exit(1)
    return auth


def generate_qr_png(url: str, out_path: Path) -> os.stat_result:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    # Keep the one-time login URL on this machine. The optional bundled
    # wheel is pure Python and can be imported directly without installing it.
    wheel = Path(__file__).resolve().parent / "vendor" / "segno-1.6.6-py3-none-any.whl"
    if wheel.is_file():
        if hashlib.sha256(wheel.read_bytes()).hexdigest() != "28c7d081ed0cf935e0411293a465efd4d500704072cdb039778a2ab8736190c7":
            raise RuntimeError("本地二维码组件校验失败")
        sys.path.insert(0, str(wheel))
    try:
        import segno
    except ImportError:
        segno = None
    finally:
        if wheel.is_file() and sys.path[0] == str(wheel):
            sys.path.pop(0)
    image = io.BytesIO()
    if segno:
        segno.make_qr(url).save(image, kind="png", scale=8)
    else:
        try:
            import qrcode
            qrcode.make(url).save(image, format="PNG")
        except ImportError:
            if not shutil.which("qrencode"):
                raise RuntimeError("需要本地二维码组件 segno、qrcode 或 qrencode") from None
            image.write(subprocess.run(["qrencode", "-o", "-", "-s", "8", "--"],
                                       input=url.encode("utf-8"), stdout=subprocess.PIPE, check=True, timeout=15).stdout)
    return _write_private(out_path, image.getvalue())


def _save_login_cookies(s: requests.Session, refresh_token: str, extra: Dict[str, str]) -> None:
    cookies = filter_cookies({c.name: c.value for c in s.cookies})
    cookies.update(extra)
    save_auth(
        {
            "cookies": cookies,
            "refresh_token": refresh_token,
            "login_at": int(time.time()),
        }
    )


def _create_qr(out_path: Path) -> str:
    s = make_session()
    r = s.get(
        "https://passport.bilibili.com/x/passport-login/web/qrcode/generate",
        timeout=15,
    )
    r.raise_for_status()
    data = check_bili_resp(r.json(), "获取二维码")
    qr_url = data["url"]
    qr_key = data["qrcode_key"]
    ensure_data_dir()
    with _qr_guard():
        _finish_qr_locked()
        info = generate_qr_png(qr_url, out_path)
        pending = {"qrcode_key": qr_key, "created_at": int(time.time()),
                   "image_path": str(out_path.absolute()),
                   "image_id": [info.st_dev, info.st_ino, info.st_size, out_path.lstat().st_mtime_ns]}
        try:
            _write_json(PENDING_QR_FILE, pending)
        except BaseException:
            _remove_qr_image(pending)
            raise
    return qr_key


def _poll_once(qr_key: str) -> Dict[str, Any]:
    s = make_session()
    r = s.get(
        "https://passport.bilibili.com/x/passport-login/web/qrcode/poll",
        params={"qrcode_key": qr_key},
        timeout=15,
    )
    r.raise_for_status()
    data = check_bili_resp(r.json(), "轮询扫码状态")
    code = data.get("code")
    if code == 0:
        extra = fetch_buvid(s)
        cookies = filter_cookies({c.name: c.value for c in s.cookies})
        with _qr_guard():
            if cookies.get("SESSDATA"):
                # Save redeemed credentials BEFORE cleaning up pending_qr.json so a missing/replaced QR file never throws away login.
                _save_login_cookies(s, data.get("refresh_token", ""), extra)
                _finish_qr_locked(qr_key)
            else:
                if not _finish_qr_locked(qr_key):
                    raise RuntimeError("登录二维码已经被替换或取消")
                raise RuntimeError("登录成功但未返回有效 SESSDATA")
    elif code == 86038:
        with _qr_guard():
            if not _finish_qr_locked(qr_key):
                raise RuntimeError("登录二维码已经被替换或取消")
    return data


def cmd_login_start(args: argparse.Namespace) -> None:
    out_path = Path(args.out)
    qr_key = _create_qr(out_path)
    try:
        print(f"QR_SAVED: {out_path}")
        print(f"PENDING_FILE: {PENDING_QR_FILE}")
    except BaseException:
        _finish_qr(qr_key)
        raise


def cmd_login_poll(args: argparse.Namespace) -> None:
    with _qr_guard():
        if not PENDING_QR_FILE.exists():
            print("ERROR: 没有待确认的二维码，请先运行 `bilictl login-start`。", file=sys.stderr)
            sys.exit(1)
        try:
            pending = json.loads(PENDING_QR_FILE.read_text(encoding="utf-8"))
        except (OSError, ValueError, UnicodeError):
            print("ERROR: 待确认二维码状态文件损坏，请重新运行 `bilictl login-start`。", file=sys.stderr)
            sys.exit(1)
        qr_key = pending.get("qrcode_key") if isinstance(pending, dict) else None
    if not qr_key:
        print("ERROR: 待确认二维码缺少 qrcode_key，请重新运行 `bilictl login-start`。", file=sys.stderr)
        sys.exit(1)
    data = _poll_once(qr_key)
    code = data.get("code")
    if code == 0:
        print("LOGIN_OK: 登录成功，凭据已保存至", COOKIE_FILE)
        cmd_status(args)
        return
    if code == 86038:
        print("EXPIRED: 二维码已失效，请重新运行 `bilictl login-start`。", file=sys.stderr)
        sys.exit(2)
    if code == 86090:
        print("SCANNED: 已扫码，请在手机上点击确认登录。")
        sys.exit(10)
    print(f"WAITING: 等待扫码 (code={code})")
    sys.exit(11)


def cmd_login(args: argparse.Namespace) -> None:
    out_path = Path(args.out)
    qr_key = _create_qr(out_path)
    try:
        print(f"QR_SAVED: {out_path}")
        print("WAITING: 请用 B 站 App 扫描二维码并确认登录...", flush=True)
        deadline = time.time() + args.timeout
        last_code = None
        while time.time() < deadline:
            time.sleep(2)
            data = _poll_once(qr_key)
            code = data.get("code")
            if code == 0:
                print("LOGIN_OK: 登录成功，凭据已保存至", COOKIE_FILE)
                cmd_status(args)
                return
            elif code == 86090 and last_code != code:
                print("SCANNED: 已扫码，请在手机上点击确认登录...", flush=True)
            elif code == 86038:
                print("ERROR: 二维码已失效，请重新运行 `bilictl login`。", file=sys.stderr)
                sys.exit(2)
            last_code = code

        print("ERROR: 等待扫码超时。", file=sys.stderr)
        sys.exit(3)
    finally:
        _finish_qr(qr_key)


def cmd_logout(_: argparse.Namespace) -> None:
    with _qr_guard():
        removed = _finish_qr_locked()
        for f in (COOKIE_FILE, BILIUP_COOKIE_FILE):
            if f.exists():
                f.unlink()
                removed = True
    if removed:
        print("LOGOUT_OK: 已清除本地 B 站登录态。")
    else:
        print("LOGOUT_OK: 本地本来就没有登录态。")


def cmd_status(_: argparse.Namespace) -> None:
    auth = load_auth()
    cookies = auth.get("cookies") or {}
    if not cookies.get("SESSDATA"):
        print(json.dumps({"logged_in": False}, ensure_ascii=False))
        return

    s = make_session(auth)
    r = s.get("https://api.bilibili.com/x/web-interface/nav", timeout=15)
    r.raise_for_status()
    res = r.json()
    if res.get("code") == -101:
        print(json.dumps({"logged_in": False, "reason": "cookie_expired"}, ensure_ascii=False))
        return
    data = check_bili_resp(res, "获取账号信息")
    if not data.get("isLogin"):
        print(json.dumps({"logged_in": False, "reason": "cookie_expired"}, ensure_ascii=False))
        return

    mid = data.get("mid")
    stat = {}
    try:
        sr = s.get(
            "https://api.bilibili.com/x/relation/stat",
            params={"vmid": mid},
            timeout=10,
        )
        if sr.json().get("code") == 0:
            stat = sr.json().get("data") or {}
    except Exception:
        pass

    info = {
        "logged_in": True,
        "uid": mid,
        "uname": data.get("uname"),
        "level": (data.get("level_info") or {}).get("current_level"),
        "coins": data.get("money"),
        "vip_type": data.get("vipType"),
        "follower": stat.get("follower"),
        "following": stat.get("following"),
        "has_buvid3": bool(cookies.get("buvid3")),
        "biliup_cookie_ready": BILIUP_COOKIE_FILE.exists(),
    }
    print(json.dumps(info, ensure_ascii=False, indent=2))


def cmd_dynamic_post(args: argparse.Namespace) -> None:
    auth = ensure_buvid(require_auth())
    csrf = auth["cookies"]["bili_jct"]
    s = make_session(auth)
    r = s.post(
        "https://api.bilibili.com/x/dynamic/feed/create/dyn",
        params={"csrf": csrf},
        json={
            "dyn_req": {
                "content": {
                    "contents": [
                        {"raw_text": args.text, "type": 1, "biz_id": ""}
                    ]
                },
                "scene": 1,
            }
        },
        timeout=15,
    )
    r.raise_for_status()
    data = check_bili_resp(r.json(), "发动态")
    print(json.dumps({"ok": True, "dyn_id": data.get("dyn_id_str")}, ensure_ascii=False))


def cmd_dynamic_list(args: argparse.Namespace) -> None:
    auth = ensure_buvid(require_auth())
    uid = auth["cookies"].get("DedeUserID")
    if not uid:
        print("ERROR: 登录态缺少 DedeUserID，请重新登录。", file=sys.stderr)
        sys.exit(1)
    s = make_session(auth)
    r = s.get(
        "https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space",
        params={"host_mid": uid},
        timeout=15,
    )
    r.raise_for_status()
    data = check_bili_resp(r.json(), "获取动态列表")
    items = data.get("items") or []
    out = []
    for it in items[: args.limit]:
        m = it.get("modules", {})
        author = (m.get("module_author") or {}).get("pub_time", "")
        desc = ((m.get("module_dynamic") or {}).get("desc") or {}).get("text", "")
        major = (m.get("module_dynamic") or {}).get("major") or {}
        if not desc and major.get("archive"):
            desc = f"[视频] {major['archive'].get('title', '')} ({major['archive'].get('bvid', '')})"
        out.append({"id": it.get("id_str"), "time": author, "text": desc})
    print(json.dumps(out, ensure_ascii=False, indent=2))


def cmd_video_list(args: argparse.Namespace) -> None:
    auth = ensure_buvid(require_auth())
    s = make_session(auth)
    r = s.get(
        "https://member.bilibili.com/x/web/archives",
        params={"status": "is_pubing,pubed,not_pubed", "pn": 1, "ps": args.limit},
        timeout=15,
    )
    r.raise_for_status()
    data = check_bili_resp(r.json(), "获取投稿列表")
    arcs = data.get("arc_audits") or []
    out = []
    for a in arcs:
        arc = a.get("Archive") or {}
        stat = a.get("stat") or {}
        out.append(
            {
                "bvid": arc.get("bvid"),
                "title": arc.get("title"),
                "state": arc.get("state"),
                "state_desc": arc.get("state_desc"),
                "view": stat.get("view"),
                "like": stat.get("like"),
                "reply": stat.get("reply"),
            }
        )
    print(json.dumps(out, ensure_ascii=False, indent=2))


def cmd_video_upload(args: argparse.Namespace) -> None:
    auth = ensure_buvid(require_auth())
    save_auth(auth)  # 确保 biliup-cookies.json 已同步生成
    if not Path(args.video).exists():
        print(f"ERROR: 视频文件不存在: {args.video}", file=sys.stderr)
        sys.exit(1)

    biliup = shutil.which("biliup")
    if not biliup:
        print(
            "ERROR: 未安装 biliup 二进制。可以先装 biliup 后再用 `bilictl video upload` 投稿，或改用 B 站网页端。",
            file=sys.stderr,
        )
        sys.exit(1)

    cmd = [
        biliup,
        "-u",
        str(BILIUP_COOKIE_FILE),
        "upload",
        "--submit",
        "web",
        "--title",
        args.title,
        "--desc",
        args.desc or "",
        "--tid",
        str(args.tid),
    ]
    if args.tags:
        cmd.extend(["--tag", args.tags])
    if args.cover:
        cmd.extend(["--cover", args.cover])
    cmd.extend(["--", args.video])
    print("RUNNING:", " ".join(cmd), flush=True)
    proc = subprocess.run(cmd, timeout=3600)
    sys.exit(proc.returncode)


def cmd_msg_unread(_: argparse.Namespace) -> None:
    auth = ensure_buvid(require_auth())
    s = make_session(auth)
    r = s.get("https://api.bilibili.com/x/msgfeed/unread", timeout=15)
    r.raise_for_status()
    data = check_bili_resp(r.json(), "获取未读消息")
    print(json.dumps(data, ensure_ascii=False, indent=2))


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="bilictl", description="B 站账号接管工具 (Hepcat Bot)")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_login = sub.add_parser("login", help="生成扫码登录二维码并保存登录态")
    p_login.add_argument("--out", default=str(QR_DEFAULT_OUT), help="二维码输出路径")
    p_login.add_argument("--timeout", type=int, default=180, help="等待扫码超时时间(秒)")
    p_login.set_defaults(func=cmd_login)

    p_login_start = sub.add_parser("login-start", help="仅生成二维码并持久化 qrcode_key")
    p_login_start.add_argument("--out", default=str(QR_DEFAULT_OUT), help="二维码输出路径")
    p_login_start.set_defaults(func=cmd_login_start)

    p_login_poll = sub.add_parser("login-poll", help="轮询一次待确认二维码并自动落盘")
    p_login_poll.set_defaults(func=cmd_login_poll)

    p_logout = sub.add_parser("logout", help="清除本地登录态")
    p_logout.set_defaults(func=cmd_logout)

    p_status = sub.add_parser("status", help="查看当前登录状态和账号信息")
    p_status.set_defaults(func=cmd_status)

    p_whoami = sub.add_parser("whoami", help="同 status")
    p_whoami.set_defaults(func=cmd_status)

    p_dyn = sub.add_parser("dynamic", help="动态管理")
    dyn_sub = p_dyn.add_subparsers(dest="dyn_cmd", required=True)
    p_dyn_post = dyn_sub.add_parser("post", help="发布文字动态")
    p_dyn_post.add_argument("text", help="动态内容")
    p_dyn_post.set_defaults(func=cmd_dynamic_post)
    p_dyn_list = dyn_sub.add_parser("list", help="查看自己的最近动态")
    p_dyn_list.add_argument("limit", nargs="?", type=int, default=10)
    p_dyn_list.set_defaults(func=cmd_dynamic_list)

    p_vid = sub.add_parser("video", help="视频投稿管理")
    vid_sub = p_vid.add_subparsers(dest="vid_cmd", required=True)
    p_vid_list = vid_sub.add_parser("list", help="查看自己最近的投稿")
    p_vid_list.add_argument("limit", nargs="?", type=int, default=10)
    p_vid_list.set_defaults(func=cmd_video_list)
    p_vid_up = vid_sub.add_parser("upload", help="投稿视频 (依赖 biliup)")
    p_vid_up.add_argument("video", help="视频文件路径")
    p_vid_up.add_argument("--title", required=True, help="视频标题")
    p_vid_up.add_argument("--desc", default="", help="视频简介")
    p_vid_up.add_argument("--tags", default="AI,编程,助手", help="逗号分隔的标签")
    p_vid_up.add_argument("--tid", type=int, default=231, help="分区ID (默认 231 计算机技术)")
    p_vid_up.add_argument("--cover", default="", help="封面图片路径")
    p_vid_up.set_defaults(func=cmd_video_upload)

    p_msg = sub.add_parser("msg", help="消息通知")
    msg_sub = p_msg.add_subparsers(dest="msg_cmd", required=True)
    p_msg_unread = msg_sub.add_parser("unread", help="查看未读通知计数")
    p_msg_unread.set_defaults(func=cmd_msg_unread)

    return p


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
