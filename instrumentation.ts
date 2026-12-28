// Next.js calls register() once when a server instance starts. Helpdesk's
// daily in-process jobs (v5 Part G: the 180-day raw-text retention) start
// here; startHelpdeskBackgroundJobs returns at once (the first tick comes a few
// minutes later), so startup is never blocked. Node.js runtime only.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startAvatarUploadRecovery } = await import("./services/avatar");
    startAvatarUploadRecovery();
    const { startHelpdeskBackgroundJobs } = await import("./modules/helpdesk/runtime");
    startHelpdeskBackgroundJobs();
    const { startUpgradeCancellationJobs } = await import("./services/stripeCreditUpgradePayment");
    startUpgradeCancellationJobs();
    const { startAssessmentWorker } = await import("./services/applicationAssessmentWorker");
    startAssessmentWorker();
    const { startNotificationScheduler } = await import("./services/notifications/scheduler");
    startNotificationScheduler();
    const { startStudyGroupRescheduleWorker, studyGroupService } = await import("./modules/group-study/runtime");
    startStudyGroupRescheduleWorker();
    // API workers have no timers. Keep a single owner for presence and reminders.
    if (process.env.PORTAL_API_WORKERS) studyGroupService();
  }
}
