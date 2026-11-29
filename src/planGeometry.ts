/**
 * Geometry for the site plan. Nothing here touches the DOM, so the layout can
 * be checked by running it with node.
 *
 * Plan space is the flat floor: x runs along a row of rooms, y runs from the
 * back row to the front row. The screen sees it from the front left corner,
 * so the corner at (width, 0) is the far one.
 */

export type Point = readonly [number, number];

/** Room size step chosen by the inspector. 2 is the default. */
export type RoomSize = 1 | 2 | 3;

export interface RoomSpec {
  id: string;
  size: RoomSize;
  /** Number of pins the room has to hold. */
  pins: number;
}

export interface RoomRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A wall between rooms, as a segment in plan space. */
export type Segment = readonly [x1: number, y1: number, x2: number, y2: number];

export interface Footprint {
  /** One rectangle per spec, in the order the specs were given. */
  rooms: RoomRect[];
  width: number;
  height: number;
  /** Walls shared by two rooms. */
  walls: Segment[];
}

const ISO_X = 0.866;
const ISO_Y = 0.34;

/** Plan point (x, y) at height z, in screen units. `k` is the zoom. */
export function project(x: number, y: number, z: number, k: number): Point {
  return [(x + y) * ISO_X * k, (y - x) * ISO_Y * k - z];
}

/** The plan point on the floor (z = 0) under a screen point. */
export function unproject(sx: number, sy: number, k: number): Point {
  const u = sx / (ISO_X * k);
  const v = sy / (ISO_Y * k);
  return [(u - v) / 2, (u + v) / 2];
}

/** Floor area of a default room with one pin, in plan units squared. */
const UNIT_AREA = 30000;
const SIZE_WEIGHTS: Record<RoomSize, number> = { 1: 0.62, 2: 1, 3: 1.55 };
/** Each pin after the first buys this much more floor, up to a cap. */
const PIN_GROWTH = 0.12;
const PIN_GROWTH_CAP = 5;
/**
 * Smallest width a room may have, as a part of an even share of its row.
 * Without it a small room beside large, pin-heavy ones is a sliver too
 * narrow for its name and a pin.
 */
const MIN_WIDTH_SHARE = 0.75;

function weight(spec: RoomSpec): number {
  const extraPins = Math.min(Math.max(spec.pins - 1, 0), PIN_GROWTH_CAP);
  return SIZE_WEIGHTS[spec.size] * (1 + extraPins * PIN_GROWTH);
}

function rowCount(rooms: number): number {
  if (rooms <= 3) return 1;
  if (rooms <= 8) return 2;
  return Math.ceil(rooms / 4);
}

/** Width over depth of the whole building. A single row is drawn longer. */
function footprintAspect(rooms: number, rows: number): number {
  if (rows > 1) return 1.25;
  return [1.3, 1.7, 2.1][rooms - 1] ?? 2.1;
}

/** Cuts the list into rows of about equal floor area, keeping its order. */
function splitRows(weights: number[], rows: number): number[][] {
  const total = weights.reduce((sum, value) => sum + value, 0);
  const target = total / rows;
  const result: number[][] = [[]];
  let filled = 0;
  weights.forEach((value, index) => {
    const row = result.length - 1;
    const roomsLeft = weights.length - index;
    const rowsLeft = rows - result.length;
    const full = filled + value / 2 > target * result.length;
    if (result[row].length > 0 && rowsLeft > 0 && (full || roomsLeft <= rowsLeft)) {
      result.push([]);
    }
    result[result.length - 1].push(index);
    filled += value;
  });
  return result;
}

/**
 * Packs the rooms into one rectangular building: rows from back to front,
 * each row as wide as the building, each room's floor area in proportion to
 * its weight, except that no room gets narrower than MIN_WIDTH_SHARE allows.
 * Rooms share walls and leave no gaps. The same specs always give the same
 * plan.
 */
export function packRooms(specs: RoomSpec[]): Footprint {
  if (specs.length === 0) return { rooms: [], width: 0, height: 0, walls: [] };

  const weights = specs.map(weight);
  const rows = splitRows(weights, rowCount(specs.length));
  const area = weights.reduce((sum, value) => sum + value, 0) * UNIT_AREA;
  const width = Math.sqrt(area * footprintAspect(specs.length, rows.length));
  const height = area / width;

  const rooms: RoomRect[] = new Array<RoomRect>(specs.length);
  const walls: Segment[] = [];
  let y = 0;
  rows.forEach((row, rowIndex) => {
    const rowWeight = row.reduce((sum, index) => sum + weights[index], 0);
    // The last row takes what is left, so rounding never opens a gap.
    const h =
      rowIndex === rows.length - 1 ? height - y : (rowWeight * UNIT_AREA) / width;
    if (rowIndex > 0) walls.push([0, y, width, y]);
    const floor = MIN_WIDTH_SHARE / row.length;
    const shares = row.map((index) => Math.max(weights[index] / rowWeight, floor));
    const shareSum = shares.reduce((sum, value) => sum + value, 0);
    let x = 0;
    row.forEach((index, place) => {
      const last = place === row.length - 1;
      const w = last ? width - x : (shares[place] / shareSum) * width;
      if (place > 0) walls.push([x, y, x, y + h]);
      rooms[index] = { id: specs[index].id, x, y, w, h };
      x += w;
    });
    y += h;
  });
  return { rooms, width, height, walls };
}

/** The room under a plan point, if any. */
export function roomAt(
  footprint: Footprint,
  x: number,
  y: number,
): RoomRect | undefined {
  return footprint.rooms.find(
    (room) =>
      x >= room.x && x <= room.x + room.w && y >= room.y && y <= room.y + room.h,
  );
}

/** The four floor corners of a room in plan space, back left corner first. */
export function corners(room: RoomRect): Point[] {
  return [
    [room.x, room.y],
    [room.x + room.w, room.y],
    [room.x + room.w, room.y + room.h],
    [room.x, room.y + room.h],
  ];
}

/**
 * Which front edge the room name is written along: "x" is the front right
 * edge, "y" the front left one. The longer edge fits more of the name.
 */
export function nameEdge(room: RoomRect): "x" | "y" {
  return room.h > room.w * 1.2 ? "y" : "x";
}

/**
 * Where a room's pins stand, in plan space. The strip along the edge that
 * carries the room name is kept clear, and so is a margin inside the walls.
 */
export function pinSpots(
  room: RoomRect,
  count: number,
  edge: "x" | "y",
  strip: number,
  margin: number,
): Point[] {
  if (count === 0) return [];
  const m = Math.min(margin, room.w * 0.2, room.h * 0.2);
  const s = Math.min(strip, (edge === "x" ? room.h : room.w) * 0.45);
  const left = room.x + (edge === "y" ? Math.max(s, m) : m);
  const top = room.y + m;
  const w = room.x + room.w - m - left;
  const h = room.y + room.h - (edge === "x" ? Math.max(s, m) : m) - top;

  let cols = Math.round(Math.sqrt((count * w) / Math.max(h, 1)));
  cols = Math.min(Math.max(cols, 1), count);
  const rows = Math.ceil(count / cols);
  const spots: Point[] = [];
  for (let index = 0; index < count; index++) {
    const row = Math.floor(index / cols);
    const inRow = row === rows - 1 ? count - row * cols : cols;
    const col = index - row * cols;
    // Odd rows are shifted, so pins do not stand in each other's line of sight.
    const shift = rows > 1 && inRow === cols ? (row % 2 === 0 ? -0.12 : 0.12) : 0;
    spots.push([
      left + ((col + 0.5) / inRow + shift / cols) * w,
      top + ((row + 0.5) / rows) * h,
    ]);
  }
  return spots;
}

export interface Marker {
  id: string;
  /** Foot of the marker on screen. */
  x: number;
  y: number;
  /** Depth on the floor: larger is nearer the viewer. */
  depth: number;
  /** Width of the label pill. */
  width: number;
}

export interface PillMetrics {
  /** Height of the pill above the foot at the lowest level. */
  rise: number;
  /** Extra height per level. */
  step: number;
  levels: number;
  height: number;
  /** How far the pill starts left of the stem. */
  lead: number;
  gap: number;
}

export interface Standing {
  /** Height of the pill above the marker's foot. */
  rise: number;
  /** True if the label runs to the left of the stem instead of the right. */
  flipped: boolean;
  /**
   * True if there was no room for the label: the marker shows its number
   * disc only.
   */
  collapsed: boolean;
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Width of a marker's pill as it stands: a collapsed one is only the disc. */
export function pillWidth(
  marker: Marker,
  standing: Standing,
  metrics: PillMetrics,
): number {
  return standing.collapsed ? 2 * metrics.lead : marker.width;
}

/** Screen box of a marker's label pill. */
export function pillBox(
  marker: Marker,
  standing: Standing,
  metrics: PillMetrics,
): Box {
  const width = pillWidth(marker, standing, metrics);
  const left =
    standing.flipped && !standing.collapsed
      ? marker.x + metrics.lead - width
      : marker.x - metrics.lead;
  const top = marker.y - standing.rise - metrics.height / 2;
  return { left, top, right: left + width, bottom: top + metrics.height };
}

function apart(a: Box, b: Box, gap: number): boolean {
  return (
    a.right + gap <= b.left ||
    b.right + gap <= a.left ||
    a.bottom + gap <= b.top ||
    b.bottom + gap <= a.top
  );
}

function labelStandings(metrics: PillMetrics): Standing[] {
  const list: Standing[] = [];
  for (let level = 0; level < metrics.levels; level++) {
    const rise = metrics.rise + level * metrics.step;
    list.push({ rise, flipped: false, collapsed: false });
    list.push({ rise, flipped: true, collapsed: false });
  }
  return list;
}

/** A disc is small, so it is also tried between the levels. */
function discStandings(metrics: PillMetrics): Standing[] {
  const list: Standing[] = [];
  for (let half = 0; half <= 2 * (metrics.levels - 1); half++) {
    const rise = metrics.rise + (half * metrics.step) / 2;
    list.push({ rise, flipped: false, collapsed: true });
  }
  return list;
}

/**
 * Picks a height and a side for every marker so no two label pills overlap.
 * Near markers are placed first and stay low; the ones behind them turn their
 * label to the left, or rise, until they clear.
 *
 * On a crowded plan that runs out of places. Then the number discs are stood
 * first, since a pin whose disc is covered can be neither read nor clicked,
 * and a marker gets its label back only where one still fits.
 */
export function staggerMarkers(
  markers: Marker[],
  metrics: PillMetrics,
): Map<string, Standing> {
  const nearFirst = [...markers].sort(
    (a, b) => b.depth - a.depth || a.id.localeCompare(b.id),
  );
  const boxes = new Map<string, Box>();
  const standings = new Map<string, Standing>();
  /** The first candidate that clears every other marker placed so far. */
  const stand = (marker: Marker, candidates: Standing[]): boolean => {
    const found = candidates.find((candidate) => {
      const box = pillBox(marker, candidate, metrics);
      for (const [id, other] of boxes) {
        if (id !== marker.id && !apart(box, other, metrics.gap)) return false;
      }
      return true;
    });
    if (!found) return false;
    boxes.set(marker.id, pillBox(marker, found, metrics));
    standings.set(marker.id, found);
    return true;
  };

  const labels = labelStandings(metrics);
  if (nearFirst.every((marker) => stand(marker, labels))) return standings;

  boxes.clear();
  const discs = discStandings(metrics);
  for (const marker of nearFirst) {
    // With nothing free the disc stays low, where it adds no height.
    if (!stand(marker, discs)) {
      boxes.set(marker.id, pillBox(marker, discs[0], metrics));
      standings.set(marker.id, discs[0]);
    }
  }
  for (const marker of nearFirst) stand(marker, labels);
  return standings;
}

/**
 * Zoom at which the building fills a stage of the given size, leaving room
 * for the walls and markers that stand above the floor.
 */
export function fitScale(
  footprint: Footprint,
  stageWidth: number,
  stageHeight: number,
): number {
  const span = footprint.width + footprint.height;
  if (span === 0) return 1;
  const k = Math.min(
    (stageWidth - 120) / (span * ISO_X),
    (stageHeight - 100) / (span * ISO_Y),
  );
  return Math.min(Math.max(k, 0.3), 1.25);
}
