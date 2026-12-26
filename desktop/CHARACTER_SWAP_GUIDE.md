# Replacing Floating Nikki's Character SVG

Floating Nikki's brain, reminders, movement controller, and interaction engine are completely decoupled from the visual character asset.

## Files You Do **NOT** Need to Touch
- `desktop/movementEngine.js` (10 movement states & screen-edge wandering)
- `desktop/personalityEngine.js` (9 personality states & playful accountability)
- `desktop/floating.js` (window lifecycle, presence, dragging, IPC)
- `desktop/main.js` (backend sync, notifications, contextual action handlers)

## How to Swap in Your Custom SVG Character

1. Open `desktop/floating.html`.
2. Replace the `<svg ...>...</svg>` inside `<div id="nikki-body">` with your custom SVG markup (keep the container dimensions roughly `92×92` or scale cleanly with `viewBox`).
3. Ensure your SVG layers/classes respond to the **10 abstract animation states** driven by `CharacterRenderer.setAnimation(anim, facing)`:

| Animation State | CSS Class on `#nikki-body` | When It Triggers |
|---|---|---|
| Idle | *(default)* | Standing calmly / resting |
| Walking | `.char-anim-walk` | Wandering, approaching, entering, exiting |
| Waving | `.char-anim-wave` | Hover greet / curious check-in |
| Talking | `.char-anim-talk` | Active message bubble |
| Thinking | `.char-anim-think` | Replanning / user is stuck |
| Happy | `.char-anim-happy` | Positive response / good mood |
| Annoyed | `.char-anim-annoyed` | Repeated postponement (playful) |
| Concerned | `.char-anim-concerned` | Low mood / tired / missed activity |
| Sleeping | `.char-anim-sleep` | Late night / quiet rest |
| Celebrating | `.char-anim-celebrate` | Task or goal completed |

4. Optional directional flip classes are also applied automatically:
   - `.char-facing-left`
   - `.char-facing-right`
5. Keep `#root.presence-hidden` and `#root.is-dragging` animation-pause rules so CPU stays low while hidden and dragging never fights movement animations.
6. Run `cd desktop; npm test` to verify everything passes, then copy `desktop/floating.html` to `%LOCALAPPDATA%\Programs\Nikki\resources\app\floating.html`.
