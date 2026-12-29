import os
import socket
import sys
import threading
import time

import uvicorn
import webview

import server


def _pick_port(preferred: int = 8765) -> int:
    for port in (preferred, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return s.getsockname()[1]
            except OSError:
                continue
    return preferred


def _wait_for_server(port: int, timeout: float = 10.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.2)
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return True
        time.sleep(0.05)
    return False


def _pick_folder() -> str:
    if not webview.windows:
        return ""
    dialog_type = getattr(getattr(webview, "FileDialog", None), "FOLDER", None)
    if dialog_type is None:
        dialog_type = getattr(webview, "FOLDER_DIALOG", 20)
    result = webview.windows[0].create_file_dialog(dialog_type)
    if not result:
        return ""
    return result[0] if isinstance(result, (list, tuple)) else str(result)


def main() -> None:
    port = _pick_port(8765)
    server.folder_picker_cb = _pick_folder

    config = uvicorn.Config(
        server.app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
        access_log=False,
    )
    uvi_server = uvicorn.Server(config)
    uvi_server.install_signal_handlers = lambda: None

    thread = threading.Thread(target=uvi_server.run, daemon=True)
    thread.start()
    if not _wait_for_server(port):
        uvi_server.should_exit = True
        print(f"Sift server failed to start on port {port}", file=sys.stderr)
        sys.exit(1)

    webview.create_window(
        "Sift",
        f"http://127.0.0.1:{port}",
        width=1360,
        height=860,
        min_size=(960, 640),
        background_color="#0B0D12",
    )
    icon_path = os.path.join(server.STATIC_DIR, "sift.ico")
    try:
        webview.start(icon=icon_path if os.path.isfile(icon_path) else None)
    finally:
        uvi_server.should_exit = True
        thread.join(timeout=3.0)
        os._exit(0)


if __name__ == "__main__":
    main()
