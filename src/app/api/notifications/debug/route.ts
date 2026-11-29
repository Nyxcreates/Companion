import { NextRequest, NextResponse } from "next/server";
import { requireAuthenticatedUser, ApiAuthError } from "@/lib/api/requireUser";
import { connectToDatabase } from "@/lib/mongodb";
import { PushSubscriptionModel } from "@/models/PushSubscription";
import { NikkiNudgeModel } from "@/models/NikkiNudge";
import { TimetableReminderModel } from "@/models/TimetableReminder";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  try {
    const user = await requireAuthenticatedUser(request);
    await connectToDatabase();
    const [activeSubscriptions, nudges, reminders, nextDueReminder] = await Promise.all([
      PushSubscriptionModel.countDocuments({ firebaseUid: user.uid }),
      NikkiNudgeModel.find({ firebaseUid: user.uid }).sort({ createdAt: -1 }).limit(10).lean(),
      TimetableReminderModel.find({ firebaseUid: user.uid }).sort({ updatedAt: -1 }).limit(10).lean(),
      TimetableReminderModel.findOne({ firebaseUid: user.uid, status: { $in: ["pending", "sent", "later"] }, $or: [{ triggerAt: { $gte: new Date() } }, { nudgeAt: { $gte: new Date() } }] }).sort({ triggerAt: 1, nudgeAt: 1 }).lean(),
    ]);
    return NextResponse.json({ data: {
      activeSubscriptions,
      nudges: nudges.map((n) => ({ id: String(n._id), trigger: n.trigger, status: n.status, skipReason: (n.metadata as Record<string, unknown> | undefined)?.deliverySkipReason || null, createdAt: n.createdAt })),
      reminders: reminders.map((r) => ({ id: String(r._id), itemTitle: r.itemTitle, status: r.status, skipReason: r.skipReason || null, triggerAt: r.triggerAt, nudgeAt: r.nudgeAt, updatedAt: r.updatedAt })),
      nextDueReminder: nextDueReminder ? { id: String(nextDueReminder._id), itemTitle: nextDueReminder.itemTitle, status: nextDueReminder.status, triggerAt: nextDueReminder.triggerAt, nudgeAt: nextDueReminder.nudgeAt } : null,
    } });
  } catch (error) {
    if (error instanceof ApiAuthError) return NextResponse.json({ error: { message: error.message, code: error.code } }, { status: error.status });
    return NextResponse.json({ error: { message: "Unable to load notification diagnostics.", code: "INTERNAL_ERROR" } }, { status: 500 });
  }
}
