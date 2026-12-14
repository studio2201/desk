<p align="center">
  <img src="shell/brand/icon-160.png" width="128" height="128" alt="Desk Icon" />
</p>

# Desk

[![CI & EGO Bundle Verification](https://github.com/studio2201/desk/actions/workflows/ci.yml/badge.svg)](https://github.com/studio2201/desk/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/studio2201/desk)](https://github.com/studio2201/desk/releases/latest)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](LICENSE)
[![Star on GitHub](https://img.shields.io/github/stars/studio2201/desk?style=social)](https://github.com/studio2201/desk)

**Desk** (`desk@studio2201.github.io`) is a fast, zero-subprocess, Wayland-native **Desktop Icons** extension for **GNOME Shell 51**. It renders your `~/Desktop` files, folders, `.desktop` application launchers, Personal Home folder, Trash (`trash:///`), and mounted external/network drives directly inside `Main.layoutManager._backgroundGroup`—with **zero fake `Meta.Window` objects**, **zero external GTK3 subprocesses**, **bidirectional native drag-and-drop** (grid repositioning with live target-slot highlight preview, dropping onto folders/Trash/drives, dragging from the desktop into open File Manager windows, and dragging from File Manager windows onto the desktop), **live image & thumbnail previews**, Tile/Dock accent selection borders, native right-click context menus, and a **4-tab Libadwaita Settings & About dialog**.

Derived from [Desktop Icons NG (DING)](https://gitlab.com/rastersoft/desktop-icons-ng) (`ding@rastersoft.com`) — stripped of the external GTK3 `ding.js` subprocess and X11 window-title coordinate emulation hacks (`emulateX11WindowType.js`), and engineered under the same strict [`AGENTS.md`](AGENTS.md) Page Rule and EGO standards as [**Tile**](https://github.com/studio2201/tile), [**Dock**](https://github.com/studio2201/dock), and [**Tray**](https://github.com/studio2201/tray). Official project artwork is archived in [`brand/`](shell/brand/) (`icon-512.png`, `icon-256.png`, `icon-160.png`, `favicon-64.png`).

> 🌐 [**Project Website (`studio2201.github.io/desk`)**](https://studio2201.github.io/desk/) · 🧪 [**Studio 2201 Lab (`studio2201.com/lab`)**](https://studio2201.com/lab) · ⭐ [**Star studio2201/desk on GitHub**](https://github.com/studio2201/desk)

---

## Why Desk Replaces DING for Wayland + Tile + Dock + Tray

| Feature | Default | Why It Matters |
| :--- | :--- | :--- |
| **Native `_backgroundGroup` Rendering** | **Active** | Renders desktop icons directly on the compositor wallpaper layer below all windows—no fake `Meta.Window` objects that confuse window tilers (**Tile**) or trigger false window-dodge in docks (**Dock**). |
| **Bidirectional Drag-and-Drop & Slot Preview** | **Active** | Drag icons to any desktop grid slot (`icon-positions`) with a live drop-target cell highlight preview, drop files onto desktop folders/Home/Volumes/Trash, drag from the desktop into an open Files/Nautilus window, or drag from Files/Nautilus directly onto the desktop or a desktop folder. |
| **Live Image & Thumbnail Previews** | **Active** | Renders freedesktop thumbnails (`thumbnail::path`) and direct `Gio.FileIcon` previews for desktop images alongside `.desktop` app launcher icons and symlink badges. |
| **Zero Subprocesses (`shexli` Clean)** | **Active** | Monitors `~/Desktop`, `trash:///`, and `Gio.VolumeMonitor` mounts via pure asynchronous GIO (`enumerate_children_async` + `Gio.FileMonitor`) with `0 shexli findings`. |
| **4-Corner Grid & 5 Sort Modes** | **Top-Left / Name** | Arrange icons from `top-left`, `top-right`, `bottom-left`, or `bottom-right` sorted by `NAME`, `DESCENDINGNAME`, `MODIFIEDTIME`, `KIND`, or `SIZE` with pinned or mixed special folders. |
| **Native GNOME Shell Context Menus** | **Built-in** | Right-click any desktop icon or the desktop wallpaper to `Open`, `Open in Files`, `Open in Terminal`, `Move to Trash`, `Empty Trash`, `Unmount`, `New Folder on Desktop`, `Sort Desktop By`, `Arrange All Icons to Grid`, or open **Desk Settings & About…**. |
| **Unified Tile & Dock Accent Borders** | **Grid Red (`2px`)** | Selected and hovered desktop tiles display a crisp accent border ring with 1-click presets (*Gruvbox Amber*, *Tile Emerald*, *Ocean Cyan*, *Grid Red*). |

---

## Quick Install

Download `desk@studio2201.github.io.shell-extension.zip` from [**GitHub Releases (`v1.10.1`)**](https://github.com/studio2201/desk/releases/latest):

```bash
gnome-extensions install --force desk@studio2201.github.io.shell-extension.zip
gnome-extensions enable desk@studio2201.github.io
```

Open the 4-tab Libadwaita Preferences window anytime by right-clicking the desktop or any desktop icon and choosing **Desk Settings & About…**, or by running:

```bash
gnome-extensions prefs desk@studio2201.github.io
```

---

## 4-Tab Libadwaita Settings & About Window

| Tab | Controls Included |
| :--- | :--- |
| **1. Desktop & Icons** | Show Personal Home Folder, Show Trash Icon (`trash:///`), Show Mounted External Drives, Show Network Drives, Show Hidden Files (`.dotfiles`), Show Symlink Emblem Badge, Single-Click to Open, Show on All Monitors, and **Reset to Desk Defaults**. |
| **2. Grid & Sorting** | Icon Size (`Tiny 32px`, `Small 36px`, `Standard 48px`, `Large 64px`), Start Corner (`Top Left`, `Top Right`, `Bottom Left`, `Bottom Right`), Arrange Order (`Name A -> Z`, `Name Z -> A`, `Modified Time`, `Kind / Type`, `File Size`), and Sort Special Folders Alongside Files toggle. |
| **3. Appearance & Borders** | Dark Text in Icon Labels (for light wallpapers), Show Selection & Hover Border Ring, Accent Border Color picker, **Quick Color Presets** (*Gruvbox Amber*, *Tile Emerald*, *Ocean Cyan*, *Grid Red*), **Sync Color Across Suite** (`Sync Suite Color` across all installed Studio 2201 extensions), Border Width (`0–8 px`), and Border Corner Radius (`0–24 px`). |
| **4. About & Support** | Release version (`v1.10.1`), `GPL-3.0-or-later` license & Desktop Icons NG attribution, **Star Desk on GitHub**, **Tuition, Not Coffee — Help send my daughter to college**, **Project Website**, and **Report an Issue**. |

---

## Multi-Distro & `systemd` Integration

Desk works out of the box across **GNOME Shell 51** on **Fedora, Debian, Ubuntu, Arch Linux, openSUSE, and NixOS**:

- **`systemd-logind` Lock & Suspend Lifecycle**: Declares `"session-modes": ["user"]` so screen lock (`unlock-dialog`) cleanly destroys all background actors, cancels in-flight `Gio.Cancellable` enumerations, disconnects `Gio.FileMonitor` and `Gio.VolumeMonitor` signals, and unloads the stylesheet on `disable()`.
- **Cross-Distro Desktop & File Manager Support**: Resolves localized `~/Desktop` paths via `GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP)` and opens files, folders, `trash:///`, and mounted volumes with the default file manager (Nautilus/Files, Dolphin, Thunar, Nemo) or launches `.desktop` shortcuts via `GioUnix.DesktopAppInfo`.

---

## Verification & Development

Desk enforces strict architectural invariants (`16..=256` lines per `.js` file, `<= 128` chars per line, `<= 8` visible entries per directory, zero banned filenames, and strict process-boundary separation between `prefs.js` and compositor modules) verified by `make test` and `make verify`:

```bash
xmllint --noout shell/schemas/*.xml
glib-compile-schemas --strict --dry-run shell/schemas
make test
make pack
pipx run shexli dist/desk@studio2201.github.io.shell-extension.zip
```

---

## Links

- 🌐 **Project Website**: [**studio2201.github.io/desk**](https://studio2201.github.io/desk/)
- 🧪 **Studio 2201 Lab**: [**studio2201.com/lab**](https://studio2201.com/lab)
- ⭐ **Star on GitHub**: [**github.com/studio2201/desk**](https://github.com/studio2201/desk)

---

## License & Attribution

Released under the [GNU General Public License v3.0 or later](LICENSE) (`GPL-3.0-or-later`).

Derived from [Desktop Icons NG (DING)](https://gitlab.com/rastersoft/desktop-icons-ng) (`GPL-3.0-or-later`), Copyright (C) Sergio Costas `<rastersoft@gmail.com>`, Carlos Soriano `<csoriano@redhat.com>`, and contributors.
