"""Drives uplink's web UI in Chromium, or another browser of Playwright's
(`firefox`), as a user would with the keyboard.

  uplink-ui STEP [BROWSER]

Most app steps start from the Inbox. Each step prints a JSON summary, and the
test script checks the Gmail side between app steps. Screenshots go to
/tmp/screenshots.
"""

import base64
import json
import os
import re
import sys
from collections import Counter
from time import monotonic
from urllib.parse import unquote, urlsplit

from playwright.sync_api import Error, expect, sync_playwright

SHOTS = "/tmp/screenshots"
os.makedirs(SHOTS, exist_ok=True)


def subjects(page):
    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    return [row.locator("[class*=subject]").inner_text() for row in rows.all()]


def sign_in(page):
    """Signs the page's browser in on the login page, on the way to the
    Inbox, which it comes to."""
    url = os.environ["UPLINK_URL"]
    page.goto(url + "/inbox")
    expect(page).to_have_url(url + "/login?next=%2Finbox")
    log_in(page, os.environ["UPLINK_PASSWORD"])
    expect(page).to_have_url(url + "/inbox")


def log_in(page, password):
    page.get_by_label("Password").fill(password)
    page.get_by_role("button", name="Log in").click()


def inbox(page):
    page.goto(os.environ["UPLINK_URL"] + "/inbox")
    expect(page.get_by_role("listbox", name="Messages").get_by_role("option")).not_to_have_count(0, timeout=30000)


def layout_line(width, scene, invariant, element, detail, screenshot):
    return f"{width}px {scene}: {invariant} {element} — {detail} ({screenshot})"


def layout_frame(page):
    return page.evaluate_handle("""() => {
      const element = document.querySelector('[data-layout-violation="first"]');
      const positions = [];
      for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
        positions.push([parent, parent.scrollLeft, parent.scrollTop]);
      }
      element?.scrollIntoView({block: 'nearest', inline: 'nearest', behavior: 'instant'});
      return positions;
    }""")


def layout_screenshot(page, scene, width):
    filename = f"layout-{scene}-{width}.png"
    positions = layout_frame(page)
    try:
        page.screenshot(
            path=f"{SHOTS}/{filename}",
            style="[data-layout-violation] { outline: 2px solid magenta !important; outline-offset: -2px !important; }",
        )
    finally:
        positions.evaluate("positions => positions.forEach(([el, left, top]) => el.scrollTo({left, top, behavior: 'instant'}))")
        positions.dispose()
    return f"screenshots/{filename}"


def layout_fixture(page):
    with open(os.environ["UPLINK_LAYOUT_JS"]) as source:
        probe = source.read()
    width = 390
    page.set_viewport_size({"width": width, "height": 844})

    def scroll_box(overflow):
        return (f'<div aria-label="Scroll box" style="width: 80px; overflow: {overflow}">'
                '<div style="width: 120px; height: 20px"></div></div>')

    def date_box(overflow, text="Nov 24"):
        return ('<div style="display: grid; grid-template-columns: 24px">'
                f'<span aria-label="Date" style="white-space: nowrap; {overflow}">{text}</span></div>')

    def overlapping(position, top):
        return ('<div aria-label="First text" style="position: absolute; left: 20px; top: 20px">First text</div>'
                f'<div aria-label="Second text" style="position: {position}; left: 22px; top: {top}px">Second text</div>')

    def listbox(title):
        return '<div role="listbox">' + ''.join(
            f'<div role="option" aria-label="{label}" style="display: flex; flex-wrap: wrap; width: 120px; gap: 4px">'
            f'<span class="title {label}">{text}</span><span class="date">Nov 24</span></div>'
            for label, text in [("First", "Short"), ("Second", "Brief"), ("Third", title)]
        ) + '</div>'

    def button(label):
        return f'<button aria-label="{label}" style="width: 16px; height: 16px; padding: 0"></button>'

    def clipped_buttons(overflow):
        return (
            f'<div id="clip" style="overflow: {overflow}; width: 60px; height: 45px;">'
            '<button aria-label="Partial" style="display: block; width: 30px; height: 30px"></button>'
            '<button aria-label="Whole" style="display: block; width: 30px; height: 30px"></button>'
            '</div><script>document.getElementById("clip").scrollTop = 15</script>'
        )

    def scrolled_obstruction(size):
        return (
            '<div style="height: 30px">' + button("Outside") + '</div>'
            '<div id="clip" style="overflow: auto; width: 60px; height: 30px">'
            f'<button aria-label="Inside" style="display: block; width: {size}px; height: {size}px"></button>'
            '<div style="height: 30px"></div>'
            '</div><script>document.getElementById("clip").scrollTop = 23</script>'
        )

    fixed = '<div aria-label="Fixed box" style="position: fixed; left: {}px; width: 40px; height: 20px"></div>'
    grid = ('<div style="display: grid; grid-template-areas: &quot;main side&quot;">'
            '<span style="grid-area: main">Main</span><span aria-label="Side cell" {}>Side</span></div>')

    def image_rows(style):
        image = '<img alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"'
        rows = f'<div role="option"><input>{image}></div>' * 2
        return (
            '<style>[role=option] {width:100px;display:flex;align-items:start;height:36px;position:relative}'
            'input {width:30px;height:12px;margin:0} img {width:12px;height:12px}</style>'
            f'<div role="listbox">{rows}'
            f'<div role="option" aria-label="Third"><input>{image} style="{style}"></div></div>'
        )

    cases = [
        ("root-overflow", '<div style="width: 450px; height: 20px"></div>', [("I1a", "Fixture root", None)]),
        ("root-fits", '<div style="width: 100%; height: 20px"></div>', []),
        ("scroll-box", scroll_box("auto"), [("I1b", "Scroll box", None)]),
        ("horizontal-strip", scroll_box("auto hidden"), []),
        ("fixed-overflow", fixed.format(-20), [("I1c", "Fixed box", None)]),
        ("fixed-fits", fixed.format(0), []),
        ("text-spill", date_box(""), [("I2", "Date", "spill")]),
        ("text-spill-below-fold", '<main style="height:120px;overflow:auto"><div style="height:240px"></div>'
         f'{date_box("")}</main>', [("I2", "Date", "spill")]),
        ("text-cut", date_box("overflow: hidden"), [("I2", "Date", "cut")]),
        ("text-ellipsis", date_box("overflow: hidden; text-overflow: ellipsis"), []),
        ("unplaced-cell", grid.format(""), [("I3", "Side cell", None)]),
        ("placed-cell", grid.format('style="grid-area: side"'), []),
        ("overlapping-text", overlapping("absolute", 21), [("I4", "First text", None)]),
        ("separate-text", overlapping("absolute", 50), []),
        ("separate-layers", overlapping("fixed", 21), []),
        ("wrapped-row", listbox("A longer title"), [("I5", "Third", None)]),
        ("aligned-rows", listbox("Small"), []),
        ("close-buttons", '<div style="display: flex; gap: 2px">' + button("First") + button("Second") + '</div>',
         [("I6", "First", None), ("I6", "Second", None)]),
        ("lone-button", button("First"), []),
        ("scrolled-target", clipped_buttons("auto"), []),
        ("scrolled-obstruction", scrolled_obstruction(30), []),
        ("hidden-target", clipped_buttons("hidden"), [("I6", "Partial", None)]),
        ('clipped-target', """
<style>button{box-sizing:border-box;padding:0}.wrap{width:16px;overflow:hidden;display:inline-block;vertical-align:top}</style>
<div class="wrap">
<button aria-label="clipped" style="width:40px;height:24px">
</button>
</div><button aria-label="adjacent" style="margin-left:2px;width:24px;height:24px;vertical-align:top">
</button>
""", [('I6', 'clipped', None)]),
        ('cohort-hidden', """
<style>.cell{display:inline-block;width:65px;height:20px}.hide{visibility:hidden}.wrap{display:block}</style>
<div role="listbox">
<div role="option">
<span class="title cell">One</span>
<span class="date cell">Mon</span>
<span class="extra cell wrap hide">Unused</span>
</div>
<div role="option">
<span class="title cell">Two</span>
<span class="date cell">Tue</span>
<span class="extra cell wrap hide">Unused</span>
</div>
<div role="option">
<span class="title cell">Three</span>
<span class="date cell">Wed</span>
<span class="extra cell hide">Unused</span>
</div>
</div>
""", []),
        ('cohort-visible', """
<style>.cell{display:inline-block;width:65px;height:20px}.hide{visibility:hidden}.wrap{display:block}</style>
<div role="listbox">
<div role="option">
<span class="title cell">One</span>
<span class="date cell">Mon</span>
<span class="extra cell wrap">Unused</span>
</div>
<div role="option">
<span class="title cell">Two</span>
<span class="date cell">Tue</span>
<span class="extra cell wrap">Unused</span>
</div>
<div role="option" aria-label="Third">
<span class="title cell">Three</span>
<span class="date cell">Wed</span>
<span class="extra cell">Unused</span>
</div>
</div>
""", [('I5', 'Third', None)]),
        ('grid-contents', """
<div style="display:grid;grid-template-areas:'first second'">
<div style="display:contents">
<span style="grid-area:first">First</span>
<span aria-label="Unplaced">Unplaced</span>
</div>
</div>
""", [('I3', 'Unplaced', None)]),
        ('inline-block', """
<div aria-label="Text" style="display:inline-block;width:14px;white-space:nowrap">Visible overflow</div>
""", [('I2', 'Text', 'spill')]),
        ('layer-contents', """
<style>.wrapper{display:contents;position:relative;z-index:1}.text{position:absolute;top:20px;left:20px}</style>
<div class="wrapper">
<div class="text" aria-label="First text">Overlap</div>
</div>
<div class="text">Overlap</div>
""", [('I4', 'First text', None)]),
        ('layer-positioned', """
<style>.text{position:absolute;top:20px;left:20px}.overlay{z-index:1}</style>
<div class="text overlay">Overlap</div>
<div class="text">Overlap</div>
""", []),
        ('layer-same', """
<style>.text{position:absolute;top:20px;left:20px}</style>
<div class="text" aria-label="First text">Overlap</div>
<div class="text">Overlap</div>
""", [('I4', 'First text', None)]),
        ('scroll-clean', """
<div id="strip" style="width:130px;overflow:auto hidden">
<div style="width:400px;padding-left:180px;box-sizing:border-box">
<div style="width:245px;white-space:nowrap">This text scrolls in its own box</div>
</div>
</div>
<script>strip.scrollLeft=140</script>
""", []),
        ('scroll-clipped-circles', """
<style>button{width:16px;height:16px;padding:0;position:absolute;top:0}</style>
<div style="width:100px;overflow:auto hidden">
<div style="position:relative;width:200px;height:30px">
<button aria-label="A" style="left:112px">
</button>
<button aria-label="B" style="left:130px">
</button>
</div>
</div>
""", []),
        ('scroll-spill', """
<div id="strip" style="width:130px;overflow:auto hidden">
<div style="width:400px;padding-left:180px;box-sizing:border-box">
<div aria-label="Text" style="width:20px;white-space:nowrap">This text spills visibly and continues outside the scrolling window</div>
</div>
</div>
<script>strip.scrollLeft=140</script>
""", [('I2', 'Text', 'spill')]),
        ('transformed-target', """
<style>button{box-sizing:border-box;padding:0}</style>
<div style="height:24px;width:16px;position:relative">
<div style="width:32px;height:48px;overflow:hidden;transform:scale(.5);transform-origin:top left">
<button aria-label="clipped" style="width:80px;height:48px">
</button>
</div>
<button aria-label="adjacent" style="position:absolute;left:18px;top:0;width:24px;height:24px">
</button>
</div>
""", [('I6', 'clipped', None)]),
        ('visibility-override', """
<div style="visibility:hidden">
<div aria-label="Text" style="visibility:visible;display:inline-block;width:14px;white-space:nowrap">Visible overflow</div>
</div>
""", [('I2', 'Text', 'spill')]),

        ("nested-cut", '<div style="width:35px; overflow:hidden"><div style="width:45px; overflow:auto hidden">'
         f'{date_box("", "November")}</div></div>', [("I2", "Date", "spill"), ("I2", "Date", "cut")]),
        ("fully-scrolled-obstruction", scrolled_obstruction(16), []),
        ("visible-descendant-overlap",
         '<div style="visibility:hidden"><div aria-label="First text" '
         'style="visibility:visible;position:absolute;left:20px;top:20px">Overlap</div></div>'
         '<div style="position:absolute;left:20px;top:21px">Overlap</div>',
         [("I4", "First text", None)]),
        ('hidden-grid-visible-item', """
<div style="visibility:hidden;display:grid;grid-template-areas:'named'">
        <span aria-label="visible item" style="visibility:visible">visible item</span>
      </div>
""", [('I3', 'visible item', None)]),
        ('hidden-grid-visible-anonymous-item', """
<div style="visibility:hidden;display:grid;grid-template-areas:'named'">
        <span aria-label="visible text" style="display:contents;visibility:visible">visible text</span>
      </div>
""", [('I3', 'visible text', None)]),
        ('opacity-through-contents', """
<div style="display:grid;grid-template-areas:'named'">
        <span style="display:contents;opacity:0"><span>opacity zero</span></span>
      </div>
""", []),
        ('boxless-layer', """
<div style="position:relative">
        <span aria-label="Alpha" style="position:absolute;top:0;left:0">Alpha</span>
        <div style="display:contents;position:relative;z-index:1">
          <span style="position:absolute;top:0;left:0">Bravo</span>
        </div>
      </div>
""", [('I4', 'Alpha', None)]),
        ('fixed-absolute-sticky-layers', """
<div>Normal</div>
      <div style="position:fixed;top:8px;left:8px">Fixed</div>
      <div style="position:absolute;z-index:1;top:8px;left:8px">Absolute</div>
      <div style="position:sticky;z-index:1;top:0;margin-top:-18px">Sticky</div>
""", []),
        ('nested-scroll-then-hidden', """
<div style="width:130px;overflow:hidden">
        <div style="width:180px;overflow:auto hidden">
          <div aria-label="Text" style="width:50px;white-space:nowrap;font:16px monospace">ABCDEFGHIJKLMNOPQRSTUVWX</div>
        </div>
      </div>
""", [('I2', 'Text', 'cut'), ('I2', 'Text', 'spill')]),
        ('transformed-absolute-containing-block', """
<div style="overflow:hidden;width:40px;height:40px;transform:translateX(10px)">
        <button aria-label="A" style="position:absolute;left:42px;top:0;width:16px;height:16px;padding:0"></button>
        <button aria-label="B" style="position:absolute;left:60px;top:0;width:16px;height:16px;padding:0"></button>
      </div>
""", []),
        ('transformed-fixed-containing-block', """
<div style="overflow:hidden;width:40px;height:40px;transform:scale(1.2);transform-origin:0 0">
        <button aria-label="A" style="position:fixed;left:42px;top:0;width:16px;height:16px;padding:0"></button>
        <button aria-label="B" style="position:fixed;left:60px;top:0;width:16px;height:16px;padding:0"></button>
      </div>
""", []),
        ('rotated-asymmetric-border-clip', """
<div id="rotated-clipper" style="position:relative;width:40px;height:40px;border-left:20px solid;overflow:hidden;transform:rotate(180deg)">
        <button aria-label="A" style="position:absolute;left:-20px;top:0;width:16px;height:16px;padding:0"></button>
        <button aria-label="B" style="position:absolute;left:-4px;top:0;width:16px;height:16px;padding:0"></button>
      </div>
""", []),
        ('scaled-asymmetric-border-clip', """
<div style="position:relative;width:40px;height:40px;border-left:20px solid;overflow:hidden;transform:scale(1.5);transform-origin:0 0">
        <button aria-label="A" style="position:absolute;left:-20px;top:0;width:16px;height:16px;padding:0"></button>
        <button aria-label="B" style="position:absolute;left:-4px;top:0;width:16px;height:16px;padding:0"></button>
      </div>
""", []),
        ('inline-link-exception', """
<p>See <a href="#x">x</a> <button style="width:16px;height:16px;padding:0" aria-label="button 1"></button><button style="width:16px;height:16px;padding:0" aria-label="button 2"></button>.</p>
""", [('I6', 'button 1', None), ('I6', 'button 2', None)]),
        ("translated-narrow-clip", '<div style="width:10px;height:40px;transform:translate(0);overflow:hidden">'
         '<button aria-label="Narrow" style="position:absolute;top:0;left:0;width:30px;height:30px;padding:0"></button>'
         '</div>', []),
        ("image-input-lines", image_rows("margin-top:20px"), [("I5", "Third", None)]),
        ("hidden-image-excluded", image_rows("margin-top:20px;visibility:hidden"), []),
        ("positioned-image-cell", image_rows("position:absolute;top:20px"), [("I5", "Third", None)]),
    ]
    target_labels = {
        "transformed-absolute-containing-block": [], "transformed-fixed-containing-block": [],
        "scaled-asymmetric-border-clip": ["B"], "inline-link-exception": ["button 1", "button 2"],
    }
    failures = []
    for name, body, expected in cases:
        scene = f"fixture-{name}"
        page.set_content(f'<!doctype html><html aria-label="Fixture root"><body style="margin: 0">{body}</body></html>')
        if name == "rotated-asymmetric-border-clip":
            try:
                page.evaluate(probe, {"outline": True})
            except Error as error:
                if "Unsupported layout transform on div#rotated-clipper" not in str(error):
                    raise
            else:
                failures.append(f"{scene}: expected the unsupported transform error")
            continue
        sample = page.evaluate(probe, {"outline": True})
        if name in target_labels:
            labels = [target["element"]["label"] for target in sample["targets"]]
            if labels != target_labels[name]:
                failures.append(f"{scene}: expected targets {target_labels[name]}, got {labels}")
        if name == "translated-narrow-clip":
            widths = [target["width"] for target in sample["targets"]]
            if widths != [10]:
                failures.append(f"{scene}: expected a 10 px clipped target, got widths {widths}")
        violations = sample["violations"]
        expected = Counter(expected)
        actual = Counter((v["invariant"], v["element"]["label"], v["detail"].get("kind")) for v in violations)
        if actual == expected:
            continue
        screenshot = layout_screenshot(page, scene, width)
        for v in violations:
            failures.append(layout_line(width, scene, v["invariant"], v["element"], v["detail"], screenshot))
        for (invariant, label, kind), count in (expected - actual).items():
            failures.append(layout_line(width, scene, invariant, label,
                                        f"missing {count} expected report(s), kind={kind!r}", screenshot))
    return {"failures": failures + layout_gate_fixtures(page, probe)}


def read(page):
    """Opens the second message, then goes back."""
    page.keyboard.press("j")
    page.keyboard.press("Enter")
    expect(page.frame_locator("iframe[title='Message body']").locator("body")).to_contain_text("quixotic")
    page.screenshot(path=f"{SHOTS}/message.png")
    page.emulate_media(color_scheme="dark")
    page.screenshot(path=f"{SHOTS}/message-dark.png")
    page.emulate_media(color_scheme="light")
    page.keyboard.press("u")
    expect(page.get_by_role("listbox", name="Messages")).to_be_visible()
    return {"subjects": subjects(page)}


def archive(page):
    """Archives the second message."""
    before = len(subjects(page))
    page.keyboard.press("j")
    page.keyboard.press("e")
    expect(page.get_by_role("listbox", name="Messages").get_by_role("option")).to_have_count(before - 1)
    expect(page.get_by_role("status")).to_contain_text("Archived 1 message")
    page.screenshot(path=f"{SHOTS}/archived.png")
    return {"subjects": subjects(page), "notice": page.get_by_role("status").inner_text()}


def undo(page):
    """Archives the second message and undoes it from the notice."""
    before = len(subjects(page))
    page.keyboard.press("j")
    page.keyboard.press("e")
    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    expect(rows).to_have_count(before - 1)
    page.get_by_role("status").get_by_role("button", name="Undo").click()
    expect(rows).to_have_count(before)
    return {"subjects": subjects(page)}


def label(page):
    """Selects the first two messages and labels them Projects."""
    page.keyboard.press("x")
    page.keyboard.press("j")
    page.keyboard.press("x")
    page.keyboard.press("l")
    page.keyboard.type("proj")
    page.screenshot(path=f"{SHOTS}/picker.png")
    page.keyboard.press("Enter")
    expect(page.get_by_role("listbox", name="Messages").get_by_text("Projects")).to_have_count(2)
    page.screenshot(path=f"{SHOTS}/labelled.png")
    return {"subjects": subjects(page)}


def search(page):
    """Narrows the Inbox, then searches globally and reloads the result."""
    page.keyboard.press("/")
    expect(page.get_by_role("searchbox", name="Search")).to_have_value("is:mail in:inbox ")
    page.keyboard.type("quixot")
    page.keyboard.press("Enter")
    page.wait_for_url("**/search/is%3Amail%20in%3Ainbox%20quixot")
    expect(page.get_by_text("Nothing found.", exact=True)).to_be_visible()

    page.keyboard.press("/")
    page.keyboard.press("Control+a")
    page.keyboard.type("quixot")
    page.keyboard.press("Enter")
    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    expect(rows).to_have_count(1)
    page.reload()
    expect(rows).to_have_count(1, timeout=10000)
    page.keyboard.press("?")
    expect(page.get_by_role("dialog", name="Keyboard shortcuts")).to_be_visible()
    page.screenshot(path=f"{SHOTS}/search.png")
    return {"path": page.url.split("/", 3)[3], "subjects": subjects(page)}


def reply(page):
    """Finds the (archived) lunch message, replies to it, and sends."""
    page.keyboard.press("/")
    expect(page.get_by_role("searchbox", name="Search")).to_have_value("is:mail in:inbox ")
    page.keyboard.press("Control+a")
    page.keyboard.type("quixot")
    page.keyboard.press("Enter")
    expect(page.get_by_role("listbox", name="Messages").get_by_role("option")).to_have_count(1)
    page.keyboard.press("Enter")
    expect(page.frame_locator("iframe[title='Message body']").locator("body")).to_contain_text("quixotic")
    page.keyboard.press("r")
    expect(page.get_by_role("textbox", name="Subject")).to_have_value("Re: Lunch on Friday")
    # Writing starts in the body, above the quote.
    page.keyboard.type("Friday works. ")
    page.keyboard.press("Control+b")
    page.keyboard.type("See you there!")
    expect(page.get_by_text("Saved")).to_be_visible()
    page.screenshot(path=f"{SHOTS}/compose.png")
    page.keyboard.press("Control+Enter")
    expect(page.get_by_role("status")).to_contain_text("Sent 'Re: Lunch on Friday'")
    page.goto(os.environ["UPLINK_URL"] + "/outbox")
    expect(page.get_by_text("Loading…")).to_have_count(0)
    page.screenshot(path=f"{SHOTS}/outbox.png")
    return {"path": page.url.split("/", 3)[3]}


def matrix(page):
    """Joins the Planning room it is invited to, reads Bob's message, and
    answers."""
    page.get_by_role("navigation").get_by_role("link", name=re.compile(r"^Planning")).click()
    page.get_by_role("button", name="Join").click()
    expect(page.get_by_role("button", name="Leave")).to_be_visible(timeout=15000)
    timeline = page.get_by_role("list", name="Timeline")
    expect(timeline).to_contain_text("Hi from Bob")
    expect(timeline).to_contain_text("org.example.custom")
    # A code block's copy button shows on hover, at its bottom right,
    # where it stays as the block scrolls.
    pre = timeline.locator("pre", has_text="echo x")
    pre.hover()
    copy = timeline.get_by_role("button", name="Copy code")
    expect(copy).to_be_visible()
    pre.evaluate("pre => { pre.scrollLeft = pre.scrollWidth }")
    box, button = pre.bounding_box(), copy.bounding_box()
    assert box["x"] + box["width"] - 40 <= button["x"] and button["x"] + button["width"] <= box["x"] + box["width"], (box, button)
    assert box["y"] + box["height"] - 10 <= button["y"] + button["height"] <= box["y"] + box["height"], (box, button)
    # The line's actions, over its top, leave it to be clicked.
    copy.click(trial=True)
    pre.locator("xpath=ancestor::li[1]").screenshot(path=f"{SHOTS}/room-code.png")
    # Joined, the room's box has the focus.
    expect(page.get_by_role("textbox", name="Message Planning")).to_be_focused()
    page.keyboard.type("Hello from uplink")
    page.keyboard.press("Enter")
    # Shown in the room, it has no notice: the join's stays.
    expect(timeline.get_by_text("Hello from uplink")).to_have_count(1)
    expect(page.get_by_role("status")).to_contain_text("Joined 'Planning'")
    # Only the synced event has the line's menu and reactions.
    line = timeline.get_by_role("listitem").filter(has_text="Hello from uplink").and_(timeline.locator("[data-event]"))
    expect(line).to_have_count(1, timeout=15000)
    expect(timeline.get_by_text("Hello from uplink")).to_have_count(1)
    # The latest message's menu and reactions, at the timeline's bottom,
    # open above it, not cut off by the timeline.
    scroller = timeline.locator("xpath=..")

    def shown_whole(popover):
        box, clip = popover.bounding_box(), scroller.bounding_box()
        assert clip["y"] <= box["y"] and box["y"] + box["height"] <= clip["y"] + clip["height"], (box, clip)

    for button, popover in [("Options", line.get_by_role("menu", name="Options")), ("React", line.get_by_role("dialog", name="React"))]:
        line.hover()
        line.get_by_role("button", name=button, exact=True).click()
        expect(popover).to_be_visible()
        shown_whole(popover)
        page.screenshot(path=f"{SHOTS}/room-{button.lower()}.png")
        line.get_by_role("button", name=button, exact=True).click()
        expect(popover).to_have_count(0)
    timeline.locator("summary", has_text="org.example.custom").click()
    expect(timeline).to_contain_text('"answer": 42')
    page.screenshot(path=f"{SHOTS}/room.png")
    return {"path": page.url.split("/", 3)[3]}


def todos(page):
    """Flags the first message, then adds a to-do of its own in To-dos."""
    first = subjects(page)[0]
    page.keyboard.press("Shift+T")
    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    expect(rows.first.get_by_title("Flagged", exact=False)).to_be_visible()
    page.keyboard.press("g")
    page.keyboard.press("k")
    items = page.get_by_role("listbox", name="To-do list").get_by_role("option")
    expect(items).to_have_count(1)
    page.keyboard.press("a")
    page.keyboard.type("Book the train")
    page.keyboard.press("Enter")
    page.keyboard.press("Escape")
    expect(items).to_have_count(2)
    page.screenshot(path=f"{SHOTS}/todos.png")
    titles = [item.locator("[class*=title]").inner_text() for item in items.all()]
    # The flagged one opens its message.
    page.keyboard.press("Enter")
    expect(page.get_by_role("heading", name=first)).to_be_visible()
    return {"flagged": first, "todos": titles}


def history(page):
    """Lists what was done, then undoes the latest with z."""
    page.keyboard.press("g")
    page.keyboard.press("z")
    items = page.get_by_role("listbox", name="History").get_by_role("option")
    expect(items).not_to_have_count(0)
    before = items.count()
    latest = items.first.locator("[class*=description]").inner_text()
    page.keyboard.press("z")
    expect(items).to_have_count(before + 1)
    expect(items.nth(1)).to_contain_text("undone")
    page.screenshot(path=f"{SHOTS}/history.png")
    return {
        "undid": latest,
        "descriptions": [item.locator("[class*=description]").inner_text() for item in items.all()],
        "undone": [item.locator("[class*=description]").inner_text() for item in items.filter(has_text="undone").all()],
    }


def trash(page):
    """Moves the first message to Trash with #, then shows the Trash."""
    first = subjects(page)[0]
    before = len(subjects(page))
    page.keyboard.press("#")
    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    expect(rows).to_have_count(before - 1)
    expect(page.get_by_role("status")).to_contain_text("Moved 1 message to Trash")
    page.get_by_role("navigation").get_by_role("link", name="Trash").click()
    expect(rows).to_have_count(1)
    return {"trashed": first, "trash": subjects(page)}


def attachment(page):
    """Opens the message with a file attached, downloads the file, and
    forwards the message with another file attached."""
    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    rows.filter(has_text="Quarterly figures").click()
    files = page.get_by_role("list", name="Attachments")
    expect(files).to_contain_text("figures.pdf")
    page.screenshot(path=f"{SHOTS}/attachment.png")
    with page.expect_download() as download:
        files.get_by_role("link", name="figures.pdf").click()
    path = download.value.path()
    with open(path, "rb") as f:
        content = f.read().decode()

    # Forwarded with its file, and one more attached.
    page.keyboard.press("f")
    expect(page.get_by_role("textbox", name="Subject")).to_have_value("Fwd: Quarterly figures")
    attached = page.get_by_role("list", name="Attachments")
    expect(attached).to_contain_text("figures.pdf")
    page.keyboard.type("carol@example.net")
    with open("/tmp/notes.txt", "w") as f:
        f.write("Notes on the figures")
    page.get_by_label("Files to attach").set_input_files("/tmp/notes.txt")
    expect(attached).to_contain_text("notes.txt")
    page.get_by_role("button", name="Switch to HTML", exact=True).click()
    body = page.get_by_label("Body").locator(".ProseMirror")
    expect(body).to_have_attribute("contenteditable", "true")
    body.focus()
    expect(body).to_be_focused()
    page.keyboard.press("Control+Home")
    page.keyboard.type("Figures")
    page.keyboard.press("Shift+Home")
    # Chromium delivers selectionchange asynchronously after the native keys.
    page.wait_for_function("""() => {
        const { doc, selection } = document.activeElement.editor.state;
        return doc.textBetween(selection.from, selection.to) === "Figures";
    }""")
    page.keyboard.press("Control+b")
    expect(body.locator("strong").filter(has_text="Figures")).to_be_visible()
    page.keyboard.press("Control+k")
    page.get_by_role("textbox", name="URL").fill("https://example.org/figures")
    page.keyboard.press("Enter")
    link = body.locator('a[href="https://example.org/figures"]')
    expect(link).to_be_visible()
    expect(link).to_have_css("text-decoration-line", "underline")
    page.get_by_role("button", name="Numbered list (Ctrl+Shift+7)", exact=True).click()
    expect(body.locator("ol")).to_be_visible()
    page.keyboard.press("End")
    page.wait_for_function("() => document.activeElement.editor.state.selection.empty")
    page.keyboard.press("Enter")
    page.keyboard.type("- x")
    expect(body.locator("ol li").last).to_have_text("- x")
    expect(link.locator("strong")).to_have_text("Figures")
    expect(page.get_by_text("Saved")).to_be_visible()
    page.screenshot(path=f"{SHOTS}/compose-attachments.png")
    page.keyboard.press("Control+Enter")
    expect(page.get_by_role("status")).to_contain_text("Sent 'Fwd: Quarterly figures'")
    return {"name": download.value.suggested_filename, "content": content}


TOOLBAR_GEOMETRY = """() => {
    const rect = (el) => el.getBoundingClientRect();
    const bar = document.querySelector('[role=toolbar][aria-label="Message formatting"]');
    const box = rect(bar);
    const dialog = document.querySelector('[role=dialog][aria-label="Edit link"]');
    return {
        height: box.height,
        body: rect(document.querySelector(".ProseMirror")).top,
        overflowing: [...bar.querySelectorAll("button, input, a")]
            .map((el) => [el.getAttribute("aria-label") || el.tagName, rect(el)])
            .filter(([, r]) => r.left < box.left - 0.5 || r.right > box.right + 0.5
                || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5)
            .map(([name]) => name),
        offscreen: dialog ? [...dialog.querySelectorAll("button")]
            .map((el) => [el.getAttribute("aria-label"), rect(el)])
            .filter(([, r]) => r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight)
            .map(([name]) => name) : [],
        actions: Math.max(0, ...[...document.querySelectorAll("form button")]
            .filter((el) => /^(Send|Discard|Switch to plain text|Save)$/.test(el.textContent.trim()))
            .map((el) => rect(el).bottom)),
    };
}"""


def toolbar_layout(page):
    """The formatting toolbar keeps its height, and the body its place,
    whether the caret is in a link, or its dialog is open, and its controls
    stay in view and inside it, in mail and in the event editor, on a small
    screen and a large one."""
    origin = os.environ["UPLINK_URL"]
    body = page.locator(".ProseMirror")
    bar = page.get_by_role("toolbar", name="Message formatting")
    url = page.get_by_role("textbox", name="URL")

    def measure(scene, states):
        geometry = page.evaluate(TOOLBAR_GEOMETRY)
        states.append((scene, geometry))
        assert not geometry["overflowing"], (scene, geometry)
        assert not geometry["offscreen"], (scene, geometry)
        first = states[0][1]
        assert abs(geometry["height"] - first["height"]) < 0.5, (scene, "toolbar height", first, geometry)
        assert abs(geometry["body"] - first["body"]) < 0.5, (scene, "body top", first, geometry)

    def exercise(host, size):
        page.set_viewport_size(size)
        if host == "compose":
            page.goto(origin + "/inbox")
            expect(page.get_by_role("listbox", name="Messages").get_by_role("option")).not_to_have_count(0, timeout=30000)
            page.keyboard.press("c")
            switch = page.get_by_role("button", name="Switch to HTML", exact=True)
            expect(body.or_(switch)).to_be_visible()
            if switch.is_visible():
                switch.click()
        else:
            page.goto(origin + "/calendar")
            page.get_by_role("link", name="New event").click()
        expect(body).to_be_visible()
        body.fill("See the trail notes")
        bar.scroll_into_view_if_needed()
        scene = f"{host} {size['width']}x{size['height']}"
        states = []
        measure(scene + " plain", states)
        body.press("Control+a")
        page.keyboard.press("Control+k")
        expect(url).to_be_focused()
        measure(scene + " dialog", states)
        url.fill("https://example.org/trails/ridge-trail/meeting-point-and-directions")
        url.press("Enter")
        body.press("Home")
        body.press("ArrowRight")
        expect(bar.get_by_role("button", name="Remove link")).to_be_visible()
        measure(scene + " link", states)
        page.keyboard.press("Control+k")
        expect(url).to_be_focused()
        measure(scene + " edit", states)
        page.keyboard.press("Escape")
        expect(url).to_have_count(0)
        if host == "compose":
            assert states[-1][1]["actions"] <= size["height"], (scene, "actions below the fold", states[-1])
            page.get_by_role("button", name="Discard", exact=True).click()
        return states

    result = {}
    for host in ["compose", "event"]:
        for size in [{"width": 400, "height": 600}, {"width": 1400, "height": 850}]:
            states = exercise(host, size)
            result[f"{host} {size['width']}"] = states[0][1]["height"]
    return result


def tabs(page):
    """Writes one draft in two tabs: each sees what the other types, even
    when both type at once."""
    page.wait_for_function(r"""() => performance.getEntriesByType('resource').some(
        entry => /\/assets\/Compose-[^/]+\.js$/.test(entry.name)
    )""")
    scripts = []

    def record_script(request):
        if request.resource_type == "script":
            scripts.append(request.url)

    page.on("request", record_script)
    page.keyboard.press("c")
    subject = page.get_by_role("textbox", name="Subject")
    expect(subject).to_be_visible()
    page.remove_listener("request", record_script)
    assert not scripts, scripts
    other = page.context.new_page()
    # Exercise the macOS key mapping in the second tab.
    other.add_init_script("Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })")
    errors = []
    other.on("console", lambda m: m.type in ("error", "warning") and errors.append(f"{m.text} at {m.location['url']}"))
    other.on("pageerror", lambda e: errors.append(str(e)))
    other.goto(page.url)
    other_subject = other.get_by_role("textbox", name="Subject")
    expect(other_subject).to_be_visible()
    body = page.get_by_label("Body")
    other_body = other.get_by_label("Body")

    subject.click()
    page.keyboard.type("Plans")
    expect(other_subject).to_have_value("Plans")
    other_body.locator(".ProseMirror").click()
    other.keyboard.type("Typed in the other tab")
    expect(body).to_contain_text("Typed in the other tab")

    # Both at once, within the moment before either is saved.
    page.keyboard.type(" for Friday")
    other.keyboard.type(", and more")
    for p in [page, other]:
        expect(p.get_by_role("textbox", name="Subject")).to_have_value("Plans for Friday")
        expect(p.get_by_label("Body")).to_have_text("Typed in the other tab, and more")
        expect(p.get_by_text("Saved")).to_be_visible()
    page.screenshot(path=f"{SHOTS}/compose-tabs.png")

    # A format switch and subsequent plain-text edits reach the other tab.
    expect(page.get_by_role("button", name="Switch to plain text")).to_be_visible()
    other_subject.focus()
    rich = body.locator(".ProseMirror")
    original_html = "<p>Typed in the other tab, and more</p>"
    expect(rich.locator(":scope > p")).to_have_text("Typed in the other tab, and more")
    assert rich.inner_html() == original_html
    rich.press("Control+Shift+0")
    plain_body = page.get_by_role("textbox", name="Body")
    other_plain_body = other.get_by_role("textbox", name="Body")
    for box in [plain_body, other_plain_body]:
        expect(box).to_have_value(re.compile(r"^Typed in the other tab, and more\s*$"))

    expect(other_subject).to_be_focused()

    # Undo the shortcut's conversion and check that it restores the original HTML.
    page.get_by_role("status").get_by_role("button", name="Undo").click()
    for restored in [rich, other_body.locator(".ProseMirror")]:
        expect(restored.locator(":scope > p")).to_have_text("Typed in the other tab, and more")
        assert restored.inner_html() == original_html

    other_body.locator(".ProseMirror").press("Meta+Shift+0")
    expect(plain_body).to_have_value(re.compile(r"^Typed in the other tab, and more\s*$"))

    literal = "  Typed in the other tab,    and more\n\t<b>literal</b> & text  "
    other_plain_body.fill(literal)
    expect(plain_body).to_have_value(literal)
    expect(other.get_by_text("Saved")).to_be_visible()

    other_plain_body.focus()
    plain_body.press("Control+Shift+0")
    for p in [page, other]:
        expect(p.get_by_label("Body").locator(".ProseMirror")).to_contain_text("<b>literal</b> & text")

    expect(other.get_by_label("Body").locator(".ProseMirror")).to_be_focused()

    page.get_by_role("button", name="Switch to plain text").focus()
    page.keyboard.press("z")
    for box in [plain_body, other_plain_body]:
        expect(box).to_have_value(literal)
    # Reconvert, then edit through TipTap and check the reserialized
    # HTML in the other tab. Its text must keep the original spacing.
    other_plain_body.press("Meta+Shift+0")
    rich = page.get_by_label("Body").locator(".ProseMirror")
    expect(rich).to_contain_text("<b>literal</b> & text")
    rich.press("Control+End")
    page.keyboard.type("!")
    rendered = other.get_by_label("Body").locator(".ProseMirror")
    expect(rendered).to_contain_text("text !")
    assert rendered.evaluate("(el) => el.innerText.replaceAll(String.fromCharCode(160), ' ')") == (
        literal.replace("\t", "    ") + "!"
    )
    expect(page.get_by_text("Saved")).to_be_visible()
    assert not errors, errors
    return {"draft": page.url.rsplit("/", 1)[1]}


def room_draft(page):
    """Writes to the Planning room without sending: another tab has what
    is written, and adds to it; reloaded, the room still has it."""
    nav = page.get_by_role("navigation")
    nav.get_by_role("link", name=re.compile(r"^Planning")).click()
    box = page.get_by_role("textbox", name="Message Planning")
    expect(box).to_be_focused()
    page.keyboard.type("Half a thought")
    other = page.context.new_page()
    errors = []
    other.on("console", lambda m: m.type in ("error", "warning") and errors.append(f"{m.text} at {m.location['url']}"))
    other.on("pageerror", lambda e: errors.append(str(e)))
    other.goto(page.url)
    other_box = other.get_by_role("textbox", name="Message Planning")
    expect(other_box).to_have_value("Half a thought")
    other_box.click()
    other.keyboard.press("Control+End")
    other.keyboard.type(", finished")
    expect(box).to_have_value("Half a thought, finished")
    # The nav marks the room as having something written to it.
    expect(nav.get_by_role("link", name="Draft in Planning")).to_be_visible()
    page.screenshot(path=f"{SHOTS}/room-draft.png")
    page.reload()
    expect(page.get_by_role("textbox", name="Message Planning")).to_have_value("Half a thought, finished")
    assert not errors, errors
    return {}


def home(page):
    """Goes home: the rows of each bucket."""
    page.get_by_role("link", name="Home").click()
    region = page.get_by_role("region", name="Home")
    expect(region.get_by_role("group", name="Backlog").get_by_role("option")).not_to_have_count(0)
    page.screenshot(path=f"{SHOTS}/home.png")
    buckets = region.get_by_role("group")
    return {
        b.get_attribute("aria-label"): [row.inner_text() for row in b.get_by_role("option").all()]
        for b in buckets.all()
    }


def home_mobile(page):
    """Home's rows on a phone: the date is on the first line, beside the
    title, and what the row says, with its counts, is on the second."""
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(os.environ["UPLINK_URL"] + "/")
    region = page.get_by_role("region", name="Home")
    rows = region.get_by_role("option")
    expect(rows).not_to_have_count(0)
    page.screenshot(path=f"{SHOTS}/home-mobile.png")

    def center(row, selector):
        box = row.locator(selector).first.bounding_box()
        return box["y"] + box["height"] / 2

    dated = 0
    for row in rows.all():
        title = center(row, "[class*=title]")
        detail = center(row, "[class*=detail]")
        assert detail > title + 5, (row.inner_text(), title, detail)
        when = row.locator("[class*=when]").first
        if when.inner_text() == "":
            continue
        dated += 1
        assert abs(center(row, "[class*=when]") - title) < 3, (row.inner_text(), title, center(row, "[class*=when]"))
        assert when.bounding_box()["x"] > row.locator("[class*=title]").first.bounding_box()["x"]
    assert dated > 0
    return {"dated": dated}


def hostile(page):
    """Opens the hostile mail, shows its remote images, and follows its
    link: what it runs, where it navigates, and what is requested, as
    the frame's own requests and anyone's beyond uplink."""
    origin = os.environ["UPLINK_URL"]
    dialogs = []
    page.on("dialog", lambda d: (dialogs.append(d.message), d.dismiss()))
    # What reaches the network: not the "request" event, which Chromium
    # fires for requests the CSP then blocks. uplink's fetches of remote
    # images answer with a pixel; the sender's site with a page.
    requests = []
    pixel = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")

    def sent(route):
        requests.append(route.request)
        url = route.request.url
        if url.startswith(f"{origin}/api/remote-image/"):
            route.fulfill(content_type="image/gif", body=pixel)
        elif url.startswith("http://t.example/"):
            route.fulfill(content_type="text/html", body="<p>sender")
        else:
            route.continue_()

    page.context.route("**/*", sent)

    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    rows.filter(has_text="Hostile").click()
    body = page.frame_locator("iframe[title='Message body']")
    expect(body.get_by_text("Hostile content")).to_be_visible()
    expect(page.get_by_text("Remote images are not shown.")).to_be_visible()
    expect(page.get_by_text("1 likely tracker blocked.")).to_be_visible()
    page.wait_for_timeout(2000)

    def framed():
        return sorted(r.url for r in requests if r.frame.parent_frame is not None)

    before = framed()
    page.get_by_role("button", name="Show them").click()
    expect(page.get_by_text("Remote images are not shown.")).to_be_hidden()
    page.wait_for_timeout(2000)
    shown = framed()

    with page.expect_popup() as popup:
        body.get_by_role("link", name="A link").click()
    popup.value.wait_for_load_state()
    followed = {
        "url": popup.value.url,
        "opener": popup.value.evaluate("window.opener !== null"),
        "referer": popup.value.evaluate("document.referrer"),
        # The sender's page, of another site, with the browser's session
        # cookie for uplink: neither its WebSocket nor its images.
        "reached": popup.value.evaluate(
            """async (origin) => await Promise.all([
                new Promise((done) => {
                    const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/ws', 'uplink.v1')
                    ws.onopen = () => done('websocket')
                    ws.onerror = () => done(null)
                }),
                new Promise((done) => {
                    const img = new Image()
                    img.onload = () => done('image')
                    img.onerror = () => done(null)
                    img.src = origin + '/logo.svg'
                }),
            ])""",
            origin,
        ),
    }
    page.screenshot(path=f"{SHOTS}/hostile-{page.context.browser.browser_type.name}.png")
    # The app's own, naming the mail open, whatever the mail did.
    title = page.title()

    # The app's keys, with the focus in the frame, on the link followed:
    # Escape leaves it, for the view, where the focus rests, and `u`
    # goes back to the list.
    page.bring_to_front()
    body.get_by_role("link", name="A link").focus()
    in_frame = page.evaluate("() => document.activeElement.tagName")
    page.keyboard.press("Escape")
    keys = {"in frame": in_frame, "escaped": page.evaluate("() => document.activeElement.tagName")}
    body.get_by_role("link", name="A link").focus()
    page.keyboard.press("u")
    expect(page.get_by_role("listbox", name="Messages")).to_be_visible()

    # The frame's CSP, refusing what it was meant to (Firefox's words for
    # a font refused: "content blocked").
    refused = ["Content-Security-Policy", "Content Security Policy", "content blocked"]
    errors[:] = [e for e in errors if not any(r in e for r in refused)]
    return {
        "before": before,
        # What uplink was asked to fetch, else what was.
        "shown": [unquote(url.split("?url=", 1)[1]) if "?url=" in url else url for url in shown],
        "beyond": sorted({r.url for r in requests if not r.url.startswith(origin + "/")}),
        "followed": followed,
        "dialogs": dialogs,
        "title": title,
        "pages": len(page.context.pages),
        "keys": keys,
    }


def hostile_matrix(page):
    """Opens the Planning room, with Bob's hostile message: what it runs,
    and what is requested, as uplink's fetches of remote images and
    anyone's beyond uplink."""
    origin = os.environ["UPLINK_URL"]
    dialogs = []
    page.on("dialog", lambda d: (dialogs.append(d.message), d.dismiss()))
    requests = []

    def sent(route):
        requests.append(route.request.url)
        route.continue_()

    page.context.route("**/*", sent)
    page.get_by_role("navigation").get_by_role("link", name=re.compile(r"^Planning")).click()
    timeline = page.get_by_role("list", name="Timeline")
    message = timeline.get_by_role("listitem").filter(has_text="Hostile Matrix")
    expect(message).to_be_visible(timeout=15000)
    page.wait_for_timeout(2000)
    return {
        "remote": sorted(u for u in requests if u.startswith(f"{origin}/api/remote-image")),
        "beyond": sorted({u for u in requests if not u.startswith(origin + "/")}),
        "dialogs": dialogs,
        "images": [img.get_attribute("src") for img in message.locator("img").all()],
        "links": [a.get_attribute("href") for a in message.locator("[class*=html] a").all()],
    }


def reduced_motion(page):
    page.get_by_role("navigation").get_by_role("link", name=re.compile(r"^Motion\b")).click(timeout=15000)
    page.emulate_media(reduced_motion="reduce")
    timeline = page.get_by_role("list", name="Timeline")
    link = timeline.get_by_role("link", name="red-blue.gif", exact=True)
    img = link.get_by_role("img", name="red-blue.gif", exact=True)
    canvas = link.locator("canvas")
    pixel = """canvas => {
        const sample = document.createElement('canvas')
        sample.width = sample.height = 1
        const context = sample.getContext('2d', { willReadFrequently: true })
        context.drawImage(canvas, Math.floor(canvas.width / 2), Math.floor(canvas.height / 2),
                          1, 1, 0, 0, 1, 1)
        return Array.from(context.getImageData(0, 0, 1, 1).data)
    }"""

    def expect_still():
        expect(canvas).to_be_visible(timeout=15000)
        expect(img).to_have_css("opacity", "0")
        page.wait_for_function(f"canvas => ({pixel})(canvas)[3] === 255", arg=canvas.element_handle())
        # Let both 100 ms frames elapse before checking the still.
        page.wait_for_timeout(250)
        rgba = canvas.evaluate(pixel)
        assert rgba == [255, 0, 0, 255], rgba

    expect_still()
    link.hover()
    expect(canvas).to_have_css("display", "none")
    expect(img).to_have_css("opacity", "1")

    page.mouse.move(0, 0)
    expect(canvas).to_be_visible()
    expect(img).to_have_css("opacity", "0")
    # Tab back onto the link to enter keyboard focus in both browsers.
    link.focus()
    page.keyboard.press("Tab")
    page.keyboard.press("Shift+Tab")
    assert link.evaluate("a => a.matches(':focus-visible')")
    expect(canvas).to_have_css("display", "none")
    expect(img).to_have_css("opacity", "1")

    link.blur()
    expect(canvas).to_be_visible()
    expect(img).to_have_css("opacity", "0")
    page.emulate_media(reduced_motion="no-preference")
    expect(canvas).to_have_count(0)
    expect(img).to_have_css("opacity", "1")

    page.emulate_media(reduced_motion="reduce")
    expect_still()


def room_history(page):
    """Opens the Archive room, and scrolls to the top of what it shows:
    how many lines it showed, how many once more loaded, and how far the
    line at the top moved meanwhile."""
    page.get_by_role("navigation").get_by_role("link", name="Archive").click()
    timeline = page.get_by_role("list", name="Timeline")
    expect(timeline).to_contain_text("Message 120", timeout=15000)
    lines = timeline.locator("[data-event]")
    shown = lines.count()
    # The line at the top, as scrolled there: before anything loads.
    event, y = timeline.locator("xpath=..").evaluate("""scroller => {
        scroller.scrollTop = -scroller.scrollHeight
        const line = scroller.querySelector('[data-event]')
        return [line.dataset.event, line.getBoundingClientRect().y]
    }""")
    top = timeline.locator(f"[data-event='{event}']")
    expect(lines).not_to_have_count(shown, timeout=15000)
    # Time for another page to load, as one would if the top were still in
    # view.
    page.wait_for_timeout(2000)
    return {"shown": shown, "loaded": lines.count(), "moved": top.bounding_box()["y"] - y}


def room_keys(page):
    """Moves through the Keys room by the keyboard alone, as the browser
    moves the focus: around the window's regions, between the timeline
    and a thread, and the room's info; and marks text in its box."""
    nav = page.get_by_role("navigation")
    nav.get_by_role("link", name="Keys").click()
    box = page.get_by_role("textbox", name="Message Keys")
    timeline = page.get_by_role("list", name="Timeline")
    expect(timeline).to_contain_text("Keys latest", timeout=15000)
    expect(box).to_be_focused()

    def line(text):
        return timeline.locator("[data-event]").filter(has_text=text)

    # F6, around the regions; Shift+F6, back.
    page.keyboard.press("F6")
    expect(page.get_by_role("searchbox")).to_be_focused()
    page.keyboard.press("F6")
    expect(nav.get_by_role("link", name="Keys")).to_be_focused()
    page.keyboard.press("F6")
    expect(line("Keys latest")).to_be_focused()
    page.keyboard.press("F6")
    expect(box).to_be_focused()
    page.keyboard.press("Shift+F6")
    expect(line("Keys latest")).to_be_focused()

    # → opens a line's thread at its first message; ← goes back.
    page.keyboard.press("k")
    expect(line("Keys root")).to_be_focused()
    page.keyboard.press("ArrowRight")
    thread = page.get_by_role("complementary", name="Thread")

    def thread_line(text):
        return thread.locator("[data-event]").filter(has_text=text)

    expect(thread_line("Keys root")).to_be_focused()
    page.keyboard.press("j")
    expect(thread_line("Keys reply")).to_be_focused()
    page.screenshot(path=f"{SHOTS}/room-keys-thread.png")
    page.keyboard.press("ArrowLeft")
    expect(line("Keys root")).to_be_focused()
    # t writes in the thread; Esc leaves its box for its messages, then
    # closes it for the timeline.
    page.keyboard.press("t")
    expect(page.get_by_role("textbox", name="Reply in thread")).to_be_focused()
    page.keyboard.press("Escape")
    expect(thread_line("Keys reply")).to_be_focused()
    page.keyboard.press("Escape")
    expect(thread).to_have_count(0)
    expect(line("Keys root")).to_be_focused()

    # The room's info, by m: from a line with no thread of its own, →
    # goes to its controls; Esc closes it, for the line.
    page.keyboard.press("j")
    expect(line("Keys latest")).to_be_focused()
    page.keyboard.press("m")
    info = page.get_by_role("complementary", name="Room info")
    # Its controls, once its members are loaded: the header's are not
    # among them, and with none, → opens the line's thread instead.
    expect(info.get_by_role("listitem").get_by_role("link").first).to_be_visible(timeout=15000)
    page.keyboard.press("ArrowRight")
    expect(info.locator(":focus")).to_have_count(1)
    page.screenshot(path=f"{SHOTS}/room-keys-info.png")
    page.keyboard.press("Escape")
    expect(info).to_have_count(0)
    expect(line("Keys latest")).to_be_focused()

    # Esc chooses none: the messages have the focus as a whole, which is
    # one Tab stop, the box's side the next; back, a line chosen is.
    page.keyboard.press("Escape")
    messages = page.get_by_role("group", name="Messages")
    expect(messages).to_be_focused()
    page.screenshot(path=f"{SHOTS}/room-keys-rest.png")
    page.keyboard.press("Tab")
    expect(page.get_by_role("button", name="Attach files")).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(messages).to_be_focused()
    page.keyboard.press("k")
    expect(line("Keys latest")).to_be_focused()
    page.keyboard.press("Tab")
    expect(line("Keys latest").locator(":focus")).to_have_count(1)
    page.keyboard.press("Escape")
    expect(messages).to_be_focused()
    # The nav, the part before the view, is one stop: Shift+Tab from it
    # leaves it.
    page.keyboard.press("Shift+F6")
    expect(nav.get_by_role("link", name="Keys")).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(nav.locator(":focus")).to_have_count(0)
    page.keyboard.press("Tab")
    expect(nav.get_by_role("link", name="Keys")).to_be_focused()

    # In the box, Ctrl+B marks what is typed next.
    page.keyboard.press("i")
    expect(box).to_be_focused()
    page.keyboard.press("Control+b")
    page.keyboard.type("bold")
    expect(box).to_have_value("**bold**")
    page.keyboard.press("Control+a")
    page.keyboard.press("Backspace")
    expect(box).to_have_value("")
    return {}


PHONE = {"width": 390, "height": 844}
NARROW_PHONE = {"width": 320, "height": 568}


def layout_visible(page, probe, locator):
    handles = locator.element_handles()
    try:
        return any(page.evaluate(probe, {"witnesses": handles}))
    finally:
        for handle in handles:
            handle.dispose()


def require_layout_visible(page, probe, locator, message):
    locator.first.wait_for(state="attached")
    assert layout_visible(page, probe, locator), message


def settle_layout(page, probe):
    if re.match(r"^/rooms/[^/]+(?:/|$)", urlsplit(page.url).path):
        timeline = page.get_by_role("list", name="Timeline", exact=True)
        require_layout_visible(page, probe, timeline.locator("[data-event]"),
                               "the seeded room timeline must be visible before probing")
    page.wait_for_function("""async () => {
      await document.fonts.ready;
      const loading = () => [...document.body.querySelectorAll('*')].some(el => {
        const ownText = [...el.childNodes]
          .filter(node => node.nodeType === Node.TEXT_NODE)
          .map(node => node.data).join('').trim();
        return ownText === 'Loading…' || ownText === 'Connecting…';
      });
      if (loading()) return false;
      return await new Promise(resolve => {
        let dirty = false;
        const observer = new MutationObserver(() => { dirty = true; });
        observer.observe(document.body, {
          subtree: true, childList: true, characterData: true, attributes: true,
        });
        setTimeout(() => {
          observer.disconnect();
          resolve(!dirty && !loading());
        }, 300);
      });
    }""", timeout=10000)


def layout_witnesses(page):
    main = page.get_by_role("main")
    calendar = main.get_by_role("region", name="Calendar")
    times = calendar.locator("[class*=week] [class*=hours]")
    messages = main.get_by_role("listbox", name="Messages").get_by_role("option")
    return [
        ("Home", r"home", main.get_by_role("region", name="Home").get_by_role("option").first),
        ("drawer", r"home-drawer", page.get_by_role("navigation").locator('a[href^="/rooms/"]').first),
        ("Inbox", r"/(?:inbox|mail/[^/]+/INBOX)", messages),
        ("conversation", r"/(?:inbox/[^/]+|mail/[^/]+/[^/]+/[^/]+|all/[^/]+/[^/]+|search/[^/]+/[^/]+|message/[^/]+)",
         main.get_by_role("list", name="Conversation").get_by_role("listitem").first),
        ("mixed search", r"mixed-search", messages),
        ("room", r"/rooms/[^/]+", main.get_by_role("list", name="Timeline").locator("[data-event]")),
        ("room search", r"room-search", main.get_by_role("complementary", name="Search").get_by_role("list", name="Results").get_by_role("button").first),
        ("thread", r"/rooms/[^/]+/threads/[^/]+(?:/at/[^/]+)?", main.get_by_role("complementary", name="Thread").get_by_role("list", name="Thread messages").locator("[data-event]")),
        ("room info", r"/rooms/[^/]+/info", main.get_by_role("complementary", name="Room info").get_by_role("listitem").first),
        ("member", r"/rooms/[^/]+/(?:info/)?members/[^/]+", main.get_by_role("complementary", name="Member").get_by_role("heading", level=3)),
        ("To-dos", r"/todos", main.get_by_role("listbox", name="To-do list").get_by_role("option").first),
        ("History", r"/history", main.get_by_role("listbox", name="History").get_by_role("option").first),
        ("Drafts", r"/drafts", main.get_by_role("list", name="Drafts").get_by_role("listitem").first),
        ("compose", r"compose", main.get_by_role("form", name="Compose").get_by_label("Subject")),
        ("Calendar day", r"/calendar(?:/day/[^/]+)?", times.first),
        ("Calendar week", r"/calendar/week/[^/]+", times.nth(6)),
        ("Security", r"/matrix/[^/]+/security", main.get_by_role("region", name="This device").locator("dd code")),
        ("Search help", r"/help/search", main.get_by_role("article", name="Search help").get_by_role("table").get_by_role("cell").first),
        ("Help dialog", r"help-dialog", page.get_by_role("dialog", name="Keyboard shortcuts").get_by_role("table").get_by_role("cell").first),
        ("not-found", r"not-found", main.get_by_text("Nothing is here.", exact=False)),
    ]


def layout_search_rows(page):
    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    mail = rows.filter(has=page.get_by_role("button", name="Star", exact=True))
    mention = page.locator('[title="Mentioning you"]').filter(has_text=re.compile(r"^@1$"))
    planning = rows.filter(has_text="Planning").filter(has=mention)
    return mail, planning, planning.locator(mention), planning.locator('[title$=" unread"]')


def layout_gate_fixtures(page, probe):
    failures = []
    page.set_content("""<!doctype html><main>
      <section aria-label="Calendar">
        <nav><a href="#" aria-current="page">Day</a><a href="#">Week</a></nav>
      </section>
      <h1>Security of @alice:localhost</h1>
      <div role="listbox" aria-label="Messages">
        <div role="option"><button>Star</button>Quarterly report</div>
        <div role="option">Planning <span title="Mentioning you" style="visibility:hidden">@1</span>
          <span title="1 unread">1</span>
        </div>
      </div>
      <p>Still Loading…</p>
      <p>Connecting… to the next room</p>
    </main>""")
    settle_layout(page, probe)
    witnesses = {name: locator for name, _, locator in layout_witnesses(page)}
    for name in ("Calendar day", "Calendar week", "Security"):
        if layout_visible(page, probe, witnesses[name]):
            failures.append(f"fixture-chrome-only: {name} accepted without its body")
    page.locator('section[aria-label="Calendar"]').evaluate(
        """el => el.insertAdjacentHTML('beforeend', '<div class="week" style="opacity:0"><div class="hours">08:00</div></div>')"""
    )
    if layout_visible(page, probe, witnesses["Calendar day"]):
        failures.append("fixture-transparent-calendar: transparent hours must fail the body witness")

    mail, planning, mention, unread = layout_search_rows(page)
    if not layout_visible(page, probe, mail) or not layout_visible(page, probe, unread) or layout_visible(page, probe, mention):
        failures.append("fixture-hidden-mention: only the mail and unread badge should be visible")
    mention.evaluate("el => el.style.visibility = 'visible'")
    if not layout_visible(page, probe, mention):
        failures.append("fixture-visible-mention: the Planning mention should be visible")
    for style in ("opacity: 0", "width: 90px; white-space: nowrap; overflow: hidden; display: flex"):
        planning.evaluate("(row, style) => row.setAttribute('style', style)", style)
        mention.evaluate("el => el.style.marginLeft = '120px'")
        for badge in (mention, unread):
            try:
                require_layout_visible(page, probe, badge, "Planning badge must be visible")
            except AssertionError:
                continue
            failures.append(f"fixture-invisible-badge: {style} should fail the Planning badge guard")

    for name, item in (("ordinary", "<span>Unplaced</span>"),
                       ("boxless", '<span style="display:contents">Unplaced</span>')):
        page.set_content(f"""<!doctype html><main style="height:150px;overflow:auto">
          <div style="height:600px"></div>
          <div style="display:grid;grid-template-areas:'named'">{item}</div>
        </main>""")
        sample = page.evaluate(probe, {"outline": True})
        if [v["invariant"] for v in sample["violations"]] != ["I3"]:
            failures.append(f"fixture-offscreen-{name}: expected one I3 violation")
            continue
        marker = page.locator('[data-layout-violation="first"]')
        before = marker.bounding_box()
        if not layout_visible(page, probe, marker):
            failures.append(f"fixture-offscreen-{name}: a scrollable witness must pass before scrolling")
        positions = layout_frame(page)
        after = marker.bounding_box()
        positions.dispose()
        if before is None or after is None or before["y"] < 150 or after["y"] >= 150:
            failures.append(f"fixture-offscreen-{name}: the outlined item should scroll into the main viewport")
    page.set_content("""<!doctype html><main><aside aria-label="Thread">
      <ol aria-label="Thread messages" style="padding:8px"></ol>
    </aside></main>""")
    thread = {name: locator for name, _, locator in layout_witnesses(page)}["thread"]
    if layout_visible(page, probe, thread):
        failures.append("fixture-empty-thread: an empty padded list must fail the thread witness")
    page.get_by_role("list", name="Thread messages").evaluate(
        """el => el.insertAdjacentHTML('beforeend', '<li data-event="1">Reply</li>')"""
    )
    if not layout_visible(page, probe, thread):
        failures.append("fixture-populated-thread: a rendered event must pass the thread witness")

    page.route("https://layout.test/", lambda route: route.fulfill(
        content_type="text/html", body='<!doctype html><nav><a href="/history">History</a></nav>'
    ))
    page.goto("https://layout.test/")
    before = page.locator('nav a[href^="/rooms/"]').count()
    page.evaluate("""() => setTimeout(() => {
      const nav = document.querySelector('nav');
      for (const [index, name] of ['Planning', 'Keys', 'Archive'].entries()) {
        nav.insertAdjacentHTML('beforeend', `<a href="/rooms/${index}"><span class="_name_">${name}</span></a>`);
      }
    }, 400)""")
    navigation = layout_home_links(page)
    if before or set(navigation["rooms"]) != {"Planning", "Keys", "Archive"} or not (
        set(navigation["rooms"].values()) <= set(navigation["routes"])
    ):
        failures.append("fixture-room-discovery: late room links must be included in the starting routes")
    return failures


def layout_links(page, selector):
    return page.locator(selector).evaluate_all("""links => links
      .filter(a => a.origin === location.origin && !a.hasAttribute('download') && !a.pathname.startsWith('/api/'))
      .map(a => ({
        url: a.href,
        room: a.matches('nav a[href^="/rooms/"]') ? a.querySelector(':scope > span[class*="_name_"]')?.textContent : null,
      }))""")


def layout_home_links(page):
    # The shell can be quiet before the room list arrives. Read room names
    # and starting routes together, once the seeded rooms are in the nav.
    room_names = page.locator('nav a[href^="/rooms/"] > span[class*="_name_"]')
    for name in ("Planning", "Keys", "Archive"):
        room_names.filter(has_text=re.compile(f"^{name}$")).wait_for(state="attached")
    links = layout_links(page, "header a[href], nav a[href]")
    return {
        "routes": [link["url"] for link in links],
        "rooms": {link["room"]: link["url"] for link in links if link["room"]},
    }


def layout(page):
    with open(os.environ["UPLINK_LAYOUT_JS"]) as source:
        probe = source.read()
    origin = os.environ["UPLINK_URL"].rstrip("/")
    home_url = origin + "/"
    seen = set()
    scenes, violations, slow, badges = [], [], [], []
    reports = []
    counts = Counter()
    cohorts = []
    target_sizes = Counter()
    started = monotonic()

    witnesses = layout_witnesses(page)
    main = page.get_by_role("main")

    def capture(scene, start):
        path = unquote(urlsplit(page.url).path)
        slug = re.sub(r"[^a-z0-9]+", "-", scene.lower()).strip("-") or "home"
        scene_index = len(scenes) // 2 + 1
        for viewport in (PHONE, NARROW_PHONE):
            width = viewport["width"]
            if viewport is NARROW_PHONE:
                page.set_viewport_size(viewport)
                settle_layout(page, probe)
            if scene == "mixed-search":
                mail, planning, mention, unread = layout_search_rows(page)
                for name, locator in (("mail row", mail), ("Planning mention", mention), ("Planning unread", unread)):
                    require_layout_visible(page, probe, locator, f"{width}px mixed-search: {name} must be visible")
                badges.append({"width": width, "mail": mail.count(), "planning": planning.count()})
            witnessed = []
            for label, pattern, locator in witnesses:
                if re.fullmatch(pattern, scene):
                    require_layout_visible(page, probe, locator,
                                           f"{width}px {scene}: {label} must be visible before probing")
                    witnessed.append(label)
            sample = page.evaluate(probe, {"outline": True})
            scenes.append({"scene": scene, "path": path, "width": width, "witnesses": witnessed})
            cohorts.extend(sample["counts"].pop("cohorts"))
            counts.update(sample["counts"])
            for target in sample["targets"]:
                target_sizes.update({
                    "total": 1,
                    "below40": int(not target["both40"]),
                    "below44": int(not target["both44"]),
                })
            if sample["violations"]:
                screenshot = layout_screenshot(page, f"{slug}-{scene_index}", width)
                violations.extend({**v, "width": width, "scene": scene, "screenshot": screenshot}
                                  for v in sample["violations"])
                reports.extend(layout_line(width, scene, v["invariant"], v["element"], v["detail"], screenshot)
                               for v in sample["violations"])
                page.locator("[data-layout-violation]").evaluate_all(
                    "items => items.forEach(el => el.removeAttribute('data-layout-violation'))"
                )
        page.set_viewport_size(PHONE)
        slow.append({"scene": scene, "seconds": round(monotonic() - start, 2)})

    def navigate(url):
        start = monotonic()
        page.goto(url)
        settle_layout(page, probe)
        return start

    def capture_url(start, scene=None):
        if scene is None and page.url in seen:
            return
        seen.add(page.url)
        capture(scene or unquote(urlsplit(page.url).path), start)

    def links(selector):
        return [link["url"] for link in layout_links(page, selector)]

    # Opening Planning marks its messages read. Probe its mixed row first.
    capture_url(navigate(origin + "/search/quarterly"), "mixed-search")

    start = navigate(home_url)
    early_rooms = [link["room"] for link in layout_links(page, "nav a[href]") if link["room"]]
    navigation = layout_home_links(page)
    routes = dict.fromkeys([home_url, *navigation["routes"]])
    rooms = navigation["rooms"]
    discovery = {
        "rooms_before_wait": early_rooms,
        "starting_rooms": [urlsplit(url).path for url in routes if re.fullmatch(r"/rooms/[^/]+", urlsplit(url).path)],
        "panel_links": {},
    }
    capture_url(start, "home")
    start = monotonic()
    page.get_by_role("button", name="Menu", exact=True).click()
    settle_layout(page, probe)
    capture("home-drawer", start)

    linked = {}
    for url in routes:
        start = navigate(url)
        path = urlsplit(page.url).path
        linked.update(dict.fromkeys(links("header a[href], nav a[href]")))
        if re.fullmatch(r"/rooms/[^/]+", path):
            info = main.locator(f'header a[href="{path}/info"]')
            require_layout_visible(page, probe, info,
                                   f"{path}: the room info link must be visible before collecting panel links")
            if url == rooms["Keys"]:
                for panel in ("members", "threads"):
                    opener = main.locator(f'a[href^="{path}/{panel}/"]')
                    require_layout_visible(page, probe, opener,
                                           f"Keys: a {panel} link must be visible before collecting panel links")
            # Room panels also have link openers outside the landmarks.
            panel_links = links("main a[href]")
            discovered = discovery["panel_links"][path] = []
            for panel in ("info", "members", "threads"):
                pattern = rf"{re.escape(path)}/{panel}(?:/[^/]+)?"
                first = next((href for href in panel_links if re.fullmatch(pattern, urlsplit(href).path)), None)
                if first:
                    linked[first] = None
                    discovered.append(urlsplit(first).path)
        capture_url(start)
        lists = page.get_by_role("listbox")
        for index in range(lists.count()):
            if index:
                navigate(url)
            row = lists.nth(index).get_by_role("option").first
            if row.count():
                start = monotonic()
                # Dispatch to the row itself, which may contain interactive cells.
                row.dispatch_event("click")
                settle_layout(page, probe)
                capture_url(start)

    for url in linked:
        if url not in seen:
            capture_url(navigate(url))

    # These scenes require a key or typed query, or have no inbound link.
    planning_url = rooms["Planning"]
    start = navigate(planning_url)
    page.keyboard.press("/")
    search = page.get_by_role("searchbox", name="Search Planning")
    expect(search).to_be_focused()
    search.fill("quarterly")
    search.press("Enter")
    page.wait_for_url(f"{planning_url}/search/quarterly")
    settle_layout(page, probe)
    capture_url(start, "room-search")

    start = monotonic()
    inbox(page)
    page.keyboard.press("c")
    page.wait_for_url("**/compose/*")
    settle_layout(page, probe)
    capture_url(start, "compose")

    start = navigate(home_url)
    page.keyboard.press("?")
    settle_layout(page, probe)
    capture("help-dialog", start)
    capture_url(navigate(origin + "/layout-not-found"), "not-found")

    return {
        "scenes": scenes, "violations": violations, "reports": reports, "counts": counts, "cohorts": cohorts,
        "target_sizes": target_sizes, "badges": badges, "room_discovery": discovery, "seconds": round(monotonic() - started, 2),
        "slow": sorted(slow, key=lambda view: view["seconds"], reverse=True)[:5],
    }


def auth(page):
    """A browser signed out is sent to the login page, which runs no script,
    and, signed in there, back to the page it asked for."""
    url = os.environ["UPLINK_URL"]
    response = page.goto(url + "/todos")
    expect(page).to_have_url(url + "/login?next=%2Ftodos")
    csp = response.header_value("content-security-policy")
    assert "default-src 'none'" in csp, csp
    expect(page.locator("script")).to_have_count(0)
    page.screenshot(path=f"{SHOTS}/login.png")

    log_in(page, "not " + os.environ["UPLINK_PASSWORD"])
    expect(page.get_by_role("alert")).to_have_text("Incorrect password.")
    # The browser's report of the refusal.
    errors[:] = [e for e in errors if "401" not in e]

    log_in(page, os.environ["UPLINK_PASSWORD"])
    expect(page).to_have_url(url + "/todos")
    # The app, loaded: its to-dos' view.
    expect(page.get_by_label("New to-do")).to_be_attached()

    account(page, "Log out")
    expect(page).to_have_url(url + "/login")
    page.goto(url + "/")
    expect(page).to_have_url(url + "/login?next=%2F")

    # Another browser, of its own kind, signed in beside this one.
    other = new_page(user_agent="uplink-e2e/1.0")
    sign_in(page)
    sign_in(other)
    other.goto(url + "/todos")
    expect(other.get_by_label("New to-do")).to_be_attached()
    account(page, "Log out everywhere…")
    page.get_by_role("alertdialog").get_by_role("button", name="Log out everywhere").click()
    expect(page).to_have_url(url + "/login")
    signed_out(other, "/login?next=%2Ftodos")
    log_in(other, os.environ["UPLINK_PASSWORD"])
    expect(other).to_have_url(url + "/todos")

    # Signed out from this one.
    sign_in(page)
    account(page, "Browser sessions…")
    sessions = page.get_by_role("dialog", name="Browser sessions").get_by_role("listitem")
    expect(sessions).to_have_count(2)
    here = sessions.filter(has_text="This browser")
    expect(here).to_have_count(1)
    expect(here).to_contain_text("Chrome on Linux")
    page.screenshot(path=f"{SHOTS}/sessions.png")
    sessions.filter(has_text="uplink-e2e/1.0").get_by_role("button", name="Revoke").click()
    expect(sessions).to_have_count(1)
    expect(sessions).to_contain_text("This browser")
    signed_out(other, "/login?next=%2Ftodos")


def account(page, item):
    page.get_by_role("button", name="Account", exact=True).click()
    page.get_by_role("menuitem", name=item, exact=True).click()


def signed_out(page, path):
    """The page, its session ended elsewhere, goes to the login page by
    itself."""
    expect(page).to_have_url(os.environ["UPLINK_URL"] + path, timeout=10000)
    # The browser's report of the refusal that told it.
    errors[:] = [e for e in errors if "401" not in e]


STEPS = {
    f.__name__: f
    for f in [layout_fixture, read, archive, undo, label, search, reply, matrix, todos, home, home_mobile, history, trash, attachment, tabs, room_draft, toolbar_layout, hostile, hostile_matrix, reduced_motion, room_history, room_keys, layout, auth]
}


def new_page(**options):
    """A page of a browser of its own, signed out, whose errors fail the
    step."""
    if step is layout:
        options.update(viewport=PHONE, is_mobile=True, has_touch=True, device_scale_factor=1, color_scheme="light")
    else:
        options.update(viewport={"width": 1200, "height": 600})
    page = browser.new_context(ignore_https_errors=True, **options).new_page()
    if step is not layout:
        page.on("console", lambda m: m.type in ("error", "warning") and errors.append(f"{m.text} at {m.location['url']}"))
    page.on("pageerror", lambda e: errors.append(str(e)))
    return page


step = STEPS[sys.argv[1]]
with sync_playwright() as p:
    browser = getattr(p, sys.argv[2] if len(sys.argv) > 2 else "chromium").launch()
    errors = []
    page = new_page()
    # `auth` signs in itself; the fixture's pages are its own.
    if step not in (layout_fixture, auth):
        sign_in(page)
    if step not in (layout_fixture, layout, auth):
        inbox(page)
    result = step(page)
    browser.close()
    if step is layout:
        result["pageerror"] = errors
    else:
        assert not errors, errors
    print(json.dumps(result))
