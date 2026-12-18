"""Operate only verified native PWA buttons on the private test display."""
from collections import Counter
import ctypes as c
import os
import re
from pathlib import Path
import runpy
import sys

# Reuse only the Xlib ABI definitions from the existing synthetic GTK driver.
ABI = runpy.run_path(str(Path(__file__).with_name("desktop-native-dialog-x11.py")))
bind, Attr = ABI["bind"], ABI["Attributes"]
P, I, UL, U = c.c_void_p, c.c_int, c.c_ulong, c.c_uint


def demand(condition, phase):
    if not condition:
        raise RuntimeError(phase)


class Rect(c.Structure):
    _fields_ = [(key, I) for key in ("x", "y", "width", "height")]


def native_click(binary, profile, browser_pid, browser_start, host, mode, click):
    x = c.CDLL("libX11.so.6")
    test = c.CDLL("libXtst.so.6")
    d = bind(x, "XOpenDisplay", P, c.c_char_p)(None)
    demand(d, "authenticated X display unavailable")
    free = bind(x, "XFree", I, P)
    sync = bind(x, "XSync", I, P, I)
    root = bind(x, "XDefaultRootWindow", UL, P)(d)
    tree = bind(x, "XQueryTree", I, P, UL, c.POINTER(UL), c.POINTER(UL), c.POINTER(c.POINTER(UL)), c.POINTER(U))
    prop = bind(x, "XGetWindowProperty", I, P, UL, UL, c.c_long, c.c_long, I, UL,
                c.POINTER(UL), c.POINTER(I), c.POINTER(UL), c.POINTER(UL), c.POINTER(P))
    atom = bind(x, "XInternAtom", UL, P, c.c_char_p, I)
    attrs = bind(x, "XGetWindowAttributes", I, P, UL, c.POINTER(Attr))
    pid_atom = atom(d, b"_NET_WM_PID", 1)
    title_atom = atom(d, b"_NET_WM_NAME", 1)
    utf8_atom = atom(d, b"UTF8_STRING", 1)
    demand(pid_atom and title_atom and utf8_atom, "Chrome X11 PID or UTF-8 title atoms not ready")
    err_handler_type = c.CFUNCTYPE(I, P, P)
    race = err_handler_type(lambda _display, _error: 0)
    bind(x, "XSetErrorHandler", P, err_handler_type)(race)

    def children():
        root_out, parent, count, values = UL(), UL(), U(), c.POINTER(UL)()
        demand(tree(d, root, c.byref(root_out), c.byref(parent), c.byref(values), c.byref(count)), "XQueryTree failed")
        try:
            demand(count.value <= 256, "unexpected window count")
            return values[:count.value]
        finally:
            if values:
                free(values)

    def owner(window):
        actual, count, after, fmt, data = UL(), UL(), UL(), I(), P()
        # Request any type to distinguish absent from malformed. Only one
        # complete CARDINAL still counts as a PID.
        result = prop(d, window, pid_atom, 0, 1, 0, 0, c.byref(actual), c.byref(fmt),
                      c.byref(count), c.byref(after), c.byref(data))
        try:
            if result != 0:
                return None, "pid-read-failed"
            if actual.value == 0:
                return None, "pid-absent"
            if not (data and actual.value == 6 and fmt.value == 32 and count.value == 1 and not after.value):
                return None, "pid-malformed"
            value = c.cast(data, c.POINTER(UL))[0]
            return (value, "pid-typed") if 1 < value <= 0x7fffffff else (None, "pid-invalid")
        finally:
            if data:
                free(data)

    def name(window):
        # Chrome writes UTF8_STRING, even for ASCII titles. XFetchName only
        # accepts legacy WM_NAME of type STRING and drops this title entirely.
        actual, count, after, fmt, data = UL(), UL(), UL(), I(), P()
        result = prop(d, window, title_atom, 0, 64, 0, utf8_atom, c.byref(actual), c.byref(fmt),
                      c.byref(count), c.byref(after), c.byref(data))
        try:
            if result == 0 and data and actual.value == utf8_atom and fmt.value == 8 and 0 < count.value <= 256 and not after.value:
                return c.string_at(data, count.value)
            return b""
        finally:
            if data:
                free(data)

    def process_receipt(pid):
        if pid != browser_pid:
            return "pipe-pid-mismatch"
        proc = Path("/proc") / str(pid)
        try:
            if proc.stat().st_uid != os.getuid():
                return "uid-mismatch"
        except OSError:
            return "proc-stat-failed"
        try:
            if (proc / "exe").resolve(strict=True) != binary:
                return "exe-mismatch"
        except OSError:
            return "exe-unreadable"
        # Browser pipe verified the true argv and sandbox flags. Never parse
        # Chrome's flattened process display title or authorize by PID alone.
        try:
            record = (proc / "stat").read_text()
            start_fields = record.rsplit(") ", 1)[-1].split()
            if (not record.startswith(str(pid) + " (") or len(start_fields) <= 19
                    or start_fields[1] != str(os.getppid()) or start_fields[19] != browser_start):
                return "pipe-process-mismatch"
            default = profile / "Default"
            if default.resolve(strict=True) != default or not default.is_dir() or default.stat().st_uid != os.getuid():
                return "profile-path-changed"
        except (OSError, UnicodeError):
            return "process-or-profile-unreadable"
        return "owned"

    title = "Symind | Study workspace"
    names = {value.encode("utf-8") for value in (title, title + " - Google Chrome for Testing", title + " - Google Chrome")}
    windows = []
    # Authenticated Xvfb is deliberately unmanaged: only a direct root
    # client can also satisfy the exact XQueryPointer child check below.
    roots = children()
    mapped = titled = exact_title = 0
    receipts = Counter()
    for window in roots:
        state = Attr()
        if not attrs(d, window, c.byref(state)) or state.map_state != 2:
            continue
        mapped += 1
        label_bytes = name(window)
        titled += bool(label_bytes)
        title_matches = label_bytes in names
        exact_title += title_matches
        pid, pid_receipt = owner(window)
        receipts[pid_receipt] += 1
        if pid is not None:
            receipt = process_receipt(pid)
            receipts[receipt] += 1
            if receipt == "owned" and title_matches:
                windows.append((window, pid))
    counts = ", ".join(f"{key}={count}" for key, count in sorted(receipts.items()))
    demand(len(windows) == 1, "one owned visible Chrome browser window not found "
           f"(root={len(roots)}, mapped={mapped}, titled={titled}, exact-title={exact_title}; {counts})")
    window, pid = windows[0]
    if mode == "offer":
        bind(x, "XSetInputFocus", I, P, UL, I, UL)(d, window, 2, 0)
    sync(d, 0)
    get_focus = bind(x, "XGetInputFocus", I, P, c.POINTER(UL), c.POINTER(I))

    def focus_window():
        focus, revert = UL(), I()
        get_focus(d, c.byref(focus), c.byref(revert))
        return focus.value

    if mode == "offer":
        demand(focus_window() == window, "owned window did not receive X input focus")

    at = c.CDLL("libatspi.so.0")
    glib = c.CDLL("libglib-2.0.so.0")
    go = c.CDLL("libgobject-2.0.so.0")
    error = c.POINTER(P)
    release = bind(go, "g_object_unref", None, P)
    gfree = bind(glib, "g_free", None, P)
    demand(bind(at, "atspi_init", I)() in (0, 1), "private AT-SPI bus unavailable")
    desktop = bind(at, "atspi_get_desktop", P, I)(0)
    demand(desktop, "private AT-SPI desktop unavailable")
    child_count = bind(at, "atspi_accessible_get_child_count", I, P, error)
    child = bind(at, "atspi_accessible_get_child_at_index", P, P, I, error)
    label = bind(at, "atspi_accessible_get_name", P, P, error)
    role = bind(at, "atspi_accessible_get_role_name", P, P, error)
    process = bind(at, "atspi_accessible_get_process_id", U, P, error)
    component = bind(at, "atspi_accessible_get_component_iface", P, P)
    extents = bind(at, "atspi_component_get_extents", c.POINTER(Rect), P, I, error)
    states = bind(at, "atspi_accessible_get_state_set", P, P)
    contains = bind(at, "atspi_state_set_contains", I, P, I)

    class EnumValue(c.Structure):
        _fields_ = [("value", I), ("name", c.c_char_p), ("nick", c.c_char_p)]

    enum_type = bind(at, "atspi_state_type_get_type", UL)()
    enum_class = bind(go, "g_type_class_ref", P, UL)(enum_type)
    enum_value = bind(go, "g_enum_get_value_by_nick", c.POINTER(EnumValue), P, c.c_char_p)
    state_ids = []
    for token in (b"enabled", b"showing", b"visible"):
        value = enum_value(enum_class, token)
        demand(value, "unsupported AT-SPI state enumeration")
        state_ids.append(value.contents.value)
    bind(go, "g_type_class_unref", None, P)(enum_class)

    def string(method, node):
        value = method(node, None)
        try:
            return c.string_at(value).decode("utf-8", errors="replace") if value else ""
        finally:
            if value:
                gfree(value)

    matches = []
    visited = 0
    applications = 0
    dialogs_verified = 0
    push = {"push button", "button", "toggle button"}

    def showing(node):
        st = states(node)
        try:
            return st and all(contains(st, value) for value in state_ids)
        finally:
            if st:
                release(st)

    def visible_hit(node):
        co = component(node)
        try:
            r = extents(co, 0, None) if co else None
            if r:
                try:
                    return tuple(getattr(r.contents, k) for k in ("x", "y", "width", "height"))
                finally:
                    gfree(c.cast(r, P))
            return None
        finally:
            if co:
                release(co)

    def visit(node, depth=0, in_toolbar=False, dialog=None):
        nonlocal visited, dialogs_verified
        visited += 1
        demand(visited <= 1400 and depth <= 32, "AT-SPI proof traversal exceeded its bound")
        kind = string(role, node).lower()
        if kind in {"document web", "embedded"}:
            return  # The page cannot act as the omnibox or confirm surface.
        text = string(label, node).strip()
        in_toolbar = in_toolbar or kind in {"tool bar", "toolbar"}
        begins_dialog = mode == "confirm" and kind in {"dialog", "alert"} and text in {"Install app?", "Install app"} and showing(node)
        if begins_dialog:
            dialog = {"app": False, "origin": False, "hits": []}
        if dialog is not None and showing(node):
            dialog["app"] |= text == "Symind"
            dialog["origin"] |= text in {host, "from: " + host, "http://" + host, "from: http://" + host}
            if kind in push and text == "Install":
                hit = visible_hit(node)
                if hit:
                    dialog["hits"].append(hit)
        if mode == "offer" and in_toolbar and kind in push and text == "Install Symind" and showing(node):
            hit = visible_hit(node)
            if hit:
                matches.append(hit)
        n = child_count(node, None)
        demand(n <= 256, "unexpected AT-SPI child count")
        for idx in range(n):
            obj = child(node, idx, None)
            if obj:
                try:
                    visit(obj, depth + 1, in_toolbar, dialog)
                finally:
                    release(obj)
        if begins_dialog and dialog["app"] and dialog["origin"]:
            dialogs_verified += 1
            matches.extend(dialog["hits"])

    apps = child_count(desktop, None)
    demand(0 <= apps <= 32, "unexpected AT-SPI desktop application count")
    for i in range(apps):
        app = child(desktop, i, None)
        if app:
            try:
                if process(app, None) == pid:
                    applications += 1
                    visit(app)
            finally:
                release(app)
    release(desktop)
    demand(applications == 1, "one exact Chrome PID in native accessibility tree not found")
    if mode == "confirm":
        demand(dialogs_verified == 1, "one real Install dialog showing exact Symind and loopback origin not found")
    demand(len(matches) == 1, "one enabled visible native Install control not found")
    bx, by, bw, bh = matches[0]
    trans = bind(x, "XGetTransientForHint", I, P, UL, c.POINTER(UL))
    translate = bind(x, "XTranslateCoordinates", I, P, UL, UL, I, I, c.POINTER(I), c.POINTER(I), c.POINTER(UL))

    def root_client(hit):
        state = Attr()
        if (process_receipt(pid) != "owned" or owner(window)[0] != pid or name(window) not in names
                or not attrs(d, window, c.byref(state)) or state.map_state != 2):
            return False
        if hit == window:
            return True
        parent = UL()
        return mode == "confirm" and owner(hit)[0] == pid and trans(d, hit, c.byref(parent)) and parent.value == window

    def encloses(hit):
        state = Attr()
        wx, wy, unused = I(), I(), UL()
        if not root_client(hit) or not attrs(d, hit, c.byref(state)) or state.map_state != 2:
            return False
        if not translate(d, hit, root, 0, 0, c.byref(wx), c.byref(wy), c.byref(unused)):
            return False
        y_limit = min(state.height, 135) if mode == "offer" else state.height
        return (16 <= bw <= 200 and 14 <= bh <= 80 and wx.value <= bx < bx + bw <= wx.value + state.width
                and wy.value <= by < by + bh <= wy.value + y_limit)

    targets = [window] if mode == "offer" else children()
    targets = [target for target in targets if encloses(target)]
    demand(targets, "named Install control did not fit an owned Chrome window")
    close = bind(x, "XCloseDisplay", I, P)
    if not click:
        close(d)
        print("Named native Install control located; no pointer input sent.")
        return

    motion = bind(test, "XTestFakeMotionEvent", I, P, I, I, I, UL)
    button = bind(test, "XTestFakeButtonEvent", I, P, U, I, UL)
    tx, ty = bx + bw // 2, by + bh // 2
    demand(motion(d, -1, tx, ty, 0), "XTEST could not position native pointer")
    sync(d, 0)
    qr, qc, rx, ry, xw, yw, mask = UL(), UL(), I(), I(), I(), I(), U()
    pointer = bind(x, "XQueryPointer", I, P, UL, c.POINTER(UL), c.POINTER(UL),
                   c.POINTER(I), c.POINTER(I), c.POINTER(I), c.POINTER(I), c.POINTER(U))
    demand(pointer(d, root, c.byref(qr), c.byref(qc), c.byref(rx), c.byref(ry),
                   c.byref(xw), c.byref(yw), c.byref(mask)) and qc.value in targets
           and rx.value == tx and ry.value == ty and encloses(qc.value)
           and focus_window() in {window, qc.value},
           "pointer is not on the exact owned, focused Chrome Install control")
    demand(button(d, 1, 1, 0) and button(d, 1, 0, 0), "XTEST native left click did not complete")
    sync(d, 0)
    close(d)
    print("One exact native Install click sent on the private display.")


def main():
    if sys.argv[1:] == ["--probe"]:
        for library in ("libX11.so.6", "libXtst.so.6", "libatspi.so.0", "libglib-2.0.so.0", "libgobject-2.0.so.0"):
            c.CDLL(library)
        print("Native ABI libraries available; install was not exercised.")
        return
    demand(len(sys.argv) == 8 and sys.argv[6] in {"offer", "confirm"} and sys.argv[7] in {"locate", "click"}
           and os.getuid() != 0 and os.environ.get("SYMIND_NATIVE_WEBAPP") == "1",
           "private native web app launcher was not used")
    binary, profile = (Path(v) for v in sys.argv[1:3])
    demand(all(x.is_absolute() and x.resolve(strict=True) == x for x in (binary, profile)),
           "private executable or profile was not canonical")
    pid, start, host = sys.argv[3:6]
    demand(re.fullmatch(r"[1-9][0-9]{0,9}", pid) and 1 < int(pid) <= 0x7fffffff
           and re.fullmatch(r"[1-9][0-9]{0,19}", start) and re.fullmatch(r"127\.0\.0\.1:[1-9][0-9]{0,4}", host),
           "invalid private browser process or loopback receipt")
    native_click(binary, profile, int(pid), start, host, sys.argv[6], sys.argv[7] == "click")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as exc:
        print("NATIVE NOT VERIFIED: " + (str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__), file=sys.stderr)
        sys.exit(1)
