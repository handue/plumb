import type { MapHandlers, MapPin, MapTile, MapView } from "./map";
import {
  corners,
  fitFlatScale,
  fitFlatWidth,
  fitScale,
  layoutPills,
  nameEdge,
  packRooms,
  pillBox,
  pillWidth,
  pinSpots,
  project,
  projectFlat,
  roomAt,
  staggerMarkers,
  unproject,
  unprojectFlat,
  type FlatMetrics,
  type Footprint,
  type Marker,
  type PillMetrics,
  type Point,
  type RoomRect,
  type Standing,
} from "./planGeometry";
import type { AreaSize } from "./store";

const SVG_NS = "http://www.w3.org/2000/svg";
/** Pointer travel, in CSS pixels, below which a press is a click. */
const DRAG_SLOP = 5;
/** Stage size assumed while the plan is not on screen. */
const FALLBACK_STAGE = { width: 760, height: 400 };

const DISC = 12;
const PILL: PillMetrics = {
  rise: 44,
  step: 32,
  levels: 5,
  height: 2 * DISC + 4,
  lead: DISC + 2,
  gap: 3,
};
/** From the stem to the label text. */
const TAG_OFFSET = DISC + 8;
const TAG_PAD = 12;
const TAG_PX = 14;
const TAG_TRACKING = 0.07;
const TAG_LIMIT = 18;
const NAME_SIZES = [15, 14, 13, 12, 11, 10];
const NAME_TRACKING = 0.12;
/** Width of a pill around its label text. */
const TAG_CHROME = PILL.lead + TAG_OFFSET + TAG_PAD;

// The flat plan: the same pills lying on the floor, seen from straight above.
const FLAT: FlatMetrics = {
  height: PILL.height,
  gap: 4,
  minLabel: TAG_CHROME + 34,
};
/** Free sheet around the building. */
const FLAT_PAD = 10;
/** From a wall to the nearest pill. */
const FLAT_INSET = 9;
/** Top of the room, kept for its name. */
const FLAT_STRIP = 32;
const FLAT_NAME_X = 12;
const FLAT_NAME_Y = 22;
/** How far inside the walls the focus, selection and drop outlines run. */
const FLAT_MARK_INSET = 4;
/** The dashed outline of a suggested room. */
const FLAT_PENCIL_INSET = 6;

/** "iso" is the tilted plan with standing markers, "flat" the top-down one. */
export type PlanMode = "iso" | "flat";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  className?: string,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, tag);
  if (className) element.setAttribute("class", className);
  return element;
}

function points(list: Point[]): string {
  return list.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
}

let ruler: CanvasRenderingContext2D | null = null;

/** Width of uppercase condensed text as the plan sets it. */
function textWidth(text: string, px: number, tracking: number): number {
  ruler ??= document.createElement("canvas").getContext("2d");
  const upper = text.toUpperCase();
  if (!ruler) return upper.length * px * 0.6;
  ruler.font = `600 ${px}px "Barlow Condensed", "Barlow", system-ui, sans-serif`;
  return ruler.measureText(upper).width + upper.length * px * tracking;
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/** The text cut short, with an ellipsis, until it is no wider than `room`. */
function cutText(text: string, px: number, tracking: number, room: number): string {
  let cut = text;
  while (cut.length > 1 && textWidth(`${cut}…`, px, tracking) > room) {
    cut = cut.slice(0, -1).trimEnd();
  }
  return `${cut}…`;
}

/** The room name at the largest size that fits, cut short if none does. */
function fitName(name: string, room: number): { text: string; px: number } {
  for (const px of NAME_SIZES) {
    if (textWidth(name, px, NAME_TRACKING) <= room) return { text: name, px };
  }
  const px = NAME_SIZES[NAME_SIZES.length - 1];
  return { text: cutText(name, px, NAME_TRACKING, room), px };
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high);
}

interface RoomParts {
  root: SVGGElement;
  floor: SVGPolygonElement;
  name: SVGTextElement;
  /** Flat plan only: the dashed outline of a suggested room. */
  pencil: SVGPolygonElement | null;
  /** Hover tooltip: the full name, since the drawn one may be cut short. */
  title: SVGTitleElement;
}

interface PinParts {
  root: SVGGElement;
  body: SVGGElement;
  stem: SVGPathElement;
  ring: SVGRectElement;
  pill: SVGRectElement;
  disc: SVGCircleElement;
  num: SVGTextElement;
  tag: SVGTextElement;
  /** Hover tooltip: the full label, since the drawn one may be cut or hidden. */
  title: SVGTitleElement;
  /** Foot of the marker in drawing units. */
  foot: Point;
  /** Scale the marker is drawn at. Below 1 only on a crowded flat plan. */
  size: number;
  areaId: string;
}

interface Drag {
  kind: "pin" | "room";
  id: string;
  pointerId: number;
  /** Where the press began, in CSS pixels and in drawing units. */
  clientX: number;
  clientY: number;
  start: Point;
  /** From the pressed point to the pin's foot. */
  grab: Point;
  moved: boolean;
  /** Room the drop would land in, if it is not the one it started in. */
  target: string | null;
}

/**
 * Draws the site as a floor plan: one room per area, packed into a single
 * building, with the findings in their rooms. In "iso" mode the plan is
 * tilted and the findings stand in it as markers; in "flat" mode it is seen
 * from straight above and they lie in it as pills. Both modes pack the rooms
 * the same way, so a room is in the same place in each.
 * Rooms and markers are keyed by id and updated in place, so focus and the
 * one-time entrance of a new room survive a model call landing. The layout is
 * schematic: room order is the area order, not geography.
 */
export function createPlan(
  host: HTMLElement,
  handlers: MapHandlers,
  mode: PlanMode = "iso",
): MapView {
  const flat = mode === "flat";
  const canvas = el("div", "plan-canvas");
  const root = svg("svg", "plan-svg");
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "Site plan. Rooms are schematic, not to scale.");
  root.setAttribute("preserveAspectRatio", "xMidYMid meet");
  const slabLayer = svg("g", "plan-slab");
  const floorLayer = svg("g");
  const markLayer = svg("g", "plan-marks");
  const wallLayer = svg("g", "plan-walls");
  const pinLayer = svg("g");
  const focusMark = svg("polygon", "plan-mark plan-mark-focus");
  const selectMark = svg("polygon", "plan-mark plan-mark-select");
  const dropMark = svg("polygon", "plan-mark plan-mark-drop");
  markLayer.append(focusMark, selectMark, dropMark);
  // Seen from above the walls are lines, and the outlines go over them.
  if (flat) root.append(floorLayer, wallLayer, markLayer, pinLayer);
  else root.append(slabLayer, floorLayer, markLayer, wallLayer, pinLayer);
  canvas.append(root);

  // The toolbar is plain HTML under the drawing, so its controls stay upright.
  const tools = el("div", "plan-tools");
  tools.setAttribute("role", "group");
  tools.hidden = true;
  const nameInput = el("input", "plan-name");
  nameInput.type = "text";
  nameInput.maxLength = 40;
  nameInput.spellcheck = false;
  nameInput.autocomplete = "off";
  const toolButton = (label: string, onClick: () => void): HTMLButtonElement => {
    const button = el("button", "plan-tool", label);
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
  };
  const smaller = toolButton("Smaller", () => resize(-1));
  const larger = toolButton("Larger", () => resize(1));
  const earlier = toolButton("Move earlier", () => shift(-1));
  const later = toolButton("Move later", () => shift(1));
  const remove = toolButton("Remove area", () => {
    if (selectedRoom) handlers.onRemove(selectedRoom);
  });
  const done = toolButton("Done", () => closeTools(true));
  remove.classList.add("quiet");
  done.classList.add("quiet");
  const sizeSet = el("span", "plan-tool-set");
  sizeSet.append(smaller, larger);
  const orderSet = el("span", "plan-tool-set");
  orderSet.append(earlier, later);
  tools.append(nameInput, sizeSet, orderSet, remove, done);

  const caption = el(
    "p",
    "hint plan-caption",
    "Schematic: rooms come from your notes, not to scale. Drag a room onto another to swap places.",
  );
  const foot = el("div", "plan-foot");
  foot.append(tools, caption);
  host.append(canvas, foot);

  const rooms = new Map<string, RoomParts>();
  const pins = new Map<string, PinParts>();
  let tiles: MapTile[] = [];
  let selectedPin: string | null = null;
  let selectedRoom: string | null = null;
  let footprint: Footprint = packRooms([]);
  let scale = 1;
  /** Flat plan only: the zoom along x, which may be more than `scale`. */
  let scaleX = 1;
  let stage = FALLBACK_STAGE;
  let firstUpdate = true;
  let drag: Drag | null = null;

  const at = (x: number, y: number, z = 0): Point =>
    flat ? projectFlat(x, y, scaleX, scale) : project(x, y, z, scale);
  /** A room's floor in drawing units; `inset` pulls it in from the walls. */
  const outline = (room: RoomRect, inset = 0): string =>
    points(
      corners(room).map(([x, y], corner) => {
        const [sx, sy] = at(x, y);
        return [
          sx + (corner === 0 || corner === 3 ? inset : -inset),
          sy + (corner < 2 ? inset : -inset),
        ];
      }),
    );
  const markInset = flat ? FLAT_MARK_INSET : 0;
  const rectOf = (areaId: string | null): RoomRect | undefined =>
    footprint.rooms.find((room) => room.id === areaId);
  const tileOf = (areaId: string | null): MapTile | undefined =>
    tiles.find((tile) => tile.area.id === areaId);

  // ------------------------------------------------------------------ build

  /**
   * True if something built now should play its entrance. Not while the plan
   * is hidden behind the list: the animation would wait and play for
   * everything at once when the plan is next shown.
   */
  const entering = (): boolean => !firstUpdate && canvas.clientWidth > 0;

  /** Sets a tooltip, leaving it alone if unchanged so an open one stays up. */
  function setTitle(title: SVGTitleElement, text: string): void {
    if (title.textContent !== text) title.textContent = text;
  }

  function buildRoom(areaId: string): RoomParts {
    const group = svg("g", "plan-room");
    group.dataset.id = areaId;
    group.setAttribute("tabindex", "0");
    group.setAttribute("role", "button");
    // The entrance runs on an inner group: a drag moves the outer one.
    const rise = svg("g", "plan-rise");
    const floor = svg("polygon", "plan-floor");
    const name = svg("text", "plan-room-name");
    name.setAttribute("text-anchor", flat ? "start" : "middle");
    const title = svg("title");
    rise.append(floor, name);
    const pencil = flat ? svg("polygon", "plan-pencil") : null;
    if (pencil) rise.insertBefore(pencil, name);
    group.append(title, rise);
    if (entering()) {
      rise.classList.add("is-new");
      rise.addEventListener("animationend", () => rise.classList.remove("is-new"), {
        once: true,
      });
    }
    return { root: group, floor, name, pencil, title };
  }

  function buildPin(pin: MapPin): PinParts {
    const group = svg("g", "plan-pin");
    group.dataset.id = pin.id;
    group.setAttribute("tabindex", "0");
    group.setAttribute("role", "button");
    const body = svg("g", "plan-pin-body");
    const shadow = svg("ellipse", "plan-pin-shadow");
    shadow.setAttribute("rx", "9");
    shadow.setAttribute("ry", "4.5");
    const stem = svg("path", "plan-pin-stem");
    const ring = svg("rect", "plan-pin-ring");
    const pill = svg("rect", "plan-pin-pill");
    const disc = svg("circle", "plan-pin-disc");
    disc.setAttribute("r", String(DISC));
    const num = svg("text", "plan-pin-num");
    num.setAttribute("text-anchor", "middle");
    const tag = svg("text", "plan-pin-tag");
    const title = svg("title");
    // A pill lying on the floor has no stem and casts no shadow.
    if (flat) body.append(ring, pill, disc, num, tag);
    else body.append(shadow, stem, ring, pill, disc, num, tag);
    group.append(title, body);
    if (entering()) {
      body.classList.add("is-new");
      body.addEventListener("animationend", () => body.classList.remove("is-new"), {
        once: true,
      });
    }
    return {
      root: group,
      body,
      stem,
      ring,
      pill,
      disc,
      num,
      tag,
      title,
      foot: [0, 0],
      size: 1,
      areaId: "",
    };
  }

  // ------------------------------------------------------------------- draw

  /** True while this room or pin is being carried by the pointer. */
  const isDragged = (kind: Drag["kind"], id: string): boolean =>
    drag !== null && drag.moved && drag.kind === kind && drag.id === id;

  /** What a room says about itself, whichever way it is drawn. */
  function describeRoom(parts: RoomParts, tile: MapTile, room: RoomRect): void {
    const { area, pins: inRoom, heat } = tile;
    const suggested = area.origin === "preset" && inRoom.length === 0;
    parts.root.classList.toggle("is-suggested", suggested);
    if (heat) parts.root.dataset.heat = heat.toLowerCase();
    else delete parts.root.dataset.heat;
    parts.root.setAttribute(
      "aria-label",
      `Area ${area.name}, ${inRoom.length === 1 ? "1 finding" : `${inRoom.length} findings`}${suggested ? ", suggested" : ""}. Edit name, size and place.`,
    );
    parts.root.setAttribute("aria-pressed", String(area.id === selectedRoom));
    setTitle(parts.title, area.name);
    parts.floor.setAttribute("points", outline(room));
  }

  function drawRoom(parts: RoomParts, tile: MapTile, room: RoomRect, strip: number): void {
    const { area } = tile;
    describeRoom(parts, tile, room);

    // The name lies on the floor, read along the longer front edge. `strip`
    // keeps it clear of the low wall that stands on that edge.
    const alongX = nameEdge(room) === "x";
    const side = (alongX ? room.w : room.h) * scale - 20;
    const fitted = fitName(area.name, Math.max(side, 24));
    const [x, y] = alongX
      ? at(room.x + room.w / 2, room.y + room.h - strip)
      : at(room.x + strip, room.y + room.h / 2);
    parts.name.textContent = fitted.text;
    parts.name.setAttribute("font-size", String(fitted.px));
    parts.name.setAttribute(
      "transform",
      alongX
        ? `matrix(0.866 -0.5 0.866 0.5 ${x.toFixed(1)} ${y.toFixed(1)})`
        : `matrix(0.866 0.5 -0.866 0.5 ${x.toFixed(1)} ${y.toFixed(1)})`,
    );
  }

  /** A room of the flat plan: the name is upright in its top left corner. */
  function drawFlatRoom(parts: RoomParts, tile: MapTile, room: RoomRect): void {
    describeRoom(parts, tile, room);
    parts.pencil?.setAttribute("points", outline(room, FLAT_PENCIL_INSET));
    const [x, y] = at(room.x, room.y);
    const fitted = fitName(
      tile.area.name,
      Math.max(room.w * scaleX - 2 * FLAT_NAME_X, 24),
    );
    parts.name.textContent = fitted.text;
    parts.name.setAttribute("font-size", String(fitted.px));
    parts.name.setAttribute("x", (x + FLAT_NAME_X).toFixed(1));
    parts.name.setAttribute("y", (y + FLAT_NAME_Y).toFixed(1));
  }

  function tagText(pin: MapPin): string {
    return clip(pin.label, TAG_LIMIT);
  }

  function drawPin(
    parts: PinParts,
    pin: MapPin,
    marker: Marker,
    standing: Standing,
    text = tagText(pin),
    size = 1,
  ): void {
    const { rise, collapsed } = standing;
    const flipped = standing.flipped && !collapsed;
    const width = pillWidth(marker, standing, PILL);
    const selected = pin.id === selectedPin;
    parts.foot = [marker.x, marker.y];
    parts.size = size;
    parts.root.dataset.state = pin.state;
    parts.root.classList.toggle("is-selected", selected);
    parts.root.setAttribute("aria-label", `Finding ${pin.seq}: ${pin.label}`);
    setTitle(parts.title, `Finding ${pin.seq}: ${pin.label}`);
    parts.root.setAttribute("aria-pressed", String(selected));
    parts.root.setAttribute(
      "transform",
      `translate(${marker.x.toFixed(1)} ${marker.y.toFixed(1)})` +
        (size === 1 ? "" : ` scale(${size.toFixed(3)})`),
    );
    parts.stem.setAttribute("d", `M0 0V${-(rise - DISC)}`);
    const left = flipped ? PILL.lead - width : -PILL.lead;
    const top = -rise - PILL.height / 2;
    for (const [rect, grow] of [
      [parts.pill, 0],
      [parts.ring, 3.5],
    ] as const) {
      rect.setAttribute("x", String(left - grow));
      rect.setAttribute("y", String(top - grow));
      rect.setAttribute("width", String(width + 2 * grow));
      rect.setAttribute("height", String(PILL.height + 2 * grow));
      rect.setAttribute("rx", String(PILL.height / 2 + grow));
    }
    parts.disc.setAttribute("cy", String(-rise));
    parts.num.textContent = String(pin.seq);
    parts.num.setAttribute("y", String(-rise + 5));
    // A collapsed marker had no room for its label: the tooltip carries it.
    parts.tag.textContent = collapsed ? "" : text;
    parts.tag.setAttribute("x", String(flipped ? -TAG_OFFSET : TAG_OFFSET));
    parts.tag.setAttribute("y", String(-rise + 5));
    parts.tag.setAttribute("text-anchor", flipped ? "end" : "start");
  }

  function wall(className: string, from: Point, to: Point, height: number): SVGPolygonElement {
    const face = svg("polygon", className);
    face.setAttribute(
      "points",
      points([
        at(from[0], from[1]),
        at(to[0], to[1]),
        at(to[0], to[1], height),
        at(from[0], from[1], height),
      ]),
    );
    return face;
  }

  function showMark(mark: SVGPolygonElement, areaId: string | null): void {
    const room = rectOf(areaId);
    if (room) mark.setAttribute("points", outline(room, markInset));
    mark.toggleAttribute("data-on", room !== undefined);
  }

  function focusedRoom(): string | null {
    const active = document.activeElement;
    return active instanceof SVGElement &&
      active.classList.contains("plan-room") &&
      active.matches(":focus-visible")
      ? (active.dataset.id ?? null)
      : null;
  }

  /** Disables a button; the keyboard moves on if it was standing on it. */
  function turnOff(button: HTMLButtonElement, off: boolean, next: HTMLButtonElement): void {
    const focused = document.activeElement === button;
    button.disabled = off;
    if (off && focused && !next.disabled) next.focus();
  }

  function drawTools(): void {
    const index = tiles.findIndex((tile) => tile.area.id === selectedRoom);
    tools.hidden = index < 0;
    if (index < 0) return;
    const { area, pins: inRoom } = tiles[index];
    const size = area.size ?? 2;
    tools.setAttribute("aria-label", `Edit area ${area.name}`);
    nameInput.dataset.saved = area.name;
    if (document.activeElement !== nameInput) nameInput.value = area.name;
    nameInput.setAttribute("aria-label", `Name of area ${area.name}`);
    turnOff(smaller, size <= 1, larger);
    turnOff(larger, size >= 3, smaller);
    turnOff(earlier, index === 0, later);
    turnOff(later, index === tiles.length - 1, earlier);
    // Same rule as the list: an area that holds findings cannot be removed.
    remove.hidden = inRoom.length > 0;
  }

  /** The room's group, built if new, at its place in the tab order. */
  function seatRoom(areaId: string, index: number): RoomParts {
    let parts = rooms.get(areaId);
    if (!parts) {
      parts = buildRoom(areaId);
      rooms.set(areaId, parts);
    }
    // Tab order follows the area order. A room being dragged stays on top.
    if (!isDragged("room", areaId) && floorLayer.children[index] !== parts.root) {
      floorLayer.insertBefore(parts.root, floorLayer.children[index] ?? null);
    }
    if (!isDragged("room", areaId)) {
      parts.root.removeAttribute("transform");
    }
    return parts;
  }

  /** The pin's group, built if new, at its place in the paint order. */
  function seatPin(pin: MapPin, areaId: string, index: number): PinParts {
    let parts = pins.get(pin.id);
    if (!parts) {
      parts = buildPin(pin);
      pins.set(pin.id, parts);
    }
    if (!isDragged("pin", pin.id) && pinLayer.children[index] !== parts.root) {
      pinLayer.insertBefore(parts.root, pinLayer.children[index] ?? null);
    }
    parts.areaId = areaId;
    return parts;
  }

  function drawIsoPlan(): void {
    scale = fitScale(footprint, stage.width, stage.height);
    const { width, height } = footprint;
    const backWall = clamp(46 * scale, 22, 46);
    const lowWall = clamp(16 * scale, 8, 16);
    const slab = clamp(14 * scale, 6, 14);
    // Depth of floor, in plan units, that a low wall hides behind itself.
    const hidden = (lowWall + 8) / scale;
    const nameStrip = hidden + (NAME_SIZES[0] + 6) / scale;

    // The slab shows on the two front edges of the building.
    const slabLeft = wall("plan-slab-left", [0, 0], [0, height], -slab);
    const slabRight = wall("plan-slab-right", [0, height], [width, height], -slab);
    slabLayer.replaceChildren(slabLeft, slabRight);

    const markers: Marker[] = [];
    const pinOf = new Map<string, { pin: MapPin; areaId: string }>();
    tiles.forEach((tile, index) => {
      const room = footprint.rooms[index];
      const parts = seatRoom(tile.area.id, index);
      drawRoom(parts, tile, room, hidden);

      const spots = pinSpots(
        room,
        tile.pins.length,
        nameEdge(room),
        nameStrip,
        16 / scale,
      );
      tile.pins.forEach((pin, place) => {
        const [x, y] = spots[place];
        const [sx, sy] = at(x, y);
        markers.push({
          id: pin.id,
          x: sx,
          y: sy,
          depth: y - x,
          width:
            PILL.lead +
            TAG_OFFSET +
            textWidth(tagText(pin), TAG_PX, TAG_TRACKING) +
            TAG_PAD,
        });
        pinOf.set(pin.id, { pin, areaId: tile.area.id });
      });
    });

    // Back walls stand on the two far edges; low walls divide the rooms.
    const walls = [
      wall("plan-wall", [0, 0], [width, 0], backWall),
      wall("plan-wall", [width, 0], [width, height], backWall),
      ...[...footprint.walls]
        .sort((a, b) => a[1] + a[3] - a[0] - a[2] - (b[1] + b[3] - b[0] - b[2]))
        .map(([x1, y1, x2, y2]) => wall("plan-wall plan-wall-low", [x1, y1], [x2, y2], lowWall)),
    ];
    wallLayer.replaceChildren(...walls);

    // Far markers are drawn first, so near ones stand in front of them.
    const standings = staggerMarkers(markers, PILL);
    markers.sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
    const top = at(width, 0, backWall);
    const box = {
      left: 0,
      top: top[1],
      right: at(width, height)[0],
      bottom: at(0, height, -slab)[1],
    };
    markers.forEach((marker, index) => {
      const entry = pinOf.get(marker.id);
      const standing = standings.get(marker.id);
      if (!entry || !standing) return;
      const parts = seatPin(entry.pin, entry.areaId, index);
      drawPin(parts, entry.pin, marker, standing);
      const pill = pillBox(marker, standing, PILL);
      box.left = Math.min(box.left, pill.left);
      box.top = Math.min(box.top, pill.top);
      box.right = Math.max(box.right, pill.right);
    });

    // The view box hugs the drawing, so nothing is ever clipped.
    const pad = 10;
    root.setAttribute(
      "viewBox",
      [
        box.left - pad,
        box.top - pad,
        box.right - box.left + 2 * pad,
        box.bottom - box.top + 2 * pad,
      ]
        .map((value) => value.toFixed(1))
        .join(" "),
    );
  }

  function drawFlatPlan(): void {
    scale = fitFlatScale(footprint, stage.width, stage.height, FLAT_PAD);
    scaleX = fitFlatWidth(footprint, stage.width, FLAT_PAD, scale);
    let order = 0;
    tiles.forEach((tile, index) => {
      const room = footprint.rooms[index];
      drawFlatRoom(seatRoom(tile.area.id, index), tile, room);

      // Pills keep clear of the walls and of the name along the top.
      const [left, top] = at(room.x, room.y);
      const [right, bottom] = at(room.x + room.w, room.y + room.h);
      const texts = tile.pins.map(tagText);
      const widths = texts.map(
        (text) => TAG_CHROME + textWidth(text, TAG_PX, TAG_TRACKING),
      );
      const places = layoutPills(
        {
          left: left + FLAT_INSET,
          top: top + FLAT_STRIP,
          right: right - FLAT_INSET,
          bottom: bottom - FLAT_INSET,
        },
        widths,
        FLAT,
      );
      tile.pins.forEach((pin, place) => {
        const spot = places[place];
        // A label wider than its room is cut to the pill it was given.
        const text =
          spot.width < widths[place] - 0.01
            ? cutText(texts[place], TAG_PX, TAG_TRACKING, spot.width - TAG_CHROME)
            : texts[place];
        drawPin(
          seatPin(pin, tile.area.id, order++),
          pin,
          { id: pin.id, x: spot.x, y: spot.y, depth: 0, width: spot.width },
          { rise: 0, flipped: false, collapsed: spot.collapsed },
          text,
          spot.scale,
        );
      });
    });

    // Inner walls first, so the heavier outer wall closes over their ends.
    const [width, height] = at(footprint.width, footprint.height);
    const inner = svg("path", "plan-wall plan-wall-low");
    inner.setAttribute(
      "d",
      footprint.walls
        .map((segment) => {
          const [x1, y1] = at(segment[0], segment[1]);
          const [x2, y2] = at(segment[2], segment[3]);
          return `M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`;
        })
        .join(""),
    );
    const outer = svg("rect", "plan-wall");
    outer.setAttribute("width", width.toFixed(1));
    outer.setAttribute("height", height.toFixed(1));
    wallLayer.replaceChildren(inner, outer);

    root.setAttribute(
      "viewBox",
      [-FLAT_PAD, -FLAT_PAD, width + 2 * FLAT_PAD, height + 2 * FLAT_PAD]
        .map((value) => value.toFixed(1))
        .join(" "),
    );
  }

  function draw(): void {
    host.classList.toggle("is-empty", tiles.length === 0);
    if (!tileOf(selectedRoom)) selectedRoom = null;

    // Drop what is gone first, so the rest is not re-inserted around it.
    for (const [id, parts] of rooms) {
      if (tileOf(id)) continue;
      parts.root.remove();
      rooms.delete(id);
    }
    const pinIds = new Set(tiles.flatMap((tile) => tile.pins.map((pin) => pin.id)));
    for (const [id, parts] of pins) {
      if (pinIds.has(id)) continue;
      parts.root.remove();
      pins.delete(id);
    }

    const focused = document.activeElement;
    footprint = packRooms(
      tiles.map(({ area, pins: inRoom }) => ({
        id: area.id,
        size: area.size ?? 2,
        pins: inRoom.length,
      })),
    );
    if (canvas.clientWidth > 0 && canvas.clientHeight > 0) {
      stage = { width: canvas.clientWidth, height: canvas.clientHeight };
    }
    if (flat) drawFlatPlan();
    else drawIsoPlan();

    // Moving a node in the tree drops its focus.
    if (
      focused instanceof SVGElement &&
      root.contains(focused) &&
      document.activeElement !== focused
    ) {
      focused.focus({ preventScroll: true });
    }
    showMark(selectMark, selectedRoom);
    showMark(focusMark, focusedRoom());
    showMark(dropMark, drag?.target ?? null);
    drawTools();
  }

  // ---------------------------------------------------------------- toolbar

  function selectRoom(areaId: string | null): void {
    selectedRoom = areaId;
    draw();
  }

  /** Hides the toolbar. Focus goes back to the room it was editing. */
  function closeTools(refocus: boolean): void {
    const parts = selectedRoom ? rooms.get(selectedRoom) : undefined;
    selectRoom(null);
    if (refocus) parts?.root.focus({ preventScroll: true });
  }

  function focusName(): void {
    nameInput.focus();
    nameInput.select();
  }

  function resize(by: -1 | 1): void {
    const tile = tileOf(selectedRoom);
    if (!tile) return;
    const size = clamp((tile.area.size ?? 2) + by, 1, 3) as AreaSize;
    handlers.onResize(tile.area.id, size);
  }

  function shift(by: -1 | 1): void {
    if (selectedRoom) handlers.onShift(selectedRoom, by);
  }

  nameInput.addEventListener("change", () => {
    if (selectedRoom) handlers.onRename(selectedRoom, nameInput.value);
  });
  // After a rename the stored name may differ from what was typed.
  nameInput.addEventListener("blur", () => {
    queueMicrotask(() => {
      nameInput.value = nameInput.dataset.saved ?? nameInput.value;
    });
  });
  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") nameInput.blur();
    if (event.key === "Escape") {
      nameInput.value = nameInput.dataset.saved ?? "";
      nameInput.blur();
      // Escape here cancels the edit only.
      event.stopPropagation();
    }
  });
  tools.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    closeTools(true);
  });

  // --------------------------------------------------------------- pointer

  /** A pointer position in the drawing's own units. */
  function toDrawing(event: PointerEvent): Point | null {
    const matrix = root.getScreenCTM();
    if (!matrix) return null;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(
      matrix.inverse(),
    );
    return [point.x, point.y];
  }

  /** The room whose floor lies under a point of the drawing. */
  function roomUnder([x, y]: Point): string | null {
    const [px, py] = flat ? unprojectFlat(x, y, scaleX, scale) : unproject(x, y, scale);
    return roomAt(footprint, px, py)?.id ?? null;
  }

  function endDrag(): void {
    if (!drag) return;
    if (root.hasPointerCapture(drag.pointerId)) {
      root.releasePointerCapture(drag.pointerId);
    }
    root.classList.remove("is-dragging");
    rooms.get(drag.id)?.root.classList.remove("is-dragging");
    pins.get(drag.id)?.root.classList.remove("is-dragging");
    drag = null;
    // Puts whatever was being dragged back where the data says it is.
    draw();
  }

  root.addEventListener("pointerdown", (event) => {
    // Ctrl+click opens the context menu on macOS, which swallows the release.
    if (event.button !== 0 || event.ctrlKey || drag) return;
    const target = event.target as Element;
    const pin = target.closest<SVGGElement>(".plan-pin");
    const room = target.closest<SVGGElement>(".plan-room");
    const start = toDrawing(event);
    const id = (pin ?? room)?.dataset.id;
    if (!start || !id) {
      // A press on the empty sheet puts the toolbar away. A name still being
      // typed is committed first: blur fires `change` while the room is
      // still selected, and after this it would have nowhere to go.
      if (document.activeElement === nameInput) nameInput.blur();
      if (selectedRoom) selectRoom(null);
      return;
    }
    const foot = pin ? (pins.get(id)?.foot ?? start) : start;
    drag = {
      kind: pin ? "pin" : "room",
      id,
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      start,
      grab: [foot[0] - start[0], foot[1] - start[1]],
      moved: false,
      target: null,
    };
    root.setPointerCapture(event.pointerId);
  });

  root.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    // The release was lost (a menu or dialog took it): nothing is held.
    if ((event.buttons & 1) === 0) {
      endDrag();
      return;
    }
    if (!drag.moved) {
      const travel = Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY);
      if (travel < DRAG_SLOP) return;
      drag.moved = true;
      root.classList.add("is-dragging");
      const carried = (drag.kind === "pin" ? pins : rooms).get(drag.id)?.root;
      if (carried) {
        carried.classList.add("is-dragging");
        // Painted last, so it is not hidden under what it is carried over.
        // endDrag() redraws, which puts it back in order.
        const focused = document.activeElement === carried;
        carried.parentNode?.append(carried);
        if (focused) carried.focus({ preventScroll: true });
      }
    }
    const here = toDrawing(event);
    if (!here) return;
    let over: string | null;
    if (drag.kind === "pin") {
      // The marker lands where its foot is, not where the label is held.
      const foot: Point = [here[0] + drag.grab[0], here[1] + drag.grab[1]];
      const parts = pins.get(drag.id);
      // Carried at the size it is drawn at.
      const size = parts?.size ?? 1;
      parts?.root.setAttribute(
        "transform",
        `translate(${foot[0].toFixed(1)} ${foot[1].toFixed(1)})` +
          (size === 1 ? "" : ` scale(${size.toFixed(3)})`),
      );
      // Held over a room with its foot off the plan, the pointer decides.
      over = roomUnder(foot) ?? roomUnder(here);
      if (over === parts?.areaId) over = null;
    } else {
      rooms
        .get(drag.id)
        ?.root.setAttribute(
          "transform",
          `translate(${(here[0] - drag.start[0]).toFixed(1)} ${(here[1] - drag.start[1]).toFixed(1)})`,
        );
      over = roomUnder(here);
      if (over === drag.id) over = null;
    }
    drag.target = over;
    showMark(dropMark, over);
  });

  root.addEventListener("pointerup", (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { kind, id, moved, target } = drag;
    endDrag();
    if (kind === "pin") {
      if (!moved) handlers.onSelectPin(id);
      else if (target) handlers.onMove(id, target);
    } else if (!moved) {
      selectRoom(id);
    } else if (target) {
      handlers.onSwap(id, target);
    }
  });

  root.addEventListener("pointercancel", endDrag);
  // Covers a release that never arrives. After a normal release the drag is
  // already over and this does nothing.
  root.addEventListener("lostpointercapture", endDrag);

  // Assistive technology activates a control with a click that has no pointer
  // press behind it (detail 0). Real presses are handled above.
  root.addEventListener("click", (event) => {
    if (event.detail !== 0) return;
    const target = event.target as Element;
    const pin = target.closest<SVGGElement>(".plan-pin");
    const room = target.closest<SVGGElement>(".plan-room");
    if (pin?.dataset.id) {
      handlers.onSelectPin(pin.dataset.id);
    } else if (room?.dataset.id) {
      selectRoom(room.dataset.id);
      focusName();
    }
  });

  root.addEventListener("keydown", (event) => {
    const target = event.target as SVGElement;
    const id = target.dataset.id;
    if (event.key === "Escape" && drag) {
      endDrag();
      return;
    }
    if (!id || (event.key !== "Enter" && event.key !== " ")) return;
    // Space must not scroll the page.
    event.preventDefault();
    if (target.classList.contains("plan-pin")) {
      handlers.onSelectPin(id);
    } else if (target.classList.contains("plan-room")) {
      selectRoom(id);
      focusName();
    }
  });

  root.addEventListener("focusin", () => showMark(focusMark, focusedRoom()));
  root.addEventListener("focusout", () => showMark(focusMark, null));

  // The drawing is sized for the stage it is in, so it follows the stage.
  new ResizeObserver(() => {
    if (!drag) draw();
  }).observe(canvas);
  // Labels are measured with the bundled font, which may load after the
  // first drawing.
  void document.fonts.ready.then(draw);

  return {
    update(next, selectedId) {
      tiles = next;
      selectedPin = selectedId;
      draw();
      firstUpdate = false;
    },

    editName(areaId) {
      if (!tileOf(areaId)) return;
      selectRoom(areaId);
      host.scrollIntoView({ block: "nearest" });
      focusName();
    },

    dismiss() {
      if (selectedRoom) closeTools(false);
    },
  };
}
