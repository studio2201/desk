# AGENTS.md — Seabed Architectural Invariants & Engineering Standards

## 1. Global Engineering Philosophy

Seabed (`seabed@studio2201.github.io`) is built on four uncompromising engineering pillars:

1. **Linus Torvalds' "Good Taste"**: Eliminate special-case branching through clean data representation (immutable frozen enums, normalized desktop entry records, and pure grid-slot / tile-style calculators).
2. **UNIX Philosophy**: Each module ("page") does one thing well, composes cleanly via explicit ES2022 imports, and avoids hidden global state.
3. **NASA JPL Power-of-10 Safety Rules**:
   - All `~/Desktop` directory enumerations (`file_scanner.js`), `trash:///` counts, and `Gio.VolumeMonitor` mount scans enforce explicit upper iteration bounds (`MAX_DESKTOP_ENTRIES = 256`, `MAX_TRASH_PROBES = 64`, `MAX_VOLUMES = 32`).
   - Zero dynamic code evaluation (`eval`, `Function`) and zero external subprocesses (`Gio.Subprocess`, `GLib.spawn_*`) in the compositor.
   - All `GLib.timeout_add` sources are deterministically named via `GLib.Source.set_name_by_id` and removed on teardown.
4. **OWASP Zero-Trust & Multi-Distro Security**:
   - Zero external GTK3 desktop-window subprocesses (`ding.js` / `emulateX11WindowType.js` eliminated); renders natively inside `Main.layoutManager._backgroundGroup` across Fedora, Debian, Ubuntu, Arch, openSUSE, and NixOS.
   - Integrates with `systemd-logind` lock/suspend via `"session-modes": ["user"]`, cleanly destroying background actors, cancelling `Gio.Cancellable` enumerations, and disconnecting file/volume monitors on `disable()`.

---

## 2. The Page Rule & Directory Density (Enforced by `harbor verify` and `tests/test_refusal.js`)

- **File Line Bounds**: Every `.js` source file in the repository (`core/`, `shell/`, `tests/`) **must** be between **16 and 256 lines** (`16..=256`), and every line **must** be at most **128 characters** (`<= 128`).
- **Directory Density**: Every directory in the repository (`root`, `core/`, `shell/`, `tests/`, and all subdirectories) **must** contain **at most 8 visible entries** (`<= 8`).
- **Banned Generic Names**: Generic grab-bag names (`util`, `utils`, `lib`, `helper`, `helpers`, `common`, `misc`, `shared`, `base`, `core`, `types`, `mod`) are strictly forbidden, the single exception being the repository-root `core/` domain tree that the openOODA anatomy mandates.
- **2-Line SPDX + Concise Module Header**:
   - Line 1 of every `.js` file must be `// SPDX-License-Identifier: GPL-3.0-or-later`.
   - Line 2 of every `.js` file must be a concise single-line module description (`// <Concise module description>`).

---

## 3. Process-Boundary & GNOME Shell / EGO Lifecycle Invariants (`tests/test_refusal.js`)

- **ES2022 Strictness**: Zero `var` declarations (`const`/`let` only) and zero loose equality operators (`===`/`!==` only).
- **Process Boundary Separation**: `shell/prefs.js` runs in the GTK4 `gnome-extensions-app` process. Neither `prefs.js` nor any module in its import chain (`core/desktop/desktop_grid.js`, `core/desktop/entry_rules.js`, `core/ui/tile_style.js`, `shell/ui/settings/color.js`, `core/ui/settings/gsettings.js`, `shell/ui/settings/prefs_pages.js`, `shell/ui/settings/prefs_rows.js`, `shell/ui/settings/appearance_page.js`, `shell/ui/settings/about_page.js`) may import compositor-only typelibs (`gi://Meta`, `gi://Clutter`, `gi://St`, `gi://Shell`, `resource:///org/gnome/shell/*`).
- **Deterministic EGO Teardown**: `shell/extension.js` performs zero top-level work at import time and deterministically cleans up all `Main.layoutManager._backgroundGroup` actors, `Gio.FileMonitor` instances, `Gio.VolumeMonitor` signal connections, `Gio.Cancellable` handles, named `GLib` timers, popup menus, and loaded stylesheets on `disable()`.

---

## 4. Functional Page Map

The repository holds **23 JS pages**: 2 in `tests/`, 4 in `core/`, and 17 in `shell/`.

### Verification & Test Suite (`tests/` — 2 pages)
- [`tests/test_refusal.js`](tests/test_refusal.js): Zero-dependency GJS architectural lint, Page Rule (`16..=256` lines, `<= 8` entries/dir), process-boundary check, and installed-layout resolution (`gjs -m tests/test_refusal.js`).
- [`tests/test_functional.js`](tests/test_functional.js): Headless behavioural test suite: grid and drop-slot maths, entry sorting, settings defaults, suite colour sync, and GTK4/Libadwaita Preferences inspection (`gjs -m tests/test_functional.js`).

### GNOME Shell Extension (`core/` and `shell/` — 21 JS pages across 2 domain trees)
- **Root Entrypoints**:
  - [`shell/extension.js`](shell/extension.js): `SeabedExtension extends Extension` EGO lifecycle entrypoint.
  - [`shell/prefs.js`](shell/prefs.js): `SeabedPreferences extends ExtensionPreferences` 4-tab GTK4 / Libadwaita preferences UI.
- **Native Compositor Desktop Engine (`shell/desktop/` — 6 pages, `shell/desktop/files/` — 4 pages, `core/desktop/` — 2 pages)**:
  - [`desktop_manager.js`](shell/desktop/desktop_manager.js): `DesktopManager` lifecycle, settings bindings, tile rendering, and stylesheet manager.
  - [`desktop_canvas.js`](shell/desktop/desktop_canvas.js): Multi-monitor `Main.layoutManager._backgroundGroup` canvas builder, workarea resolver, gestures, and drop-slot previews.
  - [`desktop_dnd.js`](shell/desktop/desktop_dnd.js): Native drag-and-drop monitor, external DND prefetch, and drop completion.
  - [`external_dnd.js`](shell/desktop/external_dnd.js): External DND URI reader and open file-manager (`FileManager1`) window target lookup.
  - [`desktop_grid.js`](core/desktop/desktop_grid.js): Pure 4-corner grid slot coordinate math and drop-placement calculator.
  - [`entry_rules.js`](core/desktop/entry_rules.js): Pure desktop entry sorting (`NAME`, `DESCENDINGNAME`, `MODIFIEDTIME`, `KIND`, `SIZE`), trust predicates, directory guards, and URI list parsing.
  - [`file_scanner.js`](shell/desktop/files/file_scanner.js): Async `~/Desktop` enumerator, Home & `trash:///` inspector, `Gio.VolumeMonitor` mount tracker, and debounced `Gio.FileMonitor` watcher.
  - [`desktop_entries.js`](shell/desktop/files/desktop_entries.js): Desktop entry builders, thumbnail cache, network mount detection, and drop-target predicates.
  - [`file_actions.js`](shell/desktop/files/file_actions.js): Pure async GIO and `FileOperations2` D-Bus file mutation operations.
  - [`desktop_launch.js`](shell/desktop/files/desktop_launch.js): GI-only leaf for launching desktop entries, URIs, GNOME Settings panels, and terminal windows.
  - [`icon_tile.js`](shell/desktop/icon_tile.js): `St.Button` desktop icon tile actor with symlink emblem, hover/selection accent border, single/double-click activation, and right-click dispatch.
  - [`context_menu.js`](shell/desktop/context_menu.js): Native GNOME Shell `PopupMenu` for desktop background and icon right-click actions (`Open in Files`, `Open in Terminal`, `Move to Trash`, `Empty Trash`, `Unmount`, `New Folder on Desktop`, `Sort Desktop By`, `Seabed Settings & About…`).
- **UI, Styling & Settings (`shell/ui/` — 5 JS pages + stylesheet, `core/ui/` — 2 JS pages)**:
  - [`tile_style.js`](core/ui/tile_style.js), [`stylesheet.css`](shell/ui/stylesheet.css)
  - `shell/ui/settings/`: [`color.js`](shell/ui/settings/color.js), [`prefs_rows.js`](shell/ui/settings/prefs_rows.js) (shared Adw row builders), [`appearance_page.js`](shell/ui/settings/appearance_page.js) (Appearance & Borders page), [`about_page.js`](shell/ui/settings/about_page.js) (About & Support page), [`prefs_pages.js`](shell/ui/settings/prefs_pages.js) (public preference API surface)
  - `core/ui/settings/`: [`gsettings.js`](core/ui/settings/gsettings.js) (typed GSettings wrapper)
