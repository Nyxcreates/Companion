/**
 * Companion Desktop — Nikki Personality & Behaviour Engine (Phase 2)
 *
 * Independent character behaviour layer sitting alongside MovementEngine.
 * Uses deterministic rules for routine initiative, playful accountability,
 * postponement tracking, and boundary respect — WITHOUT creating another AI
 * agent or calling Gemini continuously.
 *
 * Note: These are simulated character expressions, not claims of genuine emotion.
 */

const PERSONALITY_STATES = Object.freeze({
  CURIOUS: "curious",
  HAPPY: "happy",
  PLAYFULLY_ANNOYED: "playfully_annoyed",
  CONCERNED: "concerned",
  EXCITED: "excited",
  SLEEPY: "sleepy",
  PROUD: "proud",
  THINKING: "thinking",
  CALM: "calm",
});

const STATE_EXPRESSIONS = Object.freeze({
  [PERSONALITY_STATES.CURIOUS]: { pose: "curious", anim: "wave", movementHint: "approach" },
  [PERSONALITY_STATES.HAPPY]: { pose: "happy", anim: "celebrate", movementHint: "wander" },
  [PERSONALITY_STATES.PLAYFULLY_ANNOYED]: { pose: "concerned", anim: "react", movementHint: "approach" },
  [PERSONALITY_STATES.CONCERNED]: { pose: "concerned", anim: "react", movementHint: "approach" },
  [PERSONALITY_STATES.EXCITED]: { pose: "celebrate", anim: "celebrate", movementHint: "approach" },
  [PERSONALITY_STATES.SLEEPY]: { pose: "sleepy", anim: "sleep", movementHint: "rest" },
  [PERSONALITY_STATES.PROUD]: { pose: "happy", anim: "celebrate", movementHint: "approach" },
  [PERSONALITY_STATES.THINKING]: { pose: "think", anim: "react", movementHint: "idle" },
  [PERSONALITY_STATES.CALM]: { pose: "idle", anim: "idle", movementHint: "rest" },
});

const DEFAULT_MAX_FOLLOW_UPS = 3;
const DEFAULT_COOLDOWN_MS = 25 * 60_000;
const DEFAULT_STOP_SPACE_MS = 60 * 60_000;

class PersonalityEngine {
  /**
   * @param {object} [options]
   * @param {object} [options.store] optional electron-store-like get/set adapter
   * @param {number} [options.maxFollowUps]
   * @param {number} [options.cooldownMs]
   * @param {number} [options.stopSpaceMs]
   * @param {() => number} [options.nowFn]
   */
  constructor(options = {}) {
    this.store = options.store || null;
    this.maxFollowUps = options.maxFollowUps ?? DEFAULT_MAX_FOLLOW_UPS;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.stopSpaceMs = options.stopSpaceMs ?? DEFAULT_STOP_SPACE_MS;
    this.nowFn = options.nowFn || (() => Date.now());

    this.postpones = this._load("postpones", {});
    this.lastTopic = this._load("lastTopic", null);
    this.lastMessage = this._load("lastMessage", null);
    this.lastInteractionAt = this._load("lastInteractionAt", 0);
    this.stoppedUntil = this._load("stoppedUntil", 0);
    this.currentState = PERSONALITY_STATES.CALM;
  }

  _load(key, fallback) {
    try {
      return this.store ? (this.store.get(key, fallback) ?? fallback) : fallback;
    } catch {
      return fallback;
    }
  }

  _save(key, value) {
    try {
      if (this.store) this.store.set(key, value);
    } catch {}
  }

  _recordState(personalityState, topic, message) {
    const valid = STATE_EXPRESSIONS[personalityState] ? personalityState : PERSONALITY_STATES.CALM;
    this.currentState = valid;
    if (topic) {
      this.lastTopic = topic;
      this._save("lastTopic", topic);
    }
    if (message) {
      this.lastMessage = message;
      this._save("lastMessage", message);
    }
    this.lastInteractionAt = this.nowFn();
    this._save("lastInteractionAt", this.lastInteractionAt);
    return {
      personalityState: valid,
      ...STATE_EXPRESSIONS[valid],
      message,
      topic: topic || this.lastTopic || "general",
    };
  }

  isRespectingSpace() {
    return this.nowFn() < this.stoppedUntil;
  }

  isInCooldown() {
    return this.nowFn() - this.lastInteractionAt < this.cooldownMs;
  }

  getPostponeCount(topicKey) {
    if (!topicKey) return 0;
    return Number(this.postpones[topicKey]?.count || 0);
  }

  /**
   * Playful accountability message generator for a task/goal reminder.
   * Escalates gently from curious -> calm -> playfully annoyed with zero shaming.
   */
  buildAccountabilityLine(topicKey, label) {
    const name = label || "that task";
    const count = this.getPostponeCount(topicKey);
    if (count >= this.maxFollowUps) {
      return null; // respect follow-up limit
    }
    if (count === 0) {
      return this._recordState(
        PERSONALITY_STATES.CURIOUS,
        topicKey,
        `Shall we spend 15 minutes working on ${name}?`
      );
    }
    if (count === 1) {
      return this._recordState(
        PERSONALITY_STATES.CALM,
        topicKey,
        `Alright, but I'm coming back for you later.`
      );
    }
    return this._recordState(
      PERSONALITY_STATES.PLAYFULLY_ANNOYED,
      topicKey,
      `AHEM. ${name} isn't going to build itself, you know! Are you tired, stuck somewhere, or just not in the mood?`
    );
  }

  /**
   * Adapt Nikki's reaction to the user's explicit response.
   * Supports: snooze | done | tired | stuck | not_in_mood | dismiss | stop
   */
  reactToResponse(responseType, context = {}) {
    const topicKey = context.topicKey || this.lastTopic || "general";
    const label = context.label || "that";
    const type = String(responseType || "").toLowerCase();

    if (type === "stop") {
      this.stoppedUntil = this.nowFn() + this.stopSpaceMs;
      this._save("stoppedUntil", this.stoppedUntil);
      return this._recordState(
        PERSONALITY_STATES.CALM,
        topicKey,
        `Got it — I'll give you quiet space. Tap me whenever you want me back.`
      );
    }

    if (type === "dismiss") {
      return this._recordState(
        PERSONALITY_STATES.CALM,
        topicKey,
        `Okay, letting that one go for now.`
      );
    }

    if (type === "snooze") {
      const prev = this.postpones[topicKey]?.count || 0;
      const nextCount = prev + 1;
      this.postpones[topicKey] = { count: nextCount, updatedAt: this.nowFn() };
      this._save("postpones", this.postpones);
      if (nextCount >= 2) {
        return this._recordState(
          PERSONALITY_STATES.PLAYFULLY_ANNOYED,
          topicKey,
          `AHEM. ${label} isn't going to finish itself! Are you tired, stuck somewhere, or just not in the mood?`
        );
      }
      return this._recordState(
        PERSONALITY_STATES.CURIOUS,
        topicKey,
        `Alright, but I'm coming back for you later.`
      );
    }

    if (type === "done") {
      if (this.postpones[topicKey]) {
        delete this.postpones[topicKey];
        this._save("postpones", this.postpones);
      }
      return this._recordState(
        PERSONALITY_STATES.PROUD,
        topicKey,
        `Look at you go! Nice work finishing ${label}.`
      );
    }

    if (type === "tired") {
      return this._recordState(
        PERSONALITY_STATES.CONCERNED,
        topicKey,
        `Fair enough. Want a short break, or should we lighten the rest of today?`
      );
    }

    if (type === "stuck") {
      return this._recordState(
        PERSONALITY_STATES.THINKING,
        topicKey,
        `No worries — want to shrink ${label} into one tiny 5-minute step together?`
      );
    }

    if (type === "not_in_mood") {
      return this._recordState(
        PERSONALITY_STATES.CALM,
        topicKey,
        `Totally okay. Want to swap to something lighter or move it to tomorrow?`
      );
    }

    return this._recordState(
      PERSONALITY_STATES.CURIOUS,
      topicKey,
      `Got it — tell me what feels realistic right now.`
    );
  }

  /**
   * Deterministic independent initiative (works even with zero notifications).
   * Returns null when respecting space, in cooldown, or suppressed by DND/focus.
   */
  evaluateInitiative(ctx = {}) {
    if (ctx.dnd || ctx.paused || ctx.focusActive || ctx.inMeeting) return null;
    if (this.isRespectingSpace()) return null;
    if (!ctx.ignoreCooldown && this.isInCooldown()) return null;

    const hour = typeof ctx.localHour === "number" ? ctx.localHour : new Date(this.nowFn()).getHours();

    // 1. Celebrations (task / goal completion)
    if (ctx.taskJustCompleted) {
      return this._recordState(
        PERSONALITY_STATES.PROUD,
        "celebration",
        `You actually finished it! Proud of that progress.`
      );
    }
    if (ctx.goalProgressMade) {
      return this._recordState(
        PERSONALITY_STATES.EXCITED,
        "goal_progress",
        `That's real momentum on ${ctx.goalTitle || "your goal"}! How are you feeling about it?`
      );
    }

    // 2. Low mood — gentle, supportive check-in
    if (ctx.lowMood) {
      return this._recordState(
        PERSONALITY_STATES.CONCERNED,
        "mood_support",
        `Today sounds a bit heavy. Want to talk, or keep things super light?`
      );
    }

    // 3. Late-night activity (22:00 - 03:59)
    if ((hour >= 22 || hour < 4) && ctx.isActiveLateNight) {
      return this._recordState(
        PERSONALITY_STATES.SLEEPY,
        "late_night",
        `Still up working? Is this urgent, or can we continue tomorrow?`
      );
    }

    // 4. Missed schedule item
    if (ctx.missedItemTitle) {
      const line = `Looks like ${ctx.missedItemTitle} slipped past. Want to adjust the rest of your day?`;
      return this._recordState(PERSONALITY_STATES.THINKING, `missed:${ctx.missedItemTitle}`, line);
    }

    // 5. Missing timetable
    if (ctx.hasScheduleToday === false && hour >= 7 && hour <= 20) {
      const line = `We haven't planned today yet. What's the one thing you'd like to get done?`;
      if (this.lastMessage !== line) {
        return this._recordState(PERSONALITY_STATES.CURIOUS, "no_timetable", line);
      }
      return this._recordState(
        PERSONALITY_STATES.CALM,
        "no_timetable",
        `Whenever you're ready, we can sketch a super light plan for today.`
      );
    }

    // 6. Meal check around lunch / dinner
    if (ctx.needsMealCheck && (hour === 13 || hour === 14 || hour === 20 || hour === 21)) {
      return this._recordState(
        PERSONALITY_STATES.CURIOUS,
        "meal_check",
        `Quick check — have you eaten something decent yet?`
      );
    }

    // 7. Neglected goal during free time
    if (ctx.hasFreeTime && ctx.neglectedGoalTitle) {
      return this._recordState(
        PERSONALITY_STATES.CURIOUS,
        `goal:${ctx.neglectedGoalTitle}`,
        `You have a little breathing room. Want 10 minutes on ${ctx.neglectedGoalTitle}?`
      );
    }

    // 8. Occasional natural playful check-in
    const candidates = [
      { state: PERSONALITY_STATES.CURIOUS, topic: "checkin_doing", msg: `Hey! What are you up to right now?` },
      { state: PERSONALITY_STATES.HAPPY, topic: "checkin_feeling", msg: `How are you feeling so far today?` },
      { state: PERSONALITY_STATES.CURIOUS, topic: "checkin_help", msg: `Need a tiny nudge, or are you cruising along?` },
    ];
    const pick = candidates.find((c) => c.msg !== this.lastMessage) || candidates[0];
    return this._recordState(pick.state, pick.topic, pick.msg);
  }
}

module.exports = {
  PersonalityEngine,
  PERSONALITY_STATES,
  STATE_EXPRESSIONS,
};
