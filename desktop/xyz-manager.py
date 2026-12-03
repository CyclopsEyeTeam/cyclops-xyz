#!/usr/bin/env python3
"""XYZ Manager: every project kept with XYZ on one screen, with buttons for its folders, one-click extract, USB backup, and list management."""
import json, math, os, shutil, subprocess, threading, time
from pathlib import Path

import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, GLib, Pango, Gdk
try:
    gi.require_version('WebKit2', '4.1')
    from gi.repository import WebKit2
except (ValueError, ImportError):
    try:
        gi.require_version('WebKit2', '4.0')
        from gi.repository import WebKit2
    except (ValueError, ImportError):
        WebKit2 = None

HERE = Path(__file__).resolve().parent
XYZ_MJS = HERE.parent / 'bin' / 'xyz.mjs'
ROOT = Path(os.environ.get('XYZ_ROOT', Path.home() / 'XYZ'))
# The Cyclops seeded eye (an HTML/SVG page). Shown as it is, never changed; only its own page chrome is hidden.
EYE = Path(os.environ.get('XYZ_EYE_HTML', Path.home() / 'Documents/zeyedesign/cyclops-eye-seeded-life.html'))

BANNER = [
    '██╗  ██╗██╗   ██╗███████╗',
    '╚██╗██╔╝╚██╗ ██╔╝╚══███╔╝',
    ' ╚███╔╝  ╚████╔╝   ███╔╝ ',
    ' ██╔██╗   ╚██╔╝   ███╔╝  ',
    '██╔╝ ██╗   ██║   ███████╗',
    '╚═╝  ╚═╝   ╚═╝   ╚══════╝',
]
BANNER_COLOURS = ['#87deea', '#6fd0f0', '#56bff5', '#47a9f7', '#4a8ef3', '#5a74e8']
ASCII_EYE = '''          ┃
      ╭───┸───╮
     ╱ ╭─────╮ ╲
  ━━┫  │  ◉  │  ┣━━
     ╲ ╰─────╯ ╱
      ╰───┰───╯
          ┃'''

# pace the eye from outside (its own code untouched): fewer frames, the same motion. The manager sets the rate.
EYE_PACE_JS = '''
(() => {
  window.__xyzFps = 24;
  const raf = window.requestAnimationFrame.bind(window);
  let last = 0;
  window.requestAnimationFrame = cb => raf(function tick(t) {
    if (t - last >= 1000 / window.__xyzFps - 1) { last = t; cb(t); } else raf(tick);
  });
})();
'''

# hide the eye page's own title, captions and controls; match the exact #090f19 hero background so there is never a box edge
EYE_CSS = '''
html, body { background: #090f19 !important; overflow: hidden !important; margin: 0 !important; }
main { max-width: none !important; padding: 0 !important; margin: 0 !important; background: #090f19 !important; }
header, figcaption, .readout, nav, .seedControl, fieldset, footer { display: none !important; }
figure, .stage { margin: 0 !important; padding: 0 !important; border: 0 !important; border-radius: 0 !important; background: #090f19 !important; box-shadow: none !important; }
svg#eye { width: 100vw !important; height: 100vh !important; display: block; background: #090f19 !important; }
'''


def render_hero_life(tick, cols, rows=10):
    """Render one frame of the living ASCII night-sky & creatures for the right side of the hero banner."""
    cols = max(16, min(240, int(cols)))
    grid = [[' '] * cols for _ in range(rows)]
    fg = [[None] * cols for _ in range(rows)]

    def put(x, y, ch, color):
        ix, iy = int(round(x)), int(round(y))
        if 0 <= ix < cols and 0 <= iy < rows:
            grid[iy][ix] = ch
            fg[iy][ix] = color

    def put_str(x, y, s, color):
        for i, ch in enumerate(s):
            if ch != ' ':
                put(x + i, y, ch, color)

    # 1. Twinkling night stars (scales smoothly with width)
    star_glyphs = ('·', '·', '⋆', '✧', '✦')
    star_cols = ('#2b4363', '#3e628c', '#6fd0f0', '#87deea', '#ffe6a0')
    for i in range(max(12, cols // 3)):
        sx = (i * 17 + 5) % cols
        sy = (i * 7 + 1) % max(1, rows - 2)
        phase = int((math.sin(tick * 0.22 + i * 1.37) + 1) * 2.49)
        put(sx, sy, star_glyphs[phase], star_cols[phase])

    # 2. Crescent moon & soft orbital spark on the upper right
    if cols >= 26:
        mx, my = cols - 6, 1
        put_str(mx, my, '☾', '#ffe6a0')
        orb_x = mx + 2 + math.cos(tick * 0.14) * 2.2
        orb_y = my + math.sin(tick * 0.14) * 1.0
        put(orb_x, orb_y, '✦' if (tick // 4) % 2 == 0 else '✧', '#87deea')

    # 3. Drifting lantern jellyfish (a second one joins on wide / fullscreen banners)
    jellies = [(0.38, 0.0, 3.2, 1.4, '#87deea', '#56bff5', '#4a8ef3')]
    if cols >= 78:
        jellies.append((-0.28, cols * 0.52, 5.1, 1.1, '#ffe6a0', '#6fd0f0', '#5a74e8'))
    for j_i, (spd, off, y0, amp, c1, c2, c3) in enumerate(jellies):
        jx = ((tick * spd + off) % (cols + 8)) - 4
        jy = y0 + math.sin(tick * 0.16 + j_i * 2.1) * amp
        tent = '╱│╲' if ((tick + j_i * 2) // 3) % 2 == 0 else '╲│╱'
        put_str(jx, jy - 1, '╭◉╮', c1)
        put_str(jx, jy,     '╰┬╯', c2)
        put_str(jx, jy + 1, tent,  c3)

    # 4. Fluttering fireflies / moths with fading spark trails
    for idx, (speed, y_base, amp, col_body) in enumerate((
        (0.65, 2.2, 1.3, '#ffe6a0'),
        (-0.48, 5.4, 1.1, '#6fd0f0'),
    )):
        fx = (tick * speed + idx * (cols * 0.55)) % cols
        fy = y_base + math.sin(tick * 0.25 + idx * 2.4) * amp
        wings = ('╲◉╱', '─◉─', '╱◉╲', '─◉─')[(tick + idx * 2) % 4]
        step = -1 if speed > 0 else 1
        put(fx + step * 3, fy + math.sin(tick * 0.25 + idx * 2.4 - 0.5) * 0.3, '·', '#2e4e73')
        put(fx + step * 2, fy, '˙', '#4d82b0')
        put_str(fx - 1, fy, wings, col_body)

    # 5. Quiet glowing X ── Y ── Z signal ribbon along the bottom horizon
    by = rows - 1
    for x in range(cols):
        wave = '~' if (x + tick // 2) % 7 == 0 else '─'
        put(x, by, wave, '#1c314d')
    pip_count = max(2, cols // 24)
    for p_i in range(pip_count):
        px = (tick + p_i * (cols // pip_count)) % cols
        put(px, by, '▸', '#87deea')
        put((px - 1) % cols, by, '·', '#47a9f7')
    if cols >= 32:
        mid = cols // 2
        put_str(mid - 11, by, '◈ X', '#ffe6a0')
        put_str(mid - 2,  by, '◈ Y', '#87deea')
        put_str(mid + 7,  by, '◈ Z', '#5a74e8')

    # Build compact Pango markup (coalescing adjacent same-color spans)
    out_lines = []
    for r in range(rows):
        parts = []
        cur_col, buf = None, []
        def flush():
            if not buf: return
            txt = GLib.markup_escape_text(''.join(buf))
            parts.append(f'<span foreground="{cur_col}">{txt}</span>' if cur_col else txt)
            buf.clear()
        for c in range(cols):
            ch, col = grid[r][c], fg[r][c]
            if col != cur_col:
                flush()
                cur_col = col
            buf.append(ch)
        flush()
        out_lines.append(''.join(parts))
    return f'<span font_family="DejaVu Sans Mono" size="10000" line_height="1.05">' + '\n'.join(out_lines) + '</span>'


def node():
    for cand in (os.environ.get('XYZ_NODE'), shutil.which('node'), str(Path.home() / '.local/bin/node'), '/usr/local/bin/node', '/usr/bin/node'):
        if cand and Path(cand).exists():
            return cand
    raise RuntimeError('Node.js was not found (set XYZ_NODE)')


def xyz(*args, timeout=600):
    r = subprocess.run([node(), str(XYZ_MJS), *args], capture_output=True, text=True, timeout=timeout,
                       env={**os.environ, 'XYZ_WHO': os.environ.get('XYZ_WHO', 'xyz-manager')})
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout).strip().removeprefix('xyz: '))
    return r.stdout


def ago(ms):
    s = time.time() - ms / 1000
    if s < 90: return 'just now'
    if s < 5400: return f'{round(s / 60)} min ago'
    if s < 129600: return f'{round(s / 3600)} h ago'
    return f'{round(s / 86400)} days ago'


def open_path(path):
    subprocess.Popen(['xdg-open', str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def terminal_dir(p):
    """Where a terminal for this project starts: a single project's own folder, a library project's Y."""
    return Path(p['home']) if p.get('layout') == 'single' else Path(p['y'])


def open_terminal(path):
    # the desktop's own terminal first (Debian/Mint alternative), then the common ones
    for t in ('x-terminal-emulator', 'gnome-terminal', 'xfce4-terminal', 'konsole', 'kitty', 'alacritty', 'xterm'):
        if shutil.which(t):
            subprocess.Popen([t], cwd=str(path), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            return True
    return False


def human_bytes(n):
    if n >= 1e9: return f'{n / 1e9:.1f} GB'
    if n >= 1e6: return f'{n / 1e6:.1f} MB'
    return f'{max(1, round(n / 1e3))} KB'


def find_root_entry(p, root=None):
    """Find the direct child entry in ROOT (symlink or directory) for project p."""
    root = Path(root or ROOT).resolve()
    home = p.get('home')
    if home:
        hp = Path(home)
        if hp.parent.resolve() == root and (hp.exists() or hp.is_symlink()):
            return hp
    cand = root / p['name']
    if cand.exists() or cand.is_symlink():
        return cand
    if home and root.is_dir():
        target = str(Path(home).resolve())
        for child in root.iterdir():
            if child.name.startswith('.'): continue
            try:
                if str(child.resolve()) == target:
                    return child
            except OSError:
                pass
    return None


def remove_from_list(p, root=None):
    """Safely remove a project from the XYZ root list without deleting user data.
    Symlinks are unlinked (leaving the real project folder untouched).
    Real folders under ROOT are moved into ROOT/.removed/<name>-<timestamp> so they can be restored anytime.
    """
    root = Path(root or ROOT).resolve()
    entry = find_root_entry(p, root)
    if entry is None:
        raise RuntimeError(f"Could not find {p['name']} in {root}")
    if entry.parent.resolve() != root:
        raise RuntimeError(f"Refusing to touch {entry} outside {root}")
    if entry.is_symlink():
        target = os.readlink(entry)
        entry.unlink()
        return {'kind': 'unlink', 'entry': str(entry), 'target': target}
    removed_dir = root / '.removed'
    removed_dir.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    dest = removed_dir / f'{entry.name}-{stamp}'
    i = 1
    while dest.exists():
        i += 1
        dest = removed_dir / f'{entry.name}-{stamp}-{i}'
    shutil.move(str(entry), str(dest))
    return {'kind': 'moved', 'entry': str(entry), 'moved_to': str(dest)}


def list_usb_drives():
    """Return mounted removable/USB drives as dicts: {label, mountpoint, size, free_bytes, model}."""
    drives, seen = [], set()
    def add_mount(mp, label=None, size='', model=''):
        if not mp or mp in seen or mp in ('/', '/boot', '/boot/efi'): return
        p = Path(mp)
        if not p.is_dir() or not os.access(p, os.W_OK): return
        seen.add(mp)
        try: free = shutil.disk_usage(p).free
        except OSError: free = 0
        drives.append({'label': label or p.name or mp, 'mountpoint': mp, 'size': size or '', 'free_bytes': free, 'model': (model or '').strip()})

    extra = os.environ.get('XYZ_USB_DIRS', '')
    for d in [x for x in extra.split(':') if x]:
        add_mount(d, label=Path(d).name)

    try:
        r = subprocess.run(['lsblk', '-J', '-o', 'NAME,MOUNTPOINT,MOUNTPOINTS,RM,TRAN,LABEL,SIZE,MODEL'],
                           capture_output=True, text=True, timeout=10)
        if r.returncode == 0:
            data = json.loads(r.stdout or '{}')
            def walk(devs, parent_rm=False, parent_tran='', parent_model=''):
                for d in devs or []:
                    rm = bool(d.get('rm')) or parent_rm
                    tran = (d.get('tran') or parent_tran or '').lower()
                    model = d.get('model') or parent_model or ''
                    mps = []
                    if d.get('mountpoint'): mps.append(d['mountpoint'])
                    for m in (d.get('mountpoints') or []):
                        if m and m not in mps: mps.append(m)
                    if (tran == 'usb' or rm) and mps:
                        for mp in mps:
                            add_mount(mp, label=d.get('label') or Path(mp).name, size=d.get('size') or '', model=model)
                    walk(d.get('children'), rm, tran, model)
            walk(data.get('blockdevices'))
    except Exception:
        pass
    return drives


def backup_projects_to_dir(projects, dest_dir, with_live=False, on_progress=None, cancel_event=None):
    """Extract each project into <dest_dir>/XYZ-Backups/<YYYY-MM-DD-HHMM>/ using `xyz extract`."""
    stamp = time.strftime('%Y-%m-%d-%H%M%S')
    out_dir = Path(dest_dir) / 'XYZ-Backups' / stamp
    out_dir.mkdir(parents=True, exist_ok=True)
    ok, failed, total_bytes, cancelled = [], [], 0, False
    total = len(projects)
    for idx, p in enumerate(projects, 1):
        if cancel_event and cancel_event.is_set():
            cancelled = True
            break
        if on_progress: on_progress(idx, total, p['name'])
        args = ['extract', p['name'], '--to', str(out_dir), '--json']
        if with_live: args.append('--with-live')
        try:
            r = json.loads(xyz(*args, timeout=900))
            ok.append(r)
            total_bytes += int(r.get('size') or 0)
        except Exception as e:
            failed.append({'name': p['name'], 'error': str(e)})
    try: os.sync()
    except Exception: pass
    return {'dir': str(out_dir), 'ok': ok, 'failed': failed, 'cancelled': cancelled, 'total_bytes': total_bytes}


CSS = b"""
window, .background, list, row, scrolledwindow, viewport { background-color: #090f19; color: #e2edf4; }
headerbar { background: #0d1523; border-bottom: 1px solid #1d2b40; color: #e2edf4; }
headerbar entry { background: #101b2c; color: #e2edf4; border-color: #24364f; }
.hero { background: #090f19; border-bottom: 1px solid #1d2b40; padding: 6px 18px; }
.hero-tag { color: #9fb1c5; font-family: monospace; font-size: 12px; }
.statusline { color: #9fb1c5; font-family: monospace; font-size: 12px; padding: 6px 18px; }
row { border-bottom: 1px solid #142033; }
row:hover { background-color: #0d1523; }
button { background: #101b2c; color: #d7e6f2; border: 1px solid #24364f; box-shadow: none; text-shadow: none; }
button:hover { background: #16253b; border-color: #3b6a9a; }
button:disabled { color: #4b5d73; background: #0c1421; }
button.x-live { background: linear-gradient(180deg, #2a2112, #1b160c); border-color: #c9963c; color: #ffe6a0; }
button.x-live:hover { border-color: #ffe6a0; }
button.danger { color: #c9939b; border-color: #3a242b; }
button.danger:hover { background: #2c171d; border-color: #a84854; color: #ffd6dc; }
.project-card { padding: 12px 14px; }
.project-name { font-size: 15px; font-weight: bold; }
.dim { color: #9fb1c5; }
.mono { font-family: monospace; }
.chip { border-radius: 10px; padding: 1px 8px; font-size: 11px; font-weight: bold; }
.chip-live { background: alpha(#2e9d5b, 0.25); }
.chip-unsaved { background: alpha(#d08a1b, 0.25); }
.chip-lanes { background: alpha(#3d7bd9, 0.25); }
"""


class Manager(Gtk.Window):
    def __init__(self):
        super().__init__(title='XYZ Manager')
        self.set_default_size(980, 720)
        self.set_icon_name('folder')
        prov = Gtk.CssProvider(); prov.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_screen(self.get_screen(), prov, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

        hb = Gtk.HeaderBar(show_close_button=True, title='XYZ Manager')
        self.set_titlebar(hb)
        self.search = Gtk.SearchEntry(placeholder_text='Find a project…')
        self.search.connect('search-changed', lambda *_: self.listbox.invalidate_filter())
        hb.pack_start(self.search)
        refresh = Gtk.Button.new_from_icon_name('view-refresh-symbolic', Gtk.IconSize.BUTTON)
        refresh.set_tooltip_text('Refresh'); refresh.connect('clicked', lambda *_: self.load())
        hb.pack_end(refresh)
        exports = Gtk.Button(label='Exports')
        exports.set_tooltip_text(f'Open {ROOT / "exports"} (where extracts go)')
        exports.connect('clicked', lambda *_: (ROOT / 'exports').mkdir(parents=True, exist_ok=True) or open_path(ROOT / 'exports'))
        hb.pack_end(exports)
        usb = Gtk.Button(label='Backup to USB')
        usb.set_tooltip_text('Back up one or all projects as .zip archives to a USB drive or folder')
        usb.connect('clicked', lambda *_: self.backup_usb())
        hb.pack_end(usb)
        clean = Gtk.Button(label='Clean versions')
        clean.set_tooltip_text('Clear old live versions in X/versions/, keeping the latest + 2 behind (Z memory stays intact)')
        clean.connect('clicked', lambda *_: self.clean_versions(clean))
        hb.pack_end(clean)
        create = Gtk.Button(label='New project')
        create.set_tooltip_text(f'Start a new project in the library ({ROOT}): X, Y and Z side by side')
        create.connect('clicked', lambda *_: self.create())
        hb.pack_end(create)

        settings = Gtk.Settings.get_default()
        if settings: settings.set_property('gtk-application-prefer-dark-theme', True)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.add(box)
        box.pack_start(self.hero(), False, False, 0)
        self.status = Gtk.Label(xalign=0); self.status.get_style_context().add_class('statusline')
        box.pack_start(self.status, False, False, 0)
        sw = Gtk.ScrolledWindow(); box.pack_start(sw, True, True, 0)
        self.listbox = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        self.listbox.set_filter_func(self.matches)
        sw.add(self.listbox)
        self.loading = False; self.loaded_at = 0; self.projects = []
        self.load()
        GLib.timeout_add_seconds(60, lambda: (self.load(), True)[1])
        self.connect('focus-in-event', lambda *_: (time.time() - self.loaded_at > 15 and self.load(), False)[1])

    def hero(self):
        hero = Gtk.Box(spacing=18); hero.get_style_context().add_class('hero')
        hero.pack_start(self.eye(), False, False, 0)
        text = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4, valign=Gtk.Align.CENTER)
        banner = Gtk.Label(xalign=0)
        # DejaVu Sans Mono draws full blocks and box lines edge to edge; tight line height closes the gaps
        lines = '\n'.join(f'<span foreground="{c}">{GLib.markup_escape_text(line)}</span>' for line, c in zip(BANNER, BANNER_COLOURS))
        banner.set_markup(f'<span font_family="DejaVu Sans Mono" size="13000" line_height="0.82">{lines}</span>')
        text.pack_start(banner, False, False, 0)
        tag = Gtk.Label(xalign=0, label='X live  ·  Y source  ·  Z memory      every project, its whole story')
        tag.get_style_context().add_class('hero-tag')
        text.pack_start(tag, False, False, 0)
        hero.pack_start(text, False, False, 0)

        # Living ASCII night-sky & creatures filling whatever space remains on the right of the hero banner.
        # PolicyType.EXTERNAL lets the window grow and shrink freely to any width without the label forcing a min width.
        life_wrap = Gtk.ScrolledWindow()
        life_wrap.set_policy(Gtk.PolicyType.EXTERNAL, Gtk.PolicyType.NEVER)
        life_wrap.set_shadow_type(Gtk.ShadowType.NONE)
        life_wrap.set_can_focus(False)
        life = Gtk.Label(xalign=1, yalign=0.5)
        life.set_can_focus(False)
        life_wrap.add(life)
        hero.pack_end(life_wrap, True, True, 0)
        state = {'tick': 0, 'cols': 0, 'focused': True, 'timer': None, 'char_w': 8.2}

        def measure_char_width():
            try:
                layout = life.create_pango_layout('MMMMMMMMMM')
                layout.set_font_description(Pango.FontDescription('DejaVu Sans Mono 10'))
                w, _ = layout.get_pixel_size()
                if w > 0: state['char_w'] = w / 10.0
            except Exception:
                pass

        def draw_life(advance=True):
            if state['cols'] < 16:
                life.set_markup('')
            else:
                if advance: state['tick'] += 1
                life.set_markup(render_hero_life(state['tick'], state['cols']))
            return True

        def schedule(ms):
            if state['timer'] is not None:
                GLib.source_remove(state['timer'])
            state['timer'] = GLib.timeout_add(ms, draw_life)

        def on_alloc(_w, rect):
            if state['char_w'] <= 0: measure_char_width()
            new_cols = max(0, min(240, int((rect.width - 12) / max(6.0, state['char_w']))))
            if new_cols != state['cols']:
                state['cols'] = new_cols
                draw_life(advance=False)

        life_wrap.connect('realize', lambda *_: measure_char_width())
        life_wrap.connect('size-allocate', on_alloc)
        self.connect('focus-in-event', lambda *_: (state.update(focused=True), schedule(140), False)[2])
        self.connect('focus-out-event', lambda *_: (state.update(focused=False), schedule(500), False)[2])
        schedule(140)
        return hero

    def eye(self):
        if WebKit2 and EYE.is_file():
            ucm = WebKit2.UserContentManager()
            ucm.add_style_sheet(WebKit2.UserStyleSheet(EYE_CSS, WebKit2.UserContentInjectedFrames.ALL_FRAMES,
                                                       WebKit2.UserStyleLevel.USER, None, None))
            ucm.add_script(WebKit2.UserScript(EYE_PACE_JS, WebKit2.UserContentInjectedFrames.ALL_FRAMES,
                                              WebKit2.UserScriptInjectionTime.START, None, None))
            view = WebKit2.WebView.new_with_user_content_manager(ucm)
            view.set_background_color(Gdk.RGBA(9 / 255, 15 / 255, 25 / 255, 1.0))
            view.set_size_request(270, 215)
            view.set_can_focus(False)
            # the eye page stays on its own file: no links, no network
            def policy(v, decision, kind):
                if kind == WebKit2.PolicyDecisionType.NAVIGATION_ACTION:
                    uri = decision.get_navigation_action().get_request().get_uri()
                    if not uri.startswith('file://') or uri.split('#')[0] != EYE.as_uri():
                        decision.ignore(); return True
                if kind == WebKit2.PolicyDecisionType.NEW_WINDOW_ACTION:
                    decision.ignore(); return True
                return False
            view.connect('decide-policy', policy)
            view.connect('context-menu', lambda *a: True)
            view.load_uri(EYE.as_uri())
            # 24 frames a second while you use the manager, 6 while it sits in the background
            def pace(fps):
                js = f'window.__xyzFps = {fps}'
                if hasattr(view, 'evaluate_javascript'): view.evaluate_javascript(js, -1, None, None, None, None, None)
                else: view.run_javascript(js, None, None, None)
            self.connect('focus-in-event', lambda *_: (pace(24), False)[1])
            self.connect('focus-out-event', lambda *_: (pace(6), False)[1])
            return view
        art = Gtk.Label()
        art.set_markup(f'<span font_family="DejaVu Sans Mono" foreground="#87deea" size="14000" line_height="0.9">{GLib.markup_escape_text(ASCII_EYE)}</span>')
        art.set_size_request(230, 150)
        return art

    def matches(self, row):
        q = self.search.get_text().strip().lower()
        return not q or q in row.search_text

    def load(self):
        if self.loading: return
        self.loading = True
        if not self.loaded_at: self.status.set_text('Reading projects…')
        def work():
            try: data = json.loads(xyz('list', '--json', timeout=120)); err = None
            except Exception as e: data, err = [], str(e)
            GLib.idle_add(self.show, data, err)
        threading.Thread(target=work, daemon=True).start()

    def show(self, projects, err):
        self.loading = False; self.loaded_at = time.time()
        scroll = self.listbox.get_parent().get_parent().get_vadjustment().get_value() if self.listbox.get_parent() else 0
        for child in self.listbox.get_children(): self.listbox.remove(child)
        if err:
            self.status.set_text(f'Could not read the projects: {err}'); return
        projects.sort(key=lambda p: -(p.get('active') or (p.get('last') or {}).get('at', 0)))
        self.projects = [p for p in projects if not p.get('error')]
        for p in projects: self.listbox.add(self.card(p))
        self.listbox.show_all()
        GLib.idle_add(lambda: self.listbox.get_parent().get_parent().get_vadjustment().set_value(scroll) and False)
        unsaved = sum(1 for p in projects if p.get('unsaved'))
        self.status.set_text(f'{len(projects)} projects in {ROOT}' + (f' · {unsaved} with unsaved work' if unsaved else '') + f' · most active first · updated {time.strftime("%H:%M")}')

    def card(self, p):
        row = Gtk.ListBoxRow(activatable=False)
        row.search_text = f"{p['name']} {p.get('about', '')}".lower()
        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        outer.get_style_context().add_class('project-card')
        row.add(outer)

        if p.get('error'):
            top_err = Gtk.Box(spacing=8)
            title = Gtk.Label(label=p['name'], xalign=0); title.get_style_context().add_class('project-name')
            top_err.pack_start(title, True, True, 0)
            rm = Gtk.Button(label='Remove')
            rm.get_style_context().add_class('danger')
            rm.set_tooltip_text('Remove this entry from the XYZ list (never deletes your files)')
            rm.connect('clicked', lambda *_: self.confirm_remove(p))
            top_err.pack_end(rm, False, False, 0)
            outer.pack_start(top_err, False, False, 0)
            outer.pack_start(Gtk.Label(label=f"⚠ {p['error']}", xalign=0), False, False, 0)
            return row

        top = Gtk.Box(spacing=8)
        title = Gtk.Label(xalign=0)
        title.set_markup(f'<span foreground="#87deea">◉</span>  {GLib.markup_escape_text(p["name"])}')
        title.get_style_context().add_class('project-name')
        top.pack_start(title, False, False, 0)
        def chip(text, cls):
            l = Gtk.Label(label=text); l.get_style_context().add_class('chip'); l.get_style_context().add_class(cls)
            top.pack_start(l, False, False, 0)
        if p.get('liveLabel'): chip(f"live {p['liveLabel']}", 'chip-live')
        if p.get('unsaved'): chip(f"{p['unsaved']} unsaved", 'chip-unsaved')
        if p.get('lanes'): chip(f"{p['lanes']} lane{'s' if p['lanes'] != 1 else ''} open", 'chip-lanes')
        outer.pack_start(top, False, False, 0)

        if p.get('about'):
            plain = p['about'].replace('**', '').replace('`', '')  # notes are markdown; show them as plain words
            about = Gtk.Label(label=plain, xalign=0, wrap=True, max_width_chars=110, lines=2, ellipsize=Pango.EllipsizeMode.END)
            outer.pack_start(about, False, False, 0)
        last = p.get('last')
        if last:
            meta = Gtk.Label(xalign=0, ellipsize=Pango.EllipsizeMode.END)
            act = p.get('active') or last['at']
            meta.set_text(f"active {ago(act)} · last receipt {last['id']} ({ago(last['at'])}, {last.get('who', '')}): {last['title']}")
            meta.get_style_context().add_class('dim')
            outer.pack_start(meta, False, False, 0)

        buttons = Gtk.Box(spacing=6)
        def button(label, tip, fn, sensitive=True):
            b = Gtk.Button(label=label); b.set_tooltip_text(tip); b.set_sensitive(sensitive)
            b.connect('clicked', lambda *_: fn(b)); buttons.pack_start(b, False, False, 0); return b
        x_current = Path(p['x']) / 'current'
        live = x_current.exists()
        home_name = Path(p['home']).name
        xb = button(f"{home_name}  ·  live {p.get('liveLabel') or ''}".rstrip() + "  (X)" if live else f"{home_name}  (X)",
               f"The live version: {x_current.resolve() if live else 'nothing promoted yet'}", lambda b: open_path(x_current.resolve()), live)
        if live: xb.get_style_context().add_class('x-live')
        button('Source (Y)', p['y'], lambda b: open_path(p['y']))
        button('Memory (Z)', p['z'], lambda b: open_path(p['z']))
        notes = Path(p['z']) / 'NOTES.md'
        button('Notes', str(notes), lambda b: open_path(notes), notes.exists())
        tdir = terminal_dir(p)
        button('Terminal', f"Open a terminal in {tdir}", lambda b: self.terminal(tdir))
        button('Extract .zip', f"X, Y and Z in one .zip, to {ROOT / 'exports'}", lambda b: self.extract(p, b))
        rm = Gtk.Button(label='Remove')
        rm.get_style_context().add_class('danger')
        rm.set_tooltip_text(f"Remove {p['name']} from the XYZ list (never deletes your files)")
        rm.connect('clicked', lambda *_: self.confirm_remove(p))
        buttons.pack_end(rm, False, False, 0)
        outer.pack_start(buttons, False, False, 2)
        return row

    def create(self):
        d = Gtk.Dialog(title='New project', transient_for=self, modal=True)
        d.add_button('Cancel', Gtk.ResponseType.CANCEL); d.add_button('Create', Gtk.ResponseType.OK)
        d.set_default_response(Gtk.ResponseType.OK)
        area = d.get_content_area(); area.set_spacing(8); area.set_border_width(14)
        area.add(Gtk.Label(label=f'What is it called? It goes in the library: {ROOT}/<Name>/X, Y, Z', xalign=0))
        entry = Gtk.Entry(activates_default=True); area.add(entry)
        d.show_all()
        name = entry.get_text().strip() if d.run() == Gtk.ResponseType.OK else ''
        d.destroy()
        if not name: return
        try: r = json.loads(xyz('create', name, '--json'))
        except Exception as e:
            m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE, text=f"{name} couldn't be made")
            m.format_secondary_text(str(e)); m.run(); m.destroy(); return
        self.load()
        m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.INFO, buttons=Gtk.ButtonsType.NONE, text=f"{r['name']} is ready")
        m.format_secondary_text(f"Work in {Path(r['home']) / 'Y'}")
        m.add_button('Open Y', 1); m.add_button('Terminal in Y', 2); m.add_button('Close', 0)
        a = m.run(); m.destroy()
        if a == 1: open_path(Path(r['home']) / 'Y')
        elif a == 2: self.terminal(Path(r['home']) / 'Y')

    def terminal(self, path):
        if not open_terminal(path):
            m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE, text="No terminal found")
            m.format_secondary_text(f"Install one (gnome-terminal, xfce4-terminal, konsole…), or open {path} by hand."); m.run(); m.destroy()

    def extract(self, p, button):
        button.set_sensitive(False); button.set_label('Extracting…')
        def work():
            try: r = json.loads(xyz('extract', p['name'], '--json')); err = None
            except Exception as e: r, err = None, str(e)
            GLib.idle_add(self.extracted, p, button, r, err)
        threading.Thread(target=work, daemon=True).start()

    def extracted(self, p, button, r, err):
        button.set_sensitive(True); button.set_label('Extract .zip')
        if err:
            d = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE, text=f"{p['name']} couldn't be extracted")
            d.format_secondary_text(err); d.run(); d.destroy(); return
        size = r['size'] / 1e6
        d = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.INFO, buttons=Gtk.ButtonsType.NONE, text=f"{p['name']} extracted")
        d.format_secondary_text(f"{r['file']}\n{size:.1f} MB · {r['y']} files from Y · {r['receipts']} receipts from Z"
                                + (f"\n{r['unsaved']} unsaved file(s) are in the zip but not in a receipt." if r.get('unsaved') else ''))
        d.add_button('Show in folder', 1); d.add_button('Close', 0)
        if d.run() == 1: open_path(Path(r['file']).parent)
        d.destroy()

    def confirm_remove(self, p):
        entry = find_root_entry(p)
        if entry is None:
            m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE, text=f"{p['name']} not found in {ROOT}")
            m.run(); m.destroy(); return
        is_link = entry.is_symlink()
        detail = (
            f"Only the link in {ROOT} will be removed.\nYour project folder at {os.readlink(entry)} stays untouched."
            if is_link else
            f"Its XYZ entry will be moved to {ROOT / '.removed'} (nothing is deleted; you can move it back anytime)."
        )
        m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.QUESTION, buttons=Gtk.ButtonsType.NONE,
                              text=f"Remove {p['name']} from the XYZ list?")
        m.format_secondary_text(detail)
        m.add_button('Cancel', Gtk.ResponseType.CANCEL)
        m.add_button('Remove from list', Gtk.ResponseType.OK)
        ok = m.run() == Gtk.ResponseType.OK
        m.destroy()
        if not ok: return
        try:
            res = remove_from_list(p)
        except Exception as e:
            err = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE, text=f"Couldn't remove {p['name']}")
            err.format_secondary_text(str(e)); err.run(); err.destroy(); return
        self.load()
        note = f"Removed link {res['entry']}" if res['kind'] == 'unlink' else f"Moved to {res['moved_to']}"
        self.status.set_text(f"Removed {p['name']} from list · {note}")

    def backup_usb(self):
        if not self.projects:
            m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.INFO, buttons=Gtk.ButtonsType.CLOSE, text='No projects to back up')
            m.run(); m.destroy(); return

        d = Gtk.Dialog(title='Backup to USB', transient_for=self, modal=True)
        d.set_default_size(520, -1)
        cancel_btn = d.add_button('Close', Gtk.ResponseType.CANCEL)
        start_btn = d.add_button('Start backup', Gtk.ResponseType.OK)
        area = d.get_content_area(); area.set_spacing(10); area.set_border_width(14)

        area.add(Gtk.Label(label='Choose a mounted USB drive (or any backup folder):', xalign=0))
        dest_row = Gtk.Box(spacing=6)
        drive_combo = Gtk.ComboBoxText()
        dest_row.pack_start(drive_combo, True, True, 0)
        refresh_btn = Gtk.Button(label='Refresh')
        browse_btn = Gtk.Button(label='Choose folder…')
        dest_row.pack_start(refresh_btn, False, False, 0)
        dest_row.pack_start(browse_btn, False, False, 0)
        area.add(dest_row)

        drive_paths = []
        custom_path = [None]

        def populate_drives():
            drive_combo.remove_all()
            drive_paths.clear()
            for drv in list_usb_drives():
                label = f"{drv['label']}  ({drv['mountpoint']} · {human_bytes(drv['free_bytes'])} free)"
                drive_combo.append_text(label)
                drive_paths.append(drv['mountpoint'])
            if custom_path[0] and custom_path[0] not in drive_paths:
                try: free = human_bytes(shutil.disk_usage(custom_path[0]).free)
                except OSError: free = '?'
                drive_combo.append_text(f"{Path(custom_path[0]).name}  ({custom_path[0]} · {free} free)")
                drive_paths.append(custom_path[0])
            if drive_paths:
                drive_combo.set_active(len(drive_paths) - 1 if custom_path[0] else 0)
                start_btn.set_sensitive(True)
            else:
                drive_combo.append_text('No USB drive detected — plug one in and click Refresh, or Choose folder…')
                drive_combo.set_active(0)
                start_btn.set_sensitive(False)

        def on_browse(_btn):
            fc = Gtk.FileChooserDialog(title='Choose backup folder or USB drive', transient_for=d,
                                       action=Gtk.FileChooserAction.SELECT_FOLDER)
            fc.add_button('Cancel', Gtk.ResponseType.CANCEL)
            fc.add_button('Select', Gtk.ResponseType.OK)
            media = Path('/media') / os.environ.get('USER', '')
            if media.is_dir(): fc.set_current_folder(str(media))
            if fc.run() == Gtk.ResponseType.OK:
                custom_path[0] = fc.get_filename()
                populate_drives()
            fc.destroy()

        refresh_btn.connect('clicked', lambda *_: populate_drives())
        browse_btn.connect('clicked', on_browse)
        populate_drives()

        all_radio = Gtk.RadioButton.new_with_label(None, f'All projects ({len(self.projects)})')
        one_radio = Gtk.RadioButton.new_with_label_from_widget(all_radio, 'One project:')
        one_row = Gtk.Box(spacing=8)
        one_row.pack_start(one_radio, False, False, 0)
        proj_combo = Gtk.ComboBoxText()
        for p in self.projects: proj_combo.append_text(p['name'])
        proj_combo.set_active(0)
        proj_combo.set_sensitive(False)
        one_radio.connect('toggled', lambda r: proj_combo.set_sensitive(r.get_active()))
        one_row.pack_start(proj_combo, True, True, 0)
        area.add(all_radio)
        area.add(one_row)

        live_check = Gtk.CheckButton(label='Include live X versions (--with-live, larger & slower)')
        area.add(live_check)

        prog = Gtk.ProgressBar(show_text=True)
        prog_label = Gtk.Label(xalign=0); prog_label.get_style_context().add_class('dim')
        area.add(prog); area.add(prog_label)

        running = [False]
        cancel_ev = threading.Event()

        def set_controls(enabled):
            for w in (drive_combo, refresh_btn, browse_btn, all_radio, one_radio, live_check, start_btn):
                w.set_sensitive(enabled)
            proj_combo.set_sensitive(enabled and one_radio.get_active())

        def on_response(_dlg, resp):
            if resp == Gtk.ResponseType.OK and not running[0]:
                idx = drive_combo.get_active()
                if idx < 0 or idx >= len(drive_paths): return
                dest = drive_paths[idx]
                selected = self.projects if all_radio.get_active() else [self.projects[proj_combo.get_active()]]
                with_live = live_check.get_active()
                running[0] = True
                cancel_ev.clear()
                set_controls(False)
                cancel_btn.set_label('Cancel backup')
                prog.set_fraction(0.0); prog.set_text('Starting…')

                def on_prog(i, total, name):
                    def ui():
                        prog.set_fraction((i - 1) / max(1, total))
                        prog.set_text(f'{i} / {total}')
                        prog_label.set_text(f'Backing up {name}…')
                        return False
                    GLib.idle_add(ui)

                def finish(res, err):
                    running[0] = False
                    d.destroy()
                    if err:
                        em = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE, text='USB backup failed')
                        em.format_secondary_text(err); em.run(); em.destroy(); return
                    title = 'USB backup cancelled' if res['cancelled'] else 'USB backup complete'
                    lines = [f"{len(res['ok'])} project(s) backed up ({human_bytes(res['total_bytes'])})", f"Saved to: {res['dir']}"]
                    if res['failed']:
                        lines.append(f"{len(res['failed'])} failed: " + ', '.join(f"{x['name']} ({x['error']})" for x in res['failed'][:4]))
                    lines.append('Disk synced — safe to eject once your file manager finishes.')
                    sm = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.INFO, buttons=Gtk.ButtonsType.NONE, text=title)
                    sm.format_secondary_text('\n'.join(lines))
                    sm.add_button('Open backup folder', 1); sm.add_button('Close', 0)
                    if sm.run() == 1: open_path(res['dir'])
                    sm.destroy()
                    self.status.set_text(f"Backed up {len(res['ok'])} project(s) to {res['dir']}")

                def work():
                    try:
                        res = backup_projects_to_dir(selected, dest, with_live=with_live, on_progress=on_prog, cancel_event=cancel_ev)
                        GLib.idle_add(finish, res, None)
                    except Exception as e:
                        GLib.idle_add(finish, None, str(e))

                threading.Thread(target=work, daemon=True).start()
            else:
                if running[0]:
                    cancel_ev.set()
                    prog_label.set_text('Cancelling after current project…')
                else:
                    d.destroy()

        d.connect('response', on_response)
        d.show_all()

    def clean_versions(self, button):
        button.set_sensitive(False); button.set_label('Scanning…')
        def scan_work():
            try: preview = json.loads(xyz('prune', '--all', '--dry-run', '--json', timeout=120)); err = None
            except Exception as e: preview, err = None, str(e)
            GLib.idle_add(self.confirm_clean_versions, button, preview, err)
        threading.Thread(target=scan_work, daemon=True).start()

    def confirm_clean_versions(self, button, preview, err):
        button.set_sensitive(True); button.set_label('Clean versions')
        if err:
            m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE, text="Couldn't scan old versions")
            m.format_secondary_text(err); m.run(); m.destroy(); return
        if not preview.get('totalRemoved'):
            m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.INFO, buttons=Gtk.ButtonsType.CLOSE, text='Already clean')
            m.format_secondary_text('Every project is already keeping at most the latest live version + 2 versions behind.')
            m.run(); m.destroy(); return
        affected = [p for p in preview.get('projects', []) if p.get('removed')]
        affected.sort(key=lambda p: -p.get('freedBytes', 0))
        details = [f"• {p['name']}: {len(p['removed'])} old version(s) ({human_bytes(p['freedBytes'])})" for p in affected[:10]]
        if len(affected) > 10: details.append(f"…and {len(affected) - 10} more project(s)")
        m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.QUESTION, buttons=Gtk.ButtonsType.NONE,
                              text=f"Clean {preview['totalRemoved']} old live version(s) ({human_bytes(preview['totalFreed'])})?")
        m.format_secondary_text(
            "Keeps the current live version + 2 versions behind (3 total) per project.\n"
            "Full history stays safe in Memory (Z), so older versions can still be rebuilt anytime.\n\n"
            + '\n'.join(details)
        )
        m.add_button('Cancel', Gtk.ResponseType.CANCEL)
        m.add_button('Clean up', Gtk.ResponseType.OK)
        ok = m.run() == Gtk.ResponseType.OK
        m.destroy()
        if not ok: return
        button.set_sensitive(False); button.set_label('Cleaning…')
        def run_work():
            try: res = json.loads(xyz('prune', '--all', '--json', timeout=300)); rerr = None
            except Exception as e: res, rerr = None, str(e)
            GLib.idle_add(self.cleaned_versions, button, res, rerr)
        threading.Thread(target=run_work, daemon=True).start()

    def cleaned_versions(self, button, res, err):
        button.set_sensitive(True); button.set_label('Clean versions')
        if err:
            m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.ERROR, buttons=Gtk.ButtonsType.CLOSE, text='Cleanup failed')
            m.format_secondary_text(err); m.run(); m.destroy(); return
        msg = f"Removed {res['totalRemoved']} old live version(s) · freed {human_bytes(res['totalFreed'])}"
        self.status.set_text(msg)
        m = Gtk.MessageDialog(transient_for=self, message_type=Gtk.MessageType.INFO, buttons=Gtk.ButtonsType.CLOSE, text='Old versions cleared')
        m.format_secondary_text(msg + '\nKept the latest live version + 2 behind for every project.')
        m.run(); m.destroy()


if __name__ == '__main__':
    win = Manager()
    win.connect('destroy', Gtk.main_quit)
    win.show_all()
    Gtk.main()
