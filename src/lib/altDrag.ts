// Whether Alt/Option was held for a Konva drag event.
//
// Konva ends an in-progress drag without a native event in two cases, and the
// resulting `dragend` carries no `evt` even though `KonvaEventObject` types it
// as required:
//   - the dragging node (or an ancestor) is removed or destroyed — e.g. the
//     shape is deleted or the canvas is torn down mid-drag
//     (konva/lib/Node.js `remove()` / `destroy()`: "That `dragend` has no `evt`.")
//   - `draggable` turns false mid-drag — e.g. the tool changes while a shape is
//     being dragged, so `draggable={isSelectMode}` flips (Node `_dragChange()`
//     calls `stopDrag()` with no event)
//
// Reading `event.evt.altKey` directly throws a TypeError in those cases. A
// missing event counts as "Alt not held", so the Option+drag duplicate gesture
// (Alt at start AND at end) falls back to a plain move.
export function isAltHeld(evt: { altKey: boolean } | null | undefined): boolean {
  return evt?.altKey === true;
}
