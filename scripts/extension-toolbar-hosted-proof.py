"""Find one native Chrome toolbar button on the disposable proof display."""
import ctypes as c
import os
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


def native_click(binary, profile, title, click):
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
    fn = bind(x, "XFetchName", I, P, UL, c.POINTER(P))
    pid_atom = atom(d, b"_NET_WM_PID", 1)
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
        result = prop(d, window, pid_atom, 0, 1, 0, 6, c.byref(actual), c.byref(fmt),
                      c.byref(count), c.byref(after), c.byref(data))
        try:
            return c.cast(data, c.POINTER(UL))[0] if result == 0 and data and fmt.value == 32 and count.value == 1 else None
        finally:
            if data:
                free(data)

    def name(window):
        data = P()
        if not fn(d, window, c.byref(data)) or not data:
            return ""
        try:
            return c.string_at(data).decode("utf-8", errors="replace")
        finally:
            free(data)

    def owned_process(pid):
        if not pid or pid <= 1:
            return False
        proc = Path("/proc") / str(pid)
        try:
            cmds = (proc / "cmdline").read_bytes().split(b"\0")
            return (proc.stat().st_uid == os.getuid() and (proc / "exe").resolve() == binary
                    and os.fsencode("--user-data-dir=" + str(profile)) in cmds
                    and not any(a in cmds for a in (b"--no-sandbox", b"--disable-seccomp-filter-sandbox")))
        except OSError:
            return False

    names = {title, title + " - Google Chrome for Testing", title + " - Google Chrome"}
    windows = []
    for window in children():
        state = Attr()
        pid = owner(window)
        if name(window) in names and owned_process(pid) and attrs(d, window, c.byref(state)) and state.map_state == 2:
            windows.append((window, pid))
    demand(len(windows) == 1, "one owned visible Chrome A window not found")
    window, pid = windows[0]
    bind(x, "XSetInputFocus", I, P, UL, I, UL)(d, window, 2, 0)
    sync(d, 0)
    focus, revert = UL(), I()
    bind(x, "XGetInputFocus", I, P, c.POINTER(UL), c.POINTER(I))(d, c.byref(focus), c.byref(revert))
    demand(focus.value == window, "owned window did not receive X input focus")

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

    def visit(node, in_toolbar=False, depth=0):
        nonlocal visited
        visited += 1
        demand(visited <= 1000 and depth <= 32, "AT-SPI proof traversal exceeded its bound")
        kind = string(role, node).lower()
        if kind in ("document web", "embedded"):
            return
        in_toolbar = in_toolbar or kind in ("tool bar", "toolbar")
        if in_toolbar and kind in ("push button", "toggle button", "button"):
            title_line = string(label, node).split("\n")[0].lower()
            if title_line == "symind selection preview":
                st = states(node)
                try:
                    shown = st and all(contains(st, value) for value in state_ids)
                finally:
                    if st:
                        release(st)
                if shown:
                    co = component(node)
                    try:
                        r = extents(co, 0, None) if co else None  # AT-SPI screen coordinates.
                        if r:
                            matches.append(tuple(getattr(r.contents, k) for k in ("x", "y", "width", "height")))
                            gfree(c.cast(r, P))
                    finally:
                        if co:
                            release(co)
        n = child_count(node, None)
        demand(n <= 256, "unexpected AT-SPI child count")
        for i in range(n):
            obj = child(node, i, None)
            if obj:
                try:
                    visit(obj, in_toolbar, depth + 1)
                finally:
                    release(obj)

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
    demand(len(matches) == 1, "one accessible pinned extension button in native toolbar not found")
    bx, by, bw, bh = matches[0]
    state = Attr()
    demand(owner(window) == pid and owned_process(pid) and name(window) in names and attrs(d, window, c.byref(state)),
           "native Chrome window changed before pointer delivery")
    wx, wy, relative = I(), I(), UL()
    translate = bind(x, "XTranslateCoordinates", I, P, UL, UL, I, I, c.POINTER(I), c.POINTER(I), c.POINTER(UL))
    demand(translate(d, window, root, 0, 0, c.byref(wx), c.byref(wy), c.byref(relative)), "could not locate Chrome window on private screen")
    demand(16 <= bw <= 72 and 16 <= bh <= 72 and wx.value <= bx < bx + bw <= wx.value + state.width
           and wy.value + 22 <= by < by + bh <= wy.value + 135,
           "extension button bounds are not inside the owned browser toolbar")
    if not click:
        bind(x, "XCloseDisplay", I, P)(d)
        print("Exactly one native extension button located; no pointer input sent.")
        return
    motion = bind(test, "XTestFakeMotionEvent", I, P, I, I, I, UL)
    button = bind(test, "XTestFakeButtonEvent", I, P, U, I, UL)
    demand(motion(d, -1, bx + bw // 2, by + bh // 2, 0), "XTEST could not position native pointer")
    sync(d, 0)
    qr, qc, rx, ry, xw, yw, mask = UL(), UL(), I(), I(), I(), I(), U()
    pointer = bind(x, "XQueryPointer", I, P, UL, c.POINTER(UL), c.POINTER(UL),
                   c.POINTER(I), c.POINTER(I), c.POINTER(I), c.POINTER(I), c.POINTER(U))
    demand(pointer(d, root, c.byref(qr), c.byref(qc), c.byref(rx), c.byref(ry),
                   c.byref(xw), c.byref(yw), c.byref(mask)) and qc.value == window
           and rx.value == bx + bw // 2 and ry.value == by + bh // 2,
           "native pointer is not over the exact owned window and button")
    demand(button(d, 1, 1, 0) and button(d, 1, 0, 0), "XTEST native left click did not complete")
    sync(d, 0)
    bind(x, "XCloseDisplay", I, P)(d)
    print("Verified native toolbar button and sent one XTEST pointer click.")


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--probe":
        for library in ("libX11.so.6", "libXtst.so.6", "libatspi.so.0", "libglib-2.0.so.0", "libgobject-2.0.so.0"):
            c.CDLL(library)
        print("Native driver ABI libraries found. No window, popup or permission was tested.")
        return
    demand(len(sys.argv) == 5 and sys.argv[4] in {"locate", "click"} and os.getuid() != 0 and os.environ.get("SYMIND_TOOLBAR_SYNTHETIC") == "1",
           "private toolbar harness was not used")
    binary, profile = (Path(v).resolve(strict=True) for v in sys.argv[1:3])
    native_click(binary, profile, sys.argv[3], sys.argv[4] == "click")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as exc:
        print("NATIVE NOT VERIFIED: " + (str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__), file=sys.stderr)
        sys.exit(1)
