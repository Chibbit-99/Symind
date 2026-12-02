# Symind UI Lab design reference

This is the static source of the owner-selected **Symind · UI Lab**, version 2.
The HTML, CSS, and JS are byte-for-byte copies from source commit
`de79b02f7a1e360b91bb018a5cbce9054b3ab53e`. Platform hosting identity is
intentionally omitted. This folder is not part of the Worker asset build or
release packaging.

To review locally, open `index.html` in a browser or serve this folder on
loopback with a static server. It has no dependency-install or build step.
The lab uses synthetic tasks and local demo state; its sign-in status,
connections, approval, tutor and browser interactions do not invoke real
services. Do not use it for school data or credentials.

Use the shell, navigation, type scale, color tokens, light/dark palettes,
responsive cards, status labels, and review flow as the basis for the real
web app. Preserve the production app's owner access, local draft data and
connected data boundaries. Replace each mocked interaction with a real,
tested state; leave unfinished actions absent or clearly disabled.
