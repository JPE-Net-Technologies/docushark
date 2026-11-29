//! What restoring a version brings back (DSK-16).
//!
//! A version (recovery point) is the document's binary `Y.Doc` sidecar.
//! Restore, download and preview all rebuild a document the same way
//! (`api::reconstruct_recovery_point`): take the document's CURRENT JSON body
//! and flatten the version's `Y.Doc` over it. So a field comes back from the
//! version only if the flatten writes it; everything else is today's.
//!
//! This test pins that, field by field, so a change to it is a decision rather
//! than a surprise. The table it pins:
//!
//! | Field | After a restore |
//! |---|---|
//! | each page's `shapes` | the version's |
//! | writing pages' content, names and order (`richTextPages`) | the version's |
//! | `references` | the version's |
//! | `fields` | the version's |
//! | `settings` (document settings, DSK-246) | the version's |
//! | `name`, `tags` | today's: the version's copy is older than the document's last change, and the flatten only adopts a newer one |
//! | `whiteboard`, `pdfSettings`, `collectionId`, `blobReferences` | today's: not in the `Y.Doc` at all |
//! | `modifiedAt` | the time of the restore |

use serde_json::{json, Value};

use super::DocHandle;

const THEN: u64 = 1_000_000;
const NOW: u64 = 2_000_000;

/// The document as one body, `which` ("then" or "now") marking every field,
/// so each assertion can tell which side a value came from.
fn body(which: &str, modified_at: u64) -> Value {
    json!({
        "id": "d",
        "serverVersion": 3,
        "name": format!("{which} name"),
        "tags": [format!("{which}-tag")],
        "createdAt": 1,
        "modifiedAt": modified_at,
        "activePageId": "p1",
        "pageOrder": ["p1"],
        "pages": {
            "p1": {
                "id": "p1",
                "name": "Page 1",
                "shapes": {
                    format!("{which}-shape"): {
                        "id": format!("{which}-shape"), "type": "rectangle",
                        "x": 0, "y": 0, "width": 10, "height": 10
                    }
                },
                "shapeOrder": [format!("{which}-shape")]
            }
        },
        "richTextPages": {
            "pageOrder": ["rt1"],
            "activePageId": "rt1",
            "pages": {
                "rt1": {
                    "id": "rt1", "name": format!("{which} page"), "order": 0,
                    "content": format!(
                        "<p>{which} writing, <strong>bold</strong>, <em>italic</em> and a <a href=\"https://example.com/{which}\">link</a></p>"
                    )
                }
            }
        },
        "references": { "items": { format!("{which}-ref"): { "id": format!("{which}-ref"), "title": which } } },
        "fields": { "fields": { format!("{which}-field"): { "name": format!("{which}-field"), "value": which } } },
        "settings": { "font": format!("{which}-font") },
        "whiteboard": { "boards": { "b1": { "notes": { format!("{which}-note"): {} } } } },
        "pdfSettings": { "paper": format!("{which}-paper") },
        "collectionId": format!("{which}-collection"),
        "blobReferences": [format!("{which}-blob")],
    })
}

/// Whether `value`, serialised, mentions `needle`.
fn mentions(value: Option<&Value>, needle: &str) -> bool {
    value
        .map(|v| v.to_string().contains(needle))
        .unwrap_or(false)
}

#[test]
fn a_restore_brings_back_the_crdt_fields_and_keeps_todays_others() {
    // The version: a live handle on the document as it was, encoded as the
    // sidecar a recovery point copies.
    let version = DocHandle::hydrate(&body("then", THEN), None, false);
    let point = version.encode_binary(3);

    // The restore: today's body with the version flattened over it, exactly
    // as reconstruct_recovery_point does.
    let restored =
        DocHandle::from_sidecar_bytes(&point, Some("p1".to_string())).expect("the version decodes");
    let mut doc = body("now", NOW);
    assert!(restored.flatten_into(&mut doc), "the flatten applies");

    // Back from the version.
    let shapes = &doc["pages"]["p1"]["shapes"];
    assert!(
        shapes.get("then-shape").is_some() && shapes.get("now-shape").is_none(),
        "shapes: {shapes}"
    );
    assert!(
        mentions(doc.get("richTextPages"), "then writing"),
        "writing: {}",
        doc["richTextPages"]
    );
    assert!(
        !mentions(doc.get("richTextPages"), "now writing"),
        "writing: {}",
        doc["richTextPages"]
    );
    // ...with its formatting: the issue's title feared a restore lost it.
    let html = doc["richTextPages"]["pages"]["rt1"]["content"]
        .as_str()
        .unwrap_or_default();
    for mark in [
        "<strong>bold</strong>",
        "<em>italic</em>",
        "href=\"https://example.com/then\"",
    ] {
        assert!(html.contains(mark), "{mark} missing from {html}");
    }
    assert!(
        mentions(doc.get("references"), "then-ref") && !mentions(doc.get("references"), "now-ref"),
        "references: {}",
        doc["references"]
    );
    assert!(
        mentions(doc.get("fields"), "then-field") && !mentions(doc.get("fields"), "now-field"),
        "fields: {}",
        doc["fields"]
    );
    assert_eq!(
        doc["settings"]["font"], "then-font",
        "settings: {}",
        doc["settings"]
    );

    // Today's: the version's name and tags are older than the document's last change.
    assert_eq!(doc["name"], "now name");
    assert_eq!(doc["tags"], json!(["now-tag"]));

    // Today's: never in the Y.Doc.
    assert!(
        mentions(doc.get("whiteboard"), "now-note"),
        "whiteboard: {}",
        doc["whiteboard"]
    );
    assert_eq!(doc["pdfSettings"]["paper"], "now-paper");
    assert_eq!(doc["collectionId"], "now-collection");
    assert_eq!(doc["blobReferences"], json!(["now-blob"]));

    // Stamped with the restore.
    assert!(
        doc["modifiedAt"].as_u64().unwrap() > NOW,
        "modifiedAt: {}",
        doc["modifiedAt"]
    );
}
