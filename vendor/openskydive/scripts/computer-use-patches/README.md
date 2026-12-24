# Patches to the computer-use driver

Run `python3 scripts/computer_use_patches.py ref` from the repository root to see the computer-use
commit for this platform. Windows and macOS use `ref` in `scripts/computer-use.ref`. Linux setup, builds
and CI use `linux_ref` until the [desktop demos](../../qa/demo/README.md) have been recorded with the new
prompts and tool descriptions. Keep each patch compatible with both commits and list both in its note. Only a
patch to code that one commit does not have at all may be left out there: its note says `Not for:`, the full
commit and why, and setup prints that it left the patch out.

When a pinned commit needs a
change that upstream does not have yet, the change lives here as a patch, and is offered upstream too.

Every setup and runtime build applies the `*.patch` files here in name order, with `git apply`, through
`scripts/computer_use_patches.py`: `setup-agent.sh` and `bundle-runtime.sh` (macOS, Linux), `setup-agent.ps1` and
`bundle-runtime.ps1` (Windows). A patch that does not apply stops the setup or build with its name and git's
reason. A checkout already patched is found so and left as it is. git apply needs neither sed nor bash, and reads
and writes files through git's own line-ending conversion, so a Windows checkout with CRLF line ends is patched
like any other.

A patch's edits are not the user's own: when the pinned commit changes, setup undoes them (and removes the files a
patch added) before it moves the checkout, then applies the patches again. It knows them by the tree it recorded
in the checkout (`refs/openskydive/patched`), so this holds after the patches here have changed too.

## The patches

Each patch's note says what it does in full. In short:

- `0002-click-and-read-without-waits.patch`: a click or read can skip the driver's fixed waits.
  On Windows a worker without global input also rejects requests to bring a window forward on read.
- `0003-end-what-a-call-leaves-running.patch`: what a `computer_use` call leaves running is ended when the call
  ends.
- `0004-start-the-helper-outside-the-worker.patch`: the MCP session starts the native helper, not the worker.
- `0005-pass-the-desktops-application-directories.patch`: the MCP server gets the host's `XDG_DATA_HOME`,
  `XDG_DATA_DIRS`, `XDG_CONFIG_HOME`, `XDG_CONFIG_DIRS` and `XDG_CURRENT_DESKTOP`. Without them, it could not
  list or launch Linux apps found only through them, such as Ubuntu's snap Firefox and Flatpak apps.
- `0006-use-pillow-13.patch`: the driver uses Pillow 13, for its security fixes, on Linux in the desktop driver's own
  copy too.
- `0007-list-installed-apps-by-their-localized-name.patch`: on macOS an app that is not running is listed and found
  by the name the user sees (计算器), not only by its English bundle name (Calculator), which stays an alias.
- `0008-prestart-a-clean-worker-after-reset.patch`: with `COMPUTER_USE_PRESTART_WORKER=1` (the bridge sets it on
  macOS and Linux), a reset starts the next clean worker and its native connection, so the next task's first call
  does not wait for them. Not with that value on Windows: that worker's native driver would start without the
  session's input guard (see 0015).
- `0009-check-an-element-before-acting-on-it-by-number.patch`: with `COMPUTER_USE_ELEMENT_BASELINE=1`, an action on an
  element by number is not sent when its role or name changed since the host's model last saw it. Off otherwise; the
  bridge turns it on where the driver has it and marks the calls whose reads count.
- `0013-let-a-click-end-the-wait-on-the-windows-report-on-windows.patch`: `Element.click(settle="reported")`. On
  Windows the picture after that click is taken once the window has reported a change and is quiet, at most the 500 ms
  that every other picture waits. For a click whose picture nobody looks at.
- `0015-prestart-only-the-python-worker-on-windows.patch`: with `COMPUTER_USE_PRESTART_WORKER=worker` (the bridge sets
  it on Windows), a reset starts the next Python worker only. Its native driver starts within the next call, after
  that call's input guard. On Windows the value `1` does the same.
- `0016-read-many-unread-nodes-in-one-request.patch`: finding a control by name on a large page fills in the nodes it
  has not read with a few requests, not hundreds. The search still reads every node before it accepts one match.
- `0017-wait-in-a-read-until-text-appears.patch`: `app.read(until_text="…")` returns as soon as the app shows that text,
  so a model need not guess a sleep while a page loads. Only the read it returns is shown to the model. The search it
  just typed does not count as a result (unless `until_text` is all of it), though the window title, the tab, the
  address and the search box all show it.
- `0021-find-and-place-the-controls-of-gtk4-windows.patch`: on Linux with X11, the controls of a GTK4 window are found
  wherever the window stands, not only in the top left corner. Pointer input is refused where GTK4 reports a
  wrong place or something hidden is in the way: in a popover, scrolled out of view, on a page that is not shown.
- `0023-compare-the-name-again-when-a-search-ends.patch`: when a control was renamed while it was
  looked up by name, the search runs again within its own `timeout_ms` and then fails with `stale_target`, instead of
  returning the renamed control to be clicked.
- `0025-open-a-folder-window-when-only-the-desktop-is-there-on-windows.patch`: on Windows `app.reopen()` for File
  Explorer opens one folder window at This PC when only the desktop and the taskbar are there, and the lists say so.
- `0026-handle-repeated-records-once-on-windows.patch`: on Windows a read handles the records that almost every element
  repeats (absent fields, empty relations) once, not at every element. The reply is the same.

## Adding a patch

1. In a checkout of the pinned commit, make the change and test it on every system it touches.
2. `git diff > scripts/computer-use-patches/NNNN-short-name.patch` (the next number; LF line ends). For a new
   file, `git add -N` it first.
3. Above the first `diff --git` line, write the note (git apply skips it), in English and so that it can serve as
   the upstream pull request's description: what happens, numbers measured, that the default does not change:

   ```
   What: what it fixes or adds, and for whom.
   Default behaviour changed: no (or what changes, and why that is safe).
   Systems: which systems use the files it changes; it is applied on all three.
   Driver commit: <the full commit in scripts/computer-use.ref>
   Upstream: the issue or pull request that carries it (TODO until there is one).
   Remove when: the pinned commit has it upstream (or what else makes it unneeded).
   ```

4. Raise `SETUP_VERSION` in `scripts/start.sh`, so that development setups apply it. Each one then runs
   `scripts/setup-agent.sh` again, which also rebuilds the native helper: say so in the pull request, since on macOS
   the rebuilt helper may need Accessibility and Screen Recording granted again.
5. `python3 -m unittest discover -s scripts/tests -p 'test_computer_use_*.py'`. CI's `driver-patches` job fetches
   the pinned commit and checks that every patch applies to it, on Ubuntu and Windows.

Patches should not change the same lines as each other: each is checked on its own on a checkout that has edits of
its own.

## Moving to another driver commit

1. Change `ref` in `scripts/computer-use.ref` and raise `SETUP_VERSION` in `scripts/start.sh`.
2. For each patch: if upstream now has the change, delete the patch. Otherwise apply it to the new commit
   (`git apply -3` helps), make it again from `git diff`, keep its note, and set its `Driver commit:` line to the
   new commit.
   Setup tells the two apart: a patch upstream already has stops it with "already in computer-use …: upstream has
   this change. Delete the patch"; one that no longer applies names the commit it was made for. Upstream may fix
   the same thing another way (develop made the Swift property `private(set)`), and then the patch only stops
   applying: read the change upstream before you make it again.
3. Check what openSkydive reads from the driver's output against the new commit: the bridge parses read results
   and captions as text (`point_check.parse`, `window_frames`, `app_selector`). Run the live tests
   (`scripts/test-live.sh`) on each system.
4. Run the tests above; CI's `driver-patches` job checks the result against the new commit.
