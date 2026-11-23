"""Drives uplink's web UI in Chromium, or another browser of Playwright's
(`firefox`), as a user would with the keyboard.

  uplink-ui STEP [BROWSER]

Each step starts from the Inbox and ends by printing a JSON summary; the
test script checks the Gmail side between steps. Screenshots go to
/tmp/screenshots.
"""

import base64
import json
import os
import re
import sys
from urllib.parse import unquote

from playwright.sync_api import expect, sync_playwright

SHOTS = "/tmp/screenshots"
os.makedirs(SHOTS, exist_ok=True)


def subjects(page):
    rows = page.get_by_role("listbox", name="Messages").get_by_role("option")
    return [row.locator("[class*=subject]").inner_text() for row in rows.all()]


def inbox(page):
    page.goto(os.environ["UPLINK_URL"] + "/inbox")
    expect(page.get_by_role("listbox", name="Messages").get_by_role("option")).not_to_have_count(0, timeout=30000)


def read(page):
    """Opens the second message, then goes back."""
    page.keyboard.press("j")
    page.keyboard.press("Enter")
    expect(page.get_by_role("article")).to_contain_text("quixotic")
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
    """Searches for a word in one message's body, and reloads the result."""
    page.keyboard.press("/")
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
    page.keyboard.type("quixot")
    page.keyboard.press("Enter")
    expect(page.get_by_role("listbox", name="Messages").get_by_role("option")).to_have_count(1)
    page.keyboard.press("Enter")
    expect(page.get_by_role("article")).to_contain_text("quixotic")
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
    expect(page.get_by_text("Saved")).to_be_visible()
    page.screenshot(path=f"{SHOTS}/compose-attachments.png")
    page.keyboard.press("Control+Enter")
    expect(page.get_by_role("status")).to_contain_text("Sent 'Fwd: Quarterly figures'")
    return {"name": download.value.suggested_filename, "content": content}


def tabs(page):
    """Writes one draft in two tabs: each sees what the other types, even
    when both type at once."""
    page.keyboard.press("c")
    subject = page.get_by_role("textbox", name="Subject")
    expect(subject).to_be_visible()
    other = page.context.new_page()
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
        # The sender's page, of another site, with the browser's
        # credentials for uplink: neither its WebSocket nor its images.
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


STEPS = {
    f.__name__: f
    for f in [read, archive, undo, label, search, reply, matrix, todos, home, home_mobile, history, trash, attachment, tabs, room_draft, hostile, hostile_matrix, room_history, room_keys]
}

step = STEPS[sys.argv[1]]
with sync_playwright() as p:
    browser = getattr(p, sys.argv[2] if len(sys.argv) > 2 else "chromium").launch()
    context = browser.new_context(
        http_credentials={"username": os.environ["UPLINK_USER"], "password": os.environ["UPLINK_PASSWORD"]},
        ignore_https_errors=True,
        viewport={"width": 1200, "height": 600},
    )
    page = context.new_page()
    errors = []
    page.on("console", lambda m: m.type in ("error", "warning") and errors.append(f"{m.text} at {m.location['url']}"))
    page.on("pageerror", lambda e: errors.append(str(e)))
    inbox(page)
    result = step(page)
    browser.close()
    assert not errors, errors
    print(json.dumps(result))
