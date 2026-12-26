// SPDX-License-Identifier: GPL-3.0-or-later
// Libadwaita Appearance page for Desk icon labels and accent border styling.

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
    ['Tile Emerald', 'rgb(46,194,126)'],
    ['Ocean Cyan', 'rgb(106,215,225)'],
    ['Grid Red', 'rgb(255,0,0)'],
]);

function match_border_preset(color) {
    return BORDER_PRESETS.findIndex(([, css]) => format_rgba(parse_rgba(css)) === color);
}

function build_label_group(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Icon Labels',
        description: 'Adjust icon caption contrast for dark or bright wallpapers',
    });
    const [row, switch_widget] = make_switch_row(
        'Dark Text in Icon Labels',
        'Use dark text with a light halo for bright wallpapers',
        settings.dark_text_in_labels(),
        (v) => settings.set_dark_text_in_labels(v),
    );
    group.add(row);
    return { group, switch_widget };
}

function build_border_color_row(settings) {
    const row = new Adw.ActionRow({
        title: 'Accent Border Color',
        subtitle: 'Pick a custom RGBA color',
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
        'Match Tile, Dock, and Grid accent presets',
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

function build_border_metric_rows(settings) {
    const [width_row, width_spin] = make_spin_row(
        'Border Width (px)',
        'Ring thickness (1–8 px)',
        settings.border_width(), 1, 8, 1, (v) => settings.set_border_width(v),
    );
    const [radius_row, radius_spin] = make_spin_row(
        'Border Corner Radius (px)',
        'Tile corner rounding (0–24 px)',
        settings.border_radius(), 0, 24, 2, (v) => settings.set_border_radius(v),
    );
    return { rows: [width_row, radius_row], width_spin, radius_spin };
}

function build_suite_sync_row(settings, cleanups = null) {
    const btn_label = 'Sync Style Across Suite';
    const row = new Adw.ActionRow({
        title: 'Sync Style Across Suite',
        subtitle: 'Apply border color, width, and radius across Studio 2201 extensions',
    });
    const button = new Gtk.Button({ label: btn_label, valign: Gtk.Align.CENTER, css_classes: ['pill'] });
    let reset_id = 0;
    const clear_reset = (restore = false) => {
        if (reset_id !== 0) {
            GLib.Source.remove(reset_id);
            reset_id = 0;
        }
        if (restore) button.set_label(btn_label);
    };
    button.connect('clicked', () => {
        const color_count = sync_color_across_suite(settings.border_color_rgba());
        const geom_count = sync_geometry_across_suite(settings.border_width(), settings.border_radius());
        const count = Math.max(color_count, geom_count);
        button.set_label(`Synced (${count})`);
        clear_reset(false);
        reset_id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            reset_id = 0;
            button.set_label(btn_label);
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(reset_id, '[desk] suite-sync-reset');
    });
    row.connect('unmap', () => clear_reset(true));
    cleanups?.push(() => clear_reset(false));
    row.add_suffix(button);
    row.activatable_widget = button;
    return row;
}

function sync_appearance_state(settings, widgets) {
    const { dark_switch, border_expander, width_spin, radius_spin, color_button, preset_combo } = widgets;
    if (dark_switch.active !== settings.dark_text_in_labels()) dark_switch.active = settings.dark_text_in_labels();
    const show_border = settings.show_selection_border();
    if (border_expander.enable_expansion !== show_border) {
        border_expander.enable_expansion = show_border;
        border_expander.expanded = show_border;
    }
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
        title: 'Appearance',
        icon_name: 'applications-graphics-symbolic',
    });
    const label = build_label_group(settings);
    page.add(label.group);

    const borders = new Adw.PreferencesGroup({
        title: 'Accent Border',
        description: 'Match desktop icon borders with Tile active windows and Dock borders',
    });
    const show_border = settings.show_selection_border();
    const border_expander = new Adw.ExpanderRow({
        title: 'Selection &amp; Hover Border',
        subtitle: 'Draw an accent border around hovered and selected icons',
        show_enable_switch: true,
        enable_expansion: show_border,
        expanded: show_border,
    });
    border_expander.connect('notify::enable-expansion', () => {
        const enabled = border_expander.enable_expansion;
        settings.set_show_selection_border(enabled);
        if (!enabled) border_expander.expanded = false;
    });

    const color = build_border_color_row(settings);
    const preset = build_preset_row(settings, color.button);
    const metrics = build_border_metric_rows(settings);
    const sync_row = build_suite_sync_row(settings, cleanups);
    for (const r of [color.row, preset.row, ...metrics.rows, sync_row]) border_expander.add_row(r);
    borders.add(border_expander);
    page.add(borders);

    const widgets = {
        dark_switch: label.switch_widget,
        border_expander,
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
