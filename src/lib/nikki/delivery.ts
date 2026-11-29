type NudgeToken = { uid: string; nudgeId: string; trigger: string; action: "done" | "snooze"; minutes?: number };
type Sender = (uid: string, options: {
  title: string; body: string; url: string; category: "nikki_supportive"; tag: string;
  userTimezone: string; actions: Array<{ action: string; title: string }>;
  data: { nudgeId: string; doneToken: string; snoozeToken: string };
}) => Promise<{ success: boolean; sentCount: number; reason?: string }>;
type TokenSigner = (payload: NudgeToken) => string;

export async function deliverNudgePush(args: {
  uid: string;
  nudgeId: string;
  message: string;
  companionName: string;
  timezone: string;
  trigger: string;
  idempotencyKey: string;
  send: Sender;
  sign: TokenSigner;
}) {
  return args.send(args.uid, {
    title: args.companionName || "Nikki",
    body: args.message,
    url: `/?openNikki=${args.nudgeId}`,
    category: "nikki_supportive",
    tag: `nikki-nudge-${args.idempotencyKey}`,
    userTimezone: args.timezone || "UTC",
    actions: [{ action: "done", title: "Done" }, { action: "snooze", title: "Snooze 15 min" }],
    data: {
      nudgeId: args.nudgeId,
      doneToken: args.sign({ uid: args.uid, nudgeId: args.nudgeId, trigger: args.trigger, action: "done" }),
      snoozeToken: args.sign({ uid: args.uid, nudgeId: args.nudgeId, trigger: args.trigger, action: "snooze", minutes: 15 }),
    },
  });
}
