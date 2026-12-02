//! Where a connector sits on its page: its ends on the shapes it joins and,
//! when it routes orthogonally, its path around the other shapes (DSK-15).
//!
//! Mirrors how the editor draws a connector that is attached to shapes, so what
//! an MCP write stores, and what a read reports, is what the editor shows:
//!
//! - **Ends:** `getConnectorStartPoint` / `getConnectorEndPoint`
//!   (`src/shapes/Connector.ts`) place an attached end at the joined shape's
//!   named anchor. The standard anchors (`createStandardAnchors`) are the
//!   shape's centre and the middle of each side, turned with the shape.
//! - **Obstacles:** `getObstacles` / `getConnectedShapeObstacles`
//!   (`src/engine/OrthogonalRouter.ts`): every other shape on the page except
//!   connectors, measured as its handler's `getBounds` measures it.
//! - **The route:** [`route::route_orthogonal`], pinned to the editor's router
//!   by `relay/tests/route-fixtures/orthogonal.json`.
//!
//! Only rectangles, ellipses and files are known here exactly. A library shape
//! may put its anchors elsewhere than the middle of a side (an actor's arms sit
//! above its centre), and may have custom bounds or anchors of its own (a class
//! attribute's). So a write seats an end on a library shape at its box's
//! anchor, better than no point at all, and the editor moves it to the exact
//! anchor when it opens the page; a read keeps the end the editor stored.

use serde_json::{Map, Value};

use super::layout::Pos;
use super::route::{self, Rect, CONNECTED_SHAPE_PADDING, OBSTACLE_PADDING};

/// The anchors any shape with anchors has (`createStandardAnchors`). A name
/// outside these is the shape's own anchor, which only its drawing defines.
const STANDARD_ANCHORS: [&str; 5] = ["center", "top", "right", "bottom", "left"];

/// How deep a group's bounds follow nested groups. Only a corrupt document
/// nests deeper (or in a cycle), and it must not loop.
const MAX_GROUP_DEPTH: usize = 8;

/// Two stored ends closer than this are the same point (the editor's
/// `updateConnectors` threshold).
const SAME_POINT: f64 = 0.001;

/// A connector's geometry as the editor draws it.
#[derive(Debug, Clone, PartialEq)]
pub struct Seat {
    pub start: Pos,
    pub end: Pos,
    /// The orthogonal route between the ends, when one was computed.
    pub waypoints: Option<Vec<Pos>>,
    /// Whether `end` was placed on a shape rather than taken from the stored
    /// point (which may be missing, and then reads as 0,0).
    pub end_placed: bool,
}

/// A shape's centre, size and turn, as stored.
struct Frame {
    center: Pos,
    w: f64,
    h: f64,
    rotation: f64,
}

fn kind(shape: &Value) -> &str {
    shape.get("type").and_then(Value::as_str).unwrap_or("")
}

fn num(shape: &Value, key: &str) -> Option<f64> {
    shape.get(key).and_then(Value::as_f64)
}

fn frame(shape: &Value) -> Option<Frame> {
    let center = Pos { x: num(shape, "x")?, y: num(shape, "y")? };
    let width = num(shape, "width");
    let height = num(shape, "height");
    let radii = (num(shape, "radiusX").map(|r| r * 2.0), num(shape, "radiusY").map(|r| r * 2.0));
    // An ellipse's box comes from its radii (`Ellipse.ts`); every other shape's
    // from its width and height.
    let (w, h) = if kind(shape) == "ellipse" {
        (radii.0.or(width)?, radii.1.or(height)?)
    } else {
        (width.or(radii.0)?, height.or(radii.1)?)
    };
    Some(Frame { center, w, h, rotation: num(shape, "rotation").unwrap_or(0.0) })
}

/// A point in the shape's own frame, turned with it about its centre (the
/// editor's `localToWorld`: `Vec2.rotate`, in radians, then the centre added).
fn to_world(f: &Frame, lx: f64, ly: f64) -> Pos {
    let (sin, cos) = f.rotation.sin_cos();
    Pos { x: (lx * cos - ly * sin) + f.center.x, y: (lx * sin + ly * cos) + f.center.y }
}

/// Whether the editor places an attached end from this shape's anchors. Text,
/// groups and lines have none, so the editor keeps the end's stored point.
fn has_anchors(shape: &Value) -> bool {
    !matches!(kind(shape), "text" | "group" | "line" | "connector")
}

/// Where a connector attached at `anchor` meets `shape`, or `None` when the
/// editor would not place it from the shape (see [`has_anchors`], and custom
/// anchors in the module docs).
pub fn anchor_point(shape: &Value, anchor: &str) -> Option<Pos> {
    if !has_anchors(shape) || !STANDARD_ANCHORS.contains(&anchor) {
        return None;
    }
    let f = frame(shape)?;
    let (lx, ly) = match anchor {
        "top" => (0.0, -f.h / 2.0),
        "right" => (f.w / 2.0, 0.0),
        "bottom" => (0.0, f.h / 2.0),
        "left" => (-f.w / 2.0, 0.0),
        _ => (0.0, 0.0),
    };
    Some(to_world(&f, lx, ly))
}

/// The way a route leaves an end at `anchor` (`getAnchorDirection`): outward
/// from the side it names, or zero for the centre (and any other anchor), when
/// the router takes the way toward the other end.
pub fn anchor_dir(anchor: &str) -> (f64, f64) {
    let side = ["top", "right", "bottom", "left"]
        .into_iter()
        .find(|s| anchor == *s || anchor.ends_with(&format!("-{s}")));
    match side {
        Some("top") => (0.0, -1.0),
        Some("right") => (1.0, 0.0),
        Some("bottom") => (0.0, 1.0),
        Some("left") => (-1.0, 0.0),
        _ => (0.0, 0.0),
    }
}

/// The box `shape` takes up as its editor handler's `getBounds` measures it:
/// the extent of its turned corners, grown by half its outline. A text has no
/// outline in its bounds; a group covers its children; a line covers its two
/// points. `None` for a connector or a shape with no size.
fn bounds(page: &Map<String, Value>, shape: &Value, depth: usize) -> Option<Rect> {
    match kind(shape) {
        "connector" => None,
        "group" => {
            if depth >= MAX_GROUP_DEPTH {
                return None;
            }
            shape
                .get("childIds")
                .and_then(Value::as_array)?
                .iter()
                .filter_map(|id| page.get(id.as_str()?))
                .filter_map(|child| bounds(page, child, depth + 1))
                .reduce(|a, b| Rect {
                    min_x: a.min_x.min(b.min_x),
                    min_y: a.min_y.min(b.min_y),
                    max_x: a.max_x.max(b.max_x),
                    max_y: a.max_y.max(b.max_y),
                })
        }
        "line" => {
            let (x, y, x2, y2) = (num(shape, "x")?, num(shape, "y")?, num(shape, "x2")?, num(shape, "y2")?);
            let pad = num(shape, "strokeWidth").unwrap_or(0.0) / 2.0;
            Some(Rect { min_x: x.min(x2) - pad, min_y: y.min(y2) - pad, max_x: x.max(x2) + pad, max_y: y.max(y2) + pad })
        }
        k => {
            let f = frame(shape)?;
            let pad = if k == "text" { 0.0 } else { num(shape, "strokeWidth").unwrap_or(0.0) / 2.0 };
            let (hw, hh) = (f.w / 2.0, f.h / 2.0);
            let mut r = Rect { min_x: f64::INFINITY, min_y: f64::INFINITY, max_x: f64::NEG_INFINITY, max_y: f64::NEG_INFINITY };
            for (lx, ly) in [(-hw, -hh), (hw, -hh), (hw, hh), (-hw, hh)] {
                let p = to_world(&f, lx, ly);
                r.min_x = r.min_x.min(p.x);
                r.min_y = r.min_y.min(p.y);
                r.max_x = r.max_x.max(p.x);
                r.max_y = r.max_y.max(p.y);
            }
            Some(Rect { min_x: r.min_x - pad, min_y: r.min_y - pad, max_x: r.max_x + pad, max_y: r.max_y + pad })
        }
    }
}

fn str_field<'a>(shape: &'a Value, key: &str) -> Option<&'a str> {
    shape.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn stored_point(shape: &Value, kx: &str, ky: &str) -> Pos {
    Pos { x: num(shape, kx).unwrap_or(0.0), y: num(shape, ky).unwrap_or(0.0) }
}

/// Whether the relay knows exactly where this shape's anchors are: the
/// standard ones on its box (`createStandardAnchors`, and `FileShape`'s own),
/// unlike a library shape, whose definition may move them.
fn exact_anchors(shape: &Value) -> bool {
    matches!(kind(shape), "rectangle" | "ellipse" | "file")
}

/// The ends of `connector` as the editor draws them on `page`: each attached
/// end at its anchor, any other end at its stored point. With `exact_only`,
/// only shapes with [`exact_anchors`] place an end. `None` when neither end is
/// placed from a shape, so the stored geometry is all there is.
fn ends(page: &Map<String, Value>, connector: &Value, exact_only: bool) -> Option<(Pos, Pos, bool)> {
    let place = |id_key: &str, anchor_key: &str| -> Option<Pos> {
        let shape = page.get(str_field(connector, id_key)?)?;
        if exact_only && !exact_anchors(shape) {
            return None;
        }
        // A write names "center" by default. A stored connector with no anchor
        // keeps its stored point, as in the editor, which finds no such anchor.
        let anchor = match str_field(connector, anchor_key) {
            Some(a) => a,
            None if exact_only => return None,
            None => "center",
        };
        anchor_point(shape, anchor)
    };
    let start = place("startShapeId", "startAnchor");
    let end = place("endShapeId", "endAnchor");
    if start.is_none() && end.is_none() {
        return None;
    }
    Some((
        start.unwrap_or_else(|| stored_point(connector, "x", "y")),
        end.unwrap_or_else(|| stored_point(connector, "x2", "y2")),
        end.is_some(),
    ))
}

/// The orthogonal route the editor draws for `connector` (id `id`) between
/// `start` and `end` (`calculateConnectorWaypoints`): around every other shape
/// on `page` but one an end sits on, the shapes it joins only lightly padded.
fn route(page: &Map<String, Value>, id: &str, connector: &Value, start: Pos, end: Pos) -> Vec<Pos> {
    let from = str_field(connector, "startShapeId");
    let to = str_field(connector, "endShapeId");
    let joined = |sid: &str| Some(sid) == from || Some(sid) == to;
    let obstacles: Vec<Rect> = page
        .iter()
        .filter(|(sid, _)| sid.as_str() != id && !joined(sid))
        .filter_map(|(_, shape)| bounds(page, shape, 0))
        .filter(|b| !route::is_backdrop(b, start, end))
        .map(|b| b.expand(OBSTACLE_PADDING))
        .collect();
    let connected: Vec<Rect> = [from, to]
        .into_iter()
        .flatten()
        .filter_map(|sid| page.get(sid))
        .filter_map(|shape| bounds(page, shape, 0))
        .map(|b| b.expand(CONNECTED_SHAPE_PADDING))
        .collect();
    route::route_orthogonal(
        start,
        end,
        anchor_dir(str_field(connector, "startAnchor").unwrap_or("center")),
        anchor_dir(str_field(connector, "endAnchor").unwrap_or("center")),
        &obstacles,
        &connected,
    )
}

fn is_orthogonal(connector: &Value) -> bool {
    connector.get("routingMode").and_then(Value::as_str) == Some("orthogonal")
}

/// Seat a connector that is about to be written: its ends at the anchors of
/// the shapes it joins and, when it routes orthogonally and was given no
/// waypoints, the editor's route. `page` holds every shape the connector can
/// meet, including any written with it. `None` when it joins no shape.
pub fn seat_for_write(page: &Map<String, Value>, id: &str, connector: &Value) -> Option<Seat> {
    let (start, end, end_placed) = ends(page, connector, false)?;
    let waypoints = (is_orthogonal(connector) && connector.get("waypoints").is_none())
        .then(|| route(page, id, connector, start, end));
    Some(Seat { start, end, waypoints, end_placed })
}

/// What a read reports for a stored connector: its ends where the editor
/// draws them and, when it routes orthogonally and an end has moved since its
/// route was stored, the route the editor would draw now. Only an end on a
/// shape with [`exact_anchors`] is placed; any other keeps what the editor
/// stored. `None` when nothing differs from what is stored.
pub fn seat_for_read(page: &Map<String, Value>, id: &str, connector: &Value) -> Option<Seat> {
    let (start, end, end_placed) = ends(page, connector, true)?;
    let moved = |p: Pos, kx: &str, ky: &str| match (num(connector, kx), num(connector, ky)) {
        (Some(x), Some(y)) => (p.x - x).abs() > SAME_POINT || (p.y - y).abs() > SAME_POINT,
        _ => true,
    };
    let start_moved = moved(start, "x", "y");
    let end_moved = moved(end, "x2", "y2");
    if !start_moved && !end_moved {
        return None;
    }
    let waypoints = is_orthogonal(connector).then(|| route(page, id, connector, start, end));
    Some(Seat { start, end, waypoints, end_placed })
}

/// Write `seat` into a stored connector's fields.
pub fn apply_to_shape(connector: &mut Value, seat: &Seat) {
    let Some(o) = connector.as_object_mut() else { return };
    o.insert("x".into(), serde_json::json!(seat.start.x));
    o.insert("y".into(), serde_json::json!(seat.start.y));
    o.insert("x2".into(), serde_json::json!(seat.end.x));
    o.insert("y2".into(), serde_json::json!(seat.end.y));
    if let Some(points) = &seat.waypoints {
        let points: Vec<Value> = points.iter().map(|p| serde_json::json!({"x": p.x, "y": p.y})).collect();
        o.insert("waypoints".into(), Value::Array(points));
    }
}

/// Whether `batch` holds a connector, so the page is worth reading to seat it.
pub fn has_connector(batch: &[(String, Value)]) -> bool {
    batch.iter().any(|(_, s)| kind(s) == "connector")
}

/// Seat every connector in `batch` before it is written, against the shapes
/// already on the page (`page`) and the batch's own: a connector may join, or
/// route around, a shape written in the same call.
pub fn seat_batch(mut page: Map<String, Value>, batch: &mut [(String, Value)]) {
    for (id, shape) in batch.iter() {
        page.insert(id.clone(), shape.clone());
    }
    for (id, shape) in batch.iter_mut() {
        if kind(shape) != "connector" {
            continue;
        }
        if let Some(seat) = seat_for_write(&page, id, shape) {
            apply_to_shape(shape, &seat);
            // Connectors are never obstacles, so no later connector in the
            // batch needs this one's new geometry in `page`.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(shapes: &[Value]) -> Map<String, Value> {
        shapes.iter().map(|s| (s["id"].as_str().unwrap().to_string(), s.clone())).collect()
    }

    fn rect(id: &str, x: f64, y: f64, w: f64, h: f64) -> Value {
        json!({"id": id, "type": "rectangle", "x": x, "y": y, "width": w, "height": h, "rotation": 0, "strokeWidth": 2})
    }

    fn close(a: Pos, b: Pos) -> bool {
        (a.x - b.x).abs() < 1e-9 && (a.y - b.y).abs() < 1e-9
    }

    #[test]
    fn standard_anchors_sit_at_the_centre_and_the_middle_of_each_side() {
        let r = rect("r", 100.0, 50.0, 80.0, 40.0);
        assert_eq!(anchor_point(&r, "center"), Some(Pos { x: 100.0, y: 50.0 }));
        assert_eq!(anchor_point(&r, "top"), Some(Pos { x: 100.0, y: 30.0 }));
        assert_eq!(anchor_point(&r, "right"), Some(Pos { x: 140.0, y: 50.0 }));
        assert_eq!(anchor_point(&r, "bottom"), Some(Pos { x: 100.0, y: 70.0 }));
        assert_eq!(anchor_point(&r, "left"), Some(Pos { x: 60.0, y: 50.0 }));
    }

    #[test]
    fn an_ellipse_is_measured_by_its_radii() {
        let e = json!({"id": "e", "type": "ellipse", "x": 0, "y": 0, "radiusX": 50, "radiusY": 20, "strokeWidth": 2});
        assert_eq!(anchor_point(&e, "right"), Some(Pos { x: 50.0, y: 0.0 }));
        assert_eq!(anchor_point(&e, "bottom"), Some(Pos { x: 0.0, y: 20.0 }));
        let b = bounds(&page(&[e.clone()]), &e, 0).unwrap();
        assert_eq!((b.min_x, b.min_y, b.max_x, b.max_y), (-51.0, -21.0, 51.0, 21.0));
    }

    #[test]
    fn anchors_and_bounds_turn_with_the_shape() {
        let mut r = rect("r", 0.0, 0.0, 100.0, 40.0);
        r["rotation"] = json!(std::f64::consts::FRAC_PI_2);
        assert!(close(anchor_point(&r, "right").unwrap(), Pos { x: 0.0, y: 50.0 }));
        assert!(close(anchor_point(&r, "top").unwrap(), Pos { x: 20.0, y: 0.0 }));
        let b = bounds(&page(&[r.clone()]), &r, 0).unwrap();
        assert!((b.max_x - 21.0).abs() < 1e-9 && (b.max_y - 51.0).abs() < 1e-9, "{b:?}");
    }

    #[test]
    fn shapes_without_anchors_and_custom_anchors_keep_the_stored_end() {
        let t = json!({"id": "t", "type": "text", "x": 0, "y": 0, "width": 50, "height": 20});
        assert_eq!(anchor_point(&t, "center"), None);
        assert_eq!(anchor_point(&rect("r", 0.0, 0.0, 10.0, 10.0), "attr-0-left"), None);
        assert_eq!(anchor_dir("attr-0-left"), (-1.0, 0.0));
        assert_eq!(anchor_dir("center"), (0.0, 0.0));
    }

    #[test]
    fn bounds_follow_the_editor_for_text_groups_and_lines() {
        let t = json!({"id": "t", "type": "text", "x": 0, "y": 0, "width": 50, "height": 20, "strokeWidth": 4});
        let a = rect("a", 0.0, 0.0, 20.0, 20.0);
        let b = rect("b", 100.0, 40.0, 20.0, 20.0);
        let g = json!({"id": "g", "type": "group", "x": 0, "y": 0, "childIds": ["a", "b"]});
        let l = json!({"id": "l", "type": "line", "x": 0, "y": 0, "x2": 30, "y2": -10, "strokeWidth": 2});
        let p = page(&[t.clone(), a, b, g.clone(), l.clone()]);
        let bt = bounds(&p, &t, 0).unwrap();
        assert_eq!((bt.min_x, bt.max_x), (-25.0, 25.0), "a text's outline is not in its bounds");
        let bg = bounds(&p, &g, 0).unwrap();
        assert_eq!((bg.min_x, bg.min_y, bg.max_x, bg.max_y), (-11.0, -11.0, 111.0, 51.0));
        let bl = bounds(&p, &l, 0).unwrap();
        assert_eq!((bl.min_x, bl.min_y, bl.max_x, bl.max_y), (-1.0, -11.0, 31.0, 1.0));
    }

    #[test]
    fn a_group_that_contains_itself_does_not_loop() {
        let g = json!({"id": "g", "type": "group", "x": 0, "y": 0, "childIds": ["g"]});
        assert!(bounds(&page(&[g.clone()]), &g, 0).is_none());
    }

    #[test]
    fn a_written_orthogonal_connector_routes_around_the_shape_between() {
        let p = page(&[rect("a", 0.0, 0.0, 100.0, 60.0), rect("m", 200.0, 0.0, 100.0, 60.0), rect("b", 400.0, 0.0, 100.0, 60.0)]);
        let c = json!({"id": "c", "type": "connector", "startShapeId": "a", "endShapeId": "b",
            "startAnchor": "right", "endAnchor": "left", "routingMode": "orthogonal", "x": 0, "y": 0, "x2": 0, "y2": 0});
        let seat = seat_for_write(&p, "c", &c).unwrap();
        assert_eq!((seat.start, seat.end), (Pos { x: 50.0, y: 0.0 }, Pos { x: 350.0, y: 0.0 }));
        let path = seat.waypoints.unwrap();
        assert!(!path.is_empty(), "the straight line runs through the middle shape, so the route bends");
        let m = bounds(&p, &p["m"], 0).unwrap();
        let mut pts = vec![seat.start];
        pts.extend(path);
        pts.push(seat.end);
        for w in pts.windows(2) {
            assert!(!route::segment_crosses_box(w[0].x, w[0].y, w[1].x, w[1].y, &m), "{:?} crosses the middle shape", w);
        }
    }

    #[test]
    fn a_straight_connector_gets_its_ends_but_no_route() {
        let p = page(&[rect("a", 0.0, 0.0, 100.0, 60.0), rect("b", 400.0, 0.0, 100.0, 60.0)]);
        let c = json!({"id": "c", "type": "connector", "startShapeId": "a", "endShapeId": "b", "x": 0, "y": 0});
        let seat = seat_for_write(&p, "c", &c).unwrap();
        assert_eq!((seat.start, seat.end, seat.waypoints), (Pos { x: 0.0, y: 0.0 }, Pos { x: 400.0, y: 0.0 }, None));
    }

    #[test]
    fn given_waypoints_are_kept_on_write() {
        let p = page(&[rect("a", 0.0, 0.0, 100.0, 60.0), rect("b", 400.0, 0.0, 100.0, 60.0)]);
        let c = json!({"id": "c", "type": "connector", "startShapeId": "a", "endShapeId": "b",
            "routingMode": "orthogonal", "waypoints": [{"x": 1, "y": 2}]});
        assert_eq!(seat_for_write(&p, "c", &c).unwrap().waypoints, None);
    }

    #[test]
    fn a_read_reroutes_only_when_an_end_has_moved() {
        let p = page(&[rect("a", 0.0, 0.0, 100.0, 60.0), rect("b", 400.0, 0.0, 100.0, 60.0)]);
        let mut c = json!({"id": "c", "type": "connector", "startShapeId": "a", "endShapeId": "b",
            "startAnchor": "right", "endAnchor": "left", "routingMode": "orthogonal"});
        let seat = seat_for_write(&p, "c", &c).unwrap();
        apply_to_shape(&mut c, &seat);
        assert_eq!(seat_for_read(&p, "c", &c), None, "nothing moved, so the stored geometry stands");

        let mut moved = p.clone();
        moved.insert("b".into(), rect("b", 400.0, 200.0, 100.0, 60.0));
        let read = seat_for_read(&moved, "c", &c).unwrap();
        assert_eq!(read.end, Pos { x: 350.0, y: 200.0 });
        assert_eq!(read.waypoints, seat_for_write(&moved, "c", &json!({"startShapeId": "a", "endShapeId": "b",
            "startAnchor": "right", "endAnchor": "left", "routingMode": "orthogonal"})).unwrap().waypoints);
    }

    #[test]
    fn a_read_keeps_the_end_the_editor_stored_on_a_library_shape() {
        // An actor's arms sit above its centre, so the editor's "right" anchor is
        // not the middle of its box's side.
        let actor = json!({"id": "actor", "type": "uml-actor", "x": 0, "y": 0, "width": 40, "height": 80, "rotation": 0, "strokeWidth": 2});
        let p = page(&[actor, rect("b", 300.0, 0.0, 100.0, 60.0)]);
        let drawn = json!({"id": "c", "type": "connector", "startShapeId": "actor", "endShapeId": "b",
            "startAnchor": "right", "endAnchor": "left", "x": 20, "y": -12, "x2": 250, "y2": 0});
        assert_eq!(seat_for_read(&p, "c", &drawn), None, "the stored ends stand");
        let no_anchor = json!({"id": "d", "type": "connector", "startShapeId": "b", "x": 7, "y": 8});
        assert_eq!(seat_for_read(&p, "d", &no_anchor), None, "an end with no anchor keeps its stored point");
        // From a rectangle to the actor, written before ends were stored: the
        // start is placed, the end is neither placed nor stored.
        let legacy = json!({"id": "e", "type": "connector", "startShapeId": "b", "endShapeId": "actor",
            "startAnchor": "left", "endAnchor": "right", "x": 0, "y": 0});
        let read = seat_for_read(&p, "e", &legacy).unwrap();
        assert_eq!((read.start, read.end_placed), (Pos { x: 250.0, y: 0.0 }, false));
        let seat = seat_for_write(&p, "c", &drawn).unwrap();
        assert_eq!(seat.start, Pos { x: 20.0, y: 0.0 }, "a write seats it at the box's anchor");
    }

    #[test]
    fn a_batch_connector_meets_shapes_written_with_it() {
        let existing = page(&[rect("a", 0.0, 0.0, 100.0, 60.0)]);
        let mut batch = vec![
            ("b".to_string(), rect("b", 0.0, 300.0, 100.0, 60.0)),
            ("c".to_string(), json!({"type": "connector", "startShapeId": "a", "endShapeId": "b",
                "startAnchor": "bottom", "endAnchor": "top", "x": 0, "y": 0, "x2": 0, "y2": 0})),
        ];
        assert!(has_connector(&batch));
        seat_batch(existing, &mut batch);
        let c = &batch[1].1;
        assert_eq!((c["x"].as_f64(), c["y"].as_f64(), c["x2"].as_f64(), c["y2"].as_f64()),
            (Some(0.0), Some(30.0), Some(0.0), Some(270.0)));
    }
}
