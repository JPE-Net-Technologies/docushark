//! Frames in MCP reads (DSK-238): a frame is a titled region of a canvas page,
//! and what it holds is worked out from where shapes sit, never stored. A read
//! marks each shape that lies entirely inside a frame with `frame` (the
//! innermost one) and gives each frame `contains` (the shapes it holds, in
//! stacking order), so an agent can move a frame's contents with it. Mirrors
//! `src/shapes/frames.ts` and the frame's bounds in the editor.

use serde_json::{json, Map, Value};

/// A box in world space: min x, min y, max x, max y.
type Box2 = (f64, f64, f64, f64);

const FRAME_TYPE: &str = "frame";
/// Space between a frame's title and its top edge (`FRAME_TITLE_GAP`).
const TITLE_GAP: f64 = 6.0;
const LINE_HEIGHT_RATIO: f64 = 1.2;
const DEFAULT_LABEL_FONT_SIZE: f64 = 14.0;

fn num(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(Value::as_f64)
}

/// The world box around a local box `(l, t, r, b)` turned by `rotation` about `(cx, cy)`.
fn turned(cx: f64, cy: f64, rotation: f64, (l, t, r, b): Box2) -> Box2 {
    let (sin, cos) = rotation.sin_cos();
    let corners = [(l, t), (r, t), (r, b), (l, b)].map(|(x, y)| (cx + x * cos - y * sin, cy + x * sin + y * cos));
    corners.iter().fold((f64::MAX, f64::MAX, f64::MIN, f64::MIN), |(a, b, c, d), &(x, y)| {
        (a.min(x), b.min(y), c.max(x), d.max(y))
    })
}

/// A frame's area, without its title: what decides what's inside it.
fn frame_body(frame: &Value) -> Option<Box2> {
    let (x, y, w, h) = (num(frame, "x")?, num(frame, "y")?, num(frame, "width")?, num(frame, "height")?);
    let rotation = num(frame, "rotation").unwrap_or(0.0);
    Some(turned(x, y, rotation, (-w / 2.0, -h / 2.0, w / 2.0, h / 2.0)))
}

/// A shape's bounds as the editor measures them (`getBounds`), or `None` for
/// a shape with no place of its own (a group, an unknown record).
fn bounds(shape: &Value) -> Option<Box2> {
    let ty = shape.get("type").and_then(Value::as_str).unwrap_or("");
    if ty == "connector" || ty == "line" {
        let mut xs = vec![num(shape, "x")?, num(shape, "x2")?];
        let mut ys = vec![num(shape, "y")?, num(shape, "y2")?];
        for p in shape.get("waypoints").and_then(Value::as_array).into_iter().flatten() {
            if let (Some(px), Some(py)) = (num(p, "x"), num(p, "y")) {
                xs.push(px);
                ys.push(py);
            }
        }
        let fold = |v: &[f64], f: fn(f64, f64) -> f64, init: f64| v.iter().copied().fold(init, f);
        return Some((fold(&xs, f64::min, f64::MAX), fold(&ys, f64::min, f64::MAX), fold(&xs, f64::max, f64::MIN), fold(&ys, f64::max, f64::MIN)));
    }
    let (x, y) = (num(shape, "x")?, num(shape, "y")?);
    let (w, h) = match (num(shape, "width"), num(shape, "height")) {
        (Some(w), Some(h)) => (w, h),
        _ => (num(shape, "radiusX")? * 2.0, num(shape, "radiusY")? * 2.0),
    };
    let rotation = num(shape, "rotation").unwrap_or(0.0);
    if ty == FRAME_TYPE {
        // A frame's bounds take in its title, above the top edge.
        let font = num(shape, "labelFontSize").filter(|s| *s > 0.0).unwrap_or(DEFAULT_LABEL_FONT_SIZE);
        let top = -h / 2.0 - TITLE_GAP - font * LINE_HEIGHT_RATIO;
        return Some(turned(x, y, rotation, (-w / 2.0, top, w / 2.0, h / 2.0)));
    }
    let pad = num(shape, "strokeWidth").unwrap_or(0.0).max(0.0) / 2.0;
    Some(turned(x, y, rotation, (-w / 2.0 - pad, -h / 2.0 - pad, w / 2.0 + pad, h / 2.0 + pad)))
}

fn contains(outer: Box2, inner: Box2) -> bool {
    inner.0 >= outer.0 && inner.1 >= outer.1 && inner.2 <= outer.2 && inner.3 <= outer.3
}

/// Mark `out` (a page's shapes as a read returns them, each with an `id`)
/// with frames: `frame` on each shape a frame holds (the innermost frame),
/// `contains` on each frame. `raw` is the page's stored shapes by id.
pub fn mark_frames(out: &mut [Value], raw: &Map<String, Value>) {
    let ids: Vec<String> = out.iter().filter_map(|s| s.get("id").and_then(Value::as_str).map(String::from)).collect();
    let frames: Vec<(String, Box2)> = ids
        .iter()
        .filter_map(|id| {
            let shape = raw.get(id)?;
            (shape.get("type").and_then(Value::as_str) == Some(FRAME_TYPE)).then_some(())?;
            Some((id.clone(), frame_body(shape)?))
        })
        .collect();
    if frames.is_empty() {
        return;
    }
    let area = |b: &Box2| (b.2 - b.0) * (b.3 - b.1);
    let mut held: Map<String, Value> = Map::new();
    let mut members: Vec<(String, String)> = Vec::new();
    for id in &ids {
        let Some(b) = raw.get(id).and_then(bounds) else { continue };
        let innermost = frames
            .iter()
            .filter(|(fid, body)| fid != id && contains(*body, b))
            .min_by(|x, y| area(&x.1).total_cmp(&area(&y.1)));
        if let Some((fid, _)) = innermost {
            members.push((id.clone(), fid.clone()));
            held.entry(fid.clone()).or_insert_with(|| json!([])).as_array_mut().unwrap().push(json!(id));
        }
    }
    for entry in out.iter_mut() {
        let Some(id) = entry.get("id").and_then(Value::as_str).map(String::from) else { continue };
        let Some(obj) = entry.as_object_mut() else { continue };
        if let Some((_, fid)) = members.iter().find(|(m, _)| *m == id) {
            obj.insert("frame".into(), json!(fid));
        }
        if frames.iter().any(|(fid, _)| *fid == id) {
            obj.insert("contains".into(), held.get(&id).cloned().unwrap_or_else(|| json!([])));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(id: &str, ty: &str, x: f64, y: f64, w: f64, h: f64) -> Value {
        json!({"id": id, "type": ty, "x": x, "y": y, "width": w, "height": h, "strokeWidth": 1.0})
    }

    fn read(shapes: &[Value]) -> Vec<Value> {
        let raw: Map<String, Value> = shapes.iter().map(|s| (s["id"].as_str().unwrap().to_string(), s.clone())).collect();
        let mut out: Vec<Value> = shapes.iter().map(|s| json!({"id": s["id"]})).collect();
        mark_frames(&mut out, &raw);
        out
    }

    #[test]
    fn marks_what_lies_entirely_inside_with_its_innermost_frame() {
        // A 200 × 100 frame at the origin; an inner frame whose title fits inside it.
        let out = read(&[
            shape("f", "frame", 0.0, 0.0, 200.0, 100.0),
            shape("inner", "frame", 0.0, 10.0, 100.0, 50.0),
            shape("deep", "rectangle", 0.0, 15.0, 20.0, 20.0),
            shape("shallow", "rectangle", 80.0, -30.0, 20.0, 20.0),
            shape("edge", "rectangle", 95.0, 0.0, 20.0, 20.0),
            shape("out", "rectangle", 300.0, 0.0, 20.0, 20.0),
        ]);
        let by = |id: &str| out.iter().find(|s| s["id"] == json!(id)).unwrap().clone();
        assert_eq!(by("deep")["frame"], json!("inner"));
        assert_eq!(by("shallow")["frame"], json!("f"));
        assert_eq!(by("inner")["frame"], json!("f"));
        assert!(by("edge").get("frame").is_none(), "across the edge: not inside");
        assert!(by("out").get("frame").is_none());
        assert_eq!(by("f")["contains"], json!(["inner", "shallow"]));
        assert_eq!(by("inner")["contains"], json!(["deep"]));
    }

    #[test]
    fn a_frame_whose_title_sticks_out_is_not_inside() {
        let out = read(&[shape("f", "frame", 0.0, 0.0, 200.0, 100.0), shape("high", "frame", 0.0, -20.0, 100.0, 50.0)]);
        assert!(out[1].get("frame").is_none());
        assert_eq!(out[0]["contains"], json!([]));
    }

    #[test]
    fn a_page_without_frames_is_left_as_it_was() {
        let out = read(&[shape("a", "rectangle", 0.0, 0.0, 20.0, 20.0)]);
        assert_eq!(out, vec![json!({"id": "a"})]);
    }

    #[test]
    fn connectors_count_by_their_ends_and_bends() {
        let connector = json!({"id": "c", "type": "connector", "x": -50.0, "y": 0.0, "x2": 50.0, "y2": 0.0,
            "waypoints": [{"x": 0.0, "y": 80.0}]});
        let out = read(&[shape("f", "frame", 0.0, 0.0, 200.0, 100.0), connector]);
        assert!(out[1].get("frame").is_none(), "its bend leaves the frame");
    }
}
