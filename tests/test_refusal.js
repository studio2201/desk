// SPDX-License-Identifier: GPL-3.0-or-later
// Architectural lint and refusal assertions: the shape ladder must hold.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as CR from '../core/desktop/clipboard_rules.js';

const DECODER = new TextDecoder('utf-8');
const REPO_ROOT = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_path();
const BANNED_STEMS = new Set([
    'util', 'utils', 'lib', 'helper', 'helpers', 'common', 'misc', 'shared', 'base', 'core', 'types', 'mod',
]);
const IGNORED_ENTRIES = new Set(['dist', 'target', 'snip_summary.md']);
const CODE_ROOTS = ['core', 'shell'].map((name) => GLib.build_filenamev([REPO_ROOT, name]));
const is_code = (file) => CODE_ROOTS.some((root) => file.startsWith(root + '/'));

function assert(cond, msg) {
    if (!cond) throw new Error(`Verification failed: ${msg}`);
}

function read_text(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    assert(ok, `failed to read ${path}`);
    return DECODER.decode(bytes);
}

function walk_repo(dir_path, js_files, dirs) {
    dirs.push(dir_path);
    const enumerator = Gio.File.new_for_path(dir_path).enumerate_children('standard::name,standard::type',
        Gio.FileQueryInfoFlags.NONE, null);
    for (let info; (info = enumerator.next_file(null)) !== null;) {
        const name = info.get_name();
        if (name.startsWith('.') || IGNORED_ENTRIES.has(name)) continue;
        const full = GLib.build_filenamev([dir_path, name]);
        if (info.get_file_type() === Gio.FileType.DIRECTORY) walk_repo(full, js_files, dirs);
        else if (name.endsWith('.js')) js_files.push(full);
    }
    enumerator.close(null);
}

function verify_page_rules_and_lint(js_files, dirs) {
    assert(js_files.length <= 32, `expected at most 32 .js files, found ${js_files.length}`);
    const legacy = [
        'imports.gi', 'imports.ui', 'imports.misc', 'ExtensionUtils',
        'Meta.LaterType', 'Clutter.Container', 'add_actor', 'remove_actor',
    ];
    for (const file of js_files) {
        const content = read_text(file);
        const lines = content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n');
        assert(lines.length >= 16 && lines.length <= 256,
            `Page Rule violation: ${file} has ${lines.length} lines (16..=256)`);
        assert(lines[0] === '// SPDX-License-Identifier: GPL-3.0-or-later', `Missing SPDX header in ${file}`);
        assert(lines[1].startsWith('// ') && lines[1].length >= 12,
            `Missing concise module description on line 2 of ${file}`);
        if (is_code(file)) {
            for (const sym of legacy) assert(!content.includes(sym), `Forbidden legacy symbol '${sym}' in ${file}`);
        }
        for (let idx = 0; idx < lines.length; idx += 1) {
            const raw = lines[idx];
            const ln = idx + 1;
            const code = raw.split('//')[0];
            assert(raw.length <= 128, `Line ${ln} of ${file} exceeds 128 chars (${raw.length})`);
            if (!is_code(file)) continue;
            assert(!code.trimStart().startsWith('var ') && !code.includes(' var ') && !code.includes('(var '),
                `Forbidden var in ${file}:${ln}`);
            for (let i = 0; i < code.length - 1; i += 1) {
                const prev = i > 0 ? code[i - 1] : '';
                const prev_eq = prev === '=' || prev === '!' || prev === '<' || prev === '>';
                const next_eq = i + 2 < code.length && code[i + 2] === '=';
                assert(!(code[i] === '=' && code[i + 1] === '=' && !prev_eq && !next_eq), `Loose == in ${file}:${ln}`);
                assert(!(code[i] === '!' && code[i + 1] === '=' && !next_eq), `Loose != in ${file}:${ln}`);
            }
        }
    }
    for (const dir_path of dirs) {
        const enumerator = Gio.File.new_for_path(dir_path).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NONE, null);
        const visible = [];
        for (let info; (info = enumerator.next_file(null)) !== null;) {
            const name = info.get_name();
            if (!name.startsWith('.') && !IGNORED_ENTRIES.has(name)) visible.push(name);
        }
        enumerator.close(null);
        assert(visible.length <= 8,
            `Directory density violation: ${dir_path} has ${visible.length} visible entries (max 8)`);
        for (const name of visible) {
            if (dir_path === REPO_ROOT && name === 'core') continue;
            const stem = (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name).toLowerCase();
            assert(!BANNED_STEMS.has(stem), `Banned generic name '${name}' in ${dir_path}`);
        }
    }
}

function verify_boundaries_and_invariants() {
    const shared = [
        'shell/prefs.js', 'core/desktop/clipboard_rules.js', 'core/desktop/desktop_grid.js',
        'core/desktop/entry_rules.js', 'core/ui/tile_style.js', 'shell/ui/settings/color.js',
        'core/ui/settings/gsettings.js', 'shell/ui/settings/prefs_pages.js', 'shell/ui/settings/prefs_rows.js',
        'shell/ui/settings/appearance_page.js', 'shell/ui/settings/about_page.js',
    ];
    const compositor_only = ['gi://Meta', 'gi://Clutter', 'gi://St', 'gi://Shell', 'resource:///org/gnome/shell/'];
    for (const rel of shared) {
        for (const raw of read_text(GLib.build_filenamev([REPO_ROOT, rel])).split('\n')) {
            for (const sym of compositor_only) {
                assert(!raw.includes(sym), `Process-boundary violation: ${rel} imports '${sym}'`);
            }
        }
    }
    const check_files = [
        'shell/extension.js', 'shell/prefs.js', 'shell/ui/settings/prefs_pages.js',
        'core/desktop/clipboard_rules.js', 'shell/desktop/desktop_manager.js', 'shell/desktop/desktop_canvas.js',
        'shell/desktop/desktop_dnd.js', 'shell/desktop/desktop_selection.js', 'shell/desktop/external_dnd.js',
        'shell/desktop/icon_tile.js', 'shell/desktop/context_menu.js', 'shell/desktop/files/clipboard_ops.js',
        'shell/desktop/files/file_scanner.js', 'shell/desktop/files/desktop_entries.js',
        'shell/desktop/files/file_actions.js', 'shell/desktop/files/file_dialogs.js',
        'shell/desktop/files/gio_traverse.js', 'shell/desktop/files/desktop_launch.js', 'shell/ui/settings/appearance_page.js',
        'shell/ui/settings/about_page.js', 'metadata.json',
        'shell/schemas/org.gnome.shell.extensions.desk.gschema.xml',
    ];
    const combined = check_files.map((rel) => read_text(GLib.build_filenamev([REPO_ROOT, rel]))).join('\n');
    const reqs = [
        'export default class DeskExtension extends Extension', 'this.manager.destroy()',
        'fillPreferencesWindow(window)', 'Adw.PreferencesPage', 'close-request',
        'Desk Settings & About…', 'openPreferences', 'Star Desk on GitHub',
        'Tuition, Not Coffee — Help send my daughter to college',
        'https://ubermetroid.github.io/tuition-not-coffee',
        'Derived from Desktop Icons NG', '_backgroundGroup', '[desk] rescan-debounce',
        '"51"', '"settings-schema": "org.gnome.shell.extensions.desk"',
        'name="icon-size"', 'name="start-corner"', 'name="arrange-order"', 'v1.10.3',
        '<range min="1" max="8"/>', '<range min="0" max="24"/>',
        'notify::scale-factor', 'sync_canvas_workareas', '[desk] tile-drag-end', 'try_open_dialog',
        'load_contents_async', 'new_from_keyfile', 'is_launcher && trusted',
        '"name": "Studio 2201: Desk (Desktop Icons)"', 'Sync Style Across Suite', 'sync_color_across_suite',
        'Selection &amp; Hover Border', 'Layout &amp; Sorting', 'Adw.ExpanderRow',
        'this.unload_theme()', 'load_stylesheet(file)', 'Support &amp; Community',
        'Clutter.ClickGesture', 'should-handle-sequence', 'may-recognize', 'Clutter.EventPhase',
        'Open in Terminal', 'DND.makeDraggable', 'name="icon-positions"',
        'thumbnail::path', 'clear_entry_caches', 'select_dnd_mime', '"desk@studio2201.github.io"',
        'refresh_file_manager_cache', 'resolve_cached_drop_preview_css',
        'tile.update(entry, pos', 'Promise.all([', 'NETWORK_SCHEMES', '_grab', '_animationInProgress',
        'NO_AUTO_START', 'clear_thumb_cache', 'is_dbus_unavailable_error', 'resolve_tile_slot_drop',
        'desk-drop-preview', 'Main.xdndHandler', 'SELECTION_DND', 'read_external_dnd_uris', 'set_drop_hover',
        'parse_gnome_copied_files', 'resolve_multi_drag_slots', 'DesktopSelection', 'write_files_to_clipboard',
        'paste_from_clipboard_async', 'open_rename_dialog', 'open_confirm_delete_dialog', 'open_properties_dialog',
        'sync_geometry_across_suite', 'Reset to Defaults', 'set_cut',
    ];
    for (const req of reqs) assert(combined.includes(req), `Missing invariant: ${req}`);
    assert(!combined.includes('Rust installer') && !combined.includes('cargo install'), 'No Rust CLI reference');
    assert(!combined.includes('Dock dock') && !combined.includes('Grid Red accent border'), 'No stale UI copy');
    assert(!combined.includes('is_destroyed'), 'No nonexistent Clutter/St is_destroyed()');
    assert(!/vertical\s*:/.test(combined), 'No GNOME <48 St.BoxLayout vertical property');
    assert(!read_text(GLib.build_filenamev([REPO_ROOT, 'core/ui/settings/gsettings.js'])).includes('.delay('),
        'No irreversible Gio.Settings.delay()');
    assert(read_text(GLib.build_filenamev([REPO_ROOT, 'shell/desktop/desktop_dnd.js'])).includes(
        'find_open_file_manager_target_at'), 'desktop_dnd imports find_open_file_manager_target_at');
    for (const rel of ['shell/ui/settings/prefs_pages.js',
        'shell/ui/settings/appearance_page.js', 'shell/ui/settings/about_page.js']) {
        assert(!/new Gtk\.Label\(\{[^}]*&amp;/s.test(read_text(GLib.build_filenamev([REPO_ROOT, rel]))),
            `No raw &amp; in ${rel}`);
    }
}

function verify_installed_layout() {
    const dist = GLib.build_filenamev([REPO_ROOT, 'dist']);
    if (!Gio.File.new_for_path(dist).query_exists(null)) return;
    const pattern = /(?:from|import\()\s*['"](\.[^'"]+)['"]/g;
    const stack = [dist];
    while (stack.length > 0) {
        const dir = stack.pop();
        const enumerator = Gio.File.new_for_path(dir).enumerate_children(
            'standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
        for (let info; (info = enumerator.next_file(null)) !== null;) {
            const name = info.get_name();
            if (name.startsWith('.')) continue;
            const full = GLib.build_filenamev([dir, name]);
            if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                stack.push(full);
                continue;
            }
            if (!name.endsWith('.js')) continue;
            for (const match of read_text(full).matchAll(pattern)) {
                const target = Gio.File.new_for_path(full).get_parent().resolve_relative_path(match[1]);
                assert(target.query_exists(null),
                    'the installed layout does not resolve ' + match[1] + ' from ' + name);
            }
        }
        enumerator.close(null);
    }
}

function verify_clipboard_rules() {
    const [cp, ct] = [CR.parse_gnome_copied_files('copy\nfile:///a.txt\nfile:///a.txt\n#c\nhttp://bad\n'),
        CR.parse_gnome_copied_files('cut\r\nfile:///b.txt\0\nfile:///c.txt')];
    const ul = CR.parse_uri_list('# comment\nfile:///1.png\nhttps://skip\nfile:///1.png\nfile:///2.png\n');
    const taken = new Set(['foo.txt', 'foo (copy).txt', 'dir', '.rc']);
    const hits = CR.intersect_marquee({ x: 10, y: 10, width: 100, height: 100 }, [
        { key: 'a', x: 0, y: 0, width: 20, height: 20 }, { key: 'b', x: 50, y: 50, width: 30, height: 30 },
        { key: 'c', x: 200, y: 200, width: 20, height: 20 }]);
    const multi = CR.resolve_multi_drag_slots({ dcol: 1, drow: 1 },
        [{ id: 'f1', col: 0, row: 0 }, { id: 'f2', col: 1, row: 0 }], new Set(['1,1']), 3, 3);
    assert(cp.action === 'copy' && cp.uris.length === 1 && cp.uris[0] === 'file:///a.txt' && ct.action === 'cut' &&
        ct.uris.length === 2 && CR.parse_gnome_copied_files('unknown\nfile:///x.txt').uris.length === 0 &&
        ul.length === 2 && ul[1] === 'file:///2.png' && CR.next_unique_name('new.txt', taken) === 'new.txt' &&
        CR.format_gnome_copied_files('cut', ['file:///x', 'file:///x', 'http://z']) === 'cut\nfile:///x' &&
        CR.next_unique_name('dir', taken) === 'dir (copy)' && CR.next_unique_name('.rc', taken) === '.rc (copy)' &&
        CR.next_unique_name('foo.txt', taken) === 'foo (copy 2).txt' &&
        CR.screenshot_filename(new Date(2026, 11, 13, 9, 5, 7)) === 'Screenshot 2026-12-13 09-05-07.png' &&
        ['ok.txt', '.env'].every(CR.validate_rename) && !['', '   ', '.', '..', 'a/b'].some(CR.validate_rename) &&
        hits.join(',') === 'a,b' && multi.length === 2 && `${multi[0].col},${multi[0].row}` !== '1,1' &&
        multi[1].col === 2 && multi[1].row === 1 &&
        `${multi[0].col},${multi[0].row}` !== `${multi[1].col},${multi[1].row}` &&
        CR.is_self_or_descendant_path('/home/u/Desktop/A', '/home/u/Desktop/A') &&
        CR.is_self_or_descendant_path('/home/u/Desktop/A/', '/home/u/Desktop/A') &&
        CR.is_self_or_descendant_path('/home/u/Desktop/A', '/home/u/Desktop/A/sub') &&
        !CR.is_self_or_descendant_path('/home/u/Desktop/A', '/home/u/Desktop/AB') &&
        !CR.is_self_or_descendant_path('/home/u/Desktop/A', '/home/u/Desktop') &&
        !CR.is_self_or_descendant_path('', '/home/u/Desktop') &&
        !CR.is_self_or_descendant_path(null, '/home/u/Desktop'), 'clipboard rules');
}

const js_files = [];
const dirs = [];
walk_repo(REPO_ROOT, js_files, dirs);
verify_page_rules_and_lint(js_files, dirs);
verify_boundaries_and_invariants();
verify_clipboard_rules();
verify_installed_layout();
print(`OK: verified ${js_files.length} JS pages across ${dirs.length} directories against the shape ladder.`);
