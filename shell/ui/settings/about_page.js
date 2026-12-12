// SPDX-License-Identifier: GPL-3.0-or-later
// Libadwaita About & Support page for Seabed release details, license, and community links.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

function add_link_row(group, title, subtitle, button_label, url, fallback_url = null) {
    const row = new Adw.ActionRow({ title, subtitle });
    const btn = new Gtk.Button({
        label: button_label,
        valign: Gtk.Align.CENTER,
        css_classes: ['pill'],
    });
    btn.connect('clicked', () => {
        const win = btn.get_root?.() || null;
        new Gtk.UriLauncher({ uri: url }).launch(win, null, (launcher, res) => {
            try {
                launcher.launch_finish(res);
            } catch (err) {
                if (fallback_url) {
                    new Gtk.UriLauncher({ uri: fallback_url }).launch(win, null, null);
                } else {
                    console.warn(`[seabed] Failed to launch URI ${url}: ${err.message}`);
                }
            }
        });
    });
    row.add_suffix(btn);
    row.activatable_widget = btn;
    group.add(row);
}

function build_support_group() {
    const support_group = new Adw.PreferencesGroup({
        title: 'Support &amp; Community',
        description: 'If Seabed improves your daily workflow alongside Kelp, Reef, and Shoal, starring the ' +
            'repository or sponsoring development helps keep GNOME 51 support fast and rock-solid.',
    });

    add_link_row(
        support_group,
        'Star Seabed on GitHub',
        'Star studio2201/seabed to help other GNOME &amp; Linux users discover Seabed',
        'Star on GitHub',
        'https://github.com/studio2201/seabed',
    );
    add_link_row(
        support_group,
        'Tuition, Not Coffee — Help send my daughter to college',
        "Skip the coffee — 100% of sponsorships go toward my daughter's college &amp; future fund",
        'Tuition, Not Coffee',
        'https://ubermetroid.github.io/tuition-not-coffee',
        'https://github.com/studio2201/seabed',
    );
    add_link_row(
        support_group,
        'Project Website &amp; Documentation',
        'Explore the Seabed feature guide, Kelp + Reef + Shoal overview, and configuration reference',
        'Open Website',
        'https://studio2201.github.io/seabed/',
    );
    add_link_row(
        support_group,
        'Report an Issue or Request a Feature',
        'Found a bug or have a feature request? Open an issue on GitHub',
        'Report Issue',
        'https://github.com/studio2201/seabed/issues',
    );
    return support_group;
}

export function build_about_page(version_name = 'v1.9.4') {
    const page = new Adw.PreferencesPage({
        title: 'About & Support',
        icon_name: 'help-about-symbolic',
    });

    const header_group = new Adw.PreferencesGroup({
        title: 'Seabed — Wayland-Native Desktop Icons for GNOME 51',
        description: 'Zero-subprocess desktop icon grid rendering ~/Desktop files, Home, Trash, and mounted drives ' +
            'natively inside the compositor background layer alongside Kelp, Reef, and Shoal.',
    });

    const ver_row = new Adw.ActionRow({
        title: 'Seabed Release Version',
        subtitle: 'Zero-subprocess, zero-telemetry Wayland desktop icons extension for GNOME Shell',
    });
    const clean_ver = String(version_name || '1.9.4').replace(/^v/, '');
    ver_row.add_suffix(new Gtk.Label({
        label: `v${clean_ver}`, valign: Gtk.Align.CENTER, css_classes: ['monospace'],
    }));
    header_group.add(ver_row);

    const lic_row = new Adw.ActionRow({
        title: 'Open-Source License',
        subtitle: 'Derived from Desktop Icons NG (Sergio Costas, Carlos Soriano, &amp; contributors)',
    });
    lic_row.add_suffix(new Gtk.Label({
        label: 'GPL-3.0-or-later', valign: Gtk.Align.CENTER, css_classes: ['monospace'],
    }));
    header_group.add(lic_row);
    page.add(header_group);
    page.add(build_support_group());
    return page;
}
