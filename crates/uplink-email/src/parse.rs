//! What uplink takes from a raw message: identity, listing headers and the
//! text to index (SPEC §4.4–4.5).

use crate::remote::{cid_image, proxy_html, Remote};
use base64::Engine;
use mail_parser::{
    Address, HeaderName, Message, MessageParser, MessagePart, MimeHeaders, PartType,
};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};
use uplink_protocol::mail::Attachment;

/// Characters of body text shown in message lists.
const SNIPPET_CHARS: usize = 200;

#[derive(Debug, Clone, PartialEq)]
pub struct Parsed {
    /// Without angle brackets.
    pub message_id: Option<String>,
    pub subject: Option<String>,
    pub from_addr: Option<String>,
    pub from_name: Option<String>,
    pub to_addrs: Vec<String>,
    pub cc_addrs: Vec<String>,
    /// The `Date:` header, unix seconds.
    pub date_sent: Option<i64>,
    /// Lowercased addresses this copy may name as its sender, sorted: the
    /// `From:` addresses, plus, for mail through a mailing list, the
    /// original sender's (`X-Original-From:`, `Reply-To:`), since lists
    /// rewrite `From:` for DMARC.
    pub senders: Vec<String>,
    /// The body as text, with inline parts in order, plain alternatives where
    /// available, and HTML converted to text.
    pub body_text: String,
    pub snippet: String,
    /// Whether it has attachments other than images its HTML body shows.
    pub has_attachments: bool,
}

pub fn parse(raw: &[u8]) -> Parsed {
    // mail-parser's built-in header parsers apply only while no custom one
    // is registered, so name every kind of header used.
    let parser = MessageParser::new()
        .with_mime_headers()
        .with_date_headers()
        .with_address_headers()
        .with_message_ids()
        .header_text(HeaderName::Subject)
        .header_address(HeaderName::Other("X-Original-From".into()));
    // mail-parser accepts anything; an unparseable message has no headers
    // and no body, and is still stored and listed.
    let Some(message) = parser.parse(raw) else {
        return Parsed {
            message_id: None,
            subject: None,
            from_addr: None,
            from_name: None,
            to_addrs: vec![],
            cc_addrs: vec![],
            date_sent: None,
            senders: vec![],
            body_text: String::new(),
            snippet: String::new(),
            has_attachments: false,
        };
    };

    let from = message.from().and_then(Address::first);
    let mut senders: Vec<String> = addresses(message.from());
    if message.header(HeaderName::ListId).is_some() {
        let original_from = message
            .header("X-Original-From")
            .and_then(|value| value.as_address());
        senders.extend(addresses(original_from));
        senders.extend(addresses(message.reply_to()));
    }
    let mut senders: Vec<String> = senders.iter().map(|a| a.to_lowercase()).collect();
    senders.sort();
    senders.dedup();

    let body_text = leaves(&message, Rendering::Text)
        .into_iter()
        .map(|part| match part {
            Leaf::Text(text) => Cow::Borrowed(text),
            Leaf::Html(html) => Cow::Owned(mail_parser::decoders::html::html_to_text(html)),
        })
        .collect::<Vec<_>>()
        .join("\n");

    Parsed {
        message_id: message.message_id().map(str::to_owned),
        subject: message.subject().map(str::to_owned),
        from_addr: from.and_then(|a| a.address()).map(str::to_owned),
        from_name: from.and_then(|a| a.name()).map(str::to_owned),
        to_addrs: addresses(message.to()),
        cc_addrs: addresses(message.cc()),
        date_sent: message.date().map(|date| date.to_timestamp()),
        senders,
        snippet: snippet(&body_text),
        body_text,
        has_attachments: has_attachments(raw),
    }
}

/// The addresses the message was sent to as the envelope had them:
/// `X-Original-To:`'s, then `Delivered-To:`'s, each in the order of the
/// headers (the latest delivery's first).
pub fn envelope_recipients(raw: &[u8]) -> (Vec<String>, Vec<String>) {
    let parser = MessageParser::new()
        .header_address(HeaderName::Other("X-Original-To".into()))
        .header_address(HeaderName::DeliveredTo);
    let Some(message) = parser.parse_headers(raw) else {
        return (vec![], vec![]);
    };
    let of = |name: HeaderName| -> Vec<String> {
        message
            .header_values(name)
            .filter_map(|value| value.as_address())
            .flat_map(Address::iter)
            .filter_map(|a| a.address())
            .map(str::to_owned)
            .collect()
    };
    (
        of(HeaderName::Other("X-Original-To".into())),
        of(HeaderName::DeliveredTo),
    )
}

/// Whether the message has attachments other than images its HTML body
/// shows.
pub fn has_attachments(raw: &[u8]) -> bool {
    attachments(raw).iter().any(|a| !a.inline)
}

/// The message's inline parts in order, with HTML alternatives where
/// available and plain text escaped. Each part is sanitized for display: no
/// scripts, event handlers or forms; styles and presentational attributes
/// stay, since mail layout depends on them. Remote images, in `<img>` and
/// in CSS, are fetched through uplink's server ([`proxy_html`]), for the
/// client to block or allow (SPEC §8.9). The message's own images (`cid:`)
/// are inlined as `data:` URIs. Other `<img>` sources go.
/// Returns the HTML and its remote images if an HTML leaf is selected.
pub fn html_body(raw: &[u8]) -> Option<(String, Remote)> {
    let message = MessageParser::new().parse(raw)?;
    let leaves = leaves(&message, Rendering::Html);
    if !leaves.iter().any(|part| matches!(part, Leaf::Html(_))) {
        return None;
    }
    let images: HashMap<_, _> = cid_attachments(&message)
        .into_iter()
        .map(|(cid, (_, part))| {
            let data = base64::engine::general_purpose::STANDARD.encode(part.contents());
            (cid, format!("data:{};base64,{data}", mime(part)))
        })
        .collect();
    let sanitizer = sanitizer(move |cid| images.get(cid).cloned());
    let mut html = String::new();
    let mut remote = Remote::default();
    for part in leaves {
        let source = match part {
            Leaf::Html(html) => Cow::Borrowed(html),
            Leaf::Text(text) => Cow::Owned(format!(
                "<div style=\"white-space: pre-wrap\">{}</div>",
                ammonia::clean_text(text)
            )),
        };
        let (clean, images) = sanitize(&source, &sanitizer);
        html.push_str(&clean.to_string());
        remote.absorb(images);
    }
    Some((html, remote))
}

/// `html` sanitized for display, as a message's HTML body is ([`html_body`]):
/// with its remote images proxied, and those of `images` (by content id)
/// inlined. With it, its remote images.
pub fn sanitized_html(html: &str, images: HashMap<String, String>) -> (String, Remote) {
    let (clean, remote) = sanitize(html, &sanitizer(move |cid| images.get(cid).cloned()));
    (clean.to_string(), remote)
}

fn sanitize(html: &str, sanitizer: &ammonia::Builder<'_>) -> (ammonia::Document, Remote) {
    // Sanitize after proxying so the sanitizer has the last word.
    let (proxied, remote) = proxy_html(html);
    (sanitizer.clean(&proxied), remote)
}

fn sanitizer(
    resolve_image: impl Fn(&str) -> Option<String> + Send + Sync + 'static,
) -> ammonia::Builder<'static> {
    let mut builder = ammonia::Builder::default();
    builder
        // Let `cid:` through the scheme check, for the filter below.
        .add_url_schemes(["cid"])
        .attribute_filter(move |element, attribute, value| {
            if let Some(cid) = cid_image(element, attribute, value) {
                resolve_image(cid).map(Cow::Owned)
            } else {
                (!value.starts_with("cid:")).then(|| value.into())
            }
        })
        .rm_clean_content_tags(["style"])
        .add_tags(["style", "font", "center"])
        .add_generic_attributes([
            "style",
            "class",
            "id",
            "width",
            "height",
            "align",
            "valign",
            "bgcolor",
            "color",
            "border",
            "cellpadding",
            "cellspacing",
            "face",
            "size",
            "dir",
        ]);
    builder
}

/// The CID lookup used for display and attachment flags. The last part with
/// a given CID wins, and its index identifies that specific attachment.
fn cid_attachments<'a>(message: &'a Message<'_>) -> HashMap<String, (usize, &'a MessagePart<'a>)> {
    message
        .attachments()
        .enumerate()
        .filter_map(|(index, part)| Some((part.content_id()?.to_owned(), (index, part))))
        .collect()
}

/// The message's attachments, inline images included: those its HTML body
/// shows are marked `inline`. An attachment's index is its place among
/// them, as [`attachment`] takes it.
pub fn attachments(raw: &[u8]) -> Vec<Attachment> {
    let Some(message) = MessageParser::new().parse(raw) else {
        return vec![];
    };
    let available: HashMap<_, _> = cid_attachments(&message)
        .into_iter()
        .map(|(cid, (index, _))| (cid, index))
        .collect();
    let shown = Arc::new(Mutex::new(HashSet::new()));
    if !available.is_empty() {
        let resolved = Arc::clone(&shown);
        let sanitizer = sanitizer(move |cid| {
            if let Some(&index) = available.get(cid) {
                resolved.lock().unwrap().insert(index);
                // Only the resolution matters here. The sanitized document
                // is discarded, so there is no need to encode the image.
                Some("data:,".to_owned())
            } else {
                None
            }
        });
        for part in leaves(&message, Rendering::Html) {
            if let Leaf::Html(html) = part {
                sanitize(html, &sanitizer);
            }
        }
    }
    let shown = shown.lock().unwrap();
    message
        .attachments()
        .enumerate()
        .map(|(index, part)| Attachment {
            index: index.try_into().expect("fewer than 2^32 attachments"),
            name: part.attachment_name().map(str::to_owned),
            mime: mime(part),
            size: part.contents().len().try_into().expect("size fits in u64"),
            inline: shown.contains(&index),
        })
        .collect()
}

/// The attachment at `index`: its name, MIME type and decoded content.
pub fn attachment(raw: &[u8], index: u32) -> Option<(Option<String>, String, Vec<u8>)> {
    let message = MessageParser::new().parse(raw)?;
    let part = message.attachments().nth(index as usize)?;
    Some((
        part.attachment_name().map(str::to_owned),
        mime(part),
        part.contents().to_vec(),
    ))
}

#[derive(Clone, Copy)]
enum Rendering {
    Html,
    Text,
}

enum Leaf<'a> {
    Text(&'a str),
    Html(&'a str),
}

/// mail-parser does not limit multipart nesting, and selection runs at ingest.
const MAX_BODY_DEPTH: usize = 64;

fn leaves<'a>(message: &'a Message<'_>, want: Rendering) -> Vec<Leaf<'a>> {
    body(message, message.root_part(), want, 0).unwrap_or_default()
}

fn body<'a>(
    message: &'a Message<'_>,
    part: &'a MessagePart<'a>,
    want: Rendering,
    depth: usize,
) -> Option<Vec<Leaf<'a>>> {
    if depth > MAX_BODY_DEPTH
        || part
            .content_disposition()
            .is_some_and(|disposition| disposition.is_attachment())
    {
        return None;
    }

    // Recovered bytes can contain undecoded text, enclosing delimiters or
    // sibling parts. Below the root they are ineligible for body selection.
    // At the root, recovered plain text can still stand for the whole body.
    if depth > 0 && part.is_encoding_problem {
        return None;
    }

    let content_type = part.content_type();
    let child_body = |id| body(message, &message.parts[id as usize], want, depth + 1);
    match &part.body {
        PartType::Html(html) => Some(vec![Leaf::Html(html)]),
        PartType::Text(text) if part.is_content_type("text", "plain") || content_type.is_none() => {
            Some(vec![Leaf::Text(text)])
        }
        PartType::Multipart(children) => match content_type.and_then(|ct| ct.subtype()) {
            // RFC 2046 §5.1.4 prefers the last supported alternative.
            Some("alternative") => {
                let mut fallback = None;
                for child in children.iter().rev().filter_map(|&id| child_body(id)) {
                    let has_html = child.iter().any(|part| matches!(part, Leaf::Html(_)));
                    if has_html == matches!(want, Rendering::Html) {
                        return Some(child);
                    }
                    fallback.get_or_insert(child);
                }
                fallback
            }
            // RFC 2387 designates the start part or defaults to the first child.
            Some("related") => {
                let start = content_type.and_then(|ct| ct.attribute("start"));
                let root = start
                    .and_then(|start| {
                        let start = start.trim_matches(['<', '>']);
                        children
                            .iter()
                            .find(|&&id| message.parts[id as usize].content_id() == Some(start))
                    })
                    .or_else(|| children.first())?;
                child_body(*root)
            }
            // RFC 2046 §5.1.3 and §5.1.7 display mixed parts in order.
            _ => {
                let leaves: Vec<_> = children
                    .iter()
                    .filter_map(|&id| child_body(id))
                    .flatten()
                    .collect();
                (!leaves.is_empty()).then_some(leaves)
            }
        },
        _ => None,
    }
}

/// `type/subtype`, lowercased; mail's default if the part names none.
fn mime(part: &MessagePart) -> String {
    match part.content_type() {
        Some(ct) => match ct.subtype() {
            Some(sub) => format!("{}/{}", ct.ctype(), sub).to_lowercase(),
            None => ct.ctype().to_lowercase(),
        },
        None => "application/octet-stream".to_owned(),
    }
}

fn addresses(address: Option<&Address>) -> Vec<String> {
    address
        .into_iter()
        .flat_map(|a| a.iter())
        .filter_map(|a| a.address())
        .map(str::to_owned)
        .collect()
}

fn snippet(text: &str) -> String {
    let words: Vec<&str> = text.split_whitespace().collect();
    words.join(" ").chars().take(SNIPPET_CHARS).collect()
}

/// The longest prefix of `text` of at most `max_bytes`.
pub fn truncate(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(test)]
mod hostile;

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn raw(headers: &str, body: &str) -> Vec<u8> {
        format!("{}\r\n\r\n{body}", headers.replace('\n', "\r\n")).into_bytes()
    }

    #[test]
    fn envelope_recipients_are_the_headers() {
        let raw = raw(
            "Delivered-To: thecybershadow@gmail.com\n\
             Received: by x\n\
             x-original-to: shop@example.com\n\
             delivered-to: Alice+net@gmail.com\n\
             Delivered-To: <alice@example.com>\n\
             From: bob@example.org\n\
             To: someone@example.org",
            "hi",
        );
        assert_eq!(
            envelope_recipients(&raw),
            (
                vec!["shop@example.com".to_owned()],
                vec![
                    "thecybershadow@gmail.com".to_owned(),
                    "Alice+net@gmail.com".to_owned(),
                    "alice@example.com".to_owned()
                ]
            )
        );
        assert_eq!(envelope_recipients(&raw_without()), (vec![], vec![]));
    }

    fn raw_without() -> Vec<u8> {
        raw("From: bob@example.org", "hi")
    }

    #[test]
    fn headers_and_body() {
        let p = parse(&raw(
            "Message-ID: <abc@example.com>\n\
             From: Alice Example <Alice@Example.com>\n\
             To: bob@example.com, Carol <carol@example.com>\n\
             Cc: dave@example.com\n\
             Subject: Lunch?\n\
             Date: Tue, 3 Nov 2026 10:00:00 +0100",
            "Shall we   meet\nat noon?\n",
        ));
        assert_eq!(p.message_id.as_deref(), Some("abc@example.com"));
        assert_eq!(p.subject.as_deref(), Some("Lunch?"));
        assert_eq!(p.from_addr.as_deref(), Some("Alice@Example.com"));
        assert_eq!(p.from_name.as_deref(), Some("Alice Example"));
        assert_eq!(p.to_addrs, ["bob@example.com", "carol@example.com"]);
        assert_eq!(p.cc_addrs, ["dave@example.com"]);
        assert_eq!(p.date_sent, Some(1_793_696_400));
        assert_eq!(p.senders, ["alice@example.com"]);
        assert_eq!(p.snippet, "Shall we meet at noon?");
    }

    #[test]
    fn html_only_body_is_converted() {
        let p = parse(&raw(
            "From: a@example.com\nContent-Type: text/html",
            "<p>Hello <b>there</b></p>",
        ));
        assert_eq!(p.snippet, "Hello there");
    }

    #[test]
    fn list_mail_names_the_original_sender() {
        let p = parse(&raw(
            "From: 'Alice' via Group <group@lists.example.org>\n\
             X-Original-From: Alice <alice@example.com>\n\
             Reply-To: Alice <alice@example.com>, group@lists.example.org\n\
             List-Id: <group.lists.example.org>",
            "hi",
        ));
        assert_eq!(p.senders, ["alice@example.com", "group@lists.example.org"]);
    }

    #[test]
    fn reply_to_is_ignored_outside_lists() {
        let p = parse(&raw("From: a@example.com\nReply-To: b@example.com", "hi"));
        assert_eq!(p.senders, ["a@example.com"]);
    }

    #[test]
    fn html_bodies_are_sanitized() {
        let html = html_body(&raw(
            "From: a@example.com\nContent-Type: text/html",
            "<style>p { color: red }</style><p style=\"margin: 0\" onclick=\"x()\">Hi\
             <script>alert(1)</script><img src=\"https://t.example/p.gif\"></p>",
        ))
        .unwrap()
        .0;
        assert!(html.contains("<style>p { color: red }</style>"), "{html}");
        assert!(html.contains("style=\"margin: 0\""), "{html}");
        assert!(
            html.contains(
                "<img src=\"/api/remote-image/t.example?url=https%3A%2F%2Ft.example%2Fp.gif\">"
            ),
            "{html}"
        );
        assert!(
            !html.contains("onclick") && !html.contains("script"),
            "{html}"
        );
        assert_eq!(html_body(&raw("From: a@example.com", "plain")), None);
    }

    #[test]
    fn inline_plain_fallback_does_not_hide_a_later_html_body() {
        let raw = b"MIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=example\r\n\r\n\
--example\r\nContent-Type: text/plain\r\n\r\nfirst inline body\r\n\
--example\r\nContent-Type: text/html\r\n\r\n<p>second inline body</p>\r\n\
--example--\r\n";
        let (html, _) = html_body(raw).expect("an inline HTML body");
        assert!(html.contains("<p>second inline body</p>"), "{html}");
    }

    fn multipart(kind: &str, boundary: &str, parts: &[&str]) -> String {
        format!("Content-Type: multipart/{kind}; boundary={boundary}\r\n\r\n--{boundary}\r\n{}\r\n--{boundary}--", parts.join(&format!("\r\n--{boundary}\r\n")))
    }

    #[test]
    fn html_body_mime_matrix() {
        let plain = "Content-Type: text/plain\r\n\r\nVISIBLE PLAIN";
        let html = "Content-Type: text/html\r\n\r\n<p>VISIBLE HTML</p>";
        let attachment = "Content-Type: text/html; name=attached.html\r\nContent-Disposition: attachment; filename=attached.html\r\n\r\n<p>ATTACHED HTML</p>";
        let alternative = multipart("alternative", "inner", &[plain, html]);
        let footer = "Content-Type: text/plain\r\n\r\nFooter";
        let pdf = "Content-Type: application/pdf\r\nContent-Disposition: attachment; filename=report.pdf\r\n\r\n%PDF-1.4";
        let escaped = "Content-Type: text/plain\r\n\r\nOrdinary <tag> & text";
        let related_html = "Content-Type: text/html\r\nContent-ID: <root@x>\r\n\r\n<p>Related body<img src=\"cid:logo@x\"></p>";
        let image = "Content-Type: image/png\r\nContent-ID: <logo@x>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K";
        const DATA: &str = "data:image/png;base64,iVBORw0K";
        let related = multipart("related", "inner", &[related_html, image]);
        let nested = "Content-Type: message/rfc822\r\n\r\nSubject: Nested\r\nContent-Type: text/html\r\n\r\n<b>Nested body</b>";
        let attached = nested.replacen("\r\n", "\r\nContent-Disposition: attachment\r\n", 1);
        let remote_first = "Content-Type: text/html\r\n\r\nFIRST<img src=\"https://host.example/a\"><img width=\"1\" src=\"https://pixel.example/a\">";
        let remote_second = "Content-Type: text/html\r\n\r\nSECOND<img src=\"https://host.example/b\"><img width=\"1\" src=\"https://pixel.example/b\"><img src=\"cid:logo@x\">";
        let mixed = |parts: &[&str]| multipart("mixed", "outer", parts);
        let alt = |parts: &[&str]| multipart("alternative", "inner", parts);
        let raw =
            |message: &str| format!("From: a@example.com\r\nMIME-Version: 1.0\r\n{message}\r\n");
        type HtmlMarkers = (&'static [&'static str], &'static [&'static str]);
        let cases: [(_, String, Option<HtmlMarkers>, _); 26] = [
            ("text only", raw(plain), None, "VISIBLE PLAIN"),
            ("HTML only", raw(html), Some((&["VISIBLE HTML"], &[])), "VISIBLE HTML"),
            (
                "alternative",
                raw(&alternative),
                Some((&["VISIBLE HTML"], &["VISIBLE PLAIN"])),
                "VISIBLE PLAIN",
            ),
            (
                "reversed alternative",
                raw(&alt(&[html, plain])),
                Some((&["VISIBLE HTML"], &["VISIBLE PLAIN"])),
                "VISIBLE PLAIN",
            ),
            (
                "alternative and PDF",
                raw(&mixed(&[&alternative, pdf])),
                Some((&["VISIBLE HTML"], &["VISIBLE PLAIN", "%PDF"])),
                "VISIBLE PLAIN",
            ),
            (
                "mixed",
                raw(&mixed(&[plain, html])),
                Some((&["VISIBLE PLAIN", "VISIBLE HTML"], &[])),
                "VISIBLE PLAIN\nVISIBLE HTML",
            ),
            (
                "escaped mixed plain",
                raw(&mixed(&[escaped, html])),
                Some((&["<div style=\"white-space: pre-wrap\">Ordinary &lt;tag&gt; &amp; text</div>", "VISIBLE HTML"], &["<tag>"])),
                "Ordinary <tag> & text\nVISIBLE HTML",
            ),
            (
                "alternative and footer",
                raw(&mixed(&[&alternative, footer])),
                Some((&["VISIBLE HTML", "Footer"], &["VISIBLE PLAIN"])),
                "VISIBLE PLAIN\nFooter",
            ),
            ("alternative attachment", raw(&alt(&[plain, attachment])), None, "VISIBLE PLAIN"),
            (
                "nested alternative attachment",
                raw(&mixed(&[plain, &alt(&[plain, attachment])])),
                None,
                "VISIBLE PLAIN\nVISIBLE PLAIN",
            ),
            (
                "attachment before genuine HTML",
                raw(&alt(&[plain, attachment, html])),
                Some((&["VISIBLE HTML"], &["ATTACHED", "VISIBLE PLAIN"])),
                "VISIBLE PLAIN",
            ),
            ("mixed attachment", raw(&mixed(&[plain, attachment])), None, "VISIBLE PLAIN"),
            ("attached multipart", ATTACHED_MULTIPART.into(), None, "VISIBLE PLAIN"),
            ("attached plain alternative", ATTACHED_ALTERNATIVE.into(), None, "VISIBLE PLAIN"),
            (
                "attached plain after visible alternative",
                raw(&alt(&[plain, "Content-Type: text/plain\r\nContent-Disposition: attachment; filename=note.txt\r\n\r\nATTACHED PLAIN"])),
                None,
                "VISIBLE PLAIN",
            ),
            (
                "related and PDF",
                WITH_PARTS.into(),
                Some((&["See", DATA, "this"], &["cid:"])),
                "See and this",
            ),
            (
                "related start",
                raw(&multipart("related", "inner", &[image, related_html]).replacen("boundary=inner", "boundary=inner; start=\"<root@x>\"", 1)),
                Some((&["Related body", DATA], &["cid:"])),
                "Related body",
            ),
            (
                "related alternative",
                raw(&multipart("alternative", "outer", &[plain, &related])),
                Some((&["Related body", DATA], &["cid:", "VISIBLE PLAIN"])),
                "VISIBLE PLAIN",
            ),
            (
                "last supported alternative",
                raw(&alt(&[html, plain, "Content-Type: text/html\r\n\r\n<b>Latest HTML</b>", "Content-Type: text/calendar\r\n\r\nCalendar data"])),
                Some((&["<b>Latest HTML</b>"], &["VISIBLE HTML", "VISIBLE PLAIN", "Calendar data"])),
                "VISIBLE PLAIN",
            ),
            ("attached message", raw(&mixed(&[plain, &attached])), None, "VISIBLE PLAIN"),
            ("message without disposition", raw(&mixed(&[plain, nested])), None, "VISIBLE PLAIN"),
            (
                "single-part attachment",
                raw("Content-Type: text/plain\r\nContent-Disposition: attachment\r\n\r\nAttached body"),
                None,
                "",
            ),
            (
                "remote and inline images",
                raw(&mixed(&[remote_first, remote_second, image])),
                Some((&["FIRST", "SECOND", DATA], &["cid:"])),
                "FIRST\nSECOND",
            ),
            (
                "unterminated HTML comment",
                raw(&mixed(&["Content-Type: text/html\r\n\r\nFIRST<!-- unclosed", "Content-Type: text/html\r\n\r\n<b>SECOND</b>"])),
                Some((&["FIRST", "SECOND"], &[])),
                "FIRST\nSECOND",
            ),
            (
                "signed alternative",
                raw(&multipart("signed", "outer", &[&alternative, "Content-Type: application/pgp-signature\r\n\r\nSignature"])),
                Some((&["VISIBLE HTML"], &["VISIBLE PLAIN", "Signature"])),
                "VISIBLE PLAIN",
            ),
            (
                "nested",
                raw(&mixed(&[&alternative, attachment])),
                Some((&["VISIBLE HTML"], &["ATTACHED"])),
                "VISIBLE PLAIN",
            ),
        ];
        for (case, raw, expected_html, expected_text) in cases {
            let shown = html_body(raw.as_bytes()).map(|result| result.0);
            match expected_html {
                Some((ordered, absent)) => {
                    let html = shown
                        .as_deref()
                        .unwrap_or_else(|| panic!("{case}: missing HTML"));
                    let mut rest = html;
                    for marker in ordered {
                        let (_, after) = rest.split_once(marker).unwrap_or_else(|| {
                            panic!("{case}: missing or out-of-order {marker:?} in {html}")
                        });
                        rest = after;
                    }
                    for marker in absent {
                        assert!(
                            !html.contains(marker),
                            "{case}: unexpected {marker:?} in {html}"
                        );
                    }
                }
                None => assert_eq!(shown, None, "{case}"),
            }
            assert_eq!(
                parse(raw.as_bytes()).body_text.trim_end(),
                expected_text,
                "{case}"
            );
        }

        let with_pdf = raw(&mixed(&[&alternative, pdf]));
        let listed = attachments(with_pdf.as_bytes());
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].name.as_deref(), Some("report.pdf"));
        assert_eq!(listed[0].mime, "application/pdf");
        assert!(!listed[0].inline);
    }

    const ATTACHED_MULTIPART: &str = "From: a@example.com\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=outer\r\n\r\n\
--outer\r\nContent-Type: text/plain\r\n\r\nVISIBLE PLAIN\r\n\
--outer\r\nContent-Type: multipart/alternative; boundary=inner\r\n\
Content-Disposition: attachment; filename=alternative.mime\r\n\r\n\
--inner\r\nContent-Type: text/plain\r\n\r\nATTACHED PLAIN\r\n\
--inner\r\nContent-Type: text/html\r\n\r\n<p>ATTACHED HTML</p>\r\n\
--inner--\r\n--outer--\r\n";

    #[test]
    fn closing_only_first_delimiter_keeps_only_supported_parts() {
        let plain = "Content-Type: text/plain\r\n\r\nA supported child";
        for kind in ["alternative", "mixed", "related"] {
            let broken =
                format!("Content-Type: multipart/{kind}; boundary=inner\r\n\r\n--inner--\r\n");
            let raw = multipart("alternative", "outer", &[plain, &broken]);
            assert_eq!(
                parse(raw.as_bytes()).body_text,
                "A supported child",
                "{kind}"
            );
            assert_eq!(html_body(raw.as_bytes()), None, "{kind}");
            assert_eq!(parse(broken.as_bytes()).body_text, "", "{kind}");
            assert_eq!(html_body(broken.as_bytes()), None, "{kind}");

            let recovered =
                format!("{broken}Content-Type: text/html\r\n\r\n<b>Epilogue</b>\r\n--inner--\r\n");
            assert_eq!(parse(recovered.as_bytes()).body_text, "Epilogue", "{kind}");
            assert_eq!(
                html_body(recovered.as_bytes()).unwrap().0,
                "<b>Epilogue</b>",
                "{kind}"
            );
        }
    }

    #[test]
    fn recovered_plain_text_at_the_root_is_still_body() {
        for (raw, expected) in [
            ("Content-Transfer-Encoding: base64\r\n\r\nNot base64!", "Not base64!"),
            ("Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\na == b", "a == b"),
        ] {
            let message = MessageParser::new().parse(raw.as_bytes()).unwrap();
            assert!(message.root_part().is_encoding_problem);
            assert_eq!(parse(raw.as_bytes()).body_text, expected);
            assert_eq!(html_body(raw.as_bytes()), None);
        }
    }

    const VISIBLE_PLAIN: &str = "Content-Type: text/plain\r\n\r\nVisible plain";
    const VISIBLE_HTML: &str = "Content-Type: text/html\r\n\r\n<b>Visible HTML</b>";

    #[test]
    fn recovered_multipart_children_are_excluded() {
        let inner = "Content-Type: multipart/mixed; boundary=inner\r\n\r\n--inner\r\n";
        let empty = format!("{inner}\r\n");
        let default_text = format!("{inner}\r\nGenuine child");
        let explicit_text = format!("{inner}Content-Type: text/plain\r\n\r\nGenuine child");
        let alternative = multipart("alternative", "inner", &[VISIBLE_PLAIN, VISIBLE_HTML]);
        let footer = multipart(
            "mixed",
            "outer",
            &[&alternative, "Content-Type: text/plain\r\n\r\nFooter"],
        );
        let html = Some("<b>Visible HTML</b>");
        for (raw, expected_text, expected_html) in [
            (multipart("alternative", "outer", &[VISIBLE_PLAIN, &empty]), "Visible plain", None),
            (multipart("mixed", "outer", &[VISIBLE_HTML, &empty]), "Visible HTML", html),
            (multipart("alternative", "outer", &[VISIBLE_PLAIN, &default_text]), "Visible plain", None),
            (multipart("mixed", "outer", &[&default_text, VISIBLE_HTML]), "", None),
            (multipart("mixed", "outer", &[VISIBLE_HTML, &default_text]), "Visible HTML", html),
            (footer.strip_suffix("\r\n--outer--").unwrap().to_owned(), "Visible plain", html),
            (multipart("mixed", "outer", &["Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\nBroken base64!", VISIBLE_HTML]), "Visible HTML", html),
            (multipart("mixed", "outer", &["Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\na == b", VISIBLE_HTML]), "Visible HTML", html),
            ("Content-Type: multipart/mixed; boundary=outer\r\n\r\n--outer\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\nSGVsbG8gd29ybGQ=".into(), "", None),
            ("Content-Type: multipart/mixed; boundary=outer\r\n\r\n--outer\r\n\r\nTruncated default text".into(), "", None),
        ] {
            assert_eq!(parse(raw.as_bytes()).body_text, expected_text, "{raw:?}");
            assert_eq!(html_body(raw.as_bytes()).map(|result| result.0).as_deref(), expected_html, "{raw:?}");
        }

        let raw = multipart("mixed", "outer", &[VISIBLE_PLAIN, &explicit_text]);
        assert_eq!(parse(raw.as_bytes()).body_text, "Visible plain");
        assert_eq!(html_body(raw.as_bytes()), None);
        let listed = attachments(raw.as_bytes());
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].mime, "text/plain");
        assert!(!listed[0].inline);
    }

    #[test]
    fn multipart_body_selection_ignores_preamble_and_epilogue() {
        for (parts, preamble, epilogue, expected_text, expected_html) in [
            (
                &[VISIBLE_HTML][..],
                "A preamble discussing --outer-- in prose.",
                "",
                "Visible HTML",
                "<b>Visible HTML</b>",
            ),
            (
                &[VISIBLE_PLAIN, VISIBLE_HTML][..],
                "This is a multi-part message; see --outer-- below.",
                "Epilogue with --outer-- too.",
                "Visible plain\nVisible HTML",
                "<div style=\"white-space: pre-wrap\">Visible plain</div><b>Visible HTML</b>",
            ),
            (
                &[VISIBLE_PLAIN, VISIBLE_HTML][..],
                "Discard this preamble",
                "Discard this epilogue\r\nContent-Type: text/html\r\n\r\n<b>Never a body</b>",
                "Visible plain\nVisible HTML",
                "<div style=\"white-space: pre-wrap\">Visible plain</div><b>Visible HTML</b>",
            ),
        ] {
            let raw = multipart("mixed", "outer", parts).replacen(
                "\r\n\r\n",
                &format!("\r\n\r\n{preamble}\r\n"),
                1,
            ) + "\r\n"
                + epilogue;
            assert_eq!(parse(raw.as_bytes()).body_text, expected_text, "{raw:?}");
            assert_eq!(
                html_body(raw.as_bytes()).unwrap().0,
                expected_html,
                "{raw:?}"
            );
        }
    }

    #[test]
    fn missing_multipart_boundaries_do_not_supply_body_parts() {
        for broken in [
            "Content-Type: multipart/mixed\r\n\r\n--inner\r\nContent-Type: text/html\r\n\r\n<b>Lost inner body</b>",
            "Content-Type: multipart/mixed; boundary=inner\r\n\r\nNo delimiter here",
            "Content-Type: multipart/mixed; boundary=\"\"\r\n\r\nNo usable delimiter here",
        ] {
            let raw = multipart("mixed", "outer", &[VISIBLE_PLAIN, broken, VISIBLE_HTML]);
            assert_eq!(parse(raw.as_bytes()).body_text, "Visible plain\nVisible HTML");
            assert_eq!(
                html_body(raw.as_bytes()).unwrap().0,
                "<div style=\"white-space: pre-wrap\">Visible plain</div><b>Visible HTML</b>"
            );
            assert_eq!(parse(broken.as_bytes()).body_text, "");
            assert_eq!(html_body(broken.as_bytes()), None);
        }

        let raw = b"Content-Type: multipart/mixed; boundary=repeat\r\n\r\n--repeat\r\n--repeat\r\nContent-Type: text/html\r\n\r\n<b>Visible HTML</b>\r\n--repeat--\r\n--repeat--\r\n";
        assert_eq!(parse(raw).body_text, "Visible HTML");
        assert_eq!(html_body(raw).unwrap().0, "<b>Visible HTML</b>");
    }

    #[test]
    fn cid_images_removed_by_the_sanitizer_leave_downloadable_attachments() {
        let image = "Content-Type: image/png\r\nContent-ID: <logo@x>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K";
        for element in ["title", "foreignObject"] {
            let html = format!(
                "Content-Type: text/html\r\n\r\n<svg><{element}><img src=\"cid:logo@x\"></{element}></svg>"
            );
            let raw = multipart("related", "outer", &[&html, image]);
            let raw = raw.as_bytes();
            assert_eq!(html_body(raw).unwrap().0, "", "{element}");
            let listed = attachments(raw);
            assert_eq!(listed.len(), 1, "{element}");
            assert!(!listed[0].inline, "{element}");
            assert!(parse(raw).has_attachments, "{element}");
        }
    }

    #[test]
    fn cid_text_and_links_do_not_mark_attachments_inline() {
        let html = "Content-Type: text/html\r\n\r\n<a href=\"cid:logo@x\">x</a> cid:logo@x";
        let image = "Content-Type: image/png\r\nContent-ID: <logo@x>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K";
        let raw = multipart("mixed", "outer", &[html, image]);
        let listed = attachments(raw.as_bytes());
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].inline);
        assert!(parse(raw.as_bytes()).has_attachments);
    }

    #[test]
    fn cid_attachment_reference_in_unselected_alternative_does_not_mark_inline() {
        let html =
            "Content-Type: text/html\r\n\r\n<b>Ignored HTML</b><img src=\"cid:logo@example.org\">";
        let alternative = multipart("alternative", "inner", &[html, VISIBLE_HTML, VISIBLE_PLAIN]);
        let image = "Content-Type: image/png\r\nContent-ID: <logo@example.org>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K";
        let raw = multipart("mixed", "outer", &[&alternative, image]);
        assert_eq!(html_body(raw.as_bytes()).unwrap().0, "<b>Visible HTML</b>");
        let listed = attachments(raw.as_bytes());
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].inline);
        assert!(parse(raw.as_bytes()).has_attachments);
    }

    #[test]
    fn only_the_displayed_attachment_is_inline_when_content_ids_match() {
        let html = "Content-Type: text/html\r\n\r\n<img src=\"cid:logo@x\">";
        let png = "Content-Type: image/png\r\nContent-ID: <logo@x>\r\nContent-Disposition: inline; filename=logo.png\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K";
        let gif = "Content-Type: image/gif\r\nContent-ID: <logo@x>\r\nContent-Disposition: inline; filename=logo.gif\r\nContent-Transfer-Encoding: base64\r\n\r\nR0lGODlh";
        let alternative = multipart("alternative", "inner", &[png, gif]);
        for raw in [
            multipart("related", "outer", &[html, png, gif]),
            multipart("mixed", "outer", &[html, &alternative]),
        ] {
            let raw = raw.as_bytes();
            assert_eq!(
                html_body(raw).unwrap().0,
                "<img src=\"data:image/gif;base64,R0lGODlh\">"
            );
            let listed = attachments(raw);
            assert_eq!(listed.len(), 2);
            assert_eq!(
                (listed[0].name.as_deref(), listed[0].inline),
                (Some("logo.png"), false)
            );
            assert_eq!(
                (listed[1].name.as_deref(), listed[1].inline),
                (Some("logo.gif"), true)
            );
            assert!(parse(raw).has_attachments);
            let (_, mime, bytes) = attachment(raw, listed[0].index).unwrap();
            assert_eq!(mime, "image/png");
            assert_eq!(bytes, b"\x89PNG\r\n");
        }
    }

    #[test]
    fn cid_prefix_from_later_html_leaf_does_not_hide_unreferenced_attachment() {
        let second_html =
            "Content-Type: text/html\r\n\r\n<img src=\"cid:logo@example.org.invalid\">";
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=";
        let common = "Content-Type: image/png\r\nContent-Transfer-Encoding: base64\r\n";
        let unreferenced =
            format!("{common}Content-ID: <logo@example.org>\r\nContent-Disposition: attachment; filename=unreferenced.png\r\n\r\n{png}");
        let referenced =
            format!("{common}Content-ID: <logo@example.org.invalid>\r\nContent-Disposition: inline; filename=referenced.png\r\n\r\n{png}");
        let raw = multipart(
            "mixed",
            "outer",
            &[VISIBLE_HTML, second_html, &unreferenced, &referenced],
        );
        let shown = html_body(raw.as_bytes()).unwrap().0;
        let listed = attachments(raw.as_bytes());
        assert_eq!(
            (
                listed
                    .iter()
                    .map(|a| (a.name.as_deref(), a.inline))
                    .collect::<Vec<_>>(),
                parse(raw.as_bytes()).has_attachments,
                shown,
            ),
            (
                vec![
                    (Some("unreferenced.png"), false),
                    (Some("referenced.png"), true)
                ],
                true,
                format!("<b>Visible HTML</b><img src=\"data:image/png;base64,{png}\">"),
            ),
        );
    }

    #[test]
    fn attached_multipart_does_not_supply_the_visible_html_body() {
        let raw = ATTACHED_MULTIPART.as_bytes();
        assert!(parse(raw).body_text.contains("VISIBLE PLAIN"));
        assert_eq!(html_body(raw), None);
    }

    const ATTACHED_ALTERNATIVE: &str = "From: a@example.com\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/alternative; boundary=outer\r\n\r\n\
--outer\r\nContent-Type: text/plain\r\n\
Content-Disposition: attachment; filename=note.txt\r\n\r\nATTACHED PLAIN\r\n\
--outer\r\nContent-Type: text/plain\r\n\r\nVISIBLE PLAIN\r\n--outer--\r\n";

    #[test]
    fn attached_alternative_does_not_supply_the_quoted_text() {
        let raw = ATTACHED_ALTERNATIVE.as_bytes();
        assert_eq!(html_body(raw), None);
        assert!(
            parse(raw).body_text.contains("VISIBLE PLAIN"),
            "{:?}",
            parse(raw).body_text
        );
    }

    #[test]
    fn mixed_body_preserves_order_and_escapes_plain_text() {
        let plain =
            "Content-Type: text/plain\r\n\r\nOrdinary <img src='https://plain.example/x'> & text";
        let html = "Content-Type: text/html\r\n\r\n<b>Formatted body</b>";
        let footer = "Content-Type: text/plain\r\n\r\nFooter";
        let alternative = multipart("alternative", "inner", &[plain, html]);

        let mixed = multipart("mixed", "outer", &[plain, html]);
        let (shown, remote) = html_body(mixed.as_bytes()).unwrap();
        assert!(
            shown.contains("&lt;img") && shown.contains("&amp; text") && !shown.contains("<img"),
            "{shown}"
        );
        assert!(shown.contains("white-space: pre-wrap"), "{shown}");
        assert!(shown.find("Ordinary").unwrap() < shown.find("Formatted body").unwrap());
        assert_eq!(remote, Remote::default());
        let text = parse(mixed.as_bytes()).body_text;
        assert!(text.contains("& text\nFormatted body"), "{text:?}");

        let mixed = multipart("mixed", "outer", &[&alternative, footer]);
        let shown = html_body(mixed.as_bytes()).unwrap().0;
        assert!(shown.find("Formatted body").unwrap() < shown.find("Footer").unwrap());
        assert!(!shown.contains("Ordinary"), "{shown}");
        let text = parse(mixed.as_bytes()).body_text;
        assert_eq!(
            text,
            "Ordinary <img src='https://plain.example/x'> & text\nFooter"
        );
    }

    #[test]
    fn related_start_overrides_first_child_in_an_alternative() {
        let plain = "Content-Type: text/plain\r\n\r\nPlain fallback";
        let html = "Content-Type: text/html\r\nContent-ID: <root@x>\r\n\r\n<p>Related body<img src=\"cid:logo@x\"></p>";
        let image = "Content-Type: image/png\r\nContent-ID: <logo@x>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K";
        for related in [
            multipart("related", "inner", &[html, image]),
            multipart("related", "inner", &[image, html]).replacen(
                "boundary=inner",
                "boundary=inner; start=\"<root@x>\"",
                1,
            ),
        ] {
            let alternative = multipart("alternative", "outer", &[plain, &related]);
            let (shown, _) = html_body(alternative.as_bytes()).unwrap();
            assert!(shown.contains("Related body"), "{shown}");
            assert!(shown.contains("data:image/png;base64,iVBORw0K"), "{shown}");
            assert_eq!(parse(alternative.as_bytes()).body_text, "Plain fallback");
        }
    }

    #[test]
    fn alternative_chooses_last_supported_part_for_each_rendering() {
        let first = "Content-Type: text/html\r\n\r\n<b>Earlier HTML</b>";
        let plain = "Content-Type: text/plain\r\n\r\nPlain fallback";
        let html = "Content-Type: text/html\r\n\r\n<b>Latest HTML</b>";
        let calendar = "Content-Type: text/calendar\r\n\r\nCalendar data";
        let alternative = multipart("alternative", "outer", &[first, plain, html, calendar]);
        assert_eq!(
            html_body(alternative.as_bytes()).unwrap().0,
            "<b>Latest HTML</b>"
        );
        assert_eq!(parse(alternative.as_bytes()).body_text, "Plain fallback");
    }

    #[test]
    fn attached_messages_and_single_part_attachments_are_excluded() {
        let plain = "Content-Type: text/plain\r\n\r\nOuter body";
        let attached_message = "Content-Type: message/rfc822\r\nContent-Disposition: attachment\r\n\r\nSubject: Attached\r\nContent-Type: text/html\r\n\r\n<b>Attached body</b>";
        let mixed = multipart("mixed", "outer", &[plain, attached_message]);
        assert_eq!(html_body(mixed.as_bytes()), None);
        assert_eq!(parse(mixed.as_bytes()).body_text, "Outer body");
        let listed = attachments(mixed.as_bytes());
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].mime, "message/rfc822");
        assert!(!listed[0].inline);

        let attached_plain =
            b"Content-Type: text/plain\r\nContent-Disposition: attachment\r\n\r\nAttached body";
        assert_eq!(html_body(attached_plain), None);
        assert_eq!(parse(attached_plain).body_text, "");
    }

    #[test]
    fn mixed_html_merges_remote_counts_and_marks_images_from_later_leaves() {
        let first = "Content-Type: text/html\r\n\r\n<img src=\"https://host.example/a\"><img width=\"1\" src=\"https://pixel.example/a\">";
        let second = "Content-Type: text/html\r\n\r\n<img src=\"https://host.example/b\"><img width=\"1\" src=\"https://pixel.example/b\"><img src=\"cid:logo@x\">";
        let image = "Content-Type: image/png\r\nContent-ID: <logo@x>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0K";
        let mixed = multipart("mixed", "outer", &[first, second, image]);
        let (shown, remote) = html_body(mixed.as_bytes()).unwrap();
        assert_eq!(remote.hosts, [("host.example".into(), 2)].into());
        assert_eq!(remote.pixels, 2);
        assert!(shown.contains("data:image/png;base64,iVBORw0K"), "{shown}");
        assert!(!shown.contains("cid:"), "{shown}");
        let listed = attachments(mixed.as_bytes());
        assert_eq!(listed.len(), 1);
        assert!(listed[0].inline);
    }

    #[test]
    fn deeply_nested_mixed_body_is_bounded() {
        std::thread::Builder::new()
            .name("deep-multipart".into())
            .stack_size(2 * 1024 * 1024)
            .spawn(|| {
                let depth = 100_000;
                let raw = deep_multipart(depth);
                let message = MessageParser::new().parse(raw.as_bytes()).unwrap();
                assert_eq!(message.parts.len(), depth + 1);
                assert!(matches!(message.parts[depth].body, PartType::Html(_)));
                drop(message);

                assert_eq!(html_body(raw.as_bytes()), None);
                assert_eq!(parse(raw.as_bytes()).body_text, "");
            })
            .unwrap()
            .join()
            .unwrap();
    }

    fn deep_multipart(depth: usize) -> String {
        use std::fmt::Write as _;

        let mut raw = String::new();
        for level in 0..depth {
            write!(
                raw,
                "Content-Type: multipart/mixed; boundary=b{level:06}\r\n\r\n--b{level:06}\r\n"
            )
            .unwrap();
        }
        raw.push_str("Content-Type: text/html\r\n\r\n<p>Deep</p>\r\n");
        for level in (0..depth).rev() {
            write!(raw, "--b{level:06}--\r\n").unwrap();
        }
        raw
    }

    #[test]
    fn remote_images_are_proxied() {
        let html = html_body(&raw(
            "From: a@example.com\nContent-Type: text/html",
            "<style>td { background: URL( 'http://x.example/a b.png' ) } \
             i { background: url(data:image/png;base64,AA==) }</style>\
             <div style='background-image: url(\"//x.example/c.png\")'>\
             <img src=\" HTTPS://X.example/d.png?q=1&amp;r=2\"><img src=\"/relative.png\">\
             <img src=\"data:image/gif;base64,R0lG\"><img src=\"javascript:x()\"></div>",
        ))
        .unwrap()
        .0;
        let proxied = |url: &str| format!("/api/remote-image/x.example?url={url}");
        for expected in [
            format!(
                "background: url(\"{}\")",
                proxied("http%3A%2F%2Fx.example%2Fa%2520b.png")
            ),
            "background: url(\"data:image/png;base64,AA==\")".to_owned(),
            format!(
                "style=\"background-image: url(&quot;{}&quot;)\"",
                proxied("https%3A%2F%2Fx.example%2Fc.png")
            ),
            format!(
                "<img src=\"{}\">",
                proxied("https%3A%2F%2Fx.example%2Fd.png%3Fq%3D1%26r%3D2")
            ),
        ] {
            assert!(html.contains(&expected), "{expected} in {html}");
        }
        // Nothing else is fetched: other sources go.
        assert_eq!(html.matches("<img>").count(), 3, "{html}");
    }

    /// An HTML message showing an image of its own, with a PDF attached.
    pub(crate) const WITH_PARTS: &str = "From: a@example.com\r
Subject: Report\r
MIME-Version: 1.0\r
Content-Type: multipart/mixed; boundary=outer\r
\r
--outer\r
Content-Type: multipart/related; boundary=inner\r
\r
--inner\r
Content-Type: text/html\r
\r
<p>See <img src=\"cid:logo@x\"> and <a href=\"cid:logo@x\">this</a></p>\r
--inner\r
Content-Type: image/png\r
Content-ID: <logo@x>\r
Content-Transfer-Encoding: base64\r
\r
iVBORw0K\r
--inner--\r
--outer\r
Content-Type: application/PDF; name=\"report.pdf\"\r
Content-Disposition: attachment; filename=\"report.pdf\"\r
Content-Transfer-Encoding: base64\r
\r
JVBERi0xLjQ=\r
--outer--\r
";

    #[test]
    fn attachments_are_listed_and_inline_images_inlined() {
        let raw = WITH_PARTS.as_bytes();
        let listed = attachments(raw);
        assert_eq!(
            listed,
            [
                Attachment {
                    index: 0,
                    name: None,
                    mime: "image/png".into(),
                    size: 6,
                    inline: true,
                },
                Attachment {
                    index: 1,
                    name: Some("report.pdf".into()),
                    mime: "application/pdf".into(),
                    size: 8,
                    inline: false,
                },
            ]
        );
        assert_eq!(
            attachment(raw, 1),
            Some((
                Some("report.pdf".into()),
                "application/pdf".into(),
                b"%PDF-1.4".to_vec()
            ))
        );
        assert_eq!(attachment(raw, 2), None);
        let html = html_body(raw).unwrap().0;
        assert!(
            html.contains("<img src=\"data:image/png;base64,iVBORw0K\">"),
            "{html}"
        );
        // Only images: a link to a part goes nowhere.
        assert!(!html.contains("cid:"), "{html}");
    }

    #[test]
    fn missing_headers() {
        let p = parse(b"\r\njust a body");
        assert_eq!(p.message_id, None);
        assert_eq!(p.date_sent, None);
        assert!(p.senders.is_empty());
    }

    #[test]
    fn body_is_truncated_on_a_char_boundary() {
        assert_eq!(truncate("aé", 2), "a");
        assert_eq!(truncate("aé", 3), "aé");
    }
}
