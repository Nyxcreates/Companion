export function getReminderSkipReason(input: {
  paused?: boolean;
  proactiveDisabled?: boolean;
  categoryDisabled?: boolean;
  quietHours?: boolean;
  noSubscriptions?: boolean;
  claimLost?: boolean;
}): string | null {
  if (input.paused) return "NOTIFICATIONS_PAUSED";
  if (input.proactiveDisabled) return "PROACTIVE_DISABLED";
  if (input.categoryDisabled) return "CATEGORY_DISABLED";
  if (input.quietHours) return "QUIET_HOURS";
  if (input.noSubscriptions) return "NO_ACTIVE_SUBSCRIPTIONS";
  if (input.claimLost) return "CLAIM_LOST";
  return null;
}
