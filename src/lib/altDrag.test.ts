import { isAltHeld } from "./altDrag";

describe("isAltHeld", () => {
  it("returns true when the native event has altKey set", () => {
    expect(isAltHeld({ altKey: true })).toBe(true);
  });

  it("returns false when the native event has altKey unset", () => {
    expect(isAltHeld({ altKey: false })).toBe(false);
  });

  it("returns false when Konva ends a drag without a native event", () => {
    // Konva fires dragend with no `evt` when the dragging node is destroyed
    // or `draggable` turns false mid-drag.
    expect(isAltHeld(undefined)).toBe(false);
  });

  it("returns false for a null event", () => {
    expect(isAltHeld(null)).toBe(false);
  });
});
