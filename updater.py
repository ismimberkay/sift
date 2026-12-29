import json
import re
import socket
import urllib.error
import urllib.parse
import urllib.request

APP_VERSION = "1.0.0"
DEFAULT_GITHUB_REPO = "ismimberkay/sift"
REQUEST_TIMEOUT = 8
MAX_RESPONSE_BYTES = 512 * 1024

_SEMVER_RE = re.compile(
    r"^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$"
)
_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_CONTROL_OR_SPACE_RE = re.compile(r"[\s\x00-\x1f\x7f]")
_ENCODED_FORBIDDEN_RE = re.compile(r"%(?:2[eEfF]|5[cC]|40|0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])")


def _normalize_repo(repo: str) -> str | None:
    if not isinstance(repo, str):
        return None
    if not _REPO_RE.fullmatch(repo):
        return None
    owner, name = repo.split("/", 1)
    if owner in {".", ".."} or name in {".", ".."}:
        return None
    return repo


def parse_semver(version: str | None) -> tuple[int, int, int, int, tuple] | None:
    if not isinstance(version, str):
        return None
    text = version.strip()
    match = _SEMVER_RE.fullmatch(text)
    if not match:
        return None
    major, minor, patch = int(match.group(1)), int(match.group(2)), int(match.group(3))
    prerelease_raw = match.group(4)
    if prerelease_raw is None:
        return (major, minor, patch, 1, ())
    parts = prerelease_raw.split(".")
    parsed_parts: list[tuple[int, int | str]] = []
    for part in parts:
        if not part:
            return None
        if part.isdigit():
            parsed_parts.append((0, int(part)))
        else:
            parsed_parts.append((1, part))
    return (major, minor, patch, 0, tuple(parsed_parts))


def is_newer_version(latest: str | None, current: str | None) -> bool:
    latest_parsed = parse_semver(latest)
    current_parsed = parse_semver(current)
    if latest_parsed is None or current_parsed is None:
        return False
    return latest_parsed > current_parsed


def sanitize_release_url(url: str | None, repo: str = DEFAULT_GITHUB_REPO) -> str | None:
    safe_repo = _normalize_repo(repo)
    if not safe_repo or not isinstance(url, str) or not url:
        return None
    if (
        _CONTROL_OR_SPACE_RE.search(url)
        or "\\" in url
        or "@" in url
        or ".." in url
        or _ENCODED_FORBIDDEN_RE.search(url)
    ):
        return None
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or parsed.netloc != "github.com":
        return None
    if parsed.username is not None or parsed.password is not None or parsed.port is not None:
        return None
    if parsed.query or parsed.fragment or ";" in parsed.path:
        return None
    path_re = re.compile(
        rf"^/{re.escape(safe_repo)}/releases/(?:latest|tag/[^/]+|download/[^/]+(?:/[^/]+)?)/?$"
    )
    if not path_re.fullmatch(parsed.path):
        return None
    segments = [seg for seg in parsed.path.split("/") if seg]
    if any(seg in {".", ".."} for seg in segments):
        return None
    return url


def _result(
    status: str,
    current_version: str,
    *,
    latest_version: str | None = None,
    release_url: str | None = None,
    published_at: str | None = None,
    message: str = "",
) -> dict:
    return {
        "status": status,
        "currentVersion": current_version,
        "latestVersion": latest_version,
        "releaseUrl": release_url,
        "publishedAt": published_at,
        "message": message,
    }


def _strip_v(version: str) -> str:
    return version.strip().lstrip("vV")


def check_for_updates(
    current_version: str = APP_VERSION,
    repo: str = DEFAULT_GITHUB_REPO,
) -> dict:
    display_current = _strip_v(current_version) if isinstance(current_version, str) else APP_VERSION
    safe_repo = _normalize_repo(repo)
    if not safe_repo:
        return _result("error", display_current, message="Invalid update repository configured.")

    endpoint = f"https://api.github.com/repos/{safe_repo}/releases/latest"
    req = urllib.request.Request(
        endpoint,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": f"Sift/{display_current}",
        },
        method="GET",
    )

    try:
        with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
            raw = resp.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return _result(
                "no_release",
                display_current,
                message="No published release found yet.",
            )
        if exc.code in {403, 429}:
            return _result(
                "error",
                display_current,
                message="GitHub API rate limit reached. Please try again later.",
            )
        return _result(
            "error",
            display_current,
            message=f"Update check failed (HTTP {exc.code}).",
        )
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", None)
        if isinstance(reason, (TimeoutError, socket.timeout)):
            return _result(
                "error",
                display_current,
                message="Update check timed out. Please try again.",
            )
        return _result(
            "error",
            display_current,
            message="Could not reach GitHub. Check your internet connection.",
        )
    except (TimeoutError, socket.timeout):
        return _result(
            "error",
            display_current,
            message="Update check timed out. Please try again.",
        )
    except OSError:
        return _result(
            "error",
            display_current,
            message="Network error while checking for updates.",
        )

    if len(raw) > MAX_RESPONSE_BYTES:
        return _result(
            "error",
            display_current,
            message="Update response exceeded maximum allowed size.",
        )

    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return _result(
            "error",
            display_current,
            message="Received an invalid response from GitHub.",
        )

    if not isinstance(data, dict):
        return _result(
            "error",
            display_current,
            message="Received an unexpected response from GitHub.",
        )

    tag_name = data.get("tag_name")
    if not isinstance(tag_name, str) or parse_semver(tag_name) is None:
        return _result(
            "error",
            display_current,
            message="Latest release has an invalid version tag.",
        )

    latest_version = _strip_v(tag_name)
    published_at = data.get("published_at") if isinstance(data.get("published_at"), str) else None
    release_url = sanitize_release_url(data.get("html_url"), safe_repo)
    if release_url is None:
        release_url = sanitize_release_url(f"https://github.com/{safe_repo}/releases/latest", safe_repo)

    if is_newer_version(tag_name, current_version):
        return _result(
            "update_available",
            display_current,
            latest_version=latest_version,
            release_url=release_url,
            published_at=published_at,
            message=f"Sift v{latest_version} is available.",
        )

    return _result(
        "up_to_date",
        display_current,
        latest_version=latest_version,
        release_url=release_url,
        published_at=published_at,
        message=f"You're on the latest version (v{display_current}).",
    )
