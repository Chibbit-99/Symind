"""Drive a known transient GTK chooser on the test's private Xvfb only."""

import ctypes as C
import os
from pathlib import Path
import sys
import time

TITLES = {
    "export": b"Save an unencrypted Symind notes export",
    "backup": b"Choose a private local folder for an unencrypted Symind backup",
    "restore": b"Open a Symind archive backup",
    "restore-json": b"Open a Symind notes export",
}
RECOVERY_SAVE_TITLE = b"Save the recovered notes to a new Symind archive"
UL = C.c_ulong
P = C.c_void_p
I = C.c_int
UINT = C.c_uint


class Attributes(C.Structure):
    # XWindowAttributes in Xlib.h; Bool/Status are int even on x86_64.
    _fields_ = [
        ("x", I), ("y", I), ("width", I), ("height", I), ("border", I), ("depth", I),
        ("visual", P), ("root", UL), ("kind", I), ("bit_gravity", I),
        ("win_gravity", I), ("backing_store", I), ("backing_planes", UL),
        ("backing_pixel", UL), ("save_under", I), ("colormap", UL),
        ("map_installed", I), ("map_state", I), ("all_event_masks", C.c_long),
        ("your_event_mask", C.c_long), ("do_not_propagate_mask", C.c_long),
        ("override_redirect", I), ("screen", P),
    ]


def bind(library, name, output, *inputs):
    symbol = getattr(library, name)
    symbol.restype, symbol.argtypes = output, inputs
    return symbol


def wait_for(test, phase):
    limit = time.monotonic() + 12
    while time.monotonic() < limit:
        value = test()
        if value:
            return value
        time.sleep(0.05)
    raise RuntimeError(f"Timed out {phase()}.")


def drive(root, pid, scenario):
    xlib = C.CDLL("libX11.so.6")
    xtst = C.CDLL("libXtst.so.6")
    display = bind(xlib, "XOpenDisplay", P, C.c_char_p)(None)
    if not display:
        raise RuntimeError("The private Xvfb display is unavailable.")
    close = bind(xlib, "XCloseDisplay", I, P)
    # A candidate can disappear between QueryTree and its inspection. Xlib's
    # default handler would exit before the bounded wait can try again.
    error_handler = C.CFUNCTYPE(I, P, P)
    ignore_x_race = error_handler(lambda _display, _event: 0)
    bind(xlib, "XSetErrorHandler", P, error_handler)(ignore_x_race)
    free = bind(xlib, "XFree", I, P)
    root_window = bind(xlib, "XDefaultRootWindow", UL, P)(display)
    children = bind(xlib, "XQueryTree", I, P, UL, C.POINTER(UL), C.POINTER(UL),
                    C.POINTER(C.POINTER(UL)), C.POINTER(UINT))
    name = bind(xlib, "XFetchName", I, P, UL, C.POINTER(P))
    hints = bind(xlib, "XGetTransientForHint", I, P, UL, C.POINTER(UL))
    attrs = bind(xlib, "XGetWindowAttributes", I, P, UL, C.POINTER(Attributes))
    prop = bind(xlib, "XGetWindowProperty", I, P, UL, UL, C.c_long, C.c_long,
                I, UL, C.POINTER(UL), C.POINTER(I), C.POINTER(UL), C.POINTER(UL), C.POINTER(P))
    focus = bind(xlib, "XSetInputFocus", I, P, UL, I, UL)
    focused = bind(xlib, "XGetInputFocus", I, P, C.POINTER(UL), C.POINTER(I))
    sync = bind(xlib, "XSync", I, P, I)
    string_key = bind(xlib, "XStringToKeysym", UL, C.c_char_p)
    keycode = bind(xlib, "XKeysymToKeycode", C.c_ubyte, P, UL)
    key_event = bind(xtst, "XTestFakeKeyEvent", I, P, UINT, I, UL)
    pid_atom = bind(xlib, "XInternAtom", UL, P, C.c_char_p, I)(display, b"_NET_WM_PID", 0)

    def title(window):
        value = P()
        if not name(display, window, C.byref(value)) or not value:
            return b""
        try:
            return C.string_at(value)
        finally:
            free(value)

    def process_id(window):
        kind, fmt, count, remaining, value = UL(), I(), UL(), UL(), P()
        # X11 CARDINAL is atom 6; Xlib exposes format-32 values as long.
        rc = prop(display, window, pid_atom, 0, 1, 0, 6, C.byref(kind), C.byref(fmt),
                  C.byref(count), C.byref(remaining), C.byref(value))
        try:
            return C.cast(value, C.POINTER(UL))[0] if rc == 0 and fmt.value == 32 and count.value == 1 and value else None
        finally:
            if value:
                free(value)

    observed = set()

    def chooser(expected_parent, exclude=None, wanted_title=None):
        root_return, parent_return, count = UL(), UL(), UINT()
        windows = C.POINTER(UL)()
        if not children(display, root_window, C.byref(root_return), C.byref(parent_return),
                        C.byref(windows), C.byref(count)):
            return None
        try:
            match = None
            for window in windows[:count.value]:
                if window == exclude or title(window) != (wanted_title or TITLES[scenario]):
                    continue
                observed.add("title")
                if process_id(window) != pid:
                    continue
                observed.add("process")
                owner, attribute = UL(), Attributes()
                if not hints(display, window, C.byref(owner)) or owner.value != expected_parent:
                    continue
                observed.add("parent")
                if attrs(display, window, C.byref(attribute)) and attribute.map_state == 2:  # IsViewable
                    if scenario != "restore-json":
                        return window
                    if match is not None:
                        raise RuntimeError("More than one owned GTK JSON recovery chooser matched.")
                    match = window
            return match
        finally:
            if windows:
                free(windows)

    def press(key, down):
        code = keycode(display, string_key(key))
        if not code or not key_event(display, code, int(down), 0):
            raise RuntimeError("XTEST could not send a key to the private display.")

    def input_to(window, keys, control=None):
        current, mode = UL(), I()
        focus(display, window, 2, 0)  # RevertToParent, CurrentTime
        sync(display, 0)
        focused(display, C.byref(current), C.byref(mode))
        if current.value != window:
            raise RuntimeError("The confirmed GTK window did not receive private Xvfb focus.")
        if control:
            press(control, True)
        try:
            for key in keys:
                symbol, shift = key if isinstance(key, tuple) else (key, False)
                if shift:
                    press(b"Shift_L", True)
                try:
                    press(symbol, True)
                    press(symbol, False)
                finally:
                    if shift:
                        press(b"Shift_L", False)
        finally:
            if control:
                press(control, False)
        sync(display, 0)

    def parent_from(marker):
        try:
            text = (root / marker).read_text(encoding="ascii")
        except FileNotFoundError:
            return None
        if not text:
            return None  # A newly created marker may not have its bytes yet.
        if not text.isdecimal() or not 0 < int(text) <= 0xffffffff:
            raise RuntimeError("The trusted X11 parent marker is malformed.")
        return int(text)

    def dialog_phase(action):
        evidence = "/".join(sorted(observed)) or "none"
        return f"waiting for the {action} chooser (matched title/process/parent stages: {evidence})"

    def location_keys(target):
        path = []
        punctuation = {"/": (b"slash", False), "-": (b"minus", False), ".": (b"period", False),
                       "_": (b"minus", True), " ": (b"space", False)}
        for char in str(target):
            if char in punctuation:
                path.append(punctuation[char])
            elif char.isascii() and char.isalnum():
                path.append((char.lower().encode("ascii"), char.isupper()))
            else:
                raise RuntimeError("The synthetic path is unsupported by this private X11 test keyboard.")
        return path

    def drive_recovery(exclude=None, expected_parent=None, cancel_save=False, reject_planner_copy=False):
        if reject_planner_copy and (scenario != "restore-json" or cancel_save):
            raise RuntimeError("The wrong-format fixture is only valid for GTK JSON Open.")
        if reject_planner_copy:
            marker = "gtk-wrong-format-ready"
        else:
            marker = "gtk-cancel-save-ready" if cancel_save else "gtk-open-ready"
        parent = wait_for(lambda: parent_from(marker), lambda: "waiting for the trusted GTK recovery marker")
        if expected_parent is not None and parent != expected_parent:
            raise RuntimeError("The GTK JSON recovery parent changed after cancellation.")

        def source_chooser():
            return chooser(parent, exclude=exclude)

        source_window = wait_for(source_chooser, lambda: dialog_phase("recovery source"))
        target = root / "recovery-fixtures"
        if reject_planner_copy:
            target = target / "synthetic-planner.json"
        elif scenario == "restore-json":
            target = target / "synthetic-notes.json"
        else:
            target = target / "backup" / "symind-study.sqlite"
        if not target.is_file() or target.resolve() != target:
            raise RuntimeError("The controlled synthetic recovery source is missing or redirected.")
        time.sleep(0.35)

        def source_input(keys, modifier=None):
            if source_chooser() != source_window:
                raise RuntimeError("The verified GTK recovery source chooser changed before input.")
            input_to(source_window, keys, modifier)

        source_input([b"l"], b"Control_L")
        time.sleep(0.25)
        source_input([b"a"], b"Control_L")
        source_input(location_keys(target))
        source_input([b"o"], b"Alt_L")
        print("Activated Open for the exact fixture in the verified GTK recovery source dialog.", flush=True)
        observed.clear()

        def save_dialog():
            return chooser(parent, exclude=source_window, wanted_title=RECOVERY_SAVE_TITLE)

        if reject_planner_copy:
            wait_for(lambda: source_chooser() != source_window, lambda: "waiting for the wrong-format GTK Open dialog to close")
            # The renderer/host fixture also rejects any attempt to open Save
            # during this phase and requires its exact invalid-export receipt.
            if save_dialog() is not None:
                raise RuntimeError("Wrong-format GTK Open unexpectedly led to a Save dialog.")
            return source_window

        destination = wait_for(save_dialog, lambda: dialog_phase("recovery destination"))
        time.sleep(0.35)

        def destination_input(keys, modifier=None):
            if save_dialog() != destination:
                raise RuntimeError("The verified GTK recovery destination chooser changed before input.")
            input_to(destination, keys, modifier)

        if cancel_save:
            destination_input([b"Escape"])
            wait_for(lambda: save_dialog() is None, lambda: "waiting for the GTK recovery destination to cancel")
            print("Cancelled the verified GTK recovery destination dialog with Escape.", flush=True)
            return source_window

        destination_input([b"n"], b"Alt_L")
        destination_input([b"a"], b"Control_L")
        destination_input(location_keys("native-recovered.sqlite"))
        destination_input([b"s"], b"Alt_L")
        print("Activated Save in the verified GTK recovery destination dialog.", flush=True)
        wait_for(lambda: save_dialog() != destination, lambda: "waiting for the GTK recovery destination chooser to close")

    try:
        if scenario == "restore-json":
            parent = wait_for(lambda: parent_from("gtk-cancel-ready"), lambda: "waiting for the trusted JSON cancellation marker")
            first = wait_for(lambda: chooser(parent), lambda: dialog_phase("JSON recovery cancellation"))
            if chooser(parent) != first:
                raise RuntimeError("The verified GTK JSON recovery source chooser changed before cancellation.")
            input_to(first, [b"Escape"])
            wait_for(lambda: chooser(parent) != first, lambda: "waiting for the verified JSON source cancellation")
            wrong_source = drive_recovery(exclude=first, expected_parent=parent, reject_planner_copy=True)
            cancelled_source = drive_recovery(exclude=wrong_source, expected_parent=parent, cancel_save=True)
            drive_recovery(exclude=cancelled_source, expected_parent=parent)
            return
        if scenario == "restore":
            drive_recovery()
            return
        print("Waiting for the trusted cancellation marker on private Xvfb.", flush=True)
        parent = wait_for(lambda: parent_from("gtk-cancel-ready"), lambda: "waiting for the cancellation marker")
        first = wait_for(lambda: chooser(parent), lambda: dialog_phase("cancellation"))
        input_to(first, [b"Escape"])
        print("Observed the real parented GTK chooser and sent Escape.", flush=True)
        observed.clear()
        saved_parent = wait_for(lambda: parent_from("gtk-save-ready"), lambda: "waiting for cancellation and the save marker")
        if saved_parent != parent:
            raise RuntimeError("The save phase did not refer to the original trusted parent.")
        second = wait_for(lambda: chooser(parent, exclude=first), lambda: dialog_phase("save"))
        # XViewable precedes some GTK widget initialization. Let it settle on
        # this private display, then use the visible Name/Save mnemonics.
        time.sleep(0.35)

        def save_input(keys, modifier=None):
            if chooser(parent, exclude=first) != second:
                raise RuntimeError("The verified second GTK chooser changed before input.")
            input_to(second, keys, modifier)

        if scenario == "export":
            save_input([b"n"], b"Alt_L")  # GTK 3 "_Name:" focuses the filename entry.
            save_input([b"a"], b"Control_L")
            filename = [b"period" if char == "." else char.encode("ascii") for char in "nativechooser.json"]
            save_input(filename)
            print("Typed the synthetic filename into the verified GTK dialog.", flush=True)
            # Chromium gives Save a custom response so pressing Return is NOT a
            # default acceptance. Activate the GTK 3 stock "_Save" button.
            save_input([b"s"], b"Alt_L")
            print("Activated the GTK Save mnemonic; waiting for the dialog to close.", flush=True)
            wait_for(lambda: chooser(parent, exclude=first) != second, lambda: "waiting for the GTK Save action to close its dialog")
            print("The verified GTK save chooser closed after explicit Save activation.", flush=True)
        else:
            target = root / "data" / "symind" / "nativebackup"
            if not target.is_dir() or target.resolve() != target:
                raise RuntimeError("The controlled synthetic backup folder is missing or redirected.")
            save_input([b"l"], b"Control_L")  # GTK's location entry, not a global hotkey.
            time.sleep(0.25)
            save_input([b"a"], b"Control_L")
            save_input(location_keys(target))
            # SELECT_FOLDER has Cancel as the default. Explicitly activate
            # the GTK3 stock Open button, not Return.
            save_input([b"o"], b"Alt_L")
            print("Activated Open in the verified native GTK backup folder chooser.", flush=True)
            wait_for(lambda: chooser(parent, exclude=first) != second, lambda: "waiting for the GTK backup folder chooser to close")

    finally:
        close(display)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 4 or sys.argv[3] not in TITLES:
            raise RuntimeError("The private GTK test launcher was not used.")
        scenario = sys.argv[3]
        root = Path(sys.argv[1])
        pid = int(sys.argv[2])
        if (not root.is_absolute() or not root.name.startswith("symind-staged-acceptance-")
                or not (root / ".symind-synthetic-acceptance").is_file()
                or os.environ.get("SYMIND_NATIVE_DIALOG_MODE") != f"gtk-{scenario}"
                or os.environ.get("SYMIND_STAGED_ACCEPTANCE_ROOT") != str(root)
                or pid <= 1 or os.getuid() == 0):
            raise RuntimeError("The private GTK test fixture is not present.")
        drive(root, pid, scenario)
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"GTK X11 chooser proof failed ({type(exc).__name__}): {exc if isinstance(exc, RuntimeError) else 'driver or fixture unavailable.'}", file=sys.stderr)
        sys.exit(1)
