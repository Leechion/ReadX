"""The ids the command-app readers (runs_commands_mac.py, _linux.py, _windows.py) know by heart, and why each has to be.

An app counts by what it does or declares (runs_commands.py). This is what neither can tell. Each entry only makes
openSkydive ask more. A name that belongs to no app the reader found is asked about too, but an app it found with no
sign is an ordinary one: one that runs its input inside its own window, and is missing here, is not asked about. Keep
them here, each with its reason.
"""

from .runs_commands import chord, names

# --- all three

# What VS Code and the editors made from it, and JetBrains' ones, open their terminal pane with. An app says nowhere
# which shortcut that is, and one step may open the pane and type into it.
PANE_KEYS = frozenset(map(chord, ("ctrl+`", "ctrl+shift+`", "alt+f12")))

# --- macOS

# They run AppleScript and shell lines inside their own process: no session appears under them, and their Info.plist
# declares document types only. Missing here, they would count as ordinary apps.
MAC_RUNS_SCRIPTS = frozenset({"com.apple.scripteditor2", "com.apple.automator"})
# Spotlight opens apps. The same step may open a terminal there and type into it, before anything is read again. A
# shortcut belongs to the system, not to an app, so there is no app to look at.
MAC_RUN_KEYS = frozenset({chord("cmd+space")}) | PANE_KEYS
# What the same step types after one of these goes to an app its code does not name. They are the system's (Cmd+Tab,
# spaces, Mission Control, the Dock) or leave another app in front (hide, quit), so no app can be asked for them.
MAC_SWITCH_KEYS = frozenset(map(chord, (
    "cmd+tab", "cmd+shift+tab", "cmd+`", "cmd+h", "cmd+option+h", "cmd+q", "cmd+m", "ctrl+up", "ctrl+down",
    "ctrl+left", "ctrl+right", "ctrl+f2", "ctrl+f3", "ctrl+f4", "ctrl+f8", "f3", "f4", "f11", "cmd+option+esc",
    "cmd+o", "cmd+down", "cmd+option+o", "cmd+option+down",  # Finder: opens what is selected, an app too
    *(f"ctrl+{n}" for n in range(1, 10)))))

# --- Linux

# These give out terminal devices too, but show no window: a session under them (an ssh login, a detached tmux) says
# nothing about an app on the desktop. The sign is there and means something else, so they are named to leave it out.
LINUX_SERVERS = frozenset({
    "systemd", "init", "(sd-pam)", "sshd", "sshd-session", "sshd-auth", "dropbear", "mosh-server", "login", "agetty",
    "su", "sudo", "sudo-rs", "doas", "run0", "script", "tmux", "screen", "zellij", "dtach", "abduco",
    "containerd-shim", "containerd-shim-runc-v2", "conmon", "dockerd"})
# Run dialogs and launchers. They start a typed line without a terminal and have no category of their own; the desktop
# shells among them (gnome-shell, plasmashell) are also the panel and the desktop.
LINUX_LAUNCHERS = frozenset({
    "gnome-shell", "krunner", "plasmashell", "rofi", "dmenu", "dmenu_run", "wmenu", "bemenu", "bemenu-run", "wofi",
    "fuzzel", "tofi", "walker", "anyrun", "ulauncher", "albert", "kupfer", "synapse", "gmrun", "xfce4-appfinder",
    "xfrun4", "lxqt-runner", "lxpanel", "cinnamon", "mate-panel", "budgie-panel", "budgie-run-dialog",
    "cosmic-launcher"})
# After one of these the same step may type into a run dialog, a terminal, or a search that opens either. Desktops
# differ and people change them; these are the usual ones (GNOME, KDE, Cinnamon, Xfce, COSMIC, i3 and sway). One that
# is missing is missed only within the step that presses it: the next step reads the app in front again.
LINUX_RUN_KEYS = frozenset(map(chord, (
    "alt+f2", "ctrl+alt+t", "super", "super+space", "alt+space", "alt+f1", "super+a", "super+s", "super+r", "super+d",
    "super+t", "super+return", "super+enter"))) | PANE_KEYS
# As MAC_SWITCH_KEYS: the usual ones for windows and workspaces, and those that close the window in front.
LINUX_SWITCH_KEYS = frozenset(map(chord, (
    "alt+tab", "alt+shift+tab", "super+tab", "super+shift+tab", "ctrl+alt+tab", "alt+esc", "alt+`", "super+`",
    "alt+f4", "ctrl+q", "ctrl+w", "super+h", "super+up", "super+down", "super+page_up", "super+page_down",
    "super+pageup", "super+pagedown", "ctrl+o", "alt+down",  # the last two: Files opens what is selected
    *(f"ctrl+alt+{way}" for way in ("left", "right", "up", "down")),
    *(f"super+{n}" for n in range(0, 10)))))
# "The terminal", whichever it is: commands that start it, with no desktop entry that says so.
LINUX_ALIASES = frozenset({"x-terminal-emulator", "xdg-terminal-exec", "sensible-terminal"})

# --- Windows

# The programs that hold a console for another one. They are how a session is found, so nothing finds them.
WINDOWS_CONSOLE_HOSTS = frozenset({"conhost", "openconsole"})
# The class of a window is what it says it is. The last three (Git Bash, PuTTY, ConEmu) draw a terminal themselves over
# a hidden console or a connection, which leaves no other sign.
WINDOWS_TERMINAL_WINDOWS = frozenset({"consolewindowclass", "pseudoconsolewindow", "cascadia_hosting_window_class",
                                      "mintty", "putty", "virtualconsoleclass"})
# Run is a dialog of Explorer's, and all of Explorer's dialogs have this class: it cannot be told from the others.
WINDOWS_DIALOG = "#32770"
# Windows has no "this is a terminal" for a closed app to declare, and naming one may open it. PowerShell ISE runs its
# input in its own process, and Run is no program at all. First the files, then the names Windows shows for them.
WINDOWS_ALWAYS = names(
    ("cmd", "powershell", "pwsh", "powershell_ise", "wt", "WindowsTerminal", "conhost", "OpenConsole", "wsl", "bash",
     "ubuntu", "debian", "kali-linux", "git-bash", "mintty", "putty", "ConEmu", "ConEmu64", "alacritty", "wezterm-gui",
     "tabby", "hyper", "MobaXterm"),
    ("Command Prompt", "命令提示符", "Windows PowerShell", "Windows PowerShell (x86)", "PowerShell", "PowerShell 7",
     "PowerShell 7 (x64)", "Windows PowerShell ISE", "Windows PowerShell ISE (x86)", "Terminal", "Windows Terminal",
     "终端", "Windows 终端", "Run", "运行", "Git Bash"))
# Explorer's address bar, Start and the search box start a typed line without a console. Files, then shown names.
WINDOWS_LAUNCHERS = names(("explorer", "SearchHost", "SearchApp", "SearchUI", "StartMenuExperienceHost",
                           "PowerToys.PowerLauncher", "Microsoft.CmdPal.UI"))
WINDOWS_LAUNCHER_NAMES = WINDOWS_LAUNCHERS | names(
    ("File Explorer", "Windows Explorer", "文件资源管理器", "Windows 资源管理器", "Search", "Windows Search", "搜索",
     "Start", "Start Menu", "开始", "PowerToys Run", "PowerToys.Run", "Command Palette", "PowerToys Command Palette"))
# Run, the menu with Terminal in it, Start and Search (which take what is typed next), and the drop-down Terminal.
WINDOWS_RUN_KEYS = PANE_KEYS | frozenset(
    chord(key) for key in ("win+r", "win+x", "win", "ctrl+esc", "win+s", "win+q", "win+`"))
# As MAC_SWITCH_KEYS. Win with a number starts or shows what the taskbar holds there.
WINDOWS_SWITCH_KEYS = frozenset(map(chord, (
    "alt+tab", "alt+shift+tab", "win+tab", "ctrl+alt+tab", "alt+esc", "alt+shift+esc", "alt+f4", "ctrl+w", "win+d",
    "win+m", "win+t", "win+b", "win+down", "win+home", "win+ctrl+left", "win+ctrl+right",
    *(f"win+{n}" for n in range(0, 10)))))
# Developer tools with a terminal pane. macOS and Linux apps declare that they are one; Windows ones do not. One that
# is missing is missed only within the step that opens its pane by a click or a palette: with a pane open it is found.
WINDOWS_HOSTS = names(
    ("Code", "Code - Insiders", "VSCodium", "Cursor", "Windsurf", "Zed", "devenv", "idea64", "pycharm64", "webstorm64",
     "goland64", "clion64", "rider64", "phpstorm64", "rubymine64", "rustrover64", "datagrip64", "studio64", "eclipse"),
    ("Visual Studio Code", "Visual Studio Code - Insiders", "Visual Studio", "Visual Studio 2022", "IntelliJ IDEA",
     "PyCharm", "WebStorm", "GoLand", "CLion", "Rider", "PhpStorm", "RubyMine", "RustRover", "DataGrip",
     "Android Studio", "Eclipse"))
# The usual shortcut of a launcher, counted while that launcher runs.
WINDOWS_LAUNCHER_KEYS = {"powertoys.powerlauncher": chord("alt+space"),
                         "microsoft.cmdpal.ui": chord("win+alt+space")}
