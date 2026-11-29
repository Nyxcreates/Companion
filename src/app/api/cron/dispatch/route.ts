import { NextRequest, NextResponse } from "next/server";
import { verifyCronAuth } from "@/lib/api/verifyCronAuth";
import { dispatchDueTimetableReminders } from "@/services/timetableReminderService";
import { dispatchDueBreaks } from "@/services/breakSessionService";
import { PushSubscriptionModel } from "@/models/PushSubscription";
import { UserModel } from "@/models/User";
import { evaluateProactiveContext } from "@/services/notificationService";
import { resolveUserTimezone } from "@/lib/time/currentTime";

export const runtime = "nodejs";

/**
 * Background Cron Job: Timetable Push Dispatcher.
 *
 * Finds due timetable reminders and 15-minute follow-up nudges,
 * and sends web push notifications even when the app is closed.
 *
 * Protected by CRON_SECRET via:
 *   - Header: Authorization: Bearer <CRON_SECRET>
 *   - Query: ?key=<CRON_SECRET>
 */
export async function GET(request: NextRequest) {
  try {
    if (!verifyCronAuth(request)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const [timetableResult, breakResult] = await Promise.all([
      dispatchDueTimetableReminders(),
      dispatchDueBreaks(),
    ]);

    const uids = await PushSubscriptionModel.distinct("firebaseUid") as string[];
    let evaluated = 0;
    let notificationsSent = 0;
    let evaluationFailed = 0;
    for (const uid of uids) {
      try {
        const user = await UserModel.findOne({ firebaseUid: uid }).select("timezone");
        const result = await evaluateProactiveContext(uid, resolveUserTimezone(null, user?.timezone));
        evaluated++;
        notificationsSent += result.newNotificationsCount;
      } catch (error) {
        evaluationFailed++;
        console.warn("[Companion Cron Dispatch] Proactive evaluation failed:", error instanceof Error ? error.message : "unknown");
      }
    }

    return NextResponse.json({
      data: {
        claimed: timetableResult.claimed,
        sent: timetableResult.sent + breakResult.endNotificationsSent + breakResult.extensionEndNotificationsSent + notificationsSent,
        skippedByReason: timetableResult.skippedByReason,
        failed: timetableResult.failed + evaluationFailed,
        evaluatedUsers: evaluated,
        timetable: timetableResult,
        breaks: breakResult,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error("[Companion Cron Dispatch] Dispatch error:", error);
    return NextResponse.json(
      {
        error: {
          message: error instanceof Error ? error.message : "Timetable reminder dispatch failed",
          code: "DISPATCH_FAILED",
        },
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  return GET(request);
}

