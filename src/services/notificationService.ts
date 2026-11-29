import mongoose from "mongoose";
import { connectToDatabase } from "@/lib/mongodb";
import { NotificationModel, type NotificationDocument, type NotificationCategory } from "@/models/Notification";
import {
  NotificationPreferenceModel,
  type NotificationPreferenceDocument,
  type CheckInFrequency,
  type FloatingPresenceMode,
} from "@/models/NotificationPreference";
import { CheckInHistoryModel, type CheckInAction } from "@/models/CheckInHistory";
import { TaskModel } from "@/models/Task";
import { GoalModel } from "@/models/Goal";
import { ScheduleModel } from "@/models/Schedule";
import { FocusSessionModel } from "@/models/FocusSession";
import { EmotionModel } from "@/models/Emotion";
import { sendPushToUser } from "@/lib/pushService";
import { claimNotificationIdempotency } from "@/models/NotificationIdempotency";
import type { NotificationItem, NotificationPreferences, CheckInTrigger } from "@/types/notification";

function parseTimeToMinutes(timeStr: string | null | undefined, fallbackMinutes: number): number {
  if (!timeStr) return fallbackMinutes;
  const [h, m] = timeStr.split(":").map(Number);
  if (!Number.isFinite(h)) return fallbackMinutes;
  return h * 60 + (Number.isFinite(m) ? m : 0);
}

export async function createNotification(data: {
  firebaseUid: string;
  category: NotificationCategory;
  title: string;
  body: string;
  actionUrl?: string;
  actionLabel?: string;
  metadata?: Record<string, unknown>;
  /** IANA timezone of the user — forwarded to sendPushToUser for quiet-hours enforcement */
  userTimezone?: string;
  /** Set true for test notifications that should bypass quiet hours */
  bypassQuietHours?: boolean;
}): Promise<NotificationDocument> {
  const notif = await NotificationModel.create({
    firebaseUid: data.firebaseUid,
    category: data.category,
    title: data.title,
    body: data.body,
    actionUrl: data.actionUrl,
    actionLabel: data.actionLabel,
    metadata: data.metadata,
    deliveryStatus: "sending",
  });

  // Await Web Push dispatch so serverless cron functions don't terminate
  // before web-push completes delivery.
  let delivery: Awaited<ReturnType<typeof sendPushToUser>> | null = null;
  try {
    delivery = await sendPushToUser(data.firebaseUid, {
    title: data.title,
    body: data.body,
    url: data.actionUrl || "/dashboard",
    category: data.category,
    tag: `companion-${data.category}`,
    userTimezone: data.userTimezone,
    bypassQuietHours: data.bypassQuietHours,
    });
  } catch (err) {
    console.warn("[Companion Notification] Push dispatch error:", err);
  }

  const sent = Boolean(delivery?.success && delivery.sentCount > 0);
  await NotificationModel.updateOne(
    { _id: notif._id, deliveryStatus: "sending" },
    { $set: {
      deliveryStatus: sent ? "delivered" : "pending",
      deliveryChannel: sent ? "push" : null,
      deliveredAt: sent ? new Date() : null,
    } }
  );

  return notif;
}

function docToNotificationItem(doc: NotificationDocument): NotificationItem {
  return {
    id: String(doc._id),
    category: doc.category,
    title: doc.title,
    body: doc.body,
    actionUrl: doc.actionUrl ?? null,
    actionLabel: doc.actionLabel ?? null,
    read: doc.read,
    dismissed: doc.dismissed,
    snoozedUntil: doc.snoozedUntil ? doc.snoozedUntil.toISOString() : null,
    metadata: doc.metadata as Record<string, unknown> | undefined,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function docToPreferences(doc: NotificationPreferenceDocument): NotificationPreferences {
  const catMap: Record<string, boolean> = {};
  if (doc.categoriesEnabled) {
    if (doc.categoriesEnabled instanceof Map) {
      for (const [k, v] of doc.categoriesEnabled.entries()) {
        catMap[k] = v;
      }
    } else {
      Object.assign(catMap, doc.categoriesEnabled);
    }
  }

  return {
    proactiveEnabled: doc.proactiveEnabled ?? true,
    categoriesEnabled: catMap as Record<NotificationCategory, boolean>,
    quietHoursStart: doc.quietHoursStart ?? "22:30",
    quietHoursEnd: doc.quietHoursEnd ?? "07:00",
    morningCheckInEnabled: doc.morningCheckInEnabled ?? true,
    morningCheckInTime: doc.morningCheckInTime ?? "08:00",
    eveningCheckInEnabled: doc.eveningCheckInEnabled ?? true,
    eveningCheckInTime: doc.eveningCheckInTime ?? "20:00",
    checkInFrequency: (doc.checkInFrequency as CheckInFrequency) ?? "balanced",
    floatingPresence: (doc.floatingPresence as FloatingPresenceMode) ?? "always",
    breakIntervalMinutes: doc.breakIntervalMinutes ?? 45,
    waterIntervalMinutes: doc.waterIntervalMinutes ?? 90,
    dailyPhoneGoalMinutes: doc.dailyPhoneGoalMinutes ?? 120,
    pausedUntil: doc.pausedUntil ? doc.pausedUntil.toISOString() : null,
    strictness: doc.strictness ?? "playful",
    lastSeenAt: doc.lastSeenAt ? doc.lastSeenAt.toISOString() : null,
    sleepReminderEnabled: doc.sleepReminderEnabled ?? true,
    sleepReminderSnoozeMinutes: doc.sleepReminderSnoozeMinutes ?? 25,
    sleepSnoozeUntil: doc.sleepSnoozeUntil ? doc.sleepSnoozeUntil.toISOString() : null,
    sleepDismissedForDate: doc.sleepDismissedForDate ?? null,
    studyRemindersEnabled: doc.studyRemindersEnabled ?? true,
    hobbyRemindersEnabled: doc.hobbyRemindersEnabled ?? true,
    soundEnabled: doc.soundEnabled ?? true,
    floatingVisible: doc.floatingVisible ?? true,
    learnedWeights: {
      waterDismissCount: doc.learnedWeights?.waterDismissCount ?? 0,
      waterAcceptCount: doc.learnedWeights?.waterAcceptCount ?? 0,
      breakDismissCount: doc.learnedWeights?.breakDismissCount ?? 0,
      breakAcceptCount: doc.learnedWeights?.breakAcceptCount ?? 0,
      preferredBreakActivity: doc.learnedWeights?.preferredBreakActivity ?? null,
      lastInterventionAccepted: doc.learnedWeights?.lastInterventionAccepted ?? null,
    },
  };
}

export async function getOrCreatePreferences(firebaseUid: string): Promise<NotificationPreferences> {
  await connectToDatabase();
  let doc = await NotificationPreferenceModel.findOne({ firebaseUid });
  if (!doc) {
    doc = await NotificationPreferenceModel.create({ firebaseUid });
  }
  return docToPreferences(doc);
}

export async function updatePreferences(
  firebaseUid: string,
  updates: Partial<NotificationPreferences>
): Promise<NotificationPreferences> {
  await connectToDatabase();
  let doc = await NotificationPreferenceModel.findOne({ firebaseUid });
  if (!doc) {
    doc = new NotificationPreferenceModel({ firebaseUid });
  }

  if (updates.proactiveEnabled !== undefined) doc.proactiveEnabled = updates.proactiveEnabled;
  if (updates.quietHoursStart !== undefined) doc.quietHoursStart = updates.quietHoursStart;
  if (updates.quietHoursEnd !== undefined) doc.quietHoursEnd = updates.quietHoursEnd;
  if (updates.morningCheckInEnabled !== undefined) doc.morningCheckInEnabled = updates.morningCheckInEnabled;
  if (updates.morningCheckInTime !== undefined) doc.morningCheckInTime = updates.morningCheckInTime;
  if (updates.eveningCheckInEnabled !== undefined) doc.eveningCheckInEnabled = updates.eveningCheckInEnabled;
  if (updates.eveningCheckInTime !== undefined) doc.eveningCheckInTime = updates.eveningCheckInTime;
  if (updates.checkInFrequency !== undefined) doc.checkInFrequency = updates.checkInFrequency;
  if (updates.floatingPresence !== undefined) doc.floatingPresence = updates.floatingPresence;
  if (updates.breakIntervalMinutes !== undefined) doc.breakIntervalMinutes = updates.breakIntervalMinutes;
  if (updates.waterIntervalMinutes !== undefined) doc.waterIntervalMinutes = updates.waterIntervalMinutes;
  if (updates.dailyPhoneGoalMinutes !== undefined) doc.dailyPhoneGoalMinutes = updates.dailyPhoneGoalMinutes;
  if (updates.pausedUntil !== undefined) {
    doc.pausedUntil = updates.pausedUntil ? new Date(updates.pausedUntil) : null;
  }
  if (updates.strictness !== undefined) {
    doc.strictness = updates.strictness;
  }
  if (updates.lastSeenAt !== undefined) {
    doc.lastSeenAt = updates.lastSeenAt ? new Date(updates.lastSeenAt) : null;
  }
  if (updates.sleepReminderEnabled !== undefined) {
    doc.sleepReminderEnabled = Boolean(updates.sleepReminderEnabled);
    if (!doc.sleepReminderEnabled) {
      doc.sleepSnoozeUntil = null;
    }
  }
  if (updates.sleepReminderSnoozeMinutes !== undefined) {
    const mins = Number(updates.sleepReminderSnoozeMinutes);
    if (Number.isFinite(mins)) {
      doc.sleepReminderSnoozeMinutes = Math.max(5, Math.min(120, Math.round(mins)));
    }
  }
  if (updates.sleepSnoozeUntil !== undefined) {
    doc.sleepSnoozeUntil = updates.sleepSnoozeUntil ? new Date(updates.sleepSnoozeUntil) : null;
  }
  if (updates.sleepDismissedForDate !== undefined) {
    doc.sleepDismissedForDate = updates.sleepDismissedForDate ?? null;
  }
  if (updates.studyRemindersEnabled !== undefined) {
    doc.studyRemindersEnabled = Boolean(updates.studyRemindersEnabled);
  }
  if (updates.hobbyRemindersEnabled !== undefined) {
    doc.hobbyRemindersEnabled = Boolean(updates.hobbyRemindersEnabled);
  }
  if (updates.soundEnabled !== undefined) {
    doc.soundEnabled = Boolean(updates.soundEnabled);
  }
  if (updates.floatingVisible !== undefined) {
    doc.floatingVisible = Boolean(updates.floatingVisible);
  }
  if (updates.categoriesEnabled !== undefined) {
    doc.categoriesEnabled = updates.categoriesEnabled as any;
  }

  await doc.save();
  return docToPreferences(doc);
}

export async function resetLearnedPreferences(firebaseUid: string): Promise<NotificationPreferences> {
  await connectToDatabase();
  const doc = await NotificationPreferenceModel.findOneAndUpdate(
    { firebaseUid },
    {
      $set: {
        learnedWeights: {
          waterDismissCount: 0,
          waterAcceptCount: 0,
          breakDismissCount: 0,
          breakAcceptCount: 0,
          preferredBreakActivity: null,
          lastInterventionAccepted: null,
        },
      },
    },
    { new: true, upsert: true }
  );
  return docToPreferences(doc);
}

export async function listUserNotifications(
  firebaseUid: string,
  options: { includeDismissed?: boolean; limit?: number } = {}
): Promise<NotificationItem[]> {
  await connectToDatabase();
  const now = new Date();
  const query: mongoose.FilterQuery<NotificationDocument> = { firebaseUid };

  if (!options.includeDismissed) {
    query.dismissed = false;
  }

  // Hide snoozed items until their snooze expires
  query.$or = [{ snoozedUntil: null }, { snoozedUntil: { $lte: now } }];

  const docs = await NotificationModel.find(query)
    .sort({ createdAt: -1 })
    .limit(options.limit ?? 50);

  return docs.map(docToNotificationItem);
}

export async function getUnreadNotificationCount(firebaseUid: string): Promise<number> {
  await connectToDatabase();
  const now = new Date();
  return NotificationModel.countDocuments({
    firebaseUid,
    read: false,
    dismissed: false,
    $or: [{ snoozedUntil: null }, { snoozedUntil: { $lte: now } }],
  });
}

export async function markNotificationAsRead(
  firebaseUid: string,
  notificationId: string
): Promise<NotificationItem | null> {
  await connectToDatabase();
  if (!mongoose.isValidObjectId(notificationId)) return null;

  const doc = await NotificationModel.findOneAndUpdate(
    { _id: notificationId, firebaseUid },
    { $set: { read: true } },
    { new: true }
  );

  return doc ? docToNotificationItem(doc) : null;
}

export async function markAllNotificationsAsRead(firebaseUid: string): Promise<{ count: number }> {
  await connectToDatabase();
  const result = await NotificationModel.updateMany(
    { firebaseUid, read: false, dismissed: false },
    { $set: { read: true } }
  );
  return { count: result.modifiedCount };
}

export async function dismissNotification(
  firebaseUid: string,
  notificationId: string
): Promise<boolean> {
  await connectToDatabase();
  if (!mongoose.isValidObjectId(notificationId)) return false;

  const result = await NotificationModel.updateOne(
    { _id: notificationId, firebaseUid },
    { $set: { dismissed: true, read: true } }
  );
  return result.modifiedCount > 0;
}

export async function snoozeNotification(
  firebaseUid: string,
  notificationId: string,
  minutes = 30
): Promise<NotificationItem | null> {
  await connectToDatabase();
  if (!mongoose.isValidObjectId(notificationId)) return null;

  const snoozedUntil = new Date(Date.now() + minutes * 60 * 1000);
  const doc = await NotificationModel.findOneAndUpdate(
    { _id: notificationId, firebaseUid },
    { $set: { snoozedUntil, deliveryStatus: "pending", deliveryChannel: null, deliveredAt: null } },
    { new: true }
  );

  return doc ? docToNotificationItem(doc) : null;
}

export async function clearNotificationHistory(firebaseUid: string): Promise<{ count: number }> {
  await connectToDatabase();
  const result = await NotificationModel.deleteMany({ firebaseUid });
  return { count: result.deletedCount };
}

export async function recordCheckInResponse(
  firebaseUid: string,
  data: {
    triggerType: string;
    message: string;
    action: CheckInAction;
    interventionType?: string;
  }
): Promise<void> {
  await connectToDatabase();

  await CheckInHistoryModel.create({
    firebaseUid,
    triggerType: data.triggerType,
    message: data.message,
    action: data.action,
    interventionType: data.interventionType ?? null,
  });

  const pref = await NotificationPreferenceModel.findOne({ firebaseUid });
  if (!pref) return;

  const weights = pref.learnedWeights || {
    waterDismissCount: 0,
    waterAcceptCount: 0,
    breakDismissCount: 0,
    breakAcceptCount: 0,
    preferredBreakActivity: null,
    lastInterventionAccepted: null,
  };

  if (data.interventionType === "water") {
    if (data.action === "dismiss" || data.action === "ignore") {
      weights.waterDismissCount = (weights.waterDismissCount || 0) + 1;
    } else if (data.action === "accept") {
      weights.waterAcceptCount = (weights.waterAcceptCount || 0) + 1;
      weights.lastInterventionAccepted = "water";
    }
  } else if (data.interventionType === "break") {
    if (data.action === "dismiss" || data.action === "ignore") {
      weights.breakDismissCount = (weights.breakDismissCount || 0) + 1;
    } else if (data.action === "accept") {
      weights.breakAcceptCount = (weights.breakAcceptCount || 0) + 1;
      weights.lastInterventionAccepted = "break";
      if (data.triggerType.includes("walk")) weights.preferredBreakActivity = "walk";
      else if (data.triggerType.includes("stretch")) weights.preferredBreakActivity = "stretch";
      else if (data.triggerType.includes("music")) weights.preferredBreakActivity = "music";
    }
  }

  pref.learnedWeights = weights;
  pref.markModified("learnedWeights");
  await pref.save();
}

function isQuietHours(start: string | null, end: string | null, tz: string): boolean {
  if (!start || !end) return false;
  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tz || "UTC",
      hour: "numeric",
      minute: "numeric",
      hour12: false,
    });
    const parts = formatter.formatToParts(now);
    const hour = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
    const minute = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
    const currentMins = hour * 60 + minute;

    const [startH, startM] = start.split(":").map(Number);
    const [endH, endM] = end.split(":").map(Number);
    const startMins = startH * 60 + (startM || 0);
    const endMins = endH * 60 + (endM || 0);

    if (startMins <= endMins) {
      return currentMins >= startMins && currentMins < endMins;
    } else {
      // Overnight (e.g. 22:30 to 07:00)
      return currentMins >= startMins || currentMins < endMins;
    }
  } catch {
    return false;
  }
}

/**
 * Real evaluation engine: inspects actual tasks, goals, timetables,
 * focus sessions, emotions, and wellbeing intervals to generate
 * non-duplicate contextual notifications and proactive check-in triggers.
 */
export async function evaluateProactiveContext(
  firebaseUid: string,
  userTimezone = "UTC"
): Promise<{
  newNotificationsCount: number;
  activeCheckIn: CheckInTrigger | null;
}> {
  await connectToDatabase();
  const prefsDoc = await NotificationPreferenceModel.findOne({ firebaseUid });
  const prefs = prefsDoc ? docToPreferences(prefsDoc) : await getOrCreatePreferences(firebaseUid);

  const now = new Date();

  // Check if paused
  if (prefs.pausedUntil && new Date(prefs.pausedUntil) > now) {
    return { newNotificationsCount: 0, activeCheckIn: null };
  }

  // Global minimum gap: at least 10 minutes between any two unprompted notifications
  const recentAnyNotif = await NotificationModel.findOne({
    firebaseUid,
    createdAt: { $gte: new Date(now.getTime() - 10 * 60 * 1000) },
  }).lean();
  if (recentAnyNotif) {
    return { newNotificationsCount: 0, activeCheckIn: null };
  }

  // Check quiet hours
  const inQuietHours = isQuietHours(prefs.quietHoursStart, prefs.quietHoursEnd, userTimezone);

  let newNotificationsCount = 0;
  let activeCheckIn: CheckInTrigger | null = null;

  const isCatEnabled = (cat: NotificationCategory) => prefs.categoriesEnabled[cat] !== false;

  // Compute authoritative local clock for the user
  let localHour = 0;
  let localMinute = 0;
  let todayStr = "";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: userTimezone || "UTC",
      hour: "numeric",
      minute: "numeric",
      hour12: false,
    }).formatToParts(now);
    localHour = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10);
    localMinute = parseInt(parts.find((p) => p.type === "minute")?.value ?? "0", 10);
    todayStr = new Intl.DateTimeFormat("en-CA", {
      timeZone: userTimezone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    localHour = now.getUTCHours();
    localMinute = now.getUTCMinutes();
    todayStr = now.toISOString().slice(0, 10);
  }
  const currentMinutes = localHour * 60 + localMinute;

  // Retrieve today's timetable (used for proactive reminders and morning check-in)
  const todaySchedule = await ScheduleModel.findOne({ firebaseUid, date: todayStr });

  // 0. Proactive Timetable & Daily Context Interaction Engine
  if (isCatEnabled("timetable_reminder") && !inQuietHours) {
    if (todaySchedule && todaySchedule.items && todaySchedule.items.length > 0) {
      for (const item of todaySchedule.items) {
        if (!item.start || !item.end) continue;
        const [sH, sM] = item.start.split(":").map(Number);
        const [eH, eM] = item.end.split(":").map(Number);
        const itemStartMins = sH * 60 + (sM || 0);
        const itemEndMins = eH * 60 + (eM || 0);
        const diffBeforeStart = itemStartMins - currentMinutes;
        const diffAfterEnd = currentMinutes - itemEndMins;
        const lowerTitle = item.title.toLowerCase();

        // A. Upcoming Activity (15 to 35 min before start)
        if (diffBeforeStart > 15 && diffBeforeStart <= 35) {
          const recentNotif = await NotificationModel.findOne({
            firebaseUid,
            category: "timetable_reminder",
            "metadata.itemTitle": item.title,
            createdAt: { $gte: new Date(now.getTime() - 90 * 60 * 1000) },
          });

          if (!recentNotif && await claimNotificationIdempotency(`${firebaseUid}:upcoming:${todayStr}:${item.title}`, firebaseUid, "proactive", 90 * 60 * 1000)) {
            const isCollegeOrClass = /college|class|lecture|exam|uni|school/.test(lowerTitle);
            const msg = isCollegeOrClass
              ? "Heyyy, your college starts soon. Go get ready! Have you had breakfast?"
              : `Heyyy, "${item.title}" starts in about ${diffBeforeStart} minutes. Ready for it?`;

            await createNotification({
              firebaseUid,
              category: "timetable_reminder",
              title: isCollegeOrClass ? "College Starts Soon" : `Upcoming: ${item.title}`,
              body: msg,
              actionUrl: "/plan?tab=schedule",
              actionLabel: "View Timetable",
              userTimezone,
              metadata: { itemTitle: item.title, date: todayStr },
            });
            newNotificationsCount++;

            if (!activeCheckIn && prefs.proactiveEnabled) {
              activeCheckIn = {
                id: `schedule_${itemStartMins}_${item.title}`,
                triggerType: isCollegeOrClass ? "before_college" : "upcoming_activity",
                message: msg,
                subText: `Scheduled for ${item.start}–${item.end}`,
                characterPose: "greet",
                characterGaze: "center",
                actions: [
                  { label: "View Timetable", action: "accept", payload: "/plan?tab=schedule", variant: "primary" },
                  { label: "Talk to Nikki", action: "talk", variant: "secondary" },
                  { label: "Dismiss", action: "dismiss", variant: "ghost" },
                ],
                interventionType: "schedule",
              };
            }
            break;
          }
        }

        // B. Before Departure / Commute (5 to 15 min before start of fixed commitment or college/work)
        if (
          diffBeforeStart > 0 &&
          diffBeforeStart <= 15 &&
          (item.type === "commitment" || /college|class|work|meeting|appointment|travel/.test(lowerTitle))
        ) {
          const recentDepNotif = await NotificationModel.findOne({
            firebaseUid,
            category: "commitment_reminder",
            "metadata.itemTitle": item.title,
            createdAt: { $gte: new Date(now.getTime() - 60 * 60 * 1000) },
          });

          if (!recentDepNotif && await claimNotificationIdempotency(`${firebaseUid}:departure:${todayStr}:${item.title}`, firebaseUid, "proactive", 60 * 60 * 1000)) {
            const depMsg = `You should probably leave in ${diffBeforeStart} minutes for ${item.title}. Don't forget your bag and essentials!`;
            await createNotification({
              firebaseUid,
              category: "commitment_reminder",
              title: `Departure Time: ${item.title}`,
              body: depMsg,
              actionUrl: "/plan?tab=schedule",
              actionLabel: "View Schedule",
              userTimezone,
              metadata: { itemTitle: item.title, date: todayStr },
            });
            newNotificationsCount++;

            if (!activeCheckIn && prefs.proactiveEnabled) {
              activeCheckIn = {
                id: `dep_${itemStartMins}_${item.title}`,
                triggerType: "before_departure",
                message: depMsg,
                subText: "Have a safe and peaceful journey!",
                characterPose: "point",
                characterGaze: "center",
                actions: [
                  { label: "On my way!", action: "accept", variant: "primary" },
                  { label: "View Schedule", action: "accept", payload: "/plan?tab=schedule", variant: "secondary" },
                ],
                interventionType: "commitment",
              };
            }
            break;
          }
        }

        // C. Study / Task Block in Progress (within first 15 mins of start)
        if (currentMinutes >= itemStartMins && currentMinutes < itemEndMins && (item.type === "task" || lowerTitle.includes("study"))) {
          if (currentMinutes - itemStartMins <= 15) {
            const recentStudyNotif = await NotificationModel.findOne({
              firebaseUid,
              category: "focus_reminder",
              "metadata.itemTitle": item.title,
              createdAt: { $gte: new Date(now.getTime() - 60 * 60 * 1000) },
            });

            if (!recentStudyNotif && await claimNotificationIdempotency(`${firebaseUid}:study:${todayStr}:${item.title}`, firebaseUid, "proactive", 60 * 60 * 1000)) {
              const studyMsg = `Okay, time for your study block: "${item.title}". Let's tackle one thing at a time.`;
              await createNotification({
                firebaseUid,
                category: "focus_reminder",
                title: "Study Block Time",
                body: studyMsg,
                actionUrl: "/focus",
                actionLabel: "Start Focus",
                userTimezone,
                metadata: { itemTitle: item.title, date: todayStr },
              });
              newNotificationsCount++;

              if (!activeCheckIn && prefs.proactiveEnabled) {
                activeCheckIn = {
                  id: `study_${itemStartMins}`,
                  triggerType: "study_time",
                  message: studyMsg,
                  subText: "Remember, steady and calm beats rushing every time.",
                  characterPose: "ponder",
                  characterGaze: "center",
                  actions: [
                    { label: "Start Focus Session", action: "accept", payload: "/focus", variant: "primary" },
                    { label: "Review Tasks", action: "accept", payload: "/plan", variant: "secondary" },
                  ],
                  interventionType: "focus",
                };
              }
              break;
            }
          }
        }

        // D. After Returning (0 to 45 min after major commitment ended)
        if (diffAfterEnd >= 0 && diffAfterEnd <= 45 && /college|class|school|work|exam/.test(lowerTitle)) {
          const recentReturn = await NotificationModel.findOne({
            firebaseUid,
            category: "nikki_supportive",
            "metadata.returnFrom": item.title,
            createdAt: { $gte: new Date(now.getTime() - 120 * 60 * 1000) },
          });

          if (!recentReturn && await claimNotificationIdempotency(`${firebaseUid}:return:${todayStr}:${item.title}`, firebaseUid, "proactive", 120 * 60 * 1000)) {
            const returnMsg = `You're back! How was ${item.title.toLowerCase()} today? Take a breather and grab some water.`;
            await createNotification({
              firebaseUid,
              category: "nikki_supportive",
              title: "Welcome Back!",
              body: returnMsg,
              actionUrl: "/dashboard",
              actionLabel: "Tell Nikki",
              userTimezone,
              metadata: { returnFrom: item.title, date: todayStr },
            });
            newNotificationsCount++;

            if (!activeCheckIn && prefs.proactiveEnabled) {
              activeCheckIn = {
                id: `return_${itemEndMins}`,
                triggerType: "after_returning",
                message: returnMsg,
                subText: "I'm so glad to see you back safe.",
                characterPose: "celebrate",
                characterGaze: "center",
                actions: [
                  { label: "Talk to Nikki", action: "talk", variant: "primary" },
                  { label: "Check Rest of Day", action: "accept", payload: "/plan?tab=schedule", variant: "secondary" },
                ],
                interventionType: "chat",
              };
            }
            break;
          }
        }
      }
    }
  }

    // E. Morning Overview (starts at user's preferred morningCheckInTime, default 08:00, through 12:00)
    const morningStartMins = parseTimeToMinutes(prefs.morningCheckInTime, 8 * 60);
    if (
      prefs.morningCheckInEnabled !== false &&
      currentMinutes >= morningStartMins &&
      localHour < 12 &&
      !activeCheckIn &&
      !inQuietHours
    ) {
      const morningNotif = await NotificationModel.findOne({
        firebaseUid,
        category: "timetable_reminder",
        "metadata.type": "morning_overview",
        createdAt: { $gte: new Date(now.getTime() - 10 * 60 * 60 * 1000) },
      });

      if (!morningNotif && await claimNotificationIdempotency(`${firebaseUid}:morning_overview:${todayStr}`, firebaseUid, "proactive", 10 * 60 * 60 * 1000)) {
        const count = todaySchedule?.items?.length ?? 0;
        const morningMsg = count > 0
          ? `Good morninggg! You're up! You have ${count} ${count === 1 ? "activity" : "activities"} planned on your timetable.`
          : "GOOD MORNINGGG! ☀️ You're up! Ready to make today a good one? Shall we plan your day together?";

        await createNotification({
          firebaseUid,
          category: "timetable_reminder",
          title: "Good Morning!",
          body: morningMsg,
          actionUrl: "/plan?tab=schedule",
          actionLabel: count > 0 ? "Open Schedule" : "Plan Today",
          userTimezone,
          metadata: { type: "morning_overview", date: todayStr },
        });
        newNotificationsCount++;

        if (prefs.proactiveEnabled) {
          activeCheckIn = {
            id: `morning_${todayStr}`,
            triggerType: "morning_checkin",
            message: morningMsg,
            subText: count > 0 ? "Have you had breakfast and checked what's ahead today?" : "Take your time, grab some breakfast, and let's conquer the day.",
            characterPose: "greet",
            characterGaze: "center",
            actions: [
              { label: count > 0 ? "View Today's Plan" : "Plan Today", action: "accept", payload: "/plan?tab=schedule", variant: "primary" },
              { label: "Talk to Nikki", action: "talk", variant: "secondary" },
            ],
            interventionType: "schedule",
          };
        }
      }
    }

    // F. Evening Reflection (starts at user's preferred eveningCheckInTime, default 20:00, through 23:00)
    const eveningStartMins = parseTimeToMinutes(prefs.eveningCheckInTime, 20 * 60);
    if (
      prefs.eveningCheckInEnabled !== false &&
      currentMinutes >= eveningStartMins &&
      localHour < 23 &&
      !activeCheckIn &&
      !inQuietHours
    ) {
      const eveningNotif = await NotificationModel.findOne({
        firebaseUid,
        category: "nikki_supportive",
        "metadata.type": "evening_reflection",
        createdAt: { $gte: new Date(now.getTime() - 8 * 60 * 60 * 1000) },
      });

      if (!eveningNotif && await claimNotificationIdempotency(`${firebaseUid}:evening_reflection:${todayStr}`, firebaseUid, "proactive", 8 * 60 * 60 * 1000)) {
        const eveningMsg = "How did today go? Did everything work out with your plan?";
        await createNotification({
          firebaseUid,
          category: "nikki_supportive",
          title: "Evening Check-in",
          body: eveningMsg,
          actionUrl: "/dashboard",
          actionLabel: "Tell Nikki",
          userTimezone,
          metadata: { type: "evening_reflection", date: todayStr },
        });
        newNotificationsCount++;

        if (prefs.proactiveEnabled) {
          activeCheckIn = {
            id: `evening_${todayStr}`,
            triggerType: "evening_checkin",
            message: eveningMsg,
            subText: "Whatever happened today, you showed up and gave it your all.",
            characterPose: "ponder",
            characterGaze: "center",
            actions: [
              { label: "Reflect with Nikki", action: "talk", variant: "primary" },
              { label: "Check Tomorrow", action: "accept", payload: "/plan?tab=schedule", variant: "secondary" },
            ],
            interventionType: "chat",
          };
        }
      }
    }

    // G. Late Night Check-in (22:30 to 05:00)
    if ((localHour >= 23 || localHour < 5) && !activeCheckIn) {
      const lateNotif = await NotificationModel.findOne({
        firebaseUid,
        category: "sleep_reminder",
        "metadata.type": "late_night_winddown",
        createdAt: { $gte: new Date(now.getTime() - 7 * 60 * 60 * 1000) },
      });

      if (!lateNotif && !inQuietHours && await claimNotificationIdempotency(`${firebaseUid}:late_night:${todayStr}`, firebaseUid, "proactive", 7 * 60 * 60 * 1000)) {
        const lateMsg = "Still awake? Hehe. How did today go? Don't stay up too late, moon. 🌙";
        await createNotification({
          firebaseUid,
          category: "sleep_reminder",
          title: "Late Night Check-in",
          body: lateMsg,
          actionUrl: "/dashboard",
          actionLabel: "Chat with Nikki",
          userTimezone,
          metadata: { type: "late_night_winddown", date: todayStr },
        });
        newNotificationsCount++;

        if (prefs.proactiveEnabled) {
          activeCheckIn = {
            id: `latenight_${todayStr}`,
            triggerType: "late_night",
            message: lateMsg,
            subText: "Rest is when everything you did today integrates. Sleep well!",
            characterPose: "sleepy",
            characterGaze: "center",
            actions: [
              { label: "Talk to Nikki", action: "talk", variant: "primary" },
              { label: "Goodnight Nikki", action: "dismiss", variant: "ghost" },
            ],
            interventionType: "chat",
          };
        }
      }
    }

  // 1. Task Reminders: Due within next 24 hours or overdue
  if (isCatEnabled("task_reminder") && !inQuietHours) {
    const dueThreshold = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const dueTasks = await TaskModel.find({
      firebaseUid,
      status: "PENDING",
      dueDate: { $ne: null, $lte: dueThreshold },
    })
      .sort({ dueDate: 1 })
      .limit(3);

    for (const task of dueTasks) {
      const recentNotif = await NotificationModel.findOne({
        firebaseUid,
        category: "task_reminder",
        "metadata.taskId": String(task._id),
        createdAt: { $gte: new Date(now.getTime() - 6 * 60 * 60 * 1000) },
      });

      if (!recentNotif && await claimNotificationIdempotency(`${firebaseUid}:task:${String(task._id)}:${todayStr}`, firebaseUid, "proactive", 6 * 60 * 60 * 1000)) {
        const isOverdue = task.dueDate && task.dueDate < now;
        await createNotification({
          firebaseUid,
          category: "task_reminder",
          title: isOverdue ? `Task Overdue: ${task.title}` : `Upcoming Task: ${task.title}`,
          body: isOverdue
            ? `This task was due earlier. Want to spend a little time making progress today?`
            : `You have "${task.title}" coming up. Want to work on it now?`,
          actionUrl: "/plan",
          actionLabel: "View Task",
          userTimezone,
          metadata: { taskId: String(task._id) },
        });
        newNotificationsCount++;

        if (!activeCheckIn && prefs.proactiveEnabled) {
          activeCheckIn = {
            id: `task_${task._id}`,
            triggerType: "task_waiting",
            message: `You have a task waiting: "${task.title}". Want to work on it together?`,
            subText: "We can break it into tiny steps so it feels lighter.",
            characterPose: "point",
            characterGaze: "center",
            actions: [
              { label: "Start Task", action: "accept", payload: "/plan", variant: "primary" },
              { label: "Talk to Nikki", action: "talk", variant: "secondary" },
              { label: "Remind Me Later", action: "snooze", variant: "ghost" },
            ],
            interventionType: "chat",
          };
        }
      }
    }
  }

  // 2. Upcoming Goals: Deadline within 48h
  if (isCatEnabled("goal_deadline") && !inQuietHours) {
    const goalThreshold = new Date(now.getTime() + 48 * 60 * 60 * 1000);
    const dueGoals = await GoalModel.find({
      firebaseUid,
      status: "ACTIVE",
      deadline: { $ne: null, $lte: goalThreshold },
    })
      .sort({ deadline: 1 })
      .limit(2);

    for (const goal of dueGoals) {
      const recentNotif = await NotificationModel.findOne({
        firebaseUid,
        category: "goal_deadline",
        "metadata.goalId": String(goal._id),
        createdAt: { $gte: new Date(now.getTime() - 12 * 60 * 60 * 1000) },
      });

      if (!recentNotif && await claimNotificationIdempotency(`${firebaseUid}:goal:${String(goal._id)}:${todayStr}`, firebaseUid, "proactive", 12 * 60 * 60 * 1000)) {
        await createNotification({
          firebaseUid,
          category: "goal_deadline",
          title: `Goal Deadline: ${goal.title}`,
          body: `Your milestone deadline is approaching. Keep going—you've made meaningful progress!`,
          actionUrl: "/plan",
          actionLabel: "Review Goal",
          userTimezone,
          metadata: { goalId: String(goal._id) },
        });
        newNotificationsCount++;
      }
    }
  }

  // 3. Focus Session Reminders: Active focus session > breakIntervalMinutes
  if ((isCatEnabled("focus_reminder") || isCatEnabled("break_reminder")) && !inQuietHours) {
    const activeSession = await FocusSessionModel.findOne({
      firebaseUid,
      status: "ACTIVE",
    });

    if (activeSession) {
      const elapsedMinutes = Math.floor((now.getTime() - activeSession.startedAt.getTime()) / (60 * 1000));
      const thresholdMinutes = prefs.breakIntervalMinutes || 45;

      if (elapsedMinutes >= thresholdMinutes) {
        const recentNotif = await NotificationModel.findOne({
          firebaseUid,
          category: "break_reminder",
          createdAt: { $gte: new Date(now.getTime() - 30 * 60 * 1000) },
        });

        const focusBreakBucket = Math.floor(now.getTime() / (30 * 60 * 1000));
        if (!recentNotif && await claimNotificationIdempotency(`${firebaseUid}:focus_break:${String(activeSession._id)}:${focusBreakBucket}`, firebaseUid, "proactive", 30 * 60 * 1000)) {
          await createNotification({
            firebaseUid,
            category: "break_reminder",
            title: "Focus Break Time",
            body: `You've been in deep focus for over ${elapsedMinutes} minutes. Give your eyes and mind a short 5-minute break!`,
            actionUrl: "/focus",
            actionLabel: "Take a Break",
            userTimezone,
          });
          newNotificationsCount++;

          if (!activeCheckIn && prefs.proactiveEnabled) {
            activeCheckIn = {
              id: `break_${activeSession._id}`,
              triggerType: "working_too_long",
              message: `Heyyy! You've been focusing for ${elapsedMinutes} minutes. Let's take a little breather?`,
              subText: "Your brain does its best connecting when you step away for a minute.",
              characterPose: "ponder",
              characterGaze: "center",
              actions: [
                { label: "Take a Break", action: "accept", payload: "/focus", variant: "primary" },
                { label: "Stretch a Bit", action: "accept", variant: "secondary" },
                { label: "I'm in the zone", action: "dismiss", variant: "ghost" },
              ],
              interventionType: "break",
            };
          }
        }
      }
    }
  }

  // 4. Mood-Aware Check-in: Inspect recent emotion
  if (isCatEnabled("mood_checkin") && prefs.proactiveEnabled && !inQuietHours) {
    const recentEmotion = await EmotionModel.findOne({
      firebaseUid,
      createdAt: { $gte: new Date(now.getTime() - 4 * 60 * 60 * 1000) },
    }).sort({ createdAt: -1 });

    if (recentEmotion && recentEmotion.confidence >= 0.45) {
      const e = recentEmotion.emotion;
      const isNegativeTone = ["tired", "stressed", "anxious", "overwhelmed", "frustrated"].includes(e);
      const isPositiveTone = ["excited", "happy"].includes(e);

      if (isNegativeTone) {
        const recentNotif = await NotificationModel.findOne({
          firebaseUid,
          category: "mood_checkin",
          createdAt: { $gte: new Date(now.getTime() - 5 * 60 * 60 * 1000) },
        });

        if (!recentNotif && await claimNotificationIdempotency(`${firebaseUid}:mood:${String(recentEmotion._id)}`, firebaseUid, "proactive", 5 * 60 * 60 * 1000)) {
          await createNotification({
            firebaseUid,
            category: "mood_checkin",
            title: "Nikki Check-in",
            body: `Hey, things felt a bit ${e} earlier. Remember you don't have to carry everything all at once.`,
            actionUrl: "/dashboard",
            actionLabel: "Talk to Nikki",
            userTimezone,
            metadata: { emotion: e },
          });
          newNotificationsCount++;

          if (!activeCheckIn) {
            activeCheckIn = {
              id: `mood_${recentEmotion._id}`,
              triggerType: "stressed_mood",
              message: `Hey, you seemed a little ${e} earlier today. Want to talk about it?`,
              subText: "No pressure at all—I'm here whenever you need a listening ear.",
              characterPose: "ponder",
              characterGaze: "center",
              actions: [
                { label: "Talk to Nikki", action: "talk", variant: "primary" },
                { label: "I'm okay now", action: "dismiss", variant: "secondary" },
                { label: "Maybe later", action: "snooze", variant: "ghost" },
              ],
              interventionType: "chat",
            };
          }
        }
      } else if (isPositiveTone && !activeCheckIn) {
        // Occasional supportive celebratory check-in
        const recentSupport = await NotificationModel.findOne({
          firebaseUid,
          category: "nikki_supportive",
          createdAt: { $gte: new Date(now.getTime() - 8 * 60 * 60 * 1000) },
        });

        if (!recentSupport) {
          activeCheckIn = {
            id: `happy_${recentEmotion._id}`,
            triggerType: "excited_mood",
            message: `Love seeing this energy from you today! What should we conquer next?`,
            subText: "Your momentum is contagious!",
            characterPose: "celebrate",
            characterGaze: "center",
            actions: [
              { label: "Tell Nikki", action: "talk", variant: "primary" },
              { label: "Keep Going", action: "dismiss", variant: "secondary" },
            ],
            interventionType: "chat",
          };
        }
      }
    }
  }

  // 5. Late Night / Sleep Reminder
  if (isCatEnabled("sleep_reminder") && !inQuietHours) {
    if (localHour >= 23 || localHour < 4) {
      const recentSleepNotif = await NotificationModel.findOne({
        firebaseUid,
        category: "sleep_reminder",
        createdAt: { $gte: new Date(now.getTime() - 8 * 60 * 60 * 1000) },
      });

      if (!recentSleepNotif && await claimNotificationIdempotency(`${firebaseUid}:sleep_reminder:${todayStr}`, firebaseUid, "proactive", 8 * 60 * 60 * 1000)) {
        await createNotification({
          firebaseUid,
          category: "sleep_reminder",
          title: "Late Night Reminder",
          body: "It's getting late. Don't forget that a good night's rest is your secret superpower.",
          actionUrl: "/dashboard",
          actionLabel: "Wind Down",
          userTimezone,
        });
        newNotificationsCount++;

        if (!activeCheckIn && prefs.proactiveEnabled) {
          activeCheckIn = {
            id: `sleep_${now.toDateString()}`,
            triggerType: "late_night",
            message: "It's getting pretty late. Don't forget to take care of yourself and rest soon.",
            subText: "Tomorrow will be waiting—you did enough today.",
            characterPose: "ponder",
            characterGaze: "center",
            actions: [
              { label: "Winding down now", action: "accept", variant: "primary" },
              { label: "Just finishing one thing", action: "snooze", variant: "secondary" },
            ],
            interventionType: "sleep",
          };
        }
      }
    }
  }

  // 6. Water & Wellbeing Reminder
  if (isCatEnabled("wellbeing_water_food") && !inQuietHours) {
    const dismisses = prefs.learnedWeights?.waterDismissCount ?? 0;
    const baseInterval = Math.max(60, prefs.waterIntervalMinutes || 60);
    // Adapt: if user frequently dismisses water reminders, increase interval up to 2.5x so we don't annoy them
    const factor = Math.min(2.5, 1 + (dismisses * 0.2));
    const effectiveWaterIntervalMs = baseInterval * factor * 60 * 1000;

    const recentWaterNotif = await NotificationModel.findOne({
      firebaseUid,
      category: "wellbeing_water_food",
      createdAt: { $gte: new Date(now.getTime() - effectiveWaterIntervalMs) },
    });

    const waterBucket = Math.floor(now.getTime() / effectiveWaterIntervalMs);
    if (!recentWaterNotif && await claimNotificationIdempotency(`${firebaseUid}:water:${waterBucket}`, firebaseUid, "proactive", effectiveWaterIntervalMs)) {
      await createNotification({
        firebaseUid,
        category: "wellbeing_water_food",
        title: "Hydration Check-in",
        body: "Have a glass of water to keep your focus sharp and your body refreshed.",
        actionUrl: "/dashboard",
        actionLabel: "Drank water",
        userTimezone,
      });
      newNotificationsCount++;

      if (!activeCheckIn && prefs.proactiveEnabled) {
        activeCheckIn = {
          id: `water_${waterBucket}`,
          triggerType: "wellbeing_water",
          message: "Gentle reminder: when was the last time you took a sip of water?",
          subText: "Stay hydrated and kind to yourself today.",
          characterPose: "idle",
          characterGaze: "center",
          actions: [
            { label: "Drank water", action: "accept", variant: "primary" },
            { label: "Snooze 15 min", action: "snooze", variant: "secondary" },
            { label: "Skip", action: "dismiss", variant: "ghost" },
          ],
          interventionType: "water",
        };
      }
    }
  }

  return { newNotificationsCount, activeCheckIn };
}

