// SPDX-License-Identifier: GPL-3.0-or-later
// Libadwaita Appearance & Borders page for Seabed icon labels and accent border styling.

import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gdk from 'gi://Gdk';
import Gtk from 'gi://Gtk';
import { format_rgba, parse_rgba, sync_color_across_suite, sync_geometry_across_suite } from './color.js';
import {
    bind_settings_keys, make_combo_row, make_spin_row, make_switch_row,
} from './prefs_rows.js';

export const BORDER_PRESETS = Object.freeze([
    ['Gruvbox Amber', 'rgb(251,184,108)'],
    ['Kelp Emerald', 'rgb(46,194,126)'],
    ['Ocean Cyan', 'rgb(106,215,225)'],
    ['Coral Red', 'rgb(255,0,0)'],
]);

function match_border_preset(color) {
    return BORDER_PRESETS.findIndex(([, css]) => format_rgba(parse_rgba(css)) === color);
}

function build_label_group(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Icon Label Contrast &amp; Wallpaper Readability',
        description: 'Adjust desktop icon caption colors for dark or bright wallpapers',
    });
    const [row, switch_widget] = make_switch_row(
        'Dark Text in Icon Labels',
        'Render dark text with a light halo instead of white text with a dark shadow',
        settings.dark_text_in_labels(),
        (v) => settings.set_dark_text_in_labels(v),
    );
    group.add(row);
    return { group, switch_widget };
}

function build_border_switch_row(settings) {
    const [row, switch_widget] = make_switch_row(
        'Show Selection &amp; Hover Border Ring',
        'Draw a high-contrast accent border around hovered and selected desktop icons',
        settings.show_selection_border(),
        (v) => settings.set_show_selection_border(v),
    );
    return { row, switch_widget };
}

function build_border_color_row(settings) {
    const row = new Adw.ActionRow({
        title: 'Accent Border Color',
        subtitle: 'Pick a custom RGBA color or select a 1-click Kelp/Reef preset below',
    });
    const rgba = new Gdk.RGBA();
    if (!rgba.parse(settings.border_color_rgba())) rgba.parse('rgb(255,0,0)');
    const dialog = new Gtk.ColorDialog({ with_alpha: true });
    const button = new Gtk.ColorDialogButton({ dialog, rgba, valign: Gtk.Align.CENTER });
    button.connect('notify::rgba', () => settings.set_border_color_rgba(button.get_rgba().to_string()));
    row.add_suffix(button);
    row.activatable_widget = button;
    return { row, button };
}

function build_preset_row(settings, color_button) {
    const preset_labels = [...BORDER_PRESETS.map(([label]) => label), 'Custom Color'];
    const init_idx = match_border_preset(settings.border_color_rgba());
    const combo = make_combo_row(
        'Quick Color Presets',
        'One-click color presets matching Kelp and Reef accent borders',
        preset_labels,
        init_idx >= 0 ? init_idx : BORDER_PRESETS.length,
        (idx) => {
            if (idx >= 0 && idx < BORDER_PRESETS.length) {
                const css_color = BORDER_PRESETS[idx][1];
                settings.set_border_color_rgba(css_color);
                const next_rgba = new Gdk.RGBA();
                if (next_rgba.parse(css_color)) color_button.set_rgba(next_rgba);
            }
        },
    );
    return { row: combo, combo };
}

function make_suite_sync_row(title, subtitle, btn_label, timer_name, on_sync, clear_list) {
    const row = new Adw.ActionRow({ title, subtitle });
    const button = new Gtk.Button({ label: btn_label, valign: Gtk.Align.CENTER, css_classes: ['pill'] });
    let reset_id = 0;
    const clear_reset = () => {
        if (reset_id !== 0) {
            GLib.Source.remove(reset_id);
            reset_id = 0;
        }
    };
    button.connect('clicked', () => {
        const count = on_sync();
        button.set_label(`Synced (${count})`);
        clear_reset();
        reset_id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            reset_id = 0;
            button.set_label(btn_label);
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(reset_id, timer_name);
    });
    row.connect('unmap', clear_reset);
    clear_list.push(clear_reset);
    row.add_suffix(button);
    row.activatable_widget = button;
    return row;
}

function build_suite_sync_rows(ext_settings, settings, cleanups = null) {
    const clear_list = [];
    const color_row = make_suite_sync_row(
        'Sync Color Across Suite',
        'Apply this accent border color to all installed Studio 2201 extensions (Coral, Kelp, Reef, Seabed, Shoal)',
        'Sync Suite Color',
        '[seabed] suite-sync-reset',
        () => sync_color_across_suite(settings.border_color_rgba()),
        clear_list,
    );
    const geom_row = make_suite_sync_row(
        'Sync Border Geometry',
        'Apply border width and corner radius across Studio 2201 extensions (Coral, Kelp, Reef, Seabed)',
        'Sync Border Geometry',
        '[seabed] suite-geom-reset',
        () => sync_geometry_across_suite(ext_settings.get_uint('border-width'), ext_settings.get_uint('border-radius')),
        clear_list,
    );
    cleanups?.push(() => {
        for (const fn of clear_list) fn();
    });
    return [color_row, geom_row];
}

function build_border_metric_rows(settings) {
    const [width_row, width_spin] = make_spin_row(
        'Border Width (px)',
        'Thickness of the selection and hover border ring (0–8 px, default 2 px)',
        settings.border_width(), 0, 8, 1, (v) => settings.set_border_width(v),
    );
    const [radius_row, radius_spin] = make_spin_row(
        'Border Corner Radius (px)',
        'Corner rounding of desktop icon tiles (0–24 px, default 12 px)',
        settings.border_radius(), 0, 24, 2, (v) => settings.set_border_radius(v),
    );
    return { rows: [width_row, radius_row], width_spin, radius_spin };
}

function sync_appearance_state(settings, widgets) {
    const { dark_switch, show_switch, width_spin, radius_spin, color_button, preset_combo } = widgets;
    if (dark_switch.active !== settings.dark_text_in_labels()) dark_switch.active = settings.dark_text_in_labels();
    if (show_switch.active !== settings.show_selection_border()) show_switch.active = settings.show_selection_border();
    if (width_spin.get_value_as_int() !== settings.border_width()) width_spin.set_value(settings.border_width());
    if (radius_spin.get_value_as_int() !== settings.border_radius()) radius_spin.set_value(settings.border_radius());
    const next_color = settings.border_color_rgba();
    const next_rgba = new Gdk.RGBA();
    if (next_rgba.parse(next_color) && !color_button.get_rgba().equal(next_rgba)) color_button.set_rgba(next_rgba);
    const next_idx = match_border_preset(next_color);
    const target_idx = next_idx >= 0 ? next_idx : BORDER_PRESETS.length;
    if (preset_combo.selected !== target_idx) preset_combo.selected = target_idx;
}

export function build_appearance_page(ext_settings, settings, signals, cleanups = null) {
    const page = new Adw.PreferencesPage({
        title: 'Appearance & Borders',
        icon_name: 'applications-graphics-symbolic',
    });
    const label = build_label_group(settings);
    page.add(label.group);

    const borders = new Adw.PreferencesGroup({
        title: 'Selection &amp; Hover Accent Borders',
        description: 'Match desktop icon selection rings with Kelp active windows and Reef dock borders',
    });
    const show = build_border_switch_row(settings);
    const color = build_border_color_row(settings);
    const preset = build_preset_row(settings, color.button);
    const suite_rows = build_suite_sync_rows(ext_settings, settings, cleanups);
    const metrics = build_border_metric_rows(settings);
    for (const r of [show.row, color.row, preset.row, ...suite_rows, ...metrics.rows]) borders.add(r);
    page.add(borders);

    const widgets = {
        dark_switch: label.switch_widget,
        show_switch: show.switch_widget,
        width_spin: metrics.width_spin,
        radius_spin: metrics.radius_spin,
        color_button: color.button,
        preset_combo: preset.combo,
    };
    bind_settings_keys(
        ext_settings,
        ['dark-text-in-labels', 'show-selection-border', 'border-width', 'border-radius', 'border-color-rgba'],
        () => sync_appearance_state(settings, widgets),
        signals,
    );
    return page;
}
