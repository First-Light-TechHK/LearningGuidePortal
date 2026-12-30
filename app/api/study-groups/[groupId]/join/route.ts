import { signedInUser, studyGroupData, studyGroupLocale, studyGroupFailure, unauthenticated } from "@/modules/group-study/http";
import { studyGroupService } from "@/modules/group-study/runtime";

export async function POST(request: Request, context: { params: Promise<{ groupId: string }> }) {
  const user = await signedInUser(request);
  if (!user) return unauthenticated();
  const { groupId } = await context.params;
  try {
    return studyGroupData(await studyGroupService().joinGroup({ actorUserId: user.id, groupId, locale: studyGroupLocale(request) }));
  } catch (error) {
    return studyGroupFailure(error);
  }
}
