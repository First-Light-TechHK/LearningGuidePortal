// Next.js calls register() once when a server instance starts. Helpdesk's
// daily in-process jobs (v5 Part G: the 180-day raw-text retention) start
// here; startHelpdeskBackgroundJobs returns at once (the first tick comes a few
// minutes later), so startup is never blocked. Node.js runtime only.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.PORTAL_HTTP_PROCESSES === "2" && process.env.PORTAL_HTTP_SLOT !== "0") return;
    const { portalRuntime, onPortalStop } = await import("./services/portalRuntime");
    const { startAvatarUploadRecovery } = await import("./services/avatar");
    const { startHelpdeskBackgroundJobs } = await import("./modules/helpdesk/runtime");
    const { startUpgradeCancellationJobs } = await import("./services/stripeCreditUpgradePayment");
    const { startPaymentReconciliation } = await import("./services/paymentReconciliation");
    const { startAssessmentWorker } = await import("./services/applicationAssessmentWorker");
    const { startNotificationScheduler, stopNotificationScheduler } = await import("./services/notifications/scheduler");
    const { startStudyGroupRescheduleWorker, studyGroupService } = await import("./modules/group-study/runtime");

    const runtime = portalRuntime();
    function startJobs() {
      if (runtime?.draining) return;
      startAvatarUploadRecovery();
      const helpdesk = startHelpdeskBackgroundJobs();
      if (helpdesk) onPortalStop(() => helpdesk.stop());
      startUpgradeCancellationJobs();
      onPortalStop(() => {
        const host = globalThis as typeof globalThis & { __lgUpgradeCancellationTimer?: ReturnType<typeof setInterval> };
        clearInterval(host.__lgUpgradeCancellationTimer);
      });
      const stopReconciliation = startPaymentReconciliation();
      if (stopReconciliation) onPortalStop(stopReconciliation);
      startAssessmentWorker();
      startNotificationScheduler();
      onPortalStop(stopNotificationScheduler);
      startStudyGroupRescheduleWorker();
      // API workers have no timers. Keep a single owner for presence and reminders.
      if (process.env.PORTAL_API_WORKERS || process.env.PORTAL_HTTP_PROCESSES === "2") studyGroupService();
    }
    if (runtime?.ready === false) runtime.startJobs = startJobs;
    else startJobs();
  }
}
