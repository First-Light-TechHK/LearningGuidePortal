import { readJsonObject, signedInUser, studyGroupData, studyGroupLocale, studyGroupFailure, unauthenticated } from "@/modules/group-study/http";
import { parseEditGroupBody } from "@/modules/group-study/parsers";
import { studyGroupService } from "@/modules/group-study/runtime";

function privateGroupData(data: unknown) {
  const response = studyGroupData(data);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export async function GET(request: Request, context: { params: Promise<{ groupId: string }> }) {
  const user = await signedInUser(request);
  const { groupId } = await context.params;
  const view = new URL(request.url).searchParams.get("view");
  try {
    const service = studyGroupService();
    const locale = studyGroupLocale(request);
    if (view === "content") {
      return privateGroupData(await service.getGroupContent({ actorUserId: user?.id || null, groupId, locale }));
    }
    if (view === "lessons" || view === "tutor-status") {
      if (!user) return unauthenticated();
      const input = { actorUserId: user.id, groupId };
      const data = view === "lessons" ? await service.getGroupLessons({ ...input, locale }) : await service.getGroupTutorStatus(input);
      return privateGroupData(data);
    }
    if (user) await service.dispatchDueRemindersOnRequest();
    return privateGroupData(await service.getGroup({ actorUserId: user?.id || null, groupId, locale }));
  } catch (error) {
    return studyGroupFailure(error);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ groupId: string }> }) {
  const user = await signedInUser(request);
  if (!user) return unauthenticated();
  const { groupId } = await context.params;
  try {
    const body = parseEditGroupBody(await readJsonObject(request));
    return studyGroupData(await studyGroupService().editGroup({ actorUserId: user.id, groupId, ...body, locale: studyGroupLocale(request) }));
  } catch (error) {
    return studyGroupFailure(error);
  }
}
