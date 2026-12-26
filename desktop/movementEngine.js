/**
 * Companion Desktop — Character Movement Engine
 *
 * Pure, window-agnostic state machine that drives autonomous desktop movement
 * for Floating Nikki while staying 100% decoupled from the visual SVG asset.
 *
 * Movement states:
 *   IDLE, WANDERING, WALKING, APPROACHING, RESTING,
 *   INTERACTING, DRAGGING, ENTERING, EXITING, HIDDEN
 *
 * Abstract character animation interface (for future custom SVG assets):
 *   idle | walk | wave | sit | sleep | react | celebrate
 *
 * Performance:
 *   - Uses a single step interval (~30 FPS) ONLY while actively moving.
 *   - Zero active animation timers while IDLE, RESTING, INTERACTING, DRAGGING, or HIDDEN.
 *   - Calls setPosition(x, y) only (never setBounds) to avoid Windows DPI inflation.
 *   - Emits IPC state updates strictly on state transitions (never per frame).
 */

const MOVEMENT_STATES = Object.freeze({
  IDLE: "IDLE",
  WANDERING: "WANDERING",
  WALKING: "WALKING",
  APPROACHING: "APPROACHING",
  RESTING: "RESTING",
  INTERACTING: "INTERACTING",
  DRAGGING: "DRAGGING",
  ENTERING: "ENTERING",
  EXITING: "EXITING",
  HIDDEN: "HIDDEN",
});

const CHARACTER_ANIMS = Object.freeze({
  [MOVEMENT_STATES.IDLE]: "idle",
  [MOVEMENT_STATES.WANDERING]: "walk",
  [MOVEMENT_STATES.WALKING]: "walk",
  [MOVEMENT_STATES.APPROACHING]: "wave",
  [MOVEMENT_STATES.RESTING]: "sit",
  [MOVEMENT_STATES.INTERACTING]: "react",
  [MOVEMENT_STATES.DRAGGING]: "react",
  [MOVEMENT_STATES.ENTERING]: "walk",
  [MOVEMENT_STATES.EXITING]: "walk",
  [MOVEMENT_STATES.HIDDEN]: "sleep",
});

const STEP_INTERVAL_MS = 33; // ~30 FPS only while moving
const MIN_PAUSE_MS = 18_000; // calm pause between autonomous movements
const MAX_PAUSE_MS = 36_000;
const REST_DURATION_MS = 25_000;
const EDGE_MARGIN = 12;

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

class MovementEngine {
  /**
   * @param {object} options
   * @param {() => { x: number, y: number } | null} options.getPosition
   * @param {(x: number, y: number) => void} options.setPosition
   * @param {() => { width: number, height: number }} options.getSize
   * @param {(pt: { x: number, y: number }) => { x: number, y: number, width: number, height: number }} options.getWorkArea
   * @param {(payload: { movementState: string, anim: string, facing: "left" | "right" }) => void} [options.onStateChange]
   * @param {number} [options.minPauseMs]
   * @param {number} [options.maxPauseMs]
   * @param {number} [options.stepMs]
   * @param {() => number} [options.randomFn]
   */
  constructor(options) {
    this.getPosition = options.getPosition;
    this.setPosition = options.setPosition;
    this.getSize = options.getSize;
    this.getWorkArea = options.getWorkArea;
    this.onStateChange = options.onStateChange || (() => {});
    this.minPauseMs = options.minPauseMs ?? MIN_PAUSE_MS;
    this.maxPauseMs = options.maxPauseMs ?? MAX_PAUSE_MS;
    this.stepMs = options.stepMs ?? STEP_INTERVAL_MS;
    this.randomFn = options.randomFn || Math.random;

    this.state = MOVEMENT_STATES.HIDDEN;
    this.facing = "left";
    this.blocked = true;
    this.isDragging = false;
    this.isInteracting = false;
    this.destroyed = false;

    this._moveTimer = null;
    this._scheduleTimer = null;
    this._moveStart = null;
    this._moveTarget = null;
    this._moveStartAt = 0;
    this._moveDurationMs = 0;
    this._moveFinishState = MOVEMENT_STATES.IDLE;
    this._wandersSinceRest = 0;
  }

  getAnimation() {
    return CHARACTER_ANIMS[this.state] || "idle";
  }

  getSnapshot() {
    return {
      movementState: this.state,
      anim: this.getAnimation(),
      facing: this.facing,
    };
  }

  _setState(nextState) {
    if (this.destroyed || this.state === nextState) return;
    this.state = nextState;
    this.onStateChange(this.getSnapshot());
  }

  _clearMoveTimer() {
    if (this._moveTimer) {
      clearInterval(this._moveTimer);
      this._moveTimer = null;
    }
    this._moveStart = null;
    this._moveTarget = null;
  }

  _clearScheduleTimer() {
    if (this._scheduleTimer) {
      clearTimeout(this._scheduleTimer);
      this._scheduleTimer = null;
    }
  }

  _canWander() {
    return !this.destroyed && !this.blocked && !this.isDragging && !this.isInteracting;
  }

  _clampToWorkArea(x, y) {
    const size = this.getSize();
    const wa = this.getWorkArea({
      x: x + Math.round(size.width / 2),
      y: y + Math.round(size.height / 2),
    });
    if (!wa) return { x: Math.round(x), y: Math.round(y) };
    const minX = wa.x + EDGE_MARGIN;
    const minY = wa.y + EDGE_MARGIN;
    const maxX = Math.max(minX, wa.x + wa.width - size.width - EDGE_MARGIN);
    const maxY = Math.max(minY, wa.y + wa.height - size.height - EDGE_MARGIN);
    return {
      x: Math.round(clamp(x, minX, maxX)),
      y: Math.round(clamp(y, minY, maxY)),
    };
  }

  _startMove(targetX, targetY, moveState, finishState, durationMs) {
    if (this.destroyed || this.blocked || this.isDragging || this.isInteracting) return false;
    const cur = this.getPosition();
    if (!cur) return false;
    const target = this._clampToWorkArea(targetX, targetY);
    const dx = target.x - cur.x;
    const dy = target.y - cur.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) {
      this._clearMoveTimer();
      this._setState(finishState);
      this._scheduleNext(finishState === MOVEMENT_STATES.RESTING ? REST_DURATION_MS : undefined);
      return true;
    }

    this._clearScheduleTimer();
    this._clearMoveTimer();

    if (Math.abs(dx) >= 2) {
      this.facing = dx < 0 ? "left" : "right";
    }

    this._moveStart = { x: cur.x, y: cur.y };
    this._moveTarget = target;
    this._moveStartAt = Date.now();
    this._moveDurationMs = Math.max(300, durationMs || Math.min(2600, Math.round(dist * 6)));
    this._moveFinishState = finishState;
    this._setState(moveState);

    this._moveTimer = setInterval(() => this._stepMove(), this.stepMs);
    this._moveTimer.unref?.();
    return true;
  }

  _stepMove() {
    if (this.destroyed || this.blocked || this.isDragging || this.isInteracting || !this._moveStart || !this._moveTarget) {
      this._clearMoveTimer();
      return;
    }
    const elapsed = Date.now() - this._moveStartAt;
    const progress = clamp(elapsed / this._moveDurationMs, 0, 1);
    const eased = easeInOutCubic(progress);
    const x = Math.round(this._moveStart.x + (this._moveTarget.x - this._moveStart.x) * eased);
    const y = Math.round(this._moveStart.y + (this._moveTarget.y - this._moveStart.y) * eased);
    this.setPosition(x, y);

    if (progress >= 1) {
      const doneState = this._moveFinishState;
      this._clearMoveTimer();
      this._setState(doneState);
      this._scheduleNext(doneState === MOVEMENT_STATES.RESTING ? REST_DURATION_MS : undefined);
    }
  }

  _scheduleNext(customDelayMs) {
    this._clearScheduleTimer();
    if (!this._canWander()) return;
    const span = Math.max(0, this.maxPauseMs - this.minPauseMs);
    const delay =
      typeof customDelayMs === "number"
        ? customDelayMs
        : Math.round(this.minPauseMs + this.randomFn() * span);
    this._scheduleTimer = setTimeout(() => {
      this._scheduleTimer = null;
      if (!this._canWander()) return;
      if (this._wandersSinceRest >= 2) {
        this._wandersSinceRest = 0;
        this.restAtEdge();
      } else {
        this._wandersSinceRest += 1;
        this.wanderOnce();
      }
    }, delay);
    this._scheduleTimer.unref?.();
  }

  /** Enable/disable autonomous movement (main window open, DND, focus, fullscreen, hidden). */
  setBlocked(blocked) {
    const next = Boolean(blocked);
    if (this.blocked === next) return;
    this.blocked = next;
    if (next) {
      this._clearMoveTimer();
      this._clearScheduleTimer();
      if (!this.isDragging) {
        this._setState(MOVEMENT_STATES.HIDDEN);
      }
    } else if (!this.isDragging && !this.isInteracting) {
      this._setState(MOVEMENT_STATES.IDLE);
      this._scheduleNext();
    }
  }

  /** Coordinate with Phase 3 presence controller without overriding dragging. */
  setPresenceState(presenceState) {
    if (this.destroyed || this.isDragging) return;
    if (presenceState === "ENTERING") {
      this._clearMoveTimer();
      this._clearScheduleTimer();
      this._setState(MOVEMENT_STATES.ENTERING);
    } else if (presenceState === "EXITING") {
      this._clearMoveTimer();
      this._clearScheduleTimer();
      this._setState(MOVEMENT_STATES.EXITING);
    } else if (presenceState === "IDLE_HIDDEN" || presenceState === "SNOOZED" || presenceState === "DND") {
      this._clearMoveTimer();
      this._clearScheduleTimer();
      this._setState(MOVEMENT_STATES.HIDDEN);
    } else if (presenceState === "VISIBLE" && !this.blocked && !this.isInteracting) {
      this._setState(MOVEMENT_STATES.IDLE);
      this._scheduleNext();
    }
  }

  beginDrag() {
    this.isDragging = true;
    this._clearMoveTimer();
    this._clearScheduleTimer();
    this._setState(MOVEMENT_STATES.DRAGGING);
  }

  endDrag() {
    this.isDragging = false;
    if (this.destroyed) return;
    if (this.blocked) {
      this._setState(MOVEMENT_STATES.HIDDEN);
    } else if (this.isInteracting) {
      this._setState(MOVEMENT_STATES.INTERACTING);
    } else {
      this._setState(MOVEMENT_STATES.IDLE);
      this._scheduleNext();
    }
  }

  setInteracting(active) {
    const next = Boolean(active);
    if (this.isInteracting === next) return;
    this.isInteracting = next;
    if (this.isDragging) return;
    if (next) {
      this._clearMoveTimer();
      this._clearScheduleTimer();
      this._setState(MOVEMENT_STATES.INTERACTING);
    } else if (!this.blocked) {
      this._setState(MOVEMENT_STATES.IDLE);
      this._scheduleNext();
    }
  }

  /** Perform a calm, short autonomous wander inside the current monitor workArea. */
  wanderOnce() {
    if (!this._canWander()) return false;
    const cur = this.getPosition();
    if (!cur) return false;
    const size = this.getSize();
    const wa = this.getWorkArea({
      x: cur.x + Math.round(size.width / 2),
      y: cur.y + Math.round(size.height / 2),
    });
    if (!wa) return false;
    const offsetX = Math.round((this.randomFn() - 0.5) * 320);
    const offsetY = Math.round((this.randomFn() - 0.5) * 140);
    return this._startMove(
      cur.x + offsetX,
      cur.y + offsetY,
      MOVEMENT_STATES.WANDERING,
      MOVEMENT_STATES.IDLE
    );
  }

  /** Smoothly walk to a specific target coordinate inside the monitor workArea. */
  walkTo(x, y, durationMs) {
    return this._startMove(x, y, MOVEMENT_STATES.WALKING, MOVEMENT_STATES.IDLE, durationMs);
  }

  /** Approach a comfortable conversational spot near the bottom-right or specified edge. */
  approach(target) {
    if (!this._canWander()) return false;
    const cur = this.getPosition();
    if (!cur) return false;
    const size = this.getSize();
    const wa = this.getWorkArea({
      x: cur.x + Math.round(size.width / 2),
      y: cur.y + Math.round(size.height / 2),
    });
    if (!wa) return false;
    const tx = typeof target?.x === "number" ? target.x : wa.x + wa.width - size.width - 36;
    const ty = typeof target?.y === "number" ? target.y : wa.y + wa.height - size.height - 48;
    return this._startMove(tx, ty, MOVEMENT_STATES.APPROACHING, MOVEMENT_STATES.IDLE, 1200);
  }

  /** Glide to the nearest screen edge and sit/rest there calmly. */
  restAtEdge() {
    if (!this._canWander()) return false;
    const cur = this.getPosition();
    if (!cur) return false;
    const size = this.getSize();
    const wa = this.getWorkArea({
      x: cur.x + Math.round(size.width / 2),
      y: cur.y + Math.round(size.height / 2),
    });
    if (!wa) return false;
    const distLeft = Math.abs(cur.x - wa.x);
    const distRight = Math.abs(wa.x + wa.width - (cur.x + size.width));
    const targetX =
      distLeft < distRight
        ? wa.x + EDGE_MARGIN
        : wa.x + wa.width - size.width - EDGE_MARGIN;
    return this._startMove(targetX, cur.y, MOVEMENT_STATES.WALKING, MOVEMENT_STATES.RESTING, 1400);
  }

  destroy() {
    this.destroyed = true;
    this._clearMoveTimer();
    this._clearScheduleTimer();
    this.state = MOVEMENT_STATES.HIDDEN;
  }
}

module.exports = {
  MovementEngine,
  MOVEMENT_STATES,
  CHARACTER_ANIMS,
};
