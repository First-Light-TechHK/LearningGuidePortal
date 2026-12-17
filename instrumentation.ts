// Next.js calls register() once when a server instance starts. Helpdesk's
// daily in-process jobs (v5 Part G: the 180-day raw-text retention) start
// here. Prepare persistent storage before starting jobs. Node.js runtime only.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { prepareDeploymentDatabase } = await import("./services/deploymentDatabase");
    await prepareDeploymentDatabase();
    const { startHelpdeskBackgroundJobs } = await import("./modules/helpdesk/runtime");
    startHelpdeskBackgroundJobs();
    const { startUpgradeCancellationJobs } = await import("./services/stripeCreditUpgradePayment");
    startUpgradeCancellationJobs();
    const { startAssessmentWorker } = await import("./services/applicationAssessmentWorker");
    startAssessmentWorker();
    const { startNotificationScheduler } = await import("./services/notifications/scheduler");
    startNotificationScheduler();
    const { startStudyGroupRescheduleWorker } = await import("./modules/group-study/runtime");
    startStudyGroupRescheduleWorker();
  }
}
