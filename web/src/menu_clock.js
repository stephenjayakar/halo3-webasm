// Time input for the staged GUI clips. A single application frame loop owns
// both screens. No animation callbacks survive after the owning screen closes.
export class MenuClock {
  constructor() {
    this.motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.animating = false;
    this.openedAt = null;
  }

  open() {
    this.openedAt = performance.now();
    this.focusAt = this.openedAt;
    this.focus = null;
    this.previous = -1;
    this.arrows = {};
  }

  arrow(delta) {
    this.arrows[delta < 0 ? "prev" : "next"] = performance.now();
  }

  sample(focus) {
    if (this.openedAt == null) this.open();
    if (this.motion.matches) return {};
    const now = performance.now();
    if (focus !== this.focus) {
      this.previous = this.focus ?? -1;
      this.focus = focus;
      this.focusAt = now;
    }
    const state = {
      animate:true, transition:"in", transitionElapsedMs:now-this.openedAt,
      focusElapsedMs:now-this.focusAt, prevFocusedIndex:this.previous, prevFocusedSlot:this.previous,
    };
    if (this.previous>=0) state.focusLostElapsedMs=now-this.focusAt;
    if (this.arrows.prev!=null) state.prevArrowElapsedMs=now-this.arrows.prev;
    if (this.arrows.next!=null) state.nextArrowElapsedMs=now-this.arrows.next;
    return state;
  }

  update(element, state, layout) {
    this.animating=Boolean(layout.animating);
    const opening=state.transitionElapsedMs < layout.transitionDurationMs;
    const status=opening ? "entering" : "ready";
    if (element.dataset.transition!==status) element.dataset.transition=status;
  }
}
