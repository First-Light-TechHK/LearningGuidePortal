import { readJsonObject, signedInUser, studyGroupData, studyGroupLocale, studyGroupFailure, unauthenticated } from "@/modules/group-study/http";
import { parseCreateGroupBody } from "@/modules/group-study/parsers";
import { studyGroupService } from "@/modules/group-study/runtime";

export async function GET(request: Request) {
  const user = await signedInUser(request);
  const params = new URL(request.url).searchParams;
  const view = params.get("view") || "discover";
  try {
    const service = studyGroupService();
    const locale = studyGroupLocale(request);
    if (view === "mine") {
      if (!user) return unauthenticated();
      // The reminders view and runtime timer dispatch, independently of the list.
      return studyGroupData(await service.listMine(user.id, locale));
    }
    if (view === "courses") {
      if (!user) return unauthenticated();
      return studyGroupData(await service.listCreatableCourses(user.id, locale));
    }
    if (view === "reminders") {
      if (!user) return unauthenticated();
      // A viewer opening the reminders strip first still gets a due reminder
      // delivered on that very request; later polls inside the window are
      // skipped like any other request-triggered sweep (hunt L5).
      await service.dispatchDueRemindersOnRequest();
      const reminderLocale = params.get("locale");
      return studyGroupData(await service.listReminders(user.id, reminderLocale === "zh-CN" || reminderLocale === "en-GB" ? reminderLocale : locale));
    }
    return studyGroupData(await service.listDiscover({
      locale,
      actorUserId: user?.id || null,
      courseId: params.get("courseId") || undefined,
      query: params.get("q") || undefined
    }));
  } catch (error) {
    return studyGroupFailure(error);
  }
}

export async function POST(request: Request) {
  const user = await signedInUser(request);
  if (!user) return unauthenticated();
  try {
    const body = parseCreateGroupBody(await readJsonObject(request));
    return studyGroupData(await studyGroupService().createGroup({ actorUserId: user.id, ...body, locale: studyGroupLocale(request) }));
  } catch (error) {
    return studyGroupFailure(error);
  }
}
