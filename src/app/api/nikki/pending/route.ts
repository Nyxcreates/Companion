import { NextRequest, NextResponse } from "next/server";
import { requireAuthenticatedUser, ApiAuthError } from "@/lib/api/requireUser";
import { connectToDatabase } from "@/lib/mongodb";
import { NikkiNudgeModel } from "@/models/NikkiNudge";
import { TimetableReminderModel } from "@/models/TimetableReminder";
import { NotificationModel } from "@/models/Notification";
import { NotificationPreferenceModel } from "@/models/NotificationPreference";
import { UserModel } from "@/models/User";
import { signNudgeActionToken } from "@/lib/nikki/actionToken";
import { resolveUserTimezone } from "@/lib/time/currentTime";

export const runtime = "nodejs";

function inQuietHours(start: string | null | undefined, end: string | null | undefined, timezone: string, now: Date) {
  if (!start || !end) return false;
  try {
    const time = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
    const [hour, minute] = time.split(":").map(Number);
    const [startHour, startMinute] = start.split(":").map(Number);
    const [endHour, endMinute] = end.split(":").map(Number);
    const currentMinutes = hour * 60 + minute;
    const startMinutes = startHour * 60 + startMinute;
    const endMinutes = endHour * 60 + endMinute;
    return startMinutes <= endMinutes
      ? currentMinutes >= startMinutes && currentMinutes < endMinutes
      : currentMinutes >= startMinutes || currentMinutes < endMinutes;
  } catch {
    return false;
  }
}

function categoryEnabled(prefs: { categoriesEnabled?: unknown } | null, category: string) {
  if (!prefs?.categoriesEnabled) return true;
  const categories = prefs.categoriesEnabled as Map<string, boolean> | Record<string, boolean>;
  return categories instanceof Map ? categories.get(category) !== false : categories[category] !== false;
}

/** Owner-authenticated poll-and-claim endpoint used by the Electron main process. */
export async function GET(request: NextRequest) {
  try {
    const user = await requireAuthenticatedUser(request);
    await connectToDatabase();
    const now = new Date();
    await UserModel.updateOne({ firebaseUid: user.uid }, { $set: { desktopNotificationsLastSeenAt: now } });

    const [prefs, profile] = await Promise.all([
      NotificationPreferenceModel.findOne({ firebaseUid: user.uid }).lean(),
      UserModel.findOne({ firebaseUid: user.uid }).select("timezone companionName").lean(),
    ]);
    const timezone = resolveUserTimezone(null, profile?.timezone);
    if (prefs?.proactiveEnabled === false || (prefs?.pausedUntil && new Date(prefs.pausedUntil) > now) || inQuietHours(prefs?.quietHoursStart, prefs?.quietHoursEnd, timezone, now)) {
      return NextResponse.json({ data: null });
    }

    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60_000);
    const oneHourAgo = new Date(now.getTime() - 60 * 60_000);
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60_000);
    const nudgeCooldownCutoff = new Date(now.getTime() - 2 * 60_000);

    // 1. Explicit notifications (never blocked behind proactive nudge cooldowns).
    //    Newest-first so a backlog can never delay fresh alerts by hours.
    //    Contextual alerts expire after 2h; task/deadline reminders stay eligible for 24h.
    const notification = await NotificationModel.findOne({
      firebaseUid: user.uid,
      desktopDeliveredAt: null,
      dismissed: false,
      $or: [
        { snoozedUntil: { $ne: null, $lte: now, $gte: twoHoursAgo } },
        { snoozedUntil: null, createdAt: { $gte: twoHoursAgo } },
        {
          snoozedUntil: null,
          category: { $in: ["task_deadline", "task_reminder", "upcoming_deadline"] },
          createdAt: { $gte: twentyFourHoursAgo },
        },
      ],
    }).sort({ createdAt: -1 }).lean();
    if (notification && categoryEnabled(prefs, notification.category)) {
      const claimed = await NotificationModel.findOneAndUpdate(
        { _id: notification._id, firebaseUid: user.uid, desktopDeliveredAt: null, dismissed: false, $or: [{ snoozedUntil: null }, { snoozedUntil: { $lte: now } }] },
        { $set: { desktopDeliveredAt: now, deliveryStatus: "delivered", deliveryChannel: notification.deliveryChannel || "desktop", deliveredAt: notification.deliveredAt || now } },
        { new: true }
      );
      if (claimed) return NextResponse.json({ data: {
        kind: "notification", id: String(claimed._id), stableKey: notification.snoozedUntil ? `notification:${String(claimed._id)}:snooze:${new Date(notification.snoozedUntil).getTime()}` : `notification:${String(claimed._id)}`,
        title: claimed.title, body: claimed.body, url: claimed.actionUrl || "/dashboard",
        notificationId: String(claimed._id), category: claimed.category,
        scheduledFor: notification.snoozedUntil ? new Date(notification.snoozedUntil).toISOString() : claimed.createdAt.toISOString(),
        createdAt: claimed.createdAt.toISOString(),
        schedulerExecutedAt: claimed.deliveredAt ? new Date(claimed.deliveredAt).toISOString() : now.toISOString(),
        serverReturnedAt: now.toISOString(),
      } });
    }

    // 2. Due timetable reminders (must be within the last 60 minutes so yesterday's reminders don't fire late).
    const reminder = await TimetableReminderModel.findOne({
      firebaseUid: user.uid,
      $or: [
        { status: "pending", triggerAt: { $lte: now, $gte: oneHourAgo } },
        { status: "sent", nudgeAt: { $ne: null, $lte: now, $gte: oneHourAgo } },
        { status: "later", nudgeAt: { $ne: null, $lte: now, $gte: oneHourAgo } },
      ],
    }).sort({ triggerAt: -1 }).lean();
    if (reminder) {
      const category = reminder.itemType === "commitment" ? "commitment_reminder" : "timetable_reminder";
      if (categoryEnabled(prefs, category)) {
        const isInitial = reminder.status === "pending";
        const willUseFollowup = reminder.nudgesSent + (reminder.status === "pending" ? 0 : 1) < Math.max(0, reminder.maxNudges - reminder.userDismissedCount);
        const nextNudgeAt = willUseFollowup ? new Date(now.getTime() + 15 * 60_000) : null;
        const claimed = isInitial
          ? await TimetableReminderModel.findOneAndUpdate(
              { _id: reminder._id, firebaseUid: user.uid, status: "pending", triggerAt: { $lte: now, $gte: oneHourAgo } },
              { $set: { status: "sent", initialSentAt: now, nudgeAt: nextNudgeAt, deliveryChannel: "desktop", skipReason: null } },
              { new: true }
            )
          : await TimetableReminderModel.findOneAndUpdate(
              { _id: reminder._id, firebaseUid: user.uid, status: reminder.status, nudgeAt: { $lte: now, $gte: oneHourAgo } },
              { $set: { status: "sent", nudgeAt: nextNudgeAt, lastNudgeAt: now, deliveryChannel: "desktop", skipReason: null }, $inc: { nudgesSent: 1 } },
              { new: true }
            );
        if (claimed) {
          const stableKey = `${claimed.uniqueKey}:desktop:${isInitial ? "start" : `followup-${claimed.nudgesSent}`}`;
          const name = profile?.companionName || "Nikki";
          return NextResponse.json({ data: {
            kind: "timetable", id: String(claimed._id), stableKey, trigger: "timetable_reminder",
            title: `${name} ✨`, body: isInitial ? `Time for “${claimed.itemTitle}”. Ready to get started?` : `“${claimed.itemTitle}” is ready when you are.`,
            url: "/plan?tab=schedule", reminderId: String(claimed._id), uniqueKey: claimed.uniqueKey,
            scheduledFor: isInitial ? new Date(reminder.triggerAt).toISOString() : (reminder.nudgeAt ? new Date(reminder.nudgeAt).toISOString() : now.toISOString()),
            createdAt: claimed.createdAt ? new Date(claimed.createdAt).toISOString() : now.toISOString(),
            schedulerExecutedAt: now.toISOString(),
            serverReturnedAt: now.toISOString(),
          } });
        }
      }
    }

    // 3. Proactive Nikki nudges (expire after 2h so yesterday's bedtime/sleep nudge never fires today).
    const recentNudge = await NikkiNudgeModel.findOne({
      firebaseUid: user.uid,
      "metadata.desktopDeliveredAt": { $gte: nudgeCooldownCutoff },
    }).select("_id").lean();
    if (recentNudge) return NextResponse.json({ data: null });

    const nudge = await NikkiNudgeModel.findOne({
      firebaseUid: user.uid,
      $or: [
        { status: "created", createdAt: { $gte: twoHoursAgo } },
        { status: "snoozed", snoozedUntil: { $lte: now, $gte: twoHoursAgo } },
        { status: "delivered", deliveredAt: { $gte: twoHoursAgo }, "metadata.deliveryChannel": "push", "metadata.desktopDeliveredAt": { $exists: false } },
      ],
    }).sort({ createdAt: -1 }).lean();
    if (nudge && categoryEnabled(prefs, "nikki_supportive")) {
      const claimed = await NikkiNudgeModel.findOneAndUpdate(
        {
          _id: nudge._id,
          firebaseUid: user.uid,
          status: nudge.status,
          ...(nudge.status === "snoozed" ? { snoozedUntil: { $lte: now, $gte: twoHoursAgo } } : {}),
          ...(nudge.status === "delivered" ? { "metadata.desktopDeliveredAt": { $exists: false } } : {}),
        },
        { $set: { status: "delivered", deliveredAt: nudge.deliveredAt || now, snoozedUntil: null, "metadata.deliveryChannel": nudge.metadata?.deliveryChannel || "desktop", "metadata.desktopDeliveredAt": now, "metadata.deliverySkipReason": null } },
        { new: true }
      );
      if (claimed) {
        const id = String(claimed._id);
        return NextResponse.json({ data: {
          kind: "nudge", id, stableKey: nudge.status === "snoozed" ? `${claimed.idempotencyKey}:snooze:${nudge.snoozedUntil?.getTime() || now.getTime()}` : claimed.idempotencyKey, trigger: claimed.trigger,
          title: profile?.companionName || "Nikki", body: claimed.message, url: `/?openNikki=${id}`,
          doneToken: signNudgeActionToken({ uid: user.uid, nudgeId: id, trigger: claimed.trigger, action: "done" }),
          snoozeToken: signNudgeActionToken({ uid: user.uid, nudgeId: id, trigger: claimed.trigger, action: "snooze", minutes: 15 }),
          metadata: claimed.metadata || {},
          scheduledFor: nudge.status === "snoozed" && nudge.snoozedUntil ? new Date(nudge.snoozedUntil).toISOString() : claimed.createdAt.toISOString(),
          createdAt: claimed.createdAt.toISOString(),
          schedulerExecutedAt: claimed.deliveredAt ? new Date(claimed.deliveredAt).toISOString() : now.toISOString(),
          serverReturnedAt: now.toISOString(),
        } });
      }
    }

    return NextResponse.json({ data: null });
  } catch (error) {
    if (error instanceof ApiAuthError) return NextResponse.json({ error: { message: error.message, code: error.code } }, { status: error.status });
    console.error("[Companion Desktop Notifications] Poll failed:", error instanceof Error ? error.message : "unknown error");
    return NextResponse.json({ error: { message: "Unable to fetch pending notifications.", code: "INTERNAL_ERROR" } }, { status: 500 });
  }
}
