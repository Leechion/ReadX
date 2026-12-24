// openskydive-screen-stream: continuous macOS screen capture into POSIX shared memory.
//
// Adapted from PR #6's skydive-capture (agent/native/Sources/skydive-capture). The reader is
// bridge/openskydive_bridge/screen_stream.py; the layout below must match it.
//
// Protocol:
//   * The parent passes a shared-memory name with --shm. The helper creates the object, writes
//     a header, starts the stream, then prints exactly one JSON line on stdout ("ready").
//   * After that, stdout is non-blocking and carries one 8-byte little-endian sequence number
//     per published frame. If the pipe is full the notification is dropped; the helper never
//     blocks on the reader.
//   * Frames go round-robin into `slots` buffers guarded by a per-slot sequence lock
//     (generation odd while writing). The header's latest_seq names the newest complete frame.
//   * With --window or --track-window the helper polls that window's bounds (CoreGraphics, no
//     Screen Recording needed) and writes them into the header and into every frame's slot.
//   * Every complete or idle ScreenCaptureKit callback is recorded in the header (confirmed_ns, confirmed_seq,
//     idle_count; guarded by its own sequence lock), so a reader can tell "still the same picture as of T"
//     from "no callback since T".
//   * With --cover-area the helper also reads, every 10 ms, the on-screen windows in front of the tracked window
//     (CoreGraphics' window list, front to back) and publishes whether any of them overlaps that area (screen
//     points), and whether the area lies on one display. Every window counts, transparent or not, except those
//     of the app whose bundle id --cover-own names whose title is a --cover-pass one (openSkydive's click-through
//     overlays), the system pointer, and the Dock's transparent backdrop away from its bar; it says so when the tracked window is not on screen. Guarded by its own sequence lock;
//     the time is when the read began. A read that fails publishes nothing, so the reader sees the stamp age.
//     --list-cover WINDOW --cover-area ... prints one such read with the windows that count, and exits.
//   * On failure it prints one JSON line {"error": kind, "message": ...} on stderr and exits:
//     2 usage, 3 permission, 4 stream stopped, 5 system.
//   * It exits (and unlinks the shared memory) on stdin EOF (the parent closed it or died),
//     SIGTERM/SIGINT/SIGHUP, or a broken stdout.

import CShim
import CoreGraphics
import AppKit
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

// MARK: - Layout (must match screen_stream.py)

let kMagic: UInt32 = 0x5353_534F  // "OSSS"
let kVersion: UInt32 = 2
let kFourCC_BGRA: UInt32 = 0x4247_5241
let kSlotTable = 512
let kSlotMetaSize = 96
let kPage = 16384

enum H {  // header field offsets
    static let magic = 0, version = 4, width = 8, height = 12, bytesPerRow = 16, pixelFormat = 20
    static let slotCount = 24, displayID = 28, slotOffset = 32, slotStride = 40
    static let regionX = 48, regionY = 56, regionW = 64, regionH = 72, scaleX = 80, scaleY = 88
    static let latestSeq = 96, framesSeen = 104, helperPID = 112, windowID = 116, mode = 120
    static let windowSeq = 128, winX = 136, winY = 144, winW = 152, winH = 160, winState = 168, winCheckedNS = 176
    // The latest ScreenCaptureKit callback that was complete or idle (idle: nothing changed since the last
    // frame): its arrival time, the newest published seq at that time, and how many idle callbacks came.
    static let confirmSeq = 184, confirmedSeq = 192, confirmedNS = 200, idleCount = 208
    // The app in front (``--front-own``): a sequence lock, its pid (0: none), when that read began, and flags
    // (1: it is the app whose bundle id --front-own names, i.e. openSkydive's own bar).
    static let frontSeq = 216, frontPID = 224, frontNS = 232, frontFlags = 240
    // Windows over the area (``--cover-area``): a sequence lock, the state (kCover*), when that read began, how many
    // windows overlap the area, and the first of them (front-most): its window number and owner pid.
    static let coverSeq = 248, coverState = 256, coverNS = 264, coverCount = 272, coverWindow = 280, coverPID = 288
}

enum S {  // per-slot meta offsets
    static let gen = 0, seq = 8, displayNS = 16, publishNS = 24, arrivalNS = 32, ptsNS = 40
    static let winX = 48, winY = 56, winW = 64, winH = 72, winState = 80
}

// Window states, as written in the header and in each slot.
let kWinNone: UInt64 = 0, kWinOnScreen: UInt64 = 1, kWinOffScreen: UInt64 = 2, kWinGone: UInt64 = 3
// Cover states: nothing over the area; a window over it; the area is not all on one display; the tracked window is
// not on screen (what is in front of it says nothing about the area).
let kCoverClear: UInt64 = 1, kCoverCovered: UInt64 = 2, kCoverOffDisplay: UInt64 = 3, kCoverNoWindow: UInt64 = 4

// MARK: - Small utilities

func fail(_ code: Int32, _ kind: String, _ message: String) -> Never {
    slotRef?.unlink()
    let obj: [String: Any] = ["error": kind, "message": message]
    if let d = try? JSONSerialization.data(withJSONObject: obj) {
        FileHandle.standardError.write(d)
        FileHandle.standardError.write("\n".data(using: .utf8)!)
    }
    exit(code)
}

func nowNS() -> UInt64 { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) }

var timebase = mach_timebase_info_data_t()
func machToNS(_ t: UInt64) -> UInt64 {
    if timebase.denom == 0 { mach_timebase_info(&timebase) }
    return t * UInt64(timebase.numer) / UInt64(timebase.denom)
}

struct Options {
    var shm = ""
    var display: String = "main"
    var rect: CGRect? = nil  // global screen points, top-left origin
    var window: CGWindowID? = nil  // capture this window alone
    var trackWindow: CGWindowID? = nil  // capture a rect, and report this window's bounds with every frame
    var fps = 60
    var scale: Double? = nil  // output pixels per point; default = the source's native backing scale
    var cursor = false
    var slots = 3
    var synthetic: (Int, Int)? = nil  // generate frames without ScreenCaptureKit (tests)
    var listDisplays = false
    var listWindows = false
    var frontOwn: String? = nil  // publish the app in front; this bundle id is flagged as openSkydive's own
    var coverArea: CGRect? = nil  // publish the windows over this area (global points) in front of the tracked window
    var coverOwn: String? = nil  // the bundle id of openSkydive, whose --cover-pass windows do not count
    var coverPass: [String] = []  // titles of openSkydive's click-through overlays
    var coverTest: String? = nil  // print coverIn on a made-up desktop (tests) and exit
    var listCover: CGWindowID? = nil  // print one cover read for this window and exit
}

/// x,y,w,h: four finite numbers, the size above 0; anything else ends the helper with a usage error.
func rect(_ text: String, _ flag: String) -> [Double] {
    let parts = text.split(separator: ",", omittingEmptySubsequences: false)
    let p = parts.compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 4, p.count == 4, p.allSatisfy({ $0.isFinite }), p[2] > 0, p[3] > 0 else {
        fail(2, "usage", "\(flag) wants x,y,w,h: four finite numbers, the size above 0")
    }
    return p
}

func parseArgs() -> Options {
    var o = Options()
    var it = CommandLine.arguments.dropFirst().makeIterator()
    func next(_ flag: String) -> String {
        guard let v = it.next() else { fail(2, "usage", "missing value for \(flag)") }
        return v
    }
    while let a = it.next() {
        switch a {
        case "--shm": o.shm = next(a)
        case "--display": o.display = next(a)
        case "--rect":
            let p = rect(next(a), a)
            o.rect = CGRect(x: p[0], y: p[1], width: p[2], height: p[3])
        case "--window":
            guard let v = UInt32(next(a)) else { fail(2, "usage", "--window wants a window number") }
            o.window = v
        case "--track-window":
            guard let v = UInt32(next(a)) else { fail(2, "usage", "--track-window wants a window number") }
            o.trackWindow = v
        case "--fps": o.fps = Int(next(a)) ?? 0
        case "--scale": o.scale = Double(next(a))
        case "--cursor": o.cursor = true
        case "--slots": o.slots = Int(next(a)) ?? 0
        case "--synthetic":
            let p = next(a).split(separator: "x").compactMap { Int($0) }
            guard p.count == 2, p[0] > 0, p[1] > 0 else { fail(2, "usage", "--synthetic wants WxH") }
            o.synthetic = (p[0], p[1])
        case "--list-displays": o.listDisplays = true
        case "--list-windows": o.listWindows = true
        case "--front-own": o.frontOwn = next(a)
        case "--cover-area":
            let p = rect(next(a), a)
            o.coverArea = CGRect(x: p[0], y: p[1], width: p[2], height: p[3])
        case "--cover-own": o.coverOwn = next(a)
        case "--cover-pass": o.coverPass.append(next(a))
        case "--cover-test": o.coverTest = next(a)
        case "--list-cover":
            guard let v = UInt32(next(a)) else { fail(2, "usage", "--list-cover wants a window number") }
            o.listCover = v
        default: fail(2, "usage", "unknown argument \(a)")
        }
    }
    if o.listCover != nil && o.coverArea == nil { fail(2, "usage", "--list-cover needs --cover-area") }
    if !o.listDisplays && !o.listWindows && o.listCover == nil && o.coverTest == nil {
        if o.shm.isEmpty { fail(2, "usage", "--shm is required") }
        if o.fps < 1 || o.fps > 240 { fail(2, "usage", "--fps must be 1...240") }
        if o.slots < 2 || o.slots > 8 { fail(2, "usage", "--slots must be 2...8") }
        if o.window != nil && (o.rect != nil || o.trackWindow != nil) {
            fail(2, "usage", "--window captures the window alone; it takes no --rect or --track-window")
        }
        if let s = o.scale, !(s > 0 && s <= 4) { fail(2, "usage", "--scale must be in (0, 4]") }
        if o.coverArea != nil && o.window == nil && o.trackWindow == nil {
            fail(2, "usage", "--cover-area needs the window it is in (--window or --track-window)")
        }
    }
    return o
}

// MARK: - Displays and windows (CoreGraphics; needs no Screen Recording permission)

func activeDisplays() -> [CGDirectDisplayID] {
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    var n: UInt32 = 0
    CGGetActiveDisplayList(16, &ids, &n)
    return Array(ids.prefix(Int(n)))
}

func displayInfo(_ id: CGDirectDisplayID) -> [String: Any] {
    let b = CGDisplayBounds(id)
    let mode = CGDisplayCopyDisplayMode(id)
    return [
        "id": id, "main": CGDisplayIsMain(id) != 0,
        "x": b.origin.x, "y": b.origin.y, "width": b.width, "height": b.height,
        "pixel_width": mode?.pixelWidth ?? 0, "pixel_height": mode?.pixelHeight ?? 0,
        "refresh_hz": mode?.refreshRate ?? 0,
    ]
}

func windowInfo(_ w: [String: Any]) -> [String: Any]? {
    guard let id = w[kCGWindowNumber as String] as? UInt32,
        let b = w[kCGWindowBounds as String] as? NSDictionary,
        let r = CGRect(dictionaryRepresentation: b as CFDictionary)
    else { return nil }
    return [
        "id": id, "pid": w[kCGWindowOwnerPID as String] as? Int ?? 0,
        "app": w[kCGWindowOwnerName as String] as? String ?? "",
        "title": w[kCGWindowName as String] as? String ?? "",  // empty without Screen Recording
        "layer": w[kCGWindowLayer as String] as? Int ?? 0,
        "on_screen": w[kCGWindowIsOnscreen as String] as? Bool ?? false,
        "x": r.origin.x, "y": r.origin.y, "width": r.width, "height": r.height,
    ]
}

/// One window's bounds in global points (top-left origin) and its state.
func windowBounds(_ id: CGWindowID) -> (CGRect, UInt64) {
    guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]],
        let w = list.first, (w[kCGWindowNumber as String] as? UInt32) == id,
        let b = w[kCGWindowBounds as String] as? NSDictionary,
        let r = CGRect(dictionaryRepresentation: b as CFDictionary)
    else { return (.zero, kWinGone) }
    let on = w[kCGWindowIsOnscreen as String] as? Bool ?? false
    return (r, on ? kWinOnScreen : kWinOffScreen)
}

/// Which windows do not count as over the area: openSkydive's own click-through overlays, that is a window of the
/// app whose bundle id is `bundle` whose title is one of `passes` (the edge ring, the guide ink). A click goes through
/// them. openSkydive's other windows count like any other: its bar and questions take clicks, and its mascot does while
/// the agent rests.
final class OwnOverlays {
    let bundle: String?
    let passes: Set<String>
    private var known: [pid_t: (own: Bool, at: UInt64)] = [:]
    static let keepNS: UInt64 = 1_000_000_000  // a pid's answer is asked again after 1 s (pids are reused)
    init(_ bundle: String?, passes: [String]) {
        self.bundle = bundle
        self.passes = Set(passes)
    }

    func contains(pid: pid_t, name: String) -> Bool {
        guard let bundle = bundle, pid > 0, passes.contains(name) else { return false }
        let now = nowNS()
        if let k = known[pid], now &- k.at < Self.keepNS { return k.own }
        let own = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == bundle
        known[pid] = (own, now)
        return own
    }
}

/// The system's mouse pointer: a window of the WindowServer process at the cursor level. It takes no clicks (a click
/// goes to the window under it), and it is over the area whenever the person leaves the pointer there. All three must
/// hold: the layer was read and is the cursor level, and the owner is WindowServer. A window at that level owned by
/// any other process, or one whose layer or owner cannot be read, counts as over the area.
let kCursorLevel = Int(CGWindowLevelForKey(.cursorWindow))
func isSystemPointer(layer: Int?, ownerIsWindowServer: Bool) -> Bool {
    guard let layer = layer else { return false }
    return layer == kCursorLevel && ownerIsWindowServer
}

/// The Dock's window on macOS 27: transparent, as large as the display and always there, at the Dock's own level; only
/// the bar in it takes clicks. It is left out where the area is clear of the bar (`dockRoom`). All must hold: the owner
/// is the system's Dock, the layer was read and is the Dock's, and the bounds are one display's. Mission Control and
/// Launchpad show at other levels and count, as does any window of another process.
let kDockLevel = Int(CGWindowLevelForKey(.dockWindow))
let kDockEdge: CGFloat = 8  // pt from a side or the bottom of the display
let kHiddenDockEdge: CGFloat = 200  // the same where the Dock hides: it comes out over the windows, and the visible frame
// leaves no room for it. Its largest icons, 128 pt also when magnified, and the bar around them fit in.
func isDockBackdrop(layer: Int?, bounds: CGRect?, ownerIsDock: Bool, area: CGRect, displays: [CGRect],
                    dockRoom: [CGRect]) -> Bool {
    guard let layer = layer, let bounds = bounds, ownerIsDock, layer == kDockLevel, displays.contains(bounds) else {
        return false
    }
    return dockRoom.contains { $0.contains(area) }
}

/// The part of each display that no Dock is or comes over, in global points: the visible frame, and at least kDockEdge
/// from the sides and the bottom (kHiddenDockEdge with a Dock that hides).
func dockRooms() -> [CGRect] {
    let hides = UserDefaults(suiteName: "com.apple.dock")?.bool(forKey: "autohide") ?? true
    let edge = hides ? kHiddenDockEdge : kDockEdge
    let top = NSScreen.screens.first?.frame.maxY ?? 0  // AppKit counts from the bottom of the first screen
    return NSScreen.screens.map { s in
        let v = s.visibleFrame
        let free = CGRect(x: v.minX, y: top - v.maxY, width: v.width, height: v.height)
        let f = CGRect(x: s.frame.minX, y: top - s.frame.maxY, width: s.frame.width, height: s.frame.height)
        let clear = CGRect(x: f.minX + edge, y: f.minY, width: f.width - 2 * edge, height: f.height - edge)
        return free.intersection(clear)
    }
}

/// Whether a pid is a system process: its executable's path (the system gives some through Versions/A), asked again
/// after 1 s (pids are reused).
final class SystemPID {
    static let windowServer = "/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer"
    static let dock = "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock"
    private let paths: Set<String>
    init(_ path: String) { paths = [path, URL(fileURLWithPath: path).resolvingSymlinksInPath().path] }
    private var known: [pid_t: (yes: Bool, at: UInt64)] = [:]
    func contains(_ pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        let now = nowNS()
        if let k = known[pid], now &- k.at < OwnOverlays.keepNS { return k.yes }
        var buf = [CChar](repeating: 0, count: 4096)  // PROC_PIDPATHINFO_MAXSIZE
        let n = proc_pidpath(pid, &buf, UInt32(buf.count))
        let yes = n > 0 && paths.contains(String(cString: buf))
        known[pid] = (yes, now)
        return yes
    }
}

struct CoverRead {
    var state = kCoverClear
    var count: UInt64 = 0
    var window: UInt64 = 0  // the front-most window over the area, 0: none
    var pid: UInt64 = 0
    var over: [[String: Any]] = []  // what counts, for --list-cover
}

/// One window of the list, as the cover read needs it.
struct ListedWindow {
    var id: UInt64
    var pid: pid_t
    var bounds: CGRect?  // nil: could not be read
    var name: String  // empty without Screen Recording
    var layer: Int?  // nil: could not be read
    var info: [String: Any]
}

func listed(_ w: [String: Any]) -> ListedWindow {
    var bounds: CGRect? = nil
    if let b = w[kCGWindowBounds as String] as? NSDictionary { bounds = CGRect(dictionaryRepresentation: b as CFDictionary) }
    var info = windowInfo(w) ?? [:]
    info["alpha"] = w[kCGWindowAlpha as String] as? Double ?? -1
    return ListedWindow(id: UInt64(w[kCGWindowNumber as String] as? UInt32 ?? 0),
                        pid: pid_t(truncatingIfNeeded: w[kCGWindowOwnerPID as String] as? Int ?? 0),
                        bounds: bounds, name: w[kCGWindowName as String] as? String ?? "",
                        layer: w[kCGWindowLayer as String] as? Int, info: info)
}

/// What is over `area` (global points), given the windows in front of the tracked one (front to back), whether that
/// window was on screen around the read, and the displays' bounds. Every window that overlaps the area counts,
/// whatever its alpha or layer, and so does one whose bounds cannot be read; `passes` says which do not (openSkydive's
/// click-through overlays, the system pointer and the Dock's backdrop).
func coverIn(_ windows: [ListedWindow], area: CGRect, onScreen: Bool, displays: [CGRect],
             passes: (ListedWindow) -> Bool, detail: Bool = false) -> CoverRead {
    var read = CoverRead()
    for w in windows {
        if passes(w) { continue }
        if let r = w.bounds {
            let i = r.intersection(area)
            if i.isNull || i.width <= 0 || i.height <= 0 { continue }
        }
        read.count += 1
        if read.window == 0 {
            read.window = w.id
            read.pid = UInt64(max(0, w.pid))
        }
        if detail { read.over.append(w.info) }
    }
    if read.count > 0 { read.state = kCoverCovered }
    if !displays.contains(where: { $0.contains(area) }) { read.state = kCoverOffDisplay }
    // The list of windows in front of one that is not on screen (minimized, hidden, closed) says nothing about
    // the area: never "nothing over it".
    if !onScreen { read.state = kCoverNoWindow }
    return read
}

/// The windows in front of `id` that overlap `area`, read from the system now; nil when the list cannot be read.
func coverOf(_ id: CGWindowID, area: CGRect, own: OwnOverlays, server: SystemPID, dock: SystemPID,
             detail: Bool = false) -> CoverRead? {
    let before = windowBounds(id).1
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], id) as? [[String: Any]] else {
        return nil
    }
    let after = windowBounds(id).1
    let displays = activeDisplays().map { CGDisplayBounds($0) }, rooms = dockRooms()
    return coverIn(list.map(listed), area: area, onScreen: before == kWinOnScreen && after == kWinOnScreen,
                   displays: displays,
                   passes: { own.contains(pid: $0.pid, name: $0.name)
                       || isSystemPointer(layer: $0.layer, ownerIsWindowServer: server.contains($0.pid))
                       || isDockBackdrop(layer: $0.layer, bounds: $0.bounds, ownerIsDock: dock.contains($0.pid),
                                         area: area, displays: displays, dockRoom: rooms) },
                   detail: detail)
}

/// --cover-test FILE: coverIn on a made-up desktop (tests). The file holds {"area": [x, y, w, h], "on_screen": bool,
/// "displays": [[x, y, w, h]], "windows": [{"id", "pid", "bounds": [x, y, w, h] or null, "name", "own": bool,
/// "layer": int (absent: unread; "cursor": the cursor level; "dock": the Dock's), "window_server": bool, "dock": bool}],
/// "dock_room": [[x, y, w, h]]}; a window passes when it is "own" and its name is a --cover-pass title, or when it is the
/// system pointer (isSystemPointer) or the Dock's backdrop (isDockBackdrop).
func coverTest(_ path: String, passes: [String]) -> Never {
    func rect(_ v: Any?) -> CGRect? {
        guard let a = v as? [Double], a.count == 4 else { return nil }
        return CGRect(x: a[0], y: a[1], width: a[2], height: a[3])
    }
    guard let data = FileManager.default.contents(atPath: path),
          let doc = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let area = rect(doc["area"]), let ws = doc["windows"] as? [[String: Any]]
    else { fail(2, "usage", "--cover-test wants a JSON desktop") }
    var own: Set<UInt64> = [], server: Set<UInt64> = [], dock: Set<UInt64> = []
    let windows = ws.map { w -> ListedWindow in
        let id = UInt64(w["id"] as? Int ?? 0)
        if w["own"] as? Bool ?? false { own.insert(id) }
        if w["window_server"] as? Bool ?? false { server.insert(id) }
        if w["dock"] as? Bool ?? false { dock.insert(id) }
        let levels = ["cursor": kCursorLevel, "dock": kDockLevel]
        let layer = (w["layer"] as? String).flatMap { levels[$0] } ?? w["layer"] as? Int
        return ListedWindow(id: id, pid: pid_t(w["pid"] as? Int ?? 0), bounds: rect(w["bounds"]),
                            name: w["name"] as? String ?? "", layer: layer, info: ["id": id])
    }
    let names = Set(passes)
    let displays = (doc["displays"] as? [Any] ?? []).compactMap(rect)
    let rooms = (doc["dock_room"] as? [Any] ?? []).compactMap(rect)
    let c = coverIn(windows, area: area, onScreen: doc["on_screen"] as? Bool ?? true,
                    displays: displays,
                    passes: { own.contains($0.id) && names.contains($0.name)
                        || isSystemPointer(layer: $0.layer, ownerIsWindowServer: server.contains($0.id))
                        || isDockBackdrop(layer: $0.layer, bounds: $0.bounds, ownerIsDock: dock.contains($0.id),
                                          area: area, displays: displays, dockRoom: rooms) },
                    detail: true)
    printJSON(["state": c.state, "count": c.count, "window": c.window, "pid": c.pid, "over": c.over])
}

func resolveDisplay(_ o: Options, around: CGRect?) -> CGDirectDisplayID {
    let ids = activeDisplays()
    if o.display == "main" {
        if let r = around {  // the display that holds the centre of the region or window
            let c = CGPoint(x: r.midX, y: r.midY)
            if let id = ids.first(where: { CGDisplayBounds($0).contains(c) }) { return id }
        }
        return CGMainDisplayID()
    }
    guard let v = UInt32(o.display), ids.contains(v) else {
        fail(2, "usage", "unknown display \(o.display); active: \(ids)")
    }
    return v
}

// MARK: - Shared memory frame slots

final class FrameSlots {
    let base: UnsafeMutableRawPointer
    let size: Int
    let name: String
    let width: Int, height: Int, bytesPerRow: Int, slots: Int, slotOffset: Int, slotStride: Int
    private var seq: UInt64 = 0
    private var notifyFD: Int32 = -1
    private let windowLock = NSLock()
    private var window: (CGRect, UInt64) = (.zero, kWinNone)

    init(name: String, width: Int, height: Int, slots: Int, displayID: UInt32, region: CGRect,
         scaleX: Double, scaleY: Double, windowID: UInt32, mode: UInt32)
    {
        self.name = name
        self.width = width
        self.height = height
        self.bytesPerRow = width * 4
        self.slots = slots
        self.slotOffset = kPage
        self.slotStride = (bytesPerRow * height + kPage - 1) / kPage * kPage
        self.size = slotOffset + slotStride * slots
        precondition(kSlotTable + kSlotMetaSize * slots <= slotOffset)

        let fd = name.withCString { osd_shm_open($0, O_CREAT | O_EXCL | O_RDWR, 0o600) }
        if fd < 0 { fail(5, "shm", "shm_open(\(name)) failed: \(String(cString: strerror(errno)))") }
        if ftruncate(fd, off_t(size)) != 0 {
            shm_unlink(name)
            fail(5, "shm", "ftruncate failed: \(String(cString: strerror(errno)))")
        }
        guard let p = mmap(nil, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), p != MAP_FAILED else {
            shm_unlink(name)
            fail(5, "shm", "mmap failed: \(String(cString: strerror(errno)))")
        }
        close(fd)
        base = p
        memset(base, 0, kPage)
        put32(H.magic, kMagic)
        put32(H.version, kVersion)
        put32(H.width, UInt32(width))
        put32(H.height, UInt32(height))
        put32(H.bytesPerRow, UInt32(bytesPerRow))
        put32(H.pixelFormat, kFourCC_BGRA)
        put32(H.slotCount, UInt32(slots))
        put32(H.displayID, displayID)
        put64(H.slotOffset, UInt64(slotOffset))
        put64(H.slotStride, UInt64(slotStride))
        putF(H.regionX, region.origin.x)
        putF(H.regionY, region.origin.y)
        putF(H.regionW, region.width)
        putF(H.regionH, region.height)
        putF(H.scaleX, scaleX)
        putF(H.scaleY, scaleY)
        put32(H.helperPID, UInt32(getpid()))
        put32(H.windowID, windowID)
        put32(H.mode, mode)
        osd_fence()
    }

    func put32(_ off: Int, _ v: UInt32) { base.storeBytes(of: v.littleEndian, toByteOffset: off, as: UInt32.self) }
    func put64(_ off: Int, _ v: UInt64) { base.storeBytes(of: v.littleEndian, toByteOffset: off, as: UInt64.self) }
    func get64(_ off: Int) -> UInt64 { UInt64(littleEndian: base.load(fromByteOffset: off, as: UInt64.self)) }
    func putF(_ off: Int, _ v: Double) { put64(off, v.bitPattern) }

    func startNotifying() {
        notifyFD = STDOUT_FILENO
        let flags = fcntl(notifyFD, F_GETFL)
        _ = fcntl(notifyFD, F_SETFL, flags | O_NONBLOCK)
    }

    /// The tracked window's latest bounds: kept for the next frame and written to the header now.
    func setWindow(_ r: CGRect, _ state: UInt64) {
        windowLock.lock()
        window = (r, state)
        let g = get64(H.windowSeq)
        put64(H.windowSeq, g &+ 1)  // odd: being written
        osd_fence()
        putF(H.winX, r.origin.x)
        putF(H.winY, r.origin.y)
        putF(H.winW, r.width)
        putF(H.winH, r.height)
        put64(H.winState, state)
        put64(H.winCheckedNS, nowNS())
        osd_fence()
        put64(H.windowSeq, g &+ 2)
        windowLock.unlock()
    }

    /// Publish one frame. `fill` writes `height` rows of `bytesPerRow` bytes into the slot.
    /// Called from one serial queue only.
    func publish(displayNS: UInt64, arrivalNS: UInt64, ptsNS: UInt64, framesSeen: UInt64,
                 fill: (UnsafeMutableRawPointer) -> Void)
    {
        windowLock.lock()
        let (wr, ws) = window
        windowLock.unlock()
        seq &+= 1
        unpublished = false
        let slot = Int((seq - 1) % UInt64(slots))
        let meta = kSlotTable + slot * kSlotMetaSize
        let gen = get64(meta + S.gen)
        put64(meta + S.gen, gen &+ 1)  // odd: slot is being written
        osd_fence()
        fill(base + slotOffset + slot * slotStride)
        put64(meta + S.seq, seq)
        put64(meta + S.displayNS, displayNS)
        put64(meta + S.arrivalNS, arrivalNS)
        put64(meta + S.ptsNS, ptsNS)
        putF(meta + S.winX, wr.origin.x)
        putF(meta + S.winY, wr.origin.y)
        putF(meta + S.winW, wr.width)
        putF(meta + S.winH, wr.height)
        put64(meta + S.winState, ws)
        put64(meta + S.publishNS, nowNS())
        osd_fence()
        put64(meta + S.gen, gen &+ 2)  // even: slot is stable
        put64(H.framesSeen, framesSeen)
        osd_fence()
        put64(H.latestSeq, seq)
        if notifyFD >= 0 {
            var s = seq.littleEndian
            let n = write(notifyFD, &s, 8)
            if n < 0 && errno == EPIPE { terminate(0) }  // reader is gone
            // EAGAIN: the reader is not draining; dropping the wake-up is fine.
        }
    }

    private var idle: UInt64 = 0
    // A callback came whose frame was not published (no pixels, a status other than complete or idle, a sample
    // that could not be read): what is on screen is no longer known to be frame `seq`, so no callback vouches for it
    // (confirmedSeq 0) until the next frame is published.
    private var unpublished = false

    /// Record one complete or idle callback: the screen matched frame `latestSeq` at `atNS`.
    /// Called from the capture queue only, after a complete frame's publish.
    func confirm(atNS: UInt64, isIdle: Bool) {
        if isIdle { idle &+= 1 }
        let g = get64(H.confirmSeq)
        put64(H.confirmSeq, g &+ 1)  // odd: being written
        osd_fence()
        put64(H.confirmedSeq, unpublished ? 0 : seq)
        put64(H.confirmedNS, atNS)
        put64(H.idleCount, idle)
        osd_fence()
        put64(H.confirmSeq, g &+ 2)
    }

    /// The app in front as last read: its pid (0: none) and whether it is openSkydive's own bar. One writer (the
    /// front-app queue).
    func setFront(pid: UInt64, own: Bool, atNS: UInt64) {
        let g = get64(H.frontSeq)
        put64(H.frontSeq, g &+ 1)  // odd: being written
        osd_fence()
        put64(H.frontPID, pid)
        put64(H.frontNS, atNS)
        put64(H.frontFlags, own ? 1 : 0)
        osd_fence()
        put64(H.frontSeq, g &+ 2)
    }

    /// The latest read of the windows over the area. One writer (the cover queue).
    func setCover(_ c: CoverRead, atNS: UInt64) {
        let g = get64(H.coverSeq)
        put64(H.coverSeq, g &+ 1)  // odd: being written
        osd_fence()
        put64(H.coverState, c.state)
        put64(H.coverNS, atNS)
        put64(H.coverCount, c.count)
        put64(H.coverWindow, c.window)
        put64(H.coverPID, c.pid)
        osd_fence()
        put64(H.coverSeq, g &+ 2)
    }

    /// A callback whose frame was not published: confirmations vouch for nothing until the next publish.
    func dropped(atNS: UInt64) {
        unpublished = true
        confirm(atNS: atNS, isIdle: false)
    }

    func unlink() { shm_unlink(name) }
}

// MARK: - Lifecycle

var slotRef: FrameSlots? = nil
var keep: [AnyObject] = []  // stream, output, timers, signal sources

func terminate(_ code: Int32) -> Never {
    slotRef?.unlink()
    exit(code)
}

func installExitWatchers() {
    signal(SIGPIPE, SIG_IGN)
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        src.setEventHandler { terminate(0) }
        src.resume()
        keep.append(src)
    }
    // The parent never writes to stdin; EOF means it closed the pipe or died.
    Thread.detachNewThread {
        var buf = [UInt8](repeating: 0, count: 256)
        while read(STDIN_FILENO, &buf, buf.count) > 0 {}
        terminate(0)
    }
}

func announceReady(_ slot: FrameSlots, extra: [String: Any]) {
    var obj: [String: Any] = [
        "ready": true, "shm": slot.name, "size": slot.size, "width": slot.width, "height": slot.height,
        "pid": Int(getpid()),
    ]
    for (k, v) in extra { obj[k] = v }
    if let own = opts.frontOwn { trackFront(slot, own: own) }
    var line = try! JSONSerialization.data(withJSONObject: obj)
    line.append(0x0A)
    line.withUnsafeBytes { p in _ = write(STDOUT_FILENO, p.baseAddress, p.count) }
    slot.startNotifying()
}

/// Launch Services' own answer to "which app is in front", the one `lsappinfo front` prints (private calls,
/// looked up at run time), or nil where they are not there: the app in front is then not published at all.
final class LaunchServicesFront {
    typealias Front = @convention(c) (Int32) -> Unmanaged<CFTypeRef>?
    typealias Info = @convention(c) (Int32, CFTypeRef, CFString) -> Unmanaged<CFTypeRef>?
    let front: Front, info: Info, pidKey: CFString
    static let session: Int32 = -2  // kLSDefaultSessionID

    init?() {
        guard let h = dlopen("/System/Library/Frameworks/CoreServices.framework/CoreServices", RTLD_NOW),
              let f = dlsym(h, "_LSCopyFrontApplication"), let i = dlsym(h, "_LSCopyApplicationInformationItem"),
              let k = dlsym(h, "_kLSPIDKey") else { return nil }
        front = unsafeBitCast(f, to: Front.self)
        info = unsafeBitCast(i, to: Info.self)
        pidKey = k.assumingMemoryBound(to: CFString.self).pointee
    }

    /// The pid and bundle id in front now, or nil when there is no answer (no app in front included: then the
    /// reader asks the system itself rather than take "none" from here).
    func read() -> (pid: UInt64, bundle: String?)? {
        guard let asn = front(Self.session)?.takeRetainedValue() else { return nil }
        guard let pid = info(Self.session, asn, pidKey)?.takeRetainedValue() as? NSNumber else { return nil }
        let bundle = info(Self.session, asn, "CFBundleIdentifier" as CFString)?.takeRetainedValue() as? String
        return (UInt64(max(0, pid.int64Value)), bundle)
    }
}

/// Publish the app in front every 10 ms, each time read anew from Launch Services (no cached value is ever
/// stamped again): a reader that finds the stamp older than it allows knows the helper stopped reading it.
/// A read that fails publishes nothing, so the stamp ages and the reader asks the system itself.
func trackFront(_ slot: FrameSlots, own: String) {
    guard let ls = LaunchServicesFront() else {
        FileHandle.standardError.write("openskydive-screen-stream: Launch Services front app calls not found\n".data(using: .utf8)!)
        return
    }
    let q = DispatchQueue(label: "front-app")
    let t = DispatchSource.makeTimerSource(queue: q)
    t.schedule(deadline: .now(), repeating: .milliseconds(10))
    t.setEventHandler {
        let at = nowNS()  // before the read: the answer is at least this new
        guard let now = ls.read() else { return }
        slot.setFront(pid: now.pid, own: now.bundle == own, atNS: at)
    }
    t.resume()
    keep.append(t)
}

/// Poll the window's bounds 20 times a second (and once now).
func trackWindow(_ id: CGWindowID, _ slot: FrameSlots) {
    let (r, s) = windowBounds(id)
    slot.setWindow(r, s)
    let q = DispatchQueue(label: "screen-stream.window", qos: .userInitiated)
    let t = DispatchSource.makeTimerSource(queue: q)
    t.schedule(deadline: .now() + .milliseconds(50), repeating: .milliseconds(50), leeway: .milliseconds(5))
    t.setEventHandler {
        let (r, s) = windowBounds(id)
        slot.setWindow(r, s)
    }
    t.resume()
    keep.append(t)
}

/// Publish the windows over the area every 10 ms (and once now), each time read anew; a read that fails publishes
/// nothing, so the stamp ages and the reader asks the system itself.
func trackCover(_ id: CGWindowID, _ slot: FrameSlots, area: CGRect, own: String?, passes: [String]) {
    let apps = OwnOverlays(own, passes: passes), server = SystemPID(SystemPID.windowServer), dock = SystemPID(SystemPID.dock)
    let q = DispatchQueue(label: "screen-stream.cover", qos: .userInitiated)
    func read() {
        let at = nowNS()  // before the read: the answer is at least this new
        if let c = coverOf(id, area: area, own: apps, server: server, dock: dock) { slot.setCover(c, atNS: at) }
    }
    q.sync { read() }
    let t = DispatchSource.makeTimerSource(queue: q)
    t.schedule(deadline: .now() + .milliseconds(10), repeating: .milliseconds(10), leeway: .milliseconds(2))
    t.setEventHandler { read() }
    t.resume()
    keep.append(t)
}

// MARK: - ScreenCaptureKit stream

// QA only: OSD_SCREEN_STREAM_SLOW_MS makes every callback that long, to check what a backed-up stream confirms.
let slowNS: UInt64 = UInt64(getenv("OSD_SCREEN_STREAM_SLOW_MS").flatMap { Double(String(cString: $0)) }.map { $0 * 1e6 } ?? 0)

final class Output: NSObject, SCStreamOutput, SCStreamDelegate {
    let slot: FrameSlots
    var seen: UInt64 = 0
    init(slot: FrameSlots) { self.slot = slot }

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen else { return }
        if slowNS > 0 { usleep(useconds_t(slowNS / 1000)) }  // QA only: a slow reader, so ScreenCaptureKit backs up
        var handled = false  // published, or an idle callback: anything else voids the confirmation (`dropped`)
        defer { if !handled { slot.dropped(atNS: nowNS()) } }
        guard sb.isValid,
            let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
            let info = arr.first,
            let raw = info[.status] as? Int, let status = SCFrameStatus(rawValue: raw)
        else { return }
        let arrivalNS = nowNS()
        if status == .idle {  // no new pixels: the last frame is still what is on screen
            slot.confirm(atNS: arrivalNS, isIdle: true)
            handled = true
            return
        }
        guard status == .complete, let pb = sb.imageBuffer else { return }
        seen &+= 1
        let displayNS = (info[.displayTime] as? UInt64).map(machToNS) ?? 0
        let pts = CMSampleBufferGetPresentationTimeStamp(sb)
        let ptsNS = pts.isValid ? UInt64(CMTimeConvertScale(pts, timescale: 1_000_000_000, method: .default).value) : 0
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        guard let src = CVPixelBufferGetBaseAddress(pb) else { return }
        let srcBPR = CVPixelBufferGetBytesPerRow(pb)
        let rows = min(CVPixelBufferGetHeight(pb), slot.height)
        let rowBytes = min(CVPixelBufferGetWidth(pb), slot.width) * 4
        let dstBPR = slot.bytesPerRow
        slot.publish(displayNS: displayNS, arrivalNS: arrivalNS, ptsNS: ptsNS, framesSeen: seen) { dst in
            if srcBPR == dstBPR && rowBytes == dstBPR && rows == slot.height {
                memcpy(dst, src, rows * dstBPR)
            } else {
                if rows < slot.height || rowBytes < dstBPR { memset(dst, 0, slot.height * dstBPR) }
                for r in 0..<rows { memcpy(dst + r * dstBPR, src + r * srcBPR, rowBytes) }
            }
        }
        slot.confirm(atNS: arrivalNS, isIdle: false)
        handled = true
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        fail(4, "stream", "stream stopped: \(error.localizedDescription)")
    }
}

/// What the user must allow: the app bundle when running from one, else the resolved executable.
func grantTarget() -> String {
    let b = Bundle.main.bundleURL.resolvingSymlinksInPath()
    if b.pathExtension == "app" { return "\(b.path) (\(Bundle.main.bundleIdentifier ?? "?"))" }
    return URL(fileURLWithPath: Bundle.main.executablePath ?? CommandLine.arguments[0]).resolvingSymlinksInPath().path
}

func permissionFailure(_ what: String, _ error: Error) -> Never {
    // Adds this app to System Settings > Privacy & Security > Screen Recording (and shows the
    // system prompt the first time). The user grants it there; nothing here can.
    _ = CGRequestScreenCaptureAccess()
    fail(3, "permission",
         "\(what) (\(error.localizedDescription)). Grant Screen Recording to \(grantTarget()) in System Settings > Privacy & Security > Screen & System Audio Recording, then retry.")
}

func runCapture(_ o: Options) async {
    // Window filters need CoreGraphics' connection set up first (else CGS_REQUIRE_INIT aborts); any CG
    // display call does it, which the region path makes anyway.
    _ = CGMainDisplayID()
    let content: SCShareableContent
    do {
        content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: o.window == nil)
    } catch {
        permissionFailure("ScreenCaptureKit refused", error)
    }
    let filter: SCContentFilter
    var region: CGRect
    var sourceRect: CGRect? = nil
    var displayID: CGDirectDisplayID = 0
    var windowID: UInt32 = 0
    var mode: UInt32 = 0
    if let id = o.window {
        guard let w = content.windows.first(where: { $0.windowID == id }) else {
            fail(2, "window", "window \(id) is not offered for capture (closed, or not a normal window)")
        }
        filter = SCContentFilter(desktopIndependentWindow: w)
        region = w.frame  // global points, top-left origin
        displayID = resolveDisplay(o, around: region)
        windowID = id
        mode = 1
    } else {
        displayID = resolveDisplay(o, around: o.rect)
        guard let display = content.displays.first(where: { $0.displayID == displayID }) else {
            fail(2, "usage", "display \(displayID) not offered by ScreenCaptureKit")
        }
        let bounds = CGDisplayBounds(displayID)  // global points, top-left origin
        region = bounds
        if let r = o.rect {
            region = r.intersection(bounds)
            if region.isNull || region.width < 1 || region.height < 1 {
                fail(2, "usage", "rect \(r) is not inside display \(displayID) \(bounds)")
            }
            sourceRect = CGRect(x: region.minX - bounds.minX, y: region.minY - bounds.minY,
                                width: region.width, height: region.height)
        }
        filter = SCContentFilter(display: display, excludingWindows: [])
        windowID = o.trackWindow ?? 0
    }
    let scale = o.scale ?? Double(filter.pointPixelScale)
    let w = max(1, Int((region.width * scale).rounded()))
    let h = max(1, Int((region.height * scale).rounded()))

    let cfg = SCStreamConfiguration()
    cfg.width = w
    cfg.height = h
    if let s = sourceRect { cfg.sourceRect = s }
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(o.fps))
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.showsCursor = o.cursor
    cfg.queueDepth = 3
    cfg.capturesAudio = false
    if mode == 1 { cfg.scalesToFit = true }

    let slot = FrameSlots(name: o.shm, width: w, height: h, slots: o.slots, displayID: displayID,
                          region: region, scaleX: Double(w) / region.width, scaleY: Double(h) / region.height,
                          windowID: windowID, mode: mode)
    slotRef = slot
    if windowID != 0 { trackWindow(windowID, slot) }
    if windowID != 0, let area = o.coverArea { trackCover(windowID, slot, area: area, own: o.coverOwn, passes: o.coverPass) }
    let out = Output(slot: slot)
    let stream = SCStream(filter: filter, configuration: cfg, delegate: out)
    let q = DispatchQueue(label: "screen-stream.capture", qos: .userInteractive)
    do {
        try stream.addStreamOutput(out, type: .screen, sampleHandlerQueue: q)
        try await stream.startCapture()
    } catch {
        permissionFailure("startCapture failed", error)
    }
    keep.append(stream)
    keep.append(out)
    announceReady(slot, extra: ["display": displayID, "fps": o.fps, "source": "screencapturekit",
                                "mode": mode == 1 ? "window" : "region", "window": windowID])
}

// Synthetic source: same slots and protocol, frames filled with the low byte of the sequence number.
func runSynthetic(_ o: Options, _ w: Int, _ h: Int) {
    let region = o.rect ?? CGRect(x: 0, y: 0, width: w, height: h)
    let slot = FrameSlots(name: o.shm, width: w, height: h, slots: o.slots, displayID: 0,
                          region: region, scaleX: Double(w) / region.width, scaleY: Double(h) / region.height,
                          windowID: o.trackWindow ?? 0, mode: 0)
    slotRef = slot
    if let id = o.trackWindow { trackWindow(id, slot) }
    if let id = o.trackWindow, let area = o.coverArea { trackCover(id, slot, area: area, own: o.coverOwn, passes: o.coverPass) }
    let q = DispatchQueue(label: "screen-stream.synthetic", qos: .userInteractive)
    let timer = DispatchSource.makeTimerSource(flags: .strict, queue: q)
    var n: UInt64 = 0
    timer.schedule(deadline: .now(), repeating: .nanoseconds(1_000_000_000 / o.fps), leeway: .nanoseconds(0))
    timer.setEventHandler {
        n &+= 1
        let v = Int32(n & 0xFF)
        let t = nowNS()
        slot.publish(displayNS: t, arrivalNS: t, ptsNS: t, framesSeen: n) { dst in memset(dst, v, slot.bytesPerRow * slot.height) }
        slot.confirm(atNS: t, isIdle: false)
    }
    announceReady(slot, extra: ["display": 0, "fps": o.fps, "source": "synthetic", "mode": "region",
                                "window": o.trackWindow ?? 0])
    timer.resume()
    keep.append(timer)
}

// MARK: - Main

/// Re-run this executable as its own responsible process and wait for it. Screen Recording is
/// then checked against this app's own signature, whatever launched it. The child inherits
/// stdin/stdout/stderr, so the protocol is unchanged.
func relaunchDisclaimed() -> Never {
    var attr: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attr)
    _ = responsibility_spawnattrs_setdisclaim(&attr, 1)
    let exe = Bundle.main.executablePath ?? CommandLine.arguments[0]
    var env = ProcessInfo.processInfo.environment
    env["OSD_SCREEN_STREAM_DISCLAIMED"] = "1"
    let argv = ([exe] + CommandLine.arguments.dropFirst()).map { strdup($0) } + [nil]
    let envp = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
    var child: pid_t = 0
    let rc = posix_spawn(&child, exe, nil, &attr, argv, envp)
    if rc != 0 { fail(5, "spawn", "posix_spawn failed: \(String(cString: strerror(rc)))") }
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: .global())
        src.setEventHandler { kill(child, sig) }
        src.resume()
        keep.append(src)
    }
    var status: Int32 = 0
    while waitpid(child, &status, 0) < 0 && errno == EINTR {}
    exit((status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f))
}

func printJSON(_ obj: Any) -> Never {
    let d = try! JSONSerialization.data(withJSONObject: obj)
    FileHandle.standardOutput.write(d)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    exit(0)
}

let opts = parseArgs()
if opts.listDisplays { printJSON(activeDisplays().map(displayInfo)) }
if opts.listWindows {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
    printJSON(list.compactMap(windowInfo))
}
if let path = opts.coverTest { coverTest(path, passes: opts.coverPass) }
if let id = opts.listCover, let area = opts.coverArea {
    guard let c = coverOf(id, area: area, own: OwnOverlays(opts.coverOwn, passes: opts.coverPass),
                          server: SystemPID(SystemPID.windowServer), dock: SystemPID(SystemPID.dock), detail: true) else {
        fail(5, "system", "the window list could not be read")
    }
    printJSON(["state": c.state, "count": c.count, "window": c.window, "pid": c.pid, "over": c.over])
}
if opts.synthetic == nil && getenv("OSD_SCREEN_STREAM_DISCLAIMED") == nil { relaunchDisclaimed() }
installExitWatchers()
if let (w, h) = opts.synthetic {
    runSynthetic(opts, w, h)
} else {
    Task { await runCapture(opts) }
}
dispatchMain()
