import { signedInUser, studyGroupData, studyGroupFailure, unauthenticated } from "@/modules/group-study/http";
import { studyGroupService } from "@/modules/group-study/runtime";

export async function POST(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  const user = await signedInUser(request);
  if (!user) return unauthenticated();
  const { sessionId } = await context.params;
  try {
    const view = new URL(request.url).searchParams.get("view") === "content" ? "content" : undefined;
    return studyGroupData(await studyGroupService().startSession({ actorUserId: user.id, sessionId, view }));
  } catch (error) {
    return studyGroupFailure(error);
  }
}
