// openskydive-screen-stream for Linux (X11): one window's own pixels, as they change, into POSIX shared memory.
//
// The macOS helper (bridge/native/screen-stream, ScreenCaptureKit) does the same; this one speaks its protocol, so
// bridge/openskydive_bridge/screen_stream.py reads both. The layout below must match it.
//
// Source: the window's own pixels from the Composite extension (the window's pixmap: what the driver's own
// Linux screenshot reads, so a window over it shows in neither), copied with MIT-SHM, taken when the Damage
// extension says the window's contents changed. X11 only: a Wayland session is refused.
//
// Protocol (as the macOS helper's):
//   * The parent passes a shared-memory name with --shm. The helper creates the object, writes a header, takes
//     the first frame, then prints exactly one JSON line on stdout ("ready").
//   * After that, stdout is non-blocking and carries one 8-byte little-endian sequence number per published
//     frame. If the pipe is full the notification is dropped; the helper never blocks on the reader.
//   * Frames go round-robin into `slots` buffers guarded by a per-slot sequence lock (generation odd while
//     writing). The header's latest_seq names the newest complete frame.
//   * The window's bounds (root coordinates, X pixels) and state go into the header and into every frame's slot.
//   * Confirmations (confirmed_ns, confirmed_seq, idle_count): after a round trip to the X server (XSync) that
//     brought no Damage event, nothing in the window changed since the newest frame was taken, up to when the
//     round trip began. Only then is the newest frame confirmed, at that time. While a change is pending, or after
//     the capture failed, nothing is confirmed (confirmed_seq 0 after a failure).
//   * With --front-own the app in front is read every 10 ms (the root's _NET_ACTIVE_WINDOW, its _NET_WM_PID)
//     and published with when that read began; a read that cannot tell publishes nothing (the stamp ages).
//   * Once the window is unmapped, changes size or is destroyed, no more frames are taken (its pixmap is no
//     longer the one named at the start): the bounds and state still are, so the reader sees why.
//   * Covered: the window's own pixels do not show a window over it, so before every frame and every confirmation,
//     and on every change of any top-level window (SubstructureNotify on the root), the stacking order is read
//     (XQueryTree, bottom to top): any viewable InputOutput window above the target's top-level that overlaps it
//     (override-redirect menus and tooltips included; the compositor's overlay excluded) makes the state
//     WIN_COVERED, in the header and in the frame's slot. So does a viewable InputOnly window there (it draws nothing
//     but takes the clicks sent where it lies), unless the X server says it and every window in it are owned by
//     the window manager's process (X-Resource): its screen edges, hot corners and resize handles. That process is
//     the owner of the frame the window manager put the target in (the child of root the target lies in), and root's
//     _NET_SUPPORTING_WM_CHECK must name a window of the same owner. With no frame (no window manager, or the target
//     a child of root), owners that cannot be read or that differ, every InputOnly window over the area counts. The
//     trade-off: the window manager's own InputOnly window over the area does not count, yet a click there goes to
//     the window manager, not the target. H_WIN_BY and H_WIN_BY_KIND say which window counted and what kind it is.
//     Nothing is confirmed while covered. A stacking order that cannot be read counts as covered.
//     With --cover-area x,y,w,h (root coordinates, X pixels: the area the loop clicks in, as on macOS) only a
//     window over that part of the target counts, every window as above, openSkydive's own included; the area
//     moves with the window. It is rounded outwards to whole pixels. An area that is not four finite numbers with
//     a size above 0, or not wholly inside the window when the stream starts, is not used: the whole window counts,
//     as without the flag.
//   * With --own-pid, openSkydive's own click-through strips (the edge ring) are not over the target, and nothing
//     else is let through: a window above counts as over it unless all of these are read and hold. Its input shape
//     is empty (SHAPE 1.1: the X server sends it no pointer event, nor any window inside it); its thinner side is at
//     most THIN_MOST px; and every window in it, itself included, is owned by the client whose process is --own-pid,
//     or by the window manager's (its frame), with at least one of --own-pid's. The owner is the X server's own
//     answer (X-Resource 1.2: the pid of the client's connection), not a property any client can set. The window
//     manager's client, though, is the one root's _NET_SUPPORTING_WM_CHECK names, which any client can set: the
//     owner check is one more safeguard, not the guarantee. What holds is that the whole top-level's input shape
//     is empty, so a click there goes through to the target, and that the stream is the target's own pixels
//     (Composite), not what lies over it.
//     --without SHAPE or --without X-Resource (tests) has the helper act as if the X server lacked that extension:
//     then every window above counts. It can only make the check stricter.
//   * On failure it prints one JSON line {"error": kind, "message": ...} on stderr and exits:
//     2 usage, 4 stream stopped, 5 system.
//   * It exits (and unlinks the shared memory) on stdin EOF (the parent closed it or died), SIGTERM/SIGINT/SIGHUP,
//     or a broken stdout.
//
// Times are CLOCK_MONOTONIC nanoseconds (screen_stream.now_ns on Linux). A frame's capture and arrival times are
// both taken just before the copy is asked for: its pixels are at least that new.

#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/ipc.h>
#include <sys/mman.h>
#include <sys/shm.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xlibint.h>
#include <X11/Xutil.h>
#include <X11/extensions/XResproto.h>
#include <X11/extensions/shape.h>
#include <X11/extensions/shapeproto.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/Xdamage.h>

#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "the shared memory layout is little-endian"
#endif

// --- Layout (must match screen_stream.py) -------------------------------------------------------------------------

#define MAGIC 0x5353534Fu  // "OSSS"
#define VERSION 2u
// The Linux cover rules this helper follows (H_RULES): the bridge refuses a helper whose rules are not the ones it
// was written for (an older helper left in the build or the package would apply older rules, unnoticed).
//   1: InputOnly windows count unless the window manager's (told by the target's frame), the window over the area
//      named (H_WIN_BY, H_WIN_BY_KIND), the state and its time in one word (H_WIN_STAMP).
#define RULES 1u
#define FOURCC_BGRA 0x42475241u
#define SLOT_TABLE 512
#define SLOT_META 96
#define PAGE 16384

enum {  // header field offsets
    H_MAGIC = 0, H_VERSION = 4, H_WIDTH = 8, H_HEIGHT = 12, H_BPR = 16, H_FORMAT = 20, H_SLOTS = 24, H_DISPLAY = 28,
    H_SLOT_OFFSET = 32, H_SLOT_STRIDE = 40, H_REGION_X = 48, H_REGION_Y = 56, H_REGION_W = 64, H_REGION_H = 72,
    H_SCALE_X = 80, H_SCALE_Y = 88, H_LATEST = 96, H_SEEN = 104, H_PID = 112, H_WINDOW_ID = 116, H_MODE = 120,
    H_WIN_SEQ = 128, H_WIN_X = 136, H_WIN_Y = 144, H_WIN_W = 152, H_WIN_H = 160, H_WIN_STATE = 168,
    H_WIN_CHECKED = 176, H_CONFIRM_SEQ = 184, H_CONFIRMED_SEQ = 192, H_CONFIRMED_NS = 200, H_IDLE = 208,
    H_FRONT_SEQ = 216, H_FRONT_PID = 224, H_FRONT_NS = 232, H_FRONT_FLAGS = 240,
    // 248-295: the macOS helper's windows over the area. Linux: the window over it, under H_WIN_SEQ (set_window).
    H_WIN_BY = 296, H_WIN_BY_KIND = 304, H_RULES = 312,
    // The window's state and when its read began, in one aligned 64-bit word (time_ns << 3 | state), stored at
    // once: a reader that loads it in one go has a state and its time that belong together, with no lock.
    H_WIN_STAMP = 320,
};
enum {  // per-slot meta offsets
    S_GEN = 0, S_SEQ = 8, S_DISPLAY_NS = 16, S_PUBLISH_NS = 24, S_ARRIVAL_NS = 32, S_PTS_NS = 40,
    S_WIN_X = 48, S_WIN_Y = 56, S_WIN_W = 64, S_WIN_H = 72, S_WIN_STATE = 80,
};
// WIN_COVERED: on screen, but a window above it in the stacking order (a menu, a tooltip and any other
// override-redirect window included) overlaps it, or that cannot be told. Its own pixels do not show that window.
enum { WIN_NONE = 0, WIN_ON_SCREEN = 1, WIN_OFF_SCREEN = 2, WIN_GONE = 3, WIN_COVERED = 4 };
// What made it WIN_COVERED (H_WIN_BY_KIND; H_WIN_BY names the window): a window that draws, an InputOnly one, or a
// stacking order that could not be read (no window named).
enum { BY_NONE = 0, BY_INPUT_OUTPUT = 1, BY_INPUT_ONLY = 2, BY_UNREAD = 3 };

#define FRONT_EVERY_NS 10000000ull    // the app in front, read anew
#define CONFIRM_EVERY_NS 10000000ull  // a round trip that may confirm the newest frame
#define BOUNDS_EVERY_NS 50000000ull   // the window's bounds, read anew even without an event
#define POLL_MS 5

// --- Small utilities ----------------------------------------------------------------------------------------------

static uint8_t *base;
static size_t map_size;
static const char *shm_name;
static int shm_made;
static volatile sig_atomic_t stop_signal;

static uint64_t now_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000000ull + (uint64_t)t.tv_nsec;
}

static void fence(void) { __atomic_thread_fence(__ATOMIC_SEQ_CST); }
static void put32(size_t off, uint32_t v) { memcpy(base + off, &v, 4); }
static void put64(size_t off, uint64_t v) { memcpy(base + off, &v, 8); }
static void putf(size_t off, double v) { memcpy(base + off, &v, 8); }
static uint64_t get64(size_t off) {
    uint64_t v;
    memcpy(&v, base + off, 8);
    return v;
}

static void unlink_shm(void) {
    if (shm_made) shm_unlink(shm_name);  // the reader unlinks it as soon as it has mapped it: ENOENT is fine
    shm_made = 0;
}

// A JSON string body: our own messages and window titles (UTF-8 passed through, quotes and controls escaped).
static void json_string(FILE *out, const char *s) {
    fputc('"', out);
    for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p; p++) {
        if (*p == '"' || *p == '\\') fprintf(out, "\\%c", *p);
        else if (*p < 0x20) fprintf(out, "\\u%04x", *p);
        else fputc(*p, out);
    }
    fputc('"', out);
}

__attribute__((noreturn, format(printf, 3, 4))) static void fail(int code, const char *kind, const char *fmt, ...) {
    char message[512];
    va_list args;
    va_start(args, fmt);
    vsnprintf(message, sizeof message, fmt, args);
    va_end(args);
    unlink_shm();
    fputs("{\"error\": ", stderr);
    json_string(stderr, kind);
    fputs(", \"message\": ", stderr);
    json_string(stderr, message);
    fputs("}\n", stderr);
    fflush(stderr);
    exit(code);
}

__attribute__((noreturn)) static void terminate(int code) {
    unlink_shm();
    exit(code);
}

static void on_signal(int sig) {
    (void)sig;
    stop_signal = 1;
}

// --- Options ------------------------------------------------------------------------------------------------------

typedef struct {
    const char *shm;
    unsigned long window;        // capture this window alone
    unsigned long track_window;  // with --synthetic only: report this window's bounds with every frame
    int fps, slots;
    double scale;  // 0: not given
    int has_rect;  // with --synthetic only: the region its frames say they cover
    double rect[4];
    int synth_w, synth_h;
    int list_displays, list_windows;
    const char *front_own;
    unsigned long own_pid;  // openSkydive's process: its click-through strips are not over the target (0: none are)
    int without_shape, without_res;  // tests: act as if the X server lacked SHAPE or X-Resource
    int has_cover;     // --cover-area given and read as four numbers (whether it is used: set_cover_area)
    double cover[4];   // root coordinates when given: x, y, w, h
} Options;

static Options opts = {.fps = 60, .slots = 3};

static unsigned long parse_window(const char *flag, const char *v) {
    char *end;
    errno = 0;
    unsigned long id = strtoul(v, &end, 0);
    if (errno || *end || id == 0 || id > 0xFFFFFFFFul) fail(2, "usage", "%s wants a window number", flag);
    return id;
}

static void parse_args(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
#define NEXT() (i + 1 < argc ? argv[++i] : (fail(2, "usage", "missing value for %s", a), ""))
        if (!strcmp(a, "--shm")) opts.shm = NEXT();
        else if (!strcmp(a, "--display")) (void)NEXT();  // one X screen: the window's
        else if (!strcmp(a, "--rect")) {
            double *r = opts.rect;
            if (sscanf(NEXT(), "%lf,%lf,%lf,%lf", &r[0], &r[1], &r[2], &r[3]) != 4 || r[2] <= 0 || r[3] <= 0)
                fail(2, "usage", "--rect wants x,y,w,h");
            opts.has_rect = 1;
        } else if (!strcmp(a, "--cover-area")) {
            double *r = opts.cover;  // not four numbers: not used (the whole window counts), as an unusable area
            opts.has_cover = sscanf(NEXT(), "%lf,%lf,%lf,%lf", &r[0], &r[1], &r[2], &r[3]) == 4;
        } else if (!strcmp(a, "--window")) opts.window = parse_window(a, NEXT());
        else if (!strcmp(a, "--track-window")) opts.track_window = parse_window(a, NEXT());
        else if (!strcmp(a, "--fps")) opts.fps = atoi(NEXT());
        else if (!strcmp(a, "--slots")) opts.slots = atoi(NEXT());
        else if (!strcmp(a, "--scale")) opts.scale = atof(NEXT());
        else if (!strcmp(a, "--cursor")) {}  // a window's own pixels never hold the pointer
        else if (!strcmp(a, "--synthetic")) {
            if (sscanf(NEXT(), "%dx%d", &opts.synth_w, &opts.synth_h) != 2 || opts.synth_w <= 0 || opts.synth_h <= 0)
                fail(2, "usage", "--synthetic wants WxH");
        } else if (!strcmp(a, "--list-displays")) opts.list_displays = 1;
        else if (!strcmp(a, "--list-windows")) opts.list_windows = 1;
        else if (!strcmp(a, "--front-own")) opts.front_own = NEXT();
        else if (!strcmp(a, "--without")) {
            const char *v = NEXT();
            if (!strcmp(v, "SHAPE")) opts.without_shape = 1;
            else if (!strcmp(v, "X-Resource")) opts.without_res = 1;
            else fail(2, "usage", "--without takes SHAPE or X-Resource");
        } else if (!strcmp(a, "--own-pid")) {
            char *end;
            const char *v = NEXT();
            errno = 0;
            opts.own_pid = strtoul(v, &end, 10);
            if (errno || *end || opts.own_pid == 0 || opts.own_pid >= 0x80000000ul)
                fail(2, "usage", "--own-pid wants a process id");
        }
        else fail(2, "usage", "unknown argument %s", a);
#undef NEXT
    }
    if (opts.list_displays || opts.list_windows) return;
    if (!opts.shm || !*opts.shm) fail(2, "usage", "--shm is required");
    if (strlen(opts.shm) > 200) fail(2, "usage", "--shm name too long");
    if (opts.fps < 1 || opts.fps > 240) fail(2, "usage", "--fps must be 1...240");
    if (opts.slots < 2 || opts.slots > 8) fail(2, "usage", "--slots must be 2...8");
    if (opts.scale != 0 && (opts.scale < 1 - 1e-6 || opts.scale > 1 + 1e-6))
        fail(2, "usage", "scaling is not offered on Linux (--scale %g): the window is taken at its own pixels",
             opts.scale);
    if (opts.has_rect && !opts.synth_w) fail(2, "usage", "a region of the screen is not offered on Linux; give --window");
    if (!opts.synth_w && !opts.window) fail(2, "usage", "give --window (or --synthetic)");
    if (opts.synth_w && opts.window) fail(2, "usage", "--synthetic takes --track-window, not --window");
    if (opts.window && opts.track_window) fail(2, "usage", "--window captures the window alone; no --track-window");
    if (opts.own_pid && !opts.window) fail(2, "usage", "--own-pid goes with --window");
}

// --- X11: errors, properties, windows -----------------------------------------------------------------------------

static Display *dpy;
static Window root;
static unsigned long x_errors;  // protocol errors seen; a request is checked by comparing this before and after

static int count_x_error(Display *d, XErrorEvent *e) {
    (void)d;
    (void)e;
    x_errors++;
    return 0;
}

static int count_x_io_error(Display *d) {
    (void)d;
    fail(4, "stream", "the connection to the X server was lost");
}

static Atom atom(const char *name) { return XInternAtom(dpy, name, False); }

// Up to `most` 32-bit items of a property; -1 on an X error, 0 when the window has none.
static int cardinals(Window w, Atom property, unsigned long *out, int most) {
    Atom kind;
    int format;
    unsigned long count, after;
    unsigned char *data = NULL;
    unsigned long before = x_errors;
    int status = XGetWindowProperty(dpy, w, property, 0, most, False, AnyPropertyType, &kind, &format, &count,
                                    &after, &data);
    if (status != Success || x_errors != before) {
        if (data) XFree(data);
        return -1;
    }
    int n = 0;
    if (data && format == 32) {
        for (; n < (int)count && n < most; n++) out[n] = ((unsigned long *)data)[n];
    }
    if (data) XFree(data);
    return n;
}

// An 8-bit property as a malloc'd string, or NULL.
static char *text(Window w, Atom property) {
    Atom kind;
    int format;
    unsigned long count, after;
    unsigned char *data = NULL;
    unsigned long before = x_errors;
    int status = XGetWindowProperty(dpy, w, property, 0, 4096, False, AnyPropertyType, &kind, &format, &count,
                                    &after, &data);
    char *found = NULL;
    if (status == Success && x_errors == before && data && format == 8) found = strndup((char *)data, count);
    if (data) XFree(data);
    return found;
}

static char *title_of(Window w) {
    char *t = text(w, atom("_NET_WM_NAME"));
    return t ? t : text(w, XA_WM_NAME);
}

// The app a window is of, as the driver names it: WM_CLASS's class (its second part).
static char *app_of(Window w, char **instance) {
    XClassHint hint = {0};
    unsigned long before = x_errors;
    if (!XGetClassHint(dpy, w, &hint) || x_errors != before) {
        if (instance) *instance = NULL;
        return NULL;
    }
    char *app = hint.res_class ? strdup(hint.res_class) : NULL;
    if (instance) *instance = hint.res_name ? strdup(hint.res_name) : NULL;
    if (hint.res_class) XFree(hint.res_class);
    if (hint.res_name) XFree(hint.res_name);
    return app;
}

static int hidden(Window w) {
    unsigned long states[32];
    int n = cardinals(w, atom("_NET_WM_STATE"), states, 32);
    Atom h = atom("_NET_WM_STATE_HIDDEN");
    for (int i = 0; i < n; i++)
        if (states[i] == h) return 1;
    return 0;
}

typedef struct {
    double x, y, w, h;
    uint64_t state;
    uint64_t at;  // when the read began (state_of; 0: not read now): the answer is at least this new
    uint64_t by, by_kind;  // WIN_COVERED: the window over it and its kind (BY_*); else 0
} Bounds;

// The window's bounds in root coordinates and its state; WIN_GONE when the server no longer has it.
static Bounds bounds_of(Window w) {
    Bounds b = {0, 0, 0, 0, WIN_GONE, 0, 0, 0};
    XWindowAttributes attr;
    unsigned long before = x_errors;
    if (!XGetWindowAttributes(dpy, w, &attr) || x_errors != before) return b;
    int x, y;
    Window child;
    if (!XTranslateCoordinates(dpy, w, root, 0, 0, &x, &y, &child) || x_errors != before) return b;
    b.x = x;
    b.y = y;
    b.w = attr.width;
    b.h = attr.height;
    b.state = attr.map_state == IsViewable && !hidden(w) ? WIN_ON_SCREEN : WIN_OFF_SCREEN;
    return b;
}

static Window overlay;  // the compositor's overlay window (it covers the screen but shows the windows), or None

static int overlaps(int x, int y, int w, int h, const Bounds *b) {
    return x < b->x + b->w && b->x < x + w && y < b->y + b->h && b->y < y + h;
}

// --- openSkydive's own click-through strips -----------------------------------------------------------------------

#define THIN_MOST 32    // px: the edge ring is 6 logical px a side, 24 at a scale of 4
#define OWN_MOST 256    // windows in one top-level's tree, at most (openbox's frame has ~80), else it counts
static int shape_major, res_major;  // the extensions' request codes; 0: not there (or too old), so none is let through

// The extensions the checks read, once: SHAPE 1.1 (input shapes) and X-Resource 1.2 (a client's pid).
static void open_own_check(void) {
    int event, error, major = 0, minor = 0;
    shape_major = res_major = 0;
    if (!opts.without_shape && XQueryExtension(dpy, SHAPENAME, &major, &event, &error)) {
        shape_major = major;
        if (!XShapeQueryVersion(dpy, &major, &minor) || !(major > 1 || (major == 1 && minor >= 1))) shape_major = 0;
    }
    if (opts.without_res || !XQueryExtension(dpy, XRES_NAME, &res_major, &event, &error)) {
        res_major = 0;
        return;
    }
    xXResQueryVersionReq *req;
    xXResQueryVersionReply rep;
    LockDisplay(dpy);
    GetReq(XResQueryVersion, req);
    req->reqType = res_major;
    req->XResReqType = X_XResQueryVersion;
    req->client_major = 1;
    req->client_minor = 2;
    int ok = _XReply(dpy, (xReply *)&rep, 0, xTrue);
    UnlockDisplay(dpy);
    SyncHandle();
    if (!ok || !(rep.server_major > 1 || (rep.server_major == 1 && rep.server_minor >= 2))) res_major = 0;
}

// How many rectangles make `w`'s input shape; -1 when that cannot be read. Asked directly, so that no failure in the
// library (it gives a count of 0 when it cannot hold the list) reads as an empty shape.
static long input_rects(Window w) {
    if (!shape_major) return -1;
    unsigned long before = x_errors;
    xShapeGetRectanglesReq *req;
    xShapeGetRectanglesReply rep;
    LockDisplay(dpy);
    GetReq(ShapeGetRectangles, req);
    req->reqType = shape_major;
    req->shapeReqType = X_ShapeGetRectangles;
    req->window = w;
    req->kind = ShapeInput;
    int ok = _XReply(dpy, (xReply *)&rep, 0, xFalse);
    if (ok) _XEatDataWords(dpy, rep.length);
    UnlockDisplay(dpy);
    SyncHandle();
    return ok && x_errors == before ? (long)rep.nrects : -1;
}

// The pid of the client that owns `w`, as the X server knows it (its local connection); -1 when not told.
static long owner_pid(Window w) {
    if (!res_major) return -1;
    unsigned long before = x_errors;
    xXResQueryClientIdsReq *req;
    xXResQueryClientIdsReply rep;
    long spec[2] = {(long)w, X_XResLocalClientPIDMask};  // an xXResClientIdSpec; Data32 packs longs to CARD32s
    LockDisplay(dpy);
    GetReq(XResQueryClientIds, req);
    req->reqType = res_major;
    req->XResReqType = X_XResQueryClientIds;
    req->length += sz_xXResClientIdSpec >> 2;
    req->numSpecs = 1;
    Data32(dpy, spec, sz_xXResClientIdSpec);
    int ok = _XReply(dpy, (xReply *)&rep, 0, xFalse);
    CARD32 data[4] = {0};
    // One answer: the spec (client, mask), the value's length, the pid. Anything else is not read as a pid.
    int one = ok && rep.numIds == 1 && rep.length == 4;
    if (one) _XRead(dpy, (char *)data, sizeof data);
    else if (ok) _XEatDataWords(dpy, rep.length);
    UnlockDisplay(dpy);
    SyncHandle();
    if (!one || x_errors != before || data[1] != X_XResLocalClientPIDMask || data[2] != 4 ||
        data[3] == 0 || data[3] >= 0x80000000u)
        return -1;
    return (long)data[3];
}

// Whether `top`, a window above the target `w` x `h` px, is one of openSkydive's own click-through strips (see the
// header); 0 whenever any part of that cannot be read.
static int own_click_through(Window top, int w, int h) {
    if (!opts.own_pid || (w > THIN_MOST && h > THIN_MOST)) return 0;
    if (input_rects(top) != 0) return 0;  // takes clicks somewhere, or cannot be told
    unsigned long wm[1];
    long wm_pid = -1;  // the window manager's: its frame around the strip
    if (cardinals(root, atom("_NET_SUPPORTING_WM_CHECK"), wm, 1) == 1 && wm[0]) wm_pid = owner_pid(wm[0]);
    Window todo[OWN_MOST];
    int n = 0, seen = 0, own = 0;
    todo[n++] = top;
    while (n) {
        Window cur = todo[--n];
        if (++seen > OWN_MOST) return 0;
        long pid = owner_pid(cur);
        if (pid < 0) return 0;
        if ((unsigned long)pid == opts.own_pid) own = 1;
        else if (pid != wm_pid) return 0;
        Window root_return, parent, *children = NULL;
        unsigned int count = 0;
        unsigned long before = x_errors;
        int ok = XQueryTree(dpy, cur, &root_return, &parent, &children, &count);
        if (!ok || x_errors != before || n + (int)count > OWN_MOST) {
            if (children) XFree(children);
            return 0;
        }
        for (unsigned int i = 0; i < count; i++) todo[n++] = children[i];
        if (children) XFree(children);
    }
    return own;
}

// The window manager's process, for `target`: the owner (X-Resource) of the frame it put `target` in, the child of
// root `target` lies in. Root's _NET_SUPPORTING_WM_CHECK, which any client can set, must name a window of the same
// owner: it is a cross-check, not the source. -1 (so every InputOnly window over the area counts) when `target` is
// a child of root itself (no frame: no window manager, an undecorated or override-redirect window under some), when
// either owner cannot be read, or when they differ.
static long wm_pid_of(Window target) {
    unsigned long before = x_errors;
    Window cur = target, root_return, parent = None, *children = NULL;
    unsigned int n = 0;
    for (int depth = 0;; depth++) {
        int ok = depth < OWN_MOST && XQueryTree(dpy, cur, &root_return, &parent, &children, &n);
        if (children) XFree(children);
        children = NULL;
        if (!ok || x_errors != before || parent == None) return -1;
        if (parent == root) break;
        cur = parent;
    }
    if (cur == target) return -1;  // no frame
    long frame_pid = owner_pid(cur);
    unsigned long wm[1];
    if (frame_pid < 0 || cardinals(root, atom("_NET_SUPPORTING_WM_CHECK"), wm, 1) != 1 || !wm[0]) return -1;
    return owner_pid(wm[0]) == frame_pid ? frame_pid : -1;
}

// Whether `w`, an InputOnly window (it draws nothing, but can take the pointer's clicks), and every window in it are
// owned by `wm_pid` (wm_pid_of): any client may make a window inside another's, so each one is read, up to OWN_MOST.
// 0 when `wm_pid` is -1 or any owner or the tree cannot be read: then it counts as over the area.
static int wm_input_only(Window w, long wm_pid) {
    if (wm_pid < 0) return 0;
    Window todo[OWN_MOST];
    int n = 0, seen = 0;
    todo[n++] = w;
    while (n) {
        Window cur = todo[--n];
        if (++seen > OWN_MOST || owner_pid(cur) != wm_pid) return 0;
        Window root_return, parent, *children = NULL;
        unsigned int count = 0;
        unsigned long before = x_errors;
        int ok = XQueryTree(dpy, cur, &root_return, &parent, &children, &count);
        if (!ok || x_errors != before || n + (int)count > OWN_MOST) {
            if (children) XFree(children);
            return 0;
        }
        for (unsigned int i = 0; i < count; i++) todo[n++] = children[i];
        if (children) XFree(children);
    }
    return 1;
}

// Whether a window above `w`, or above any of its ancestors, overlaps `b` (`w`'s bounds, root coordinates); 1 as
// well when the order cannot be read. Every level is read, up to the root: under a window manager's frame, a
// virtual root or any other container, a sibling stacked above is over it as much as a top-level is. `by` and
// `kind` get the window counted and its kind (BY_*), or 0 and BY_UNREAD when the order cannot be read.
static int covered(Window w, const Bounds *b, uint64_t *by, uint64_t *kind) {
    unsigned long before = x_errors;
    long wm_pid = -2;  // read once, at the first InputOnly window over the area
    *by = 0;
    *kind = BY_UNREAD;
    for (Window cur = w; cur != root;) {
        Window root_return, parent = None, *children = NULL;
        unsigned int n = 0;
        int ok = XQueryTree(dpy, cur, &root_return, &parent, &children, &n);
        if (children) XFree(children);
        if (!ok || x_errors != before || parent == None) return 1;
        children = NULL;
        ok = XQueryTree(dpy, parent, &root_return, &root_return, &children, &n);
        int px = 0, py = 0;
        Window child;
        if (ok && x_errors == before) ok = XTranslateCoordinates(dpy, parent, root, 0, 0, &px, &py, &child);
        if (!ok || x_errors != before) {
            if (children) XFree(children);
            return 1;
        }
        int above = 0, hit = 0;
        for (unsigned int i = 0; i < n && !hit; i++) {  // bottom to top
            if (children[i] == cur) {
                above = 1;
                continue;
            }
            if (!above || children[i] == overlay) continue;
            XWindowAttributes a;
            unsigned long was = x_errors;
            if (!XGetWindowAttributes(dpy, children[i], &a) || x_errors != was) {
                x_errors = was;  // destroyed since the list: gone, so not over it
                continue;
            }
            if (a.map_state != IsViewable) continue;
            int aw = a.width + 2 * a.border_width, ah = a.height + 2 * a.border_width;
            if (!overlaps(px + a.x, py + a.y, aw, ah, b)) continue;
            // An InputOnly window shows nothing, but takes the clicks sent where it lies: over the area it counts,
            // unless it is the window manager's (screen edges, hot corners, its frame's resize handles).
            if (a.class == InputOnly) {
                if (wm_pid == -2) wm_pid = wm_pid_of(w);
                hit = !wm_input_only(children[i], wm_pid);
            } else {
                hit = !own_click_through(children[i], aw, ah);
            }
            if (hit) {
                *by = children[i];
                *kind = a.class == InputOnly ? BY_INPUT_ONLY : BY_INPUT_OUTPUT;
            }
        }
        if (children) XFree(children);
        if (hit || !above) return 1;  // not in its parent's list: the tree changed under us
        cur = parent;
    }
    *kind = BY_NONE;
    return 0;
}

// --cover-area, from the window's origin, once it is found usable (set_cover_area); else the whole window counts.
static int cover_used, cover_dx, cover_dy, cover_w, cover_h;

// Takes --cover-area against the window's bounds when the stream starts: rounded outwards, it must be wholly inside.
static void set_cover_area(const Bounds *start) {
    const double *r = opts.cover;
    if (!opts.has_cover) return;
    for (int i = 0; i < 4; i++)
        if (!isfinite(r[i]) || fabs(r[i]) > 1e6) return;
    if (r[2] <= 0 || r[3] <= 0) return;
    double x0 = floor(r[0]), y0 = floor(r[1]), x1 = ceil(r[0] + r[2]), y1 = ceil(r[1] + r[3]);
    if (x0 < start->x || y0 < start->y || x1 > (double)start->x + start->w || y1 > (double)start->y + start->h)
        return;
    cover_dx = (int)x0 - start->x;
    cover_dy = (int)y0 - start->y;
    cover_w = (int)(x1 - x0);
    cover_h = (int)(y1 - y0);
    cover_used = 1;
}

// The window's bounds and state now, covered included: a window over the area (--cover-area), or over any of it.
static Bounds state_of(Window w) {
    uint64_t at = now_ns();
    Bounds b = bounds_of(w);
    Bounds over = b;
    if (cover_used) {
        over.x = b.x + cover_dx;
        over.y = b.y + cover_dy;
        over.w = cover_w;
        over.h = cover_h;
    }
    uint64_t by = 0, kind = BY_NONE;
    if (b.state == WIN_ON_SCREEN && covered(w, &over, &by, &kind)) {
        b.state = WIN_COVERED;
        b.by = by;
        b.by_kind = kind;
    }
    b.at = at;
    return b;
}

static int same_host(const char *machine) {
    char host[256] = {0};
    if (gethostname(host, sizeof host - 1) != 0) return 0;
    size_t a = strcspn(host, "."), b = strcspn(machine, ".");
    return a == b && strncasecmp(host, machine, a) == 0;
}

// --- Shared memory frame slots ------------------------------------------------------------------------------------

static int width, height, bytes_per_row, slots;
static size_t slot_offset, slot_stride;
#define MOST_SIDE 16384  // px a side at most: a slot stays well inside size_t and the reader's 32-bit sizes
static uint64_t seq, idle_count, frames_seen;
static int unpublished;
static Bounds window_now = {0, 0, 0, 0, WIN_NONE, 0, 0, 0};
static int notify_fd = -1;

static void make_slots(int w, int h, double rx, double ry, double rw, double rh, uint32_t window_id, uint32_t mode) {
    width = w;
    height = h;
    bytes_per_row = w * 4;
    slots = opts.slots;
    slot_offset = PAGE;
    if (w > MOST_SIDE || h > MOST_SIDE) fail(2, "window", "%dx%d px is larger than %d px a side", w, h, MOST_SIDE);
    slot_stride = ((size_t)bytes_per_row * (size_t)h + PAGE - 1) / PAGE * PAGE;
    map_size = slot_offset + slot_stride * (size_t)slots;
    shm_name = opts.shm;
    int fd = shm_open(shm_name, O_CREAT | O_EXCL | O_RDWR, 0600);
    if (fd < 0) fail(5, "shm", "shm_open(%s) failed: %s", shm_name, strerror(errno));
    shm_made = 1;
    if (ftruncate(fd, (off_t)map_size) != 0) fail(5, "shm", "ftruncate failed: %s", strerror(errno));
    void *p = mmap(NULL, map_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (p == MAP_FAILED) fail(5, "shm", "mmap failed: %s", strerror(errno));
    close(fd);
    base = p;
    memset(base, 0, PAGE);
    put32(H_MAGIC, MAGIC);
    put32(H_VERSION, VERSION);
    put64(H_RULES, RULES);
    put32(H_WIDTH, (uint32_t)w);
    put32(H_HEIGHT, (uint32_t)h);
    put32(H_BPR, (uint32_t)bytes_per_row);
    put32(H_FORMAT, FOURCC_BGRA);
    put32(H_SLOTS, (uint32_t)slots);
    put32(H_DISPLAY, 0);
    put64(H_SLOT_OFFSET, (uint64_t)slot_offset);
    put64(H_SLOT_STRIDE, (uint64_t)slot_stride);
    putf(H_REGION_X, rx);
    putf(H_REGION_Y, ry);
    putf(H_REGION_W, rw);
    putf(H_REGION_H, rh);
    putf(H_SCALE_X, rw > 0 ? w / rw : 1);
    putf(H_SCALE_Y, rh > 0 ? h / rh : 1);
    put32(H_PID, (uint32_t)getpid());
    put32(H_WINDOW_ID, window_id);
    put32(H_MODE, mode);
    fence();
}

static void set_window(Bounds b) {
    window_now = b;
    uint64_t g = get64(H_WIN_SEQ);
    put64(H_WIN_SEQ, g + 1);  // odd: being written
    fence();
    putf(H_WIN_X, b.x);
    putf(H_WIN_Y, b.y);
    putf(H_WIN_W, b.w);
    putf(H_WIN_H, b.h);
    put64(H_WIN_STATE, b.state);
    uint64_t at = b.at ? b.at : now_ns();
    put64(H_WIN_CHECKED, at);  // as H_WIN_STAMP's time
    put64(H_WIN_BY, b.by);
    put64(H_WIN_BY_KIND, b.by_kind);
    __atomic_store_n((uint64_t *)(base + H_WIN_STAMP), at << 3 | (b.state & 7), __ATOMIC_RELEASE);
    fence();
    put64(H_WIN_SEQ, g + 2);
}

typedef void (*Fill)(uint8_t *dst, void *ctx);

static void publish(uint64_t capture_ns, Fill fill, void *ctx) {
    seq++;
    frames_seen++;
    unpublished = 0;
    int slot = (int)((seq - 1) % (uint64_t)slots);
    size_t meta = SLOT_TABLE + (size_t)slot * SLOT_META;
    uint64_t gen = get64(meta + S_GEN);
    put64(meta + S_GEN, gen + 1);  // odd: the slot is being written
    fence();
    fill(base + slot_offset + (size_t)slot * slot_stride, ctx);
    put64(meta + S_SEQ, seq);
    put64(meta + S_DISPLAY_NS, capture_ns);
    put64(meta + S_ARRIVAL_NS, capture_ns);
    put64(meta + S_PTS_NS, capture_ns);
    putf(meta + S_WIN_X, window_now.x);
    putf(meta + S_WIN_Y, window_now.y);
    putf(meta + S_WIN_W, window_now.w);
    putf(meta + S_WIN_H, window_now.h);
    put64(meta + S_WIN_STATE, window_now.state);
    put64(meta + S_PUBLISH_NS, now_ns());
    fence();
    put64(meta + S_GEN, gen + 2);  // even: stable
    put64(H_SEEN, frames_seen);
    fence();
    put64(H_LATEST, seq);
    if (notify_fd >= 0) {
        uint64_t s = seq;
        ssize_t n = write(notify_fd, &s, 8);
        if (n < 0 && errno == EPIPE) terminate(0);  // the reader is gone
        // EAGAIN: the reader is not draining; dropping the wake-up is fine.
    }
}

// The screen showed frame `seq` at `at_ns` (or, after a failed capture, nothing is vouched for: seq 0).
static void confirm(uint64_t at_ns, int idle) {
    if (idle) idle_count++;
    uint64_t g = get64(H_CONFIRM_SEQ);
    put64(H_CONFIRM_SEQ, g + 1);
    fence();
    put64(H_CONFIRMED_SEQ, unpublished ? 0 : seq);
    put64(H_CONFIRMED_NS, at_ns);
    put64(H_IDLE, idle_count);
    fence();
    put64(H_CONFIRM_SEQ, g + 2);
}

static void dropped(uint64_t at_ns) {
    unpublished = 1;
    confirm(at_ns, 0);
}

static void set_front(uint64_t pid, int own, uint64_t at_ns) {
    uint64_t g = get64(H_FRONT_SEQ);
    put64(H_FRONT_SEQ, g + 1);
    fence();
    put64(H_FRONT_PID, pid);
    put64(H_FRONT_NS, at_ns);
    put64(H_FRONT_FLAGS, own ? 1 : 0);
    fence();
    put64(H_FRONT_SEQ, g + 2);
}

// --- The app in front ---------------------------------------------------------------------------------------------

static int name_is_own(const char *name) {
    if (!name || !opts.front_own) return 0;
    if (!strcasecmp(name, opts.front_own)) return 1;
    const char *last = strrchr(opts.front_own, '.');  // a bundle id's last part: the app's own name
    return last && !strcasecmp(name, last + 1);
}

// Read the app in front now; publish it only when it can be told (pid 0: no window is active).
static void read_front(void) {
    uint64_t at = now_ns();  // before the read: the answer is at least this new
    unsigned long active[1];
    int n = cardinals(root, atom("_NET_ACTIVE_WINDOW"), active, 1);
    if (n < 0) return;
    if (n == 0) return;  // the window manager does not say
    if (active[0] == 0) {
        set_front(0, 0, at);
        return;
    }
    char *machine = text(active[0], XA_WM_CLIENT_MACHINE);
    int remote = machine && !same_host(machine);
    free(machine);
    if (remote) return;  // an app of another machine: its pid is not one of ours
    unsigned long pid[1];
    if (cardinals(active[0], atom("_NET_WM_PID"), pid, 1) != 1 || pid[0] == 0 || pid[0] >= 0x80000000ul) return;
    char *instance = NULL;
    char *app = app_of(active[0], &instance);
    int own = name_is_own(app) || name_is_own(instance);
    free(app);
    free(instance);
    set_front(pid[0], own, at);
}

// --- Listing ------------------------------------------------------------------------------------------------------

static void open_display(void) {
    const char *wayland = getenv("WAYLAND_DISPLAY");
    const char *session = getenv("XDG_SESSION_TYPE");
    if ((wayland && *wayland) || (session && !strcasecmp(session, "wayland")))
        fail(5, "system", "a Wayland session: the screen stream is offered on X11 only");
    dpy = XOpenDisplay(NULL);
    if (!dpy) fail(5, "system", "cannot open the X display (DISPLAY=%s)", getenv("DISPLAY") ? getenv("DISPLAY") : "");
    XSetErrorHandler(count_x_error);
    XSetIOErrorHandler(count_x_io_error);
    root = DefaultRootWindow(dpy);
}

static void list_windows(void) {
    unsigned long ids[1024];
    int n = cardinals(root, atom("_NET_CLIENT_LIST_STACKING"), ids, 1024);
    if (n <= 0) n = cardinals(root, atom("_NET_CLIENT_LIST"), ids, 1024);
    if (n < 0) n = 0;
    printf("[");
    int first = 1;
    for (int i = n - 1; i >= 0; i--) {  // front to back, as the macOS helper lists them
        Bounds b = bounds_of(ids[i]);
        if (b.state == WIN_GONE) continue;
        unsigned long pid[1] = {0};
        if (cardinals(ids[i], atom("_NET_WM_PID"), pid, 1) != 1) pid[0] = 0;
        char *app = app_of(ids[i], NULL), *title = title_of(ids[i]);
        printf("%s{\"id\": %lu, \"pid\": %lu, \"app\": ", first ? "" : ", ", ids[i], pid[0]);
        json_string(stdout, app);
        printf(", \"title\": ");
        json_string(stdout, title);
        printf(", \"layer\": 0, \"on_screen\": %s, \"x\": %g, \"y\": %g, \"width\": %g, \"height\": %g}",
               b.state == WIN_ON_SCREEN ? "true" : "false", b.x, b.y, b.w, b.h);
        free(app);
        free(title);
        first = 0;
    }
    printf("]\n");
}

static void list_displays(void) {
    int s = DefaultScreen(dpy);
    int w = DisplayWidth(dpy, s), h = DisplayHeight(dpy, s);
    printf("[{\"id\": 0, \"main\": true, \"x\": 0, \"y\": 0, \"width\": %d, \"height\": %d, \"pixel_width\": %d, "
           "\"pixel_height\": %d, \"refresh_hz\": 0}]\n", w, h, w, h);
}

// --- Lifecycle ----------------------------------------------------------------------------------------------------

static void install_exit_watchers(void) {
    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa = {0};
    sa.sa_handler = on_signal;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);
}

static void announce_ready(const char *source, const char *mode, unsigned long window) {
    char line[512];
    int n = snprintf(line, sizeof line,
                     "{\"ready\": true, \"shm\": \"%s\", \"size\": %zu, \"width\": %d, \"height\": %d, \"pid\": %d, "
                     "\"display\": 0, \"fps\": %d, \"source\": \"%s\", \"mode\": \"%s\", \"window\": %lu}\n",
                     shm_name, map_size, width, height, (int)getpid(), opts.fps, source, mode, window);
    if (write(STDOUT_FILENO, line, (size_t)n) != n) terminate(0);
    notify_fd = STDOUT_FILENO;
    fcntl(notify_fd, F_SETFL, fcntl(notify_fd, F_GETFL) | O_NONBLOCK);
}

// Wait up to POLL_MS for the X connection or stdin; ends the helper on stdin EOF or a signal.
static void wait_a_little(int x_fd) {
    struct pollfd fds[2] = {{STDIN_FILENO, POLLIN, 0}, {x_fd, POLLIN, 0}};
    int n = poll(fds, x_fd >= 0 ? 2 : 1, POLL_MS);
    if (stop_signal) terminate(0);
    if (n > 0 && (fds[0].revents & (POLLIN | POLLHUP | POLLERR))) {
        char buf[256];
        ssize_t r = read(STDIN_FILENO, buf, sizeof buf);  // the parent never writes; EOF: it closed or died
        if (r <= 0 && !(r < 0 && (errno == EAGAIN || errno == EINTR))) terminate(0);
    }
}

// --- The window's own pixels --------------------------------------------------------------------------------------

typedef struct {
    XImage *image;
} Copy;

static void copy_rows(uint8_t *dst, void *ctx) {
    XImage *img = ((Copy *)ctx)->image;
    for (int r = 0; r < height; r++) {
        uint8_t *row = dst + (size_t)r * bytes_per_row;
        memcpy(row, img->data + (size_t)r * img->bytes_per_line, (size_t)bytes_per_row);
        for (int c = 3; c < bytes_per_row; c += 4) row[c] = 0xFF;  // depth 24 leaves the fourth byte undefined
    }
}

static void run_window(void) {
    open_display();
    int major, minor, cmajor = 0, cminor = 0, damage_event, damage_error, ignore;
    if (!XCompositeQueryExtension(dpy, &ignore, &ignore) || !XCompositeQueryVersion(dpy, &cmajor, &cminor) ||
        (cmajor == 0 && cminor < 2))
        fail(5, "system", "the X server has no Composite 0.2 (window pixmaps)");
    if (!XDamageQueryExtension(dpy, &damage_event, &damage_error) || !XDamageQueryVersion(dpy, &major, &minor))
        fail(5, "system", "the X server has no Damage extension");
    if (!XShmQueryExtension(dpy)) fail(5, "system", "the X server has no MIT-SHM (a remote display?)");

    // With or without --own-pid: an InputOnly window's owner is read for the cover too. Before `before`: an X error
    // while it asks the extensions' versions only leaves them unused (stricter), not the window unnameable.
    open_own_check();
    Window win = (Window)opts.window;
    XWindowAttributes attr;
    unsigned long before = x_errors;
    if (!XGetWindowAttributes(dpy, win, &attr) || x_errors != before)
        fail(2, "window", "window %lu is not there (closed?)", opts.window);
    if (attr.map_state != IsViewable) fail(2, "window", "window %lu is not on screen", opts.window);
    if (attr.width > MOST_SIDE || attr.height > MOST_SIDE)
        fail(2, "window", "window %lu is %dx%d px, larger than %d px a side", opts.window, attr.width, attr.height,
             MOST_SIDE);
    if (attr.class != InputOutput || (attr.depth != 24 && attr.depth != 32) || attr.visual->class != TrueColor ||
        attr.visual->red_mask != 0xFF0000 || attr.visual->green_mask != 0xFF00 || attr.visual->blue_mask != 0xFF)
        fail(2, "window", "window %lu's pixels are not 24-bit BGR (depth %d)", opts.window, attr.depth);

    XCompositeRedirectWindow(dpy, win, CompositeRedirectAutomatic);  // counted per client: undone when we exit
    XSelectInput(dpy, win, StructureNotifyMask | PropertyChangeMask);
    XSelectInput(dpy, root, SubstructureNotifyMask);  // any top-level mapped, moved, restacked or gone
    char cm[32];
    snprintf(cm, sizeof cm, "_NET_WM_CM_S%d", DefaultScreen(dpy));
    // A compositor runs (it owns _NET_WM_CM_Sn) and the server has the overlay (Composite 0.3): the compositor
    // holds it, so naming it and letting go changes nothing. Without it, any full-screen window counts as over
    // the target (covered: the stream is not used).
    if ((cmajor > 0 || cminor >= 3) && XGetSelectionOwner(dpy, atom(cm)) != None) {
        overlay = XCompositeGetOverlayWindow(dpy, root);
        XCompositeReleaseOverlayWindow(dpy, root);
    }
    Damage damage = XDamageCreate(dpy, win, XDamageReportNonEmpty);
    Pixmap pixmap = XCompositeNameWindowPixmap(dpy, win);
    XSync(dpy, False);
    if (x_errors != before) fail(2, "window", "window %lu's pixels cannot be named (it closed?)", opts.window);

    XShmSegmentInfo segment = {0};
    XImage *image = XShmCreateImage(dpy, attr.visual, (unsigned)attr.depth, ZPixmap, NULL, &segment,
                                    (unsigned)attr.width, (unsigned)attr.height);
    if (!image || image->bits_per_pixel != 32) fail(5, "system", "cannot make a 32-bit shared image");
    segment.shmid = shmget(IPC_PRIVATE, (size_t)image->bytes_per_line * image->height, IPC_CREAT | 0600);
    if (segment.shmid < 0) fail(5, "shm", "shmget failed: %s", strerror(errno));
    segment.shmaddr = image->data = shmat(segment.shmid, NULL, 0);
    segment.readOnly = False;
    int attached = segment.shmaddr != (void *)-1 && XShmAttach(dpy, &segment);
    if (attached) XSync(dpy, False);
    shmctl(segment.shmid, IPC_RMID, NULL);  // gone once both sides detach; at once when nobody attached
    if (segment.shmaddr == (void *)-1) fail(5, "shm", "shmat failed: %s", strerror(errno));
    if (!attached || x_errors != before) fail(5, "shm", "the X server could not attach the shared image");

    Bounds found = bounds_of(win);
    set_cover_area(&found);
    Bounds start = state_of(win);
    if (start.state == WIN_COVERED) {
        if (start.by_kind == BY_UNREAD)
            fail(2, "window", "window %lu: what is over it cannot be read, so it counts as covered", opts.window);
        fail(2, "window", "window %lu is covered by another window (window 0x%lx, %s)", opts.window,
             (unsigned long)start.by, start.by_kind == BY_INPUT_ONLY ? "InputOnly: it draws nothing, takes clicks"
                                                                       : "InputOutput");
    }
    if (start.state != WIN_ON_SCREEN || start.w != attr.width || start.h != attr.height)
        fail(2, "window", "window %lu changed while the stream started", opts.window);  // the image is of the old size
    make_slots(attr.width, attr.height, start.x, start.y, start.w, start.h, (uint32_t)win, 1);
    set_window(start);

    Copy copy = {image};
    int capturing = 1;  // until the window is unmapped, resized or gone: its pixmap is then not the one named
    int dirty = 1;      // the first frame is taken at once
    uint64_t last_capture = 0, last_bounds = now_ns(), last_front = 0, last_confirm = 0;
    uint64_t interval = 1000000000ull / (uint64_t)opts.fps;
    int x_fd = ConnectionNumber(dpy);
    int ready = 0;
    Atom wm_state = atom("_NET_WM_STATE");

    for (;;) {
        if (ready) wait_a_little(x_fd);
        uint64_t sync_ns = now_ns();
        XSync(dpy, False);  // every event the server made before this is now in the queue
        int bounds_event = 0;
        while (XPending(dpy)) {
            XEvent e;
            XNextEvent(dpy, &e);
            if (e.type == damage_event + XDamageNotify) dirty = 1;
            else if (e.type == ConfigureNotify || e.type == MapNotify || e.type == UnmapNotify ||
                     e.type == DestroyNotify || e.type == ReparentNotify)
                bounds_event = 1;
            else if (e.type == PropertyNotify && e.xproperty.window == win && e.xproperty.atom == wm_state)
                bounds_event = 1;
        }
        uint64_t t = now_ns();
        int capture_due = capturing && dirty && (last_capture == 0 || t - last_capture >= interval);
        int confirm_due = capturing && !dirty && seq > 0 && sync_ns - last_confirm >= CONFIRM_EVERY_NS;
        if (bounds_event || capture_due || confirm_due || t - last_bounds >= BOUNDS_EVERY_NS) {
            Bounds b = state_of(win);  // read anew before every frame and confirmation: covered is not sticky
            if (b.state == WIN_GONE)
                b = (Bounds){window_now.x, window_now.y, window_now.w, window_now.h, WIN_GONE, b.at, 0, 0};
            if (window_now.state == WIN_COVERED && b.state == WIN_ON_SCREEN) dirty = 1;  // uncovered: a fresh frame
            set_window(b);
            last_bounds = t;
            int usable = b.state == WIN_ON_SCREEN || b.state == WIN_COVERED;
            if (!usable || b.w != start.w || b.h != start.h) {
                if (capturing) dropped(t);
                capturing = 0;
            } else if (b.state == WIN_COVERED && capturing) {
                dropped(t);  // what is on screen there is not the window's own picture: vouch for nothing
            }
        }
        int clear = window_now.state == WIN_ON_SCREEN;
        if (capturing && dirty && (last_capture == 0 || t - last_capture >= interval)) {
            XDamageSubtract(dpy, damage, None, None);  // a change from here on brings a new Damage event
            uint64_t capture_ns = now_ns();
            before = x_errors;
            if (!XShmGetImage(dpy, pixmap, image, 0, 0, AllPlanes) || x_errors != before) {
                dropped(capture_ns);
                capturing = 0;
            } else {
                dirty = 0;
                last_capture = capture_ns;
                // Read again after the copy: a window mapped over it, or a move, between the check above and the
                // copy is in the order now (the server takes requests in turn), and goes into this frame's slot.
                Bounds after = state_of(win);
                if (after.state == WIN_GONE) after = (Bounds){window_now.x, window_now.y, window_now.w, window_now.h,
                                                              WIN_GONE, after.at, 0, 0};
                set_window(after);
                publish(capture_ns, copy_rows, &copy);  // its slot says covered, moved or gone when it is
                if (clear && after.state == WIN_ON_SCREEN && after.w == start.w && after.h == start.h) {
                    confirm(capture_ns, 0);
                    last_confirm = capture_ns;
                } else {
                    dropped(capture_ns);
                    if (after.state != WIN_ON_SCREEN && after.state != WIN_COVERED) capturing = 0;
                    if (after.w != start.w || after.h != start.h) capturing = 0;
                }
            }
        } else if (capturing && clear && !dirty && seq > 0 && sync_ns - last_confirm >= CONFIRM_EVERY_NS) {
            confirm(sync_ns, 1);  // no Damage since the newest frame, up to the round trip that began at sync_ns
            last_confirm = sync_ns;
        }
        if (opts.front_own && t - last_front >= FRONT_EVERY_NS) {
            read_front();
            last_front = t;
        }
        if (!ready) {
            if (seq == 0) fail(2, "window", "window %lu's first frame could not be taken", opts.window);
            announce_ready("x11", "window", opts.window);
            ready = 1;
        }
    }
}

// --- Synthetic source (tests): the same slots and protocol, frames filled with the sequence number's low byte ------

static void fill_synthetic(uint8_t *dst, void *ctx) {
    (void)ctx;
    memset(dst, (int)(seq & 0xFF), (size_t)bytes_per_row * height);
}

static void run_synthetic(void) {
    if (opts.track_window || opts.front_own) open_display();
    const double *r = opts.rect;
    if (opts.has_rect) make_slots(opts.synth_w, opts.synth_h, r[0], r[1], r[2], r[3], (uint32_t)opts.track_window, 0);
    else make_slots(opts.synth_w, opts.synth_h, 0, 0, opts.synth_w, opts.synth_h, (uint32_t)opts.track_window, 0);
    if (opts.track_window) set_window(bounds_of(opts.track_window));
    announce_ready("synthetic", "region", opts.track_window);
    uint64_t interval = 1000000000ull / (uint64_t)opts.fps, next = now_ns(), last_front = 0;
    for (;;) {
        uint64_t t = now_ns();
        if (t >= next) {
            if (opts.track_window) set_window(bounds_of(opts.track_window));
            publish(t, fill_synthetic, NULL);
            confirm(t, 0);
            next += interval;
            if (next < t) next = t + interval;
        }
        if (opts.front_own && t - last_front >= FRONT_EVERY_NS) {
            read_front();
            last_front = t;
        }
        wait_a_little(-1);
    }
}

int main(int argc, char **argv) {
    parse_args(argc, argv);
    if (opts.list_displays || opts.list_windows) {
        open_display();
        if (opts.list_windows) list_windows();
        else list_displays();
        return 0;
    }
    install_exit_watchers();
    if (opts.synth_w) run_synthetic();
    else run_window();
    return 0;
}
